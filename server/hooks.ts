import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  INTERNAL_AGENT_LABEL,
  META_CAPTURE_PAUSED,
  META_PERSONA_ID,
} from "../shared/constants.js";
import { createWikiAgentTools } from "./agent-tools.js";
import type { MemoryExtractor } from "./extractor.js";
import type { MutationEngine } from "./mutation-engine.js";
import type { PersonaStore } from "./persona-store.js";
import type { ProjectResolver } from "./project-resolver.js";
import { buildProjectSystemPrompt } from "./prompt-builder.js";
import type { SearchIndex } from "./search-index.js";
import type { WikiStore } from "./wiki-store.js";

export interface HookDeps {
  server: PluginServerContext;
  wikiStore: WikiStore;
  searchIndex: SearchIndex;
  personaStore: PersonaStore;
  mutationEngine: MutationEngine;
  ensureServices(paseo: PaseoApi): {
    resolver: ProjectResolver;
    extractor: MemoryExtractor;
  };
  getDefaultRiskMode: () => "strict" | "balanced" | "relaxed";
  getHomeMaxLines: () => number;
  getGlobalAutoExtract: () => boolean;
}

export function registerMemoryHooks(deps: HookDeps): () => void {
  const { server, wikiStore, searchIndex, personaStore, mutationEngine, ensureServices } = deps;
  const cleanups: Array<() => void> = [];

  cleanups.push(
    server.addHook("agent.open.before", async ({ request }, { paseo }) => {
      if (request.purpose === "history") return;
      if (request.background) return;
      if (request.labels[INTERNAL_AGENT_LABEL] === "true") return;

      try {
        const { resolver } = ensureServices(paseo);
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
        const chosenPersonaId =
          rawPersonaMeta === ""
            ? null
            : typeof rawPersonaMeta === "string" && rawPersonaMeta.trim()
              ? rawPersonaMeta.trim()
              : config.defaultPersonaId;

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
          capturePaused: request.metadata[META_CAPTURE_PAUSED] === true,
        });

        const tools = createWikiAgentTools({
          project,
          wikiStore,
          searchIndex,
          mutationEngine,
        });

        return {
          ...request,
          appendSystemPrompt: [...(request.appendSystemPrompt ?? []), memoryPrompt],
          tools: [...request.tools, ...tools],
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
      ensureServices(paseo).extractor.scheduleAfterTurn(agent);
    }),
  );

  cleanups.push(
    server.addHook("agent.close.after", async ({ agent }, { paseo }) => {
      await ensureServices(paseo).extractor.flushAgent(agent);
    }),
  );

  cleanups.push(
    server.addHook("agent.archive.after", async ({ agent }, { paseo }) => {
      await ensureServices(paseo).extractor.flushAgent(agent);
    }),
  );

  return () => {
    for (const remove of cleanups.reverse()) {
      remove();
    }
  };
}
