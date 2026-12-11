import type { PaseoApi } from "@getpaseo/client";
import type { PluginHookAgent } from "@getpaseo/plugin/server";
import { z } from "zod";
import { INTERNAL_AGENT_LABEL, META_CAPTURE_PAUSED } from "../shared/constants.js";
import { ConfidenceLevelSchema, WikiKindSchema } from "../shared/schemas.js";
import { stripWikiMapBlock } from "../shared/wiki-links.js";
import {
  buildEpisodeSlug,
  looksLikeHomeDelta,
  renderSectionBlueprintsForPrompt,
} from "../shared/wiki-templates.js";
import type { HistoryIndexer } from "./history-indexer.js";
import type { HistoryStore } from "./history-store.js";
import { rebuildHomeProposal } from "./home-synthesizer.js";
import { resolveBackgroundModel, runBackgroundJsonPrompt } from "./llm-runner.js";
import type { MutationEngine } from "./mutation-engine.js";
import { validatePageKey, validateSectionName } from "./paths.js";
import type { ProjectResolver } from "./project-resolver.js";
import type { SearchIndex } from "./search-index.js";
import {
  readFileIfExists,
  type StoredWikiPage,
  type WikiStore,
  writeFileAtomic,
} from "./wiki-store.js";

const WatermarkMapSchema = z.record(
  z.string(),
  z.object({
    epoch: z.string(),
    lastSeqEnd: z.number().int().nonnegative(),
    episodeKey: z.string().optional(),
  }),
);

const ExtractorPlanSchema = z.object({
  skip: z.boolean(),
  skipReason: z.string().optional(),
  pagesToInspect: z.array(z.string()).default([]),
  needsEpisodeUpdate: z.boolean().default(true),
  homeNeedsRefresh: z.boolean().default(false),
  homeRefreshReason: z.string().optional(),
  plannedOperations: z.array(z.string()).default([]),
});

const ExtractorProposalSchema = z.object({
  action: z.enum(["create", "update", "supersede", "retire"]),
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
  ): Promise<Record<string, { epoch: string; lastSeqEnd: number; episodeKey?: string }>> {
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
    episodeKey?: string,
  ): Promise<void> {
    await this.deps.wikiStore.withProjectLock(projectId, async () => {
      const current = await this.readWatermarks(projectId);
      const preservedEpisodeKey = episodeKey ?? current[agentId]?.episodeKey;
      current[agentId] = {
        epoch,
        lastSeqEnd,
        ...(preservedEpisodeKey ? { episodeKey: preservedEpisodeKey } : {}),
      };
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
        limit: 80,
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
          if (text) transcriptLines.push(`USER: ${text.slice(0, 4000)}`);
        } else if (item.type === "assistant_message") {
          const text = item.text.trim();
          if (text) transcriptLines.push(`ASSISTANT: ${text.slice(0, 5000)}`);
        } else if (item.type === "tool_call") {
          if (item.name.startsWith("wiki_")) {
            transcriptLines.push(`[Wiki tool already called: ${item.name}]`);
          } else if (item.detail?.type === "edit") {
            transcriptLines.push(`[Edited file: ${item.detail.filePath}]`);
          } else if (item.detail?.type === "write") {
            transcriptLines.push(`[Wrote file: ${item.detail.filePath}]`);
          } else if (item.detail?.type === "shell" && item.detail.command) {
            transcriptLines.push(`[Shell command: ${item.detail.command.slice(0, 160)}]`);
          }
        }
      }

      const transcript = transcriptLines.join("\n\n").slice(-36000);
      if (!transcriptLines.some((l) => l.startsWith("USER:") || l.startsWith("ASSISTANT:"))) {
        await this.writeWatermark(project.projectId, agent.id, timeline.epoch, maxSeqEnd);
        return;
      }

      const model = await resolveBackgroundModel(
        this.deps.paseo,
        config.extractionModel ?? globalSettings.defaultModel,
      );
      if (!model) return;

      const [homeRaw, allActivePages, allPagesWithHistory] = await Promise.all([
        this.deps.wikiStore.readHome(project.projectId),
        this.deps.wikiStore.listPages(project.projectId),
        this.deps.wikiStore.listPages(project.projectId, { includeArchived: true }),
      ]);

      const curatedActive = allActivePages.filter(
        (p) => p.section !== "episodes" && p.section !== "personal",
      );
      const curatedByKey = new Map<string, StoredWikiPage>(
        curatedActive.map((p) => [p.key, p]),
      );
      const historicalDecisions = allPagesWithHistory
        .filter(
          (p) =>
            p.frontmatter.status !== "active" &&
            (p.section === "decisions" || p.section === "questions"),
        )
        .slice(0, 25);

      const fullCatalog = curatedActive
        .map(
          (p) =>
            `- [[${p.key}]] [${p.frontmatter.kind}${p.frontmatter.pinned ? ", PINNED" : ""}]: ${p.frontmatter.summary || p.frontmatter.title}`,
        )
        .join("\n")
        .slice(0, 20000);

      const historicalContext = historicalDecisions
        .map(
          (p) =>
            `- [[${p.key}]] (${p.frontmatter.status}${p.frontmatter.superseded_by ? ` -> [[${p.frontmatter.superseded_by}]]` : ""}): ${p.frontmatter.summary || p.frontmatter.title}`,
        )
        .join("\n")
        .slice(0, 3000);

      const existingEpisodePage = prevWm?.episodeKey
        ? await this.deps.wikiStore.readPage(project.projectId, prevWm.episodeKey).catch(() => null)
        : null;
      const activeEpisodePage =
        existingEpisodePage && existingEpisodePage.frontmatter.status === "active"
          ? existingEpisodePage
          : null;

      // Stage 1: Triage & select pages to inspect in full
      const planPrompt = [
        `You are Stage 1 (Triage) of the Memory Extractor for project "${project.displayName}".`,
        "Inspect the conversation turns alongside the FULL catalog of existing wiki pages and HOME.md.",
        "Decide whether durable new/changed project knowledge appeared (not already captured cleanly via in-chat wiki_* tools), which existing pages must be read IN FULL before modifying/updating/superseding/retiring, whether the session episode should be updated, and whether HOME.md needs a holistic rebuild.",
        "",
        "Return ONLY valid JSON matching:",
        JSON.stringify(
          {
            skip: false,
            skipReason: "optional brief reason when skip=true",
            pagesToInspect: ["section/slug"],
            needsEpisodeUpdate: true,
            homeNeedsRefresh: false,
            homeRefreshReason: "optional reason if core architecture/decisions/workflows shifted",
            plannedOperations: [
              "Concise action note (e.g. update concepts/auth with new token rule; retire questions/old-q)",
            ],
          },
          null,
          2,
        ),
        "",
        "Rules:",
        "- Set `skip: true` ONLY when nothing durable or session-worthy happened (e.g. pure greetings or every fact was already written via wiki_* tools).",
        "- Select up to 12 keys in `pagesToInspect` whenever a conversation touches, updates, contradicts, or resolves an existing topic (avoid duplicate creation!).",
        "- Set `homeNeedsRefresh: true` if top-level overview, architecture, key decisions, core workflows, or open questions changed.",
        "",
        `Current session living episode: ${activeEpisodePage ? `[[${activeEpisodePage.key}]]` : "(none yet)"}`,
        "",
        "## Current HOME.md Prose",
        stripWikiMapBlock(homeRaw).slice(0, 6000) || "(empty)",
        "",
        `## Full Active Curated Wiki Catalog (${curatedActive.length})`,
        fullCatalog || "(none)",
        "",
        "## Historical (Superseded / Archived) Decisions & Questions",
        historicalContext || "(none)",
        "",
        "## New Conversation Turns",
        transcript,
      ].join("\n");

      const plan = await runBackgroundJsonPrompt({
        paseo: this.deps.paseo,
        cwd: project.rootPath,
        title: `[Project Memory] Triage (${project.displayName})`,
        model,
        prompt: planPrompt,
        schema: ExtractorPlanSchema,
      });

      if (plan.skip && !plan.needsEpisodeUpdate) {
        await this.writeWatermark(project.projectId, agent.id, timeline.epoch, maxSeqEnd);
        await this.deps.historyIndexer?.indexAgent(agent, project.projectId).catch(() => null);
        return;
      }

      // Stage 2: Load full bodies of planned pages + additional FTS5 hits
      const inspectKeys: string[] = [];
      const inspectSeen = new Set<string>();
      for (const rawKey of plan.pagesToInspect) {
        const cleaned = rawKey.trim().replace(/^\[+|\]+$/g, "");
        if (curatedByKey.has(cleaned) && !inspectSeen.has(cleaned)) {
          inspectSeen.add(cleaned);
          inspectKeys.push(cleaned);
        }
        if (inspectKeys.length >= 12) break;
      }

      const searchHints = this.deps.searchIndex.search(
        project.projectId,
        transcript.slice(0, 800),
        { limit: 6 },
      );
      let extraSearchCount = 0;
      for (const hit of searchHints) {
        if (extraSearchCount >= 4 || inspectKeys.length >= 16) break;
        if (curatedByKey.has(hit.key) && !inspectSeen.has(hit.key)) {
          inspectSeen.add(hit.key);
          inspectKeys.push(hit.key);
          extraSearchCount += 1;
        }
      }

      const inspectedBlocks: string[] = [];
      let inspectBudget = 32000;
      for (const key of inspectKeys) {
        const page = curatedByKey.get(key);
        if (!page) continue;
        const block = [
          `### [[${page.key}]] — ${page.frontmatter.title} (${page.frontmatter.kind})`,
          page.frontmatter.summary ? `Summary: ${page.frontmatter.summary}` : "",
          page.frontmatter.refs.length ? `Refs: ${page.frontmatter.refs.join(", ")}` : "",
          page.body,
        ]
          .filter(Boolean)
          .join("\n");
        if (block.length <= inspectBudget || inspectedBlocks.length === 0) {
          inspectedBlocks.push(block.slice(0, inspectBudget));
          inspectBudget -= Math.min(block.length, inspectBudget);
        }
      }

      const synthesisPrompt = [
        `You are Stage 2 (Deep Synthesis) of the Memory Extractor for project "${project.displayName}".`,
        "Produce structured, encyclopedia-grade curated wiki mutations and the session's living episode update based on the full existing pages and conversation turns.",
        "Return ONLY valid JSON matching:",
        JSON.stringify(
          {
            episodeSummary: {
              slug: "short-kebab-slug-without-date",
              title: "Session episode title",
              summary: "Concise 1-line summary",
              body: "## Session Goal\n...\n\n## Outcomes\n- ...\n\n## Knowledge Captured\n- [[section/slug]]",
              tags: ["tag"],
              refs: ["relative/file/path"],
            },
            proposals: [
              {
                action: "create | update | supersede | retire",
                targetPath: "section/slug",
                supersedeTarget: "optional old section/slug when action is supersede",
                title: "Page title",
                section: "concepts | decisions | entities | workflows | questions",
                kind: "fact | decision | constraint | preference | entity | workflow | open_question",
                summary: "1-line summary in present tense",
                body: "## Required Blueprint Heading\n...",
                tags: ["tag"],
                refs: ["relative/file/path"],
                confidence: "high | medium | low",
                contradictionDetected: false,
                rationale: "Why this memory is durable and structured this way",
              },
            ],
          },
          null,
          2,
        ),
        "",
        renderSectionBlueprintsForPrompt(),
        "",
        "CRITICAL SYNTHESIS RULES:",
        "- NEVER propose `update_home` or `HOME.md` here (HOME.md is synthesized separately in Stage 3).",
        "- NEVER propose `episodes/` pages inside `proposals` — put session logging exclusively in `episodeSummary`.",
        "- Write curated pages in PRESENT TENSE CURRENT STATE framing (never changelog phrases like 'no longer uses X', 'recently added', or 'shipped in commit').",
        "- Start bodies with `## <Heading>` directly — NEVER repeat the page title as `# Title`, and NEVER output raw HTML like `<span>`.",
        "- For `episodeSummary.slug`, NEVER include a YYYY-MM-DD prefix — emit a clean topical slug (the plugin prefixes the date once).",
        "- When updating an existing page shown below, preserve unaffected sections and integrate new facts cleanly rather than creating duplicate pages.",
        "- If new facts answer an active `questions/` page, propose `retire` (or `supersede`) on that question.",
        "- Never store secrets, tokens, passwords, or API keys.",
        "",
        "## Triage Plan",
        plan.plannedOperations.length > 0
          ? plan.plannedOperations.map((o) => `- ${o}`).join("\n")
          : "(no specific plan notes)",
        "",
        "## Valid Active Curated Wiki Keys (use only real keys for [[wikilinks]])",
        fullCatalog || "(none)",
        "",
        `## Full Content of Inspected Existing Pages (${inspectedBlocks.length})`,
        inspectedBlocks.join("\n\n---\n\n") || "(none loaded)",
        "",
        activeEpisodePage
          ? [
              `## Existing Living Episode for This Session ([[${activeEpisodePage.key}]] — UPDATE IT WITH CUMULATIVE OUTCOMES)`,
              `Title: ${activeEpisodePage.frontmatter.title}`,
              activeEpisodePage.body.slice(0, 6000),
            ].join("\n")
          : "## Existing Living Episode for This Session\n(none yet — set `episodeSummary` to create one if substantive work occurred, else null)",
        "",
        "## New Conversation Turns",
        transcript,
      ].join("\n");

      const extracted = await runBackgroundJsonPrompt({
        paseo: this.deps.paseo,
        cwd: project.rootPath,
        title: `[Project Memory] Extract (${project.displayName})`,
        model,
        prompt: synthesisPrompt,
        schema: ExtractorOutputSchema,
      });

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

      let savedEpisodeKey = activeEpisodePage?.key;
      if (extracted.episodeSummary) {
        if (activeEpisodePage) {
          await this.deps.mutationEngine.submitProposal(
            project.projectId,
            {
              action: "update",
              targetPath: activeEpisodePage.key,
              section: "episodes",
              title: extracted.episodeSummary.title,
              kind: "episode",
              summary: extracted.episodeSummary.summary,
              body: extracted.episodeSummary.body,
              tags: extracted.episodeSummary.tags,
              refs: extracted.episodeSummary.refs,
              confidence: "high",
              rationale: "Updated living session episode with latest conversation turns",
              source,
            },
            { displayName: project.displayName, rootPath: project.rootPath },
          );
          savedEpisodeKey = activeEpisodePage.key;
        } else {
          const epSlug = buildEpisodeSlug(datePrefix, extracted.episodeSummary.slug);
          const epTarget = `episodes/${epSlug}`;
          await this.deps.mutationEngine.submitProposal(
            project.projectId,
            {
              action: "create",
              targetPath: epTarget,
              section: "episodes",
              title: extracted.episodeSummary.title,
              kind: "episode",
              summary: extracted.episodeSummary.summary,
              body: extracted.episodeSummary.body,
              tags: extracted.episodeSummary.tags,
              refs: extracted.episodeSummary.refs,
              confidence: "high",
              rationale: "Auto-extracted living session episode",
              source,
            },
            { displayName: project.displayName, rootPath: project.rootPath },
          );
          savedEpisodeKey = epTarget;
        }
      }

      await this.writeWatermark(
        project.projectId,
        agent.id,
        timeline.epoch,
        maxSeqEnd,
        savedEpisodeKey,
      );

      let curatedSubmitted = 0;
      for (const prop of extracted.proposals) {
        try {
          const rawTarget = prop.targetPath.trim();
          if (rawTarget === "HOME.md") continue;
          const parsed = validatePageKey(rawTarget);
          if (parsed.section === "episodes") continue;

          const section = validateSectionName(parsed.section);
          await this.deps.mutationEngine.submitProposal(
            project.projectId,
            {
              action: prop.action,
              targetPath: parsed.key,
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
          curatedSubmitted += 1;
        } catch (err) {
          console.error("[project-memory] failed to submit extracted proposal", err);
        }
      }

      // Stage 3: Conditional holistic HOME.md rebuild
      const refreshedPages = await this.deps.wikiStore.listPages(project.projectId);
      const refreshedCurated = refreshedPages.filter(
        (p) => p.section !== "episodes" && p.section !== "personal",
      );
      const currentHome = await this.deps.wikiStore.readHome(project.projectId);
      const homeNeedsRepair =
        looksLikeHomeDelta(currentHome) ||
        currentHome.includes("_Summarize what this project is");

      if (
        refreshedCurated.length > 0 &&
        (plan.homeNeedsRefresh || homeNeedsRepair || curatedSubmitted >= 2)
      ) {
        await rebuildHomeProposal({
          paseo: this.deps.paseo,
          wikiStore: this.deps.wikiStore,
          mutationEngine: this.deps.mutationEngine,
          projectId: project.projectId,
          projectName: project.displayName,
          rootPath: project.rootPath,
          model,
          actor: "extractor",
          triggerReason:
            plan.homeRefreshReason ||
            (homeNeedsRepair
              ? "Repair malformed/placeholder HOME.md prose"
              : "Keep HOME.md synchronized with updated curated wiki"),
        }).catch((err) => {
          console.error("[project-memory] Stage 3 HOME.md rebuild failed", err);
        });
      }
    } finally {
      this.inFlight.delete(agent.id);
    }
  }
}
