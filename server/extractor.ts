import type { PaseoApi } from "@getpaseo/client";
import type { PluginHookAgent } from "@getpaseo/plugin/server";
import { z } from "zod";
import { INTERNAL_AGENT_LABEL, META_CAPTURE_PAUSED } from "../shared/constants.js";
import { ConfidenceLevelSchema, WikiKindSchema } from "../shared/schemas.js";
import { resolveBackgroundModel, runBackgroundJsonPrompt } from "./llm-runner.js";
import type { HistoryIndexer } from "./history-indexer.js";
import type { HistoryStore } from "./history-store.js";
import type { MutationEngine } from "./mutation-engine.js";
import { normalizeSlug, validatePageKey, validateSectionName } from "./paths.js";
import type { ProjectResolver } from "./project-resolver.js";
import type { SearchIndex } from "./search-index.js";
import { readFileIfExists, type WikiStore, writeFileAtomic } from "./wiki-store.js";

const WatermarkMapSchema = z.record(
  z.string(),
  z.object({
    epoch: z.string(),
    lastSeqEnd: z.number().int().nonnegative(),
  }),
);

const ExtractorProposalSchema = z.object({
  action: z.enum(["create", "update", "supersede", "retire", "update_home"]),
  targetPath: z.string().min(1),
  supersedeTarget: z.string().optional(),
  title: z.string().min(1),
  section: z.string().optional(),
  kind: WikiKindSchema.optional(),
  summary: z.string().optional(),
  body: z.string().min(1),
  tags: z.array(z.string()).optional(),
  refs: z.array(z.string()).optional(),
  confidence: ConfidenceLevelSchema.default("medium"),
  contradictionDetected: z.boolean().default(false),
  rationale: z.string().min(1),
});

const ExtractorOutputSchema = z.object({
  episodeSummary: z
    .object({
      slug: z.string().min(1),
      title: z.string().min(1),
      summary: z.string().min(1),
      body: z.string().min(1),
      tags: z.array(z.string()).default([]),
      refs: z.array(z.string()).default([]),
    })
    .nullable()
    .default(null),
  proposals: z.array(ExtractorProposalSchema).default([]),
});

export interface ExtractorDeps {
  paseo: PaseoApi;
  wikiStore: WikiStore;
  searchIndex: SearchIndex;
  historyStore?: HistoryStore;
  historyIndexer?: HistoryIndexer;
  mutationEngine: MutationEngine;
  projectResolver: ProjectResolver;
  getGlobalSettings: () => {
    autoExtract: boolean;
    extractIdleDebounceSec: number;
    defaultModel: string | null;
  };
}

export class MemoryExtractor {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly inFlight = new Set<string>();
  private disposed = false;

  constructor(private readonly deps: ExtractorDeps) {}

  private shouldSkipAgent(agent: PluginHookAgent): boolean {
    if (this.disposed) return true;
    if (agent.background) return true;
    if (agent.metadata[META_CAPTURE_PAUSED] === true) return true;
    return false;
  }

  cancelPending(agentId: string): void {
    const timer = this.timers.get(agentId);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(agentId);
    }
  }

  scheduleAfterTurn(agent: PluginHookAgent): void {
    if (this.shouldSkipAgent(agent)) return;
    this.cancelPending(agent.id);

    const delayMs = Math.max(5, this.deps.getGlobalSettings().extractIdleDebounceSec) * 1000;
    const timer = setTimeout(() => {
      this.timers.delete(agent.id);
      void this.extractAgent(agent).catch((err) => {
        console.error("[project-memory] scheduled extraction failed", err);
      });
    }, delayMs);
    this.timers.set(agent.id, timer);
  }

  async flushAgent(agent: PluginHookAgent): Promise<void> {
    if (this.shouldSkipAgent(agent)) return;
    this.cancelPending(agent.id);
    await this.extractAgent(agent);
  }

  dispose(): void {
    this.disposed = true;
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
  }

  private async readWatermarks(
    projectId: string,
  ): Promise<Record<string, { epoch: string; lastSeqEnd: number }>> {
    const raw = await readFileIfExists(this.deps.wikiStore.paths.watermarksFile(projectId));
    if (!raw) return {};
    try {
      return WatermarkMapSchema.parse(JSON.parse(raw));
    } catch {
      return {};
    }
  }

  private async writeWatermark(
    projectId: string,
    agentId: string,
    epoch: string,
    lastSeqEnd: number,
  ): Promise<void> {
    await this.deps.wikiStore.withProjectLock(projectId, async () => {
      const current = await this.readWatermarks(projectId);
      current[agentId] = { epoch, lastSeqEnd };
      await writeFileAtomic(
        this.deps.wikiStore.paths.watermarksFile(projectId),
        JSON.stringify(current, null, 2) + "\n",
      );
    });
  }

  async extractAgent(agent: PluginHookAgent): Promise<void> {
    if (this.disposed || this.inFlight.has(agent.id)) return;
    this.inFlight.add(agent.id);

    try {
      const ref = this.deps.paseo.agents.ref(agent.id);
      const snapshot = await ref.refresh().catch(() => null);
      if (snapshot?.agent?.labels?.[INTERNAL_AGENT_LABEL] === "true") {
        return;
      }
      if (snapshot?.agent?.metadata?.[META_CAPTURE_PAUSED] === true) {
        return;
      }

      const project = await this.deps.projectResolver.resolveForAgent(agent);
      if (!project) return;

      const config = await this.deps.wikiStore.ensureProjectInitialized(project.projectId, {
        displayName: project.displayName,
        rootPath: project.rootPath,
      });

      const globalSettings = this.deps.getGlobalSettings();
      if (!globalSettings.autoExtract || !config.autoExtract) {
        return;
      }

      const timeline = await ref.timeline.refetch({
        direction: "tail",
        limit: 40,
        wholeTurns: true,
      });

      const watermarks = await this.readWatermarks(project.projectId);
      const prevWm = watermarks[agent.id];
      const newEntries = timeline.entries.filter((entry) => {
        if (!prevWm || prevWm.epoch !== timeline.epoch) return true;
        return entry.seqEnd > prevWm.lastSeqEnd;
      });

      if (newEntries.length === 0) return;

      const minSeqStart = newEntries.reduce(
        (min, e) => Math.min(min, e.seqStart),
        Number.POSITIVE_INFINITY,
      );
      const maxSeqEnd = newEntries.reduce((max, e) => Math.max(max, e.seqEnd), 0);

      const transcriptLines: string[] = [];
      for (const entry of newEntries) {
        const item = entry.item;
        if (item.type === "user_message") {
          const text = item.text.trim();
          if (text) transcriptLines.push(`USER: ${text.slice(0, 2000)}`);
        } else if (item.type === "assistant_message") {
          const text = item.text.trim();
          if (text) transcriptLines.push(`ASSISTANT: ${text.slice(0, 2500)}`);
        } else if (item.type === "tool_call" && item.name.startsWith("wiki_")) {
          transcriptLines.push(`[Tool already called: ${item.name}]`);
        }
      }

      const transcript = transcriptLines.join("\n\n").slice(-12000);
      if (!transcriptLines.some((l) => l.startsWith("USER:") || l.startsWith("ASSISTANT:"))) {
        await this.writeWatermark(project.projectId, agent.id, timeline.epoch, maxSeqEnd);
        return;
      }

      const model = await resolveBackgroundModel(
        this.deps.paseo,
        config.extractionModel ?? globalSettings.defaultModel,
      );
      if (!model) return;

      const homeRaw = await this.deps.wikiStore.readHome(project.projectId);
      const existingHits = this.deps.searchIndex.search(
        project.projectId,
        transcript.slice(0, 600),
        { limit: 8 },
      );

      const existingContext = existingHits
        .map((h) => `- [[${h.key}]] (${h.kind}, ${h.status}): ${h.summary || h.title}`)
        .join("\n");

      const prompt = [
        `You are the Memory Extractor for project "${project.displayName}".`,
        "Inspect the NEW conversation segment below and extract ONLY durable project knowledge not already captured or updated by prior wiki_* tool calls.",
        "Return ONLY JSON matching this schema (no prose outside JSON):",
        JSON.stringify(
          {
            episodeSummary: {
              slug: "short-kebab-slug",
              title: "Episode title",
              summary: "1-line summary",
              body: "Concise markdown summary of what happened and key outcomes",
              tags: ["tag"],
              refs: ["relative/file/path"],
            },
            proposals: [
              {
                action: "create | update | supersede | retire | update_home",
                targetPath: "section/slug or HOME.md",
                supersedeTarget: "optional old section/slug when action is supersede",
                title: "Page title",
                section: "concepts | decisions | entities | workflows | questions",
                kind: "fact | decision | constraint | preference | entity | workflow | open_question",
                summary: "1-line summary",
                body: "Markdown page body with [[section/slug]] wikilinks when relevant",
                tags: ["tag"],
                refs: ["relative/file/path"],
                confidence: "high | medium | low",
                contradictionDetected: false,
                rationale: "Why this memory is durable and worth saving",
              },
            ],
          },
          null,
          2,
        ),
        "Rules:",
        "- If nothing durable happened (e.g., trivial greetings or unfinished chatter), return `{ \"episodeSummary\": null, \"proposals\": [] }`.",
        "- Never store API keys, tokens, passwords, or secrets.",
        "- Prefer updating an existing page listed below over creating duplicates; set `contradictionDetected: true` if new info conflicts with existing knowledge.",
        "",
        "## Existing HOME.md",
        homeRaw.slice(0, 4000),
        "",
        "## Related Existing Wiki Pages",
        existingContext || "(none)",
        "",
        "## New Conversation Turns",
        transcript,
      ].join("\n");

      const extracted = await runBackgroundJsonPrompt({
        paseo: this.deps.paseo,
        cwd: project.rootPath,
        title: `[Project Memory] Extract (${project.displayName})`,
        model,
        prompt,
        schema: ExtractorOutputSchema,
      });

      await this.writeWatermark(project.projectId, agent.id, timeline.epoch, maxSeqEnd);

      await this.deps.historyIndexer?.indexAgent(agent, project.projectId).catch(() => null);
      const seqSpan =
        this.deps.historyStore && Number.isFinite(minSeqStart)
          ? this.deps.historyStore.getSeqSpanForPaseoRange(
              project.projectId,
              agent.id,
              minSeqStart,
              maxSeqEnd,
            )
          : null;

      const now = new Date().toISOString();
      const datePrefix = now.slice(0, 10);
      const source = {
        agentId: agent.id,
        workspaceId: agent.workspaceId ?? undefined,
        ...(seqSpan ? { fromSeq: seqSpan.fromSeq, toSeq: seqSpan.toSeq } : {}),
        actor: "extractor" as const,
        timestamp: now,
      };

      if (extracted.episodeSummary) {
        const epSlug = normalizeSlug(`${datePrefix}-${extracted.episodeSummary.slug}`);
        await this.deps.mutationEngine.submitProposal(
          project.projectId,
          {
            action: "create",
            targetPath: `episodes/${epSlug}`,
            section: "episodes",
            title: extracted.episodeSummary.title,
            kind: "episode",
            summary: extracted.episodeSummary.summary,
            body: extracted.episodeSummary.body,
            tags: extracted.episodeSummary.tags,
            refs: extracted.episodeSummary.refs,
            confidence: "high",
            rationale: "Auto-extracted episode summary after conversation turns",
            source,
          },
          { displayName: project.displayName, rootPath: project.rootPath },
        );
      }

      for (const prop of extracted.proposals) {
        try {
          let targetPath = prop.targetPath.trim();
          let section = prop.section;
          if (targetPath !== "HOME.md" && prop.action !== "update_home") {
            const parsed = validatePageKey(targetPath);
            targetPath = parsed.key;
            section = validateSectionName(parsed.section);
          }

          await this.deps.mutationEngine.submitProposal(
            project.projectId,
            {
              action: prop.action,
              targetPath,
              supersedeTarget: prop.supersedeTarget,
              title: prop.title,
              section,
              kind: prop.kind,
              summary: prop.summary,
              body: prop.body,
              tags: prop.tags,
              refs: prop.refs,
              confidence: prop.confidence,
              contradictionDetected: prop.contradictionDetected,
              rationale: prop.rationale,
              source,
            },
            { displayName: project.displayName, rootPath: project.rootPath },
          );
        } catch (err) {
          console.error("[project-memory] failed to submit extracted proposal", err);
        }
      }
    } finally {
      this.inFlight.delete(agent.id);
    }
  }
}
