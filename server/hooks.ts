import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  INTERNAL_AGENT_LABEL,
  META_CAPTURE_PAUSED,
  META_PERSONA_ID,
} from "../shared/constants.js";
import type { RiskPolicyMode } from "../shared/schemas.js";
import type { AcpBridgeManager } from "./acp-bridge.js";
import { createWikiAgentTools } from "./agent-tools.js";
import type { MemoryExtractor } from "./extractor.js";
import type { HistoryIndexer } from "./history-indexer.js";
import type { HistoryStore } from "./history-store.js";
import type { MutationEngine } from "./mutation-engine.js";
import type { PersonaStore } from "./persona-store.js";
import type { ProjectResolver } from "./project-resolver.js";
import {
  buildProjectSystemPrompt,
  isCapturePausedMetadata,
  resolveChosenPersonaId,
} from "./prompt-builder.js";
import type { SearchIndex } from "./search-index.js";
import type { WikiStore } from "./wiki-store.js";

export interface HookDeps {
  server: PluginServerContext;
  wikiStore: WikiStore;
  searchIndex: SearchIndex;
  historyStore: HistoryStore;
  personaStore: PersonaStore;
  mutationEngine: MutationEngine;
  acpBridge: AcpBridgeManager;
  ensureServices(paseo: PaseoApi): {
    resolver: ProjectResolver;
    extractor: MemoryExtractor;
    historyIndexer: HistoryIndexer;
  };
  getDefaultRiskMode: () => RiskPolicyMode;
  getHomeMaxLines: () => number;
  getGlobalAutoExtract: () => boolean;
  getAcpContextBridge: () => boolean;
  getAcpExtraProviders: () => string;
}

export function registerMemoryHooks(deps: HookDeps): () => void {
  const {
    server,
    wikiStore,
    searchIndex,
    historyStore,
    personaStore,
    mutationEngine,
    acpBridge,
    ensureServices,
  } = deps;
  const cleanups: Array<() => void> = [];

  cleanups.push(
    server.addHook("agent.open.before", async ({ request }, { paseo }) => {
      if (request.purpose === "history") return;
      if (request.background) return;
      if (request.labels[INTERNAL_AGENT_LABEL] === "true") return;

      try {
        const { resolver, historyIndexer } = ensureServices(paseo);
        const project = await resolver.resolveForAgent({
          workspaceId: request.workspaceId,
          cwd: request.cwd,
        });
        if (!project) return;

        const config = await wikiStore.ensureProjectInitialized(project.projectId, {
          displayName: project.displayName,
          rootPath: project.rootPath,
          riskMode: deps.getDefaultRiskMode(),
          homeMaxLines: deps.getHomeMaxLines(),
          autoExtract: deps.getGlobalAutoExtract(),
        });

        const rawPersonaMeta = request.metadata[META_PERSONA_ID];
        const personaOverride =
          typeof rawPersonaMeta === "string" ? rawPersonaMeta : undefined;
        const chosenPersonaId = resolveChosenPersonaId(
          request.metadata,
          config.defaultPersonaId,
        );
        const capturePaused = isCapturePausedMetadata(request.metadata);

        const [persona, instructions, homeRaw] = await Promise.all([
          chosenPersonaId ? personaStore.getPersona(chosenPersonaId) : Promise.resolve(null),
          wikiStore.readInstructions(project.projectId),
          wikiStore.readHome(project.projectId),
        ]);

        const memoryPrompt = buildProjectSystemPrompt({
          projectName: project.displayName,
          projectConfig: config,
          persona,
          instructions,
          homeRaw,
          capturePaused,
        });

        const tools = createWikiAgentTools({
          project,
          wikiStore,
          searchIndex,
          historyStore,
          historyIndexer,
          mutationEngine,
          personaStore,
          getHomeMaxLines: deps.getHomeMaxLines,
        });

        let wrap = request.wrap;
        if (deps.getAcpContextBridge()) {
          if (request.wrap && request.wrap.length > 0) {
            console.warn(
              `[project-memory] Skipping ACP context bridge for agent ${request.agentId} (${request.provider}): another plugin already configured launch wrap.`,
            );
          } else {
            const target = await acpBridge.resolveBridgeTarget(
              paseo,
              request.provider,
              deps.getAcpExtraProviders(),
            );
            if (target.needed) {
              wrap = await acpBridge.prepareSessionWrap({
                agentId: request.agentId,
                projectId: project.projectId,
                projectName: project.displayName,
                rootPath: project.rootPath,
                personaOverride,
                capturePaused,
                targetCommand: target.targetCommand,
                deliveryMode: "auto",
                prompt: memoryPrompt,
              });
            }
          }
        }

        return {
          ...request,
          appendSystemPrompt: [...(request.appendSystemPrompt ?? []), memoryPrompt],
          tools: [...request.tools, ...tools],
          ...(wrap ? { wrap } : {}),
        };
      } catch (error) {
        console.error("[project-memory] agent.open.before failed", error);
        return;
      }
    }),
  );

  cleanups.push(
    server.addHook("agent.turn.before", async ({ agent }, { paseo }) => {
      ensureServices(paseo).extractor.cancelPending(agent.id);
    }),
  );

  cleanups.push(
    server.addHook("agent.turn.after", async ({ agent, outcome }, { paseo }) => {
      if (outcome.kind !== "completed") return;
      const services = ensureServices(paseo);
      void services.historyIndexer.indexAgent(agent).catch((err) => {
        console.error("[project-memory] turn history index failed", err);
      });
      services.extractor.scheduleAfterTurn(agent);
    }),
  );

  cleanups.push(
    server.addHook("agent.close.after", async ({ agent }, { paseo }) => {
      acpBridge.untrackSession(agent.id);
      const services = ensureServices(paseo);
      await services.historyIndexer.indexAgent(agent).catch((err) => {
        console.error("[project-memory] close history index failed", err);
      });
      await services.extractor.flushAgent(agent);
    }),
  );

  cleanups.push(
    server.addHook("agent.archive.after", async ({ agent }, { paseo }) => {
      await acpBridge.cleanupArchivedSession(agent.id);
      const services = ensureServices(paseo);
      await services.historyIndexer.indexAgent(agent).catch((err) => {
        console.error("[project-memory] archive history index failed", err);
      });
      await services.extractor.flushAgent(agent);
    }),
  );

  return () => {
    for (const remove of cleanups.reverse()) {
      remove();
    }
  };
}
