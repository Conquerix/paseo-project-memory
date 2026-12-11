import type { PaseoApi } from "@getpaseo/client";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { MAX_CURATOR_RUN_REPORTS } from "../shared/constants.js";
import {
  ConfidenceLevelSchema,
  type CuratorRunReport,
  CuratorRunReportSchema,
  type InboxItem,
  WikiKindSchema,
} from "../shared/schemas.js";
import { stripWikiMapBlock } from "../shared/wiki-links.js";
import { renderSectionBlueprintsForPrompt } from "../shared/wiki-templates.js";
import type { MemoryEventBus } from "./event-bus.js";
import { checkPagesDrift } from "./git-drift.js";
import { rebuildHomeProposal } from "./home-synthesizer.js";
import { resolveBackgroundModel, runBackgroundJsonPrompt } from "./llm-runner.js";
import type { MutationEngine } from "./mutation-engine.js";
import { validatePageKey, validateSectionName } from "./paths.js";
import type { ProjectResolver } from "./project-resolver.js";
import { auditProjectWiki, formatAuditReportForPrompt } from "./wiki-audit.js";
import {
  readFileIfExists,
  type StoredWikiPage,
  type WikiStore,
  writeFileAtomic,
} from "./wiki-store.js";

const CuratorReportsSchema = z.array(CuratorRunReportSchema);

const CuratorPlanSchema = z.object({
  pagesToInspect: z.array(z.string()).default([]),
  needsHomeRebuild: z.boolean().default(false),
  focusSummary: z.string().default(""),
});

const CuratorProposalSchema = z.object({
  action: z.enum(["create", "update", "supersede", "retire", "merge"]),
  targetPath: z.string().min(1),
  supersedeTarget: z.string().optional(),
  mergeSources: z.array(z.string()).optional(),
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

const CuratorOutputSchema = z.object({
  summary: z.string().min(1),
  proposals: z.array(CuratorProposalSchema).default([]),
});

export interface CuratorDeps {
  paseo: PaseoApi;
  wikiStore: WikiStore;
  mutationEngine: MutationEngine;
  projectResolver: ProjectResolver;
  events: MemoryEventBus;
  getGlobalSettings: () => {
    defaultModel: string | null;
    stalenessDays: number;
  };
}

export class MemoryCurator {
  private readonly runningProjects = new Set<string>();

  constructor(private readonly deps: CuratorDeps) {}

  async listReports(projectId: string): Promise<CuratorRunReport[]> {
    const raw = await readFileIfExists(this.deps.wikiStore.paths.curatorRunsFile(projectId));
    if (!raw) return [];
    try {
      return CuratorReportsSchema.parse(JSON.parse(raw));
    } catch {
      return [];
    }
  }

  private async saveReport(projectId: string, report: CuratorRunReport): Promise<void> {
    const existing = await this.listReports(projectId);
    const next = [report, ...existing].slice(0, MAX_CURATOR_RUN_REPORTS);
    await writeFileAtomic(
      this.deps.wikiStore.paths.curatorRunsFile(projectId),
      JSON.stringify(next, null, 2) + "\n",
    );
  }

  async rebuildHome(projectId: string): Promise<InboxItem> {
    const resolved = await this.deps.projectResolver.resolveProjectById(projectId);
    const config = await this.deps.wikiStore.ensureProjectInitialized(projectId, {
      displayName: resolved?.displayName,
      rootPath: resolved?.rootPath,
    });
    const rootPath = resolved?.rootPath ?? config.rootPath ?? "";
    const projectName = resolved?.displayName ?? config.displayName ?? projectId;

    const globalSettings = this.deps.getGlobalSettings();
    const model = await resolveBackgroundModel(
      this.deps.paseo,
      config.curatorModel ?? globalSettings.defaultModel,
    );
    if (!model) {
      throw new Error("No available Paseo provider/model configured for rebuilding HOME.md.");
    }

    return rebuildHomeProposal({
      paseo: this.deps.paseo,
      wikiStore: this.deps.wikiStore,
      mutationEngine: this.deps.mutationEngine,
      projectId,
      projectName,
      rootPath,
      model,
      actor: "user",
      triggerReason: "Manual Rebuild HOME.md from Wiki UI",
    });
  }

  async runCurator(
    projectId: string,
    trigger: "manual" | "scheduled",
    mode: "audit" | "restructure" = "audit",
  ): Promise<CuratorRunReport> {
    if (this.runningProjects.has(projectId)) {
      throw new Error(`Curator is already running for project ${projectId}.`);
    }
    this.runningProjects.add(projectId);
    const startedAt = new Date().toISOString();

    try {
      const resolved = await this.deps.projectResolver.resolveProjectById(projectId);
      const config = await this.deps.wikiStore.ensureProjectInitialized(projectId, {
        displayName: resolved?.displayName,
        rootPath: resolved?.rootPath,
      });

      const rootPath = resolved?.rootPath ?? config.rootPath ?? "";
      const projectName = resolved?.displayName ?? config.displayName ?? projectId;
      const [pages, allPagesWithArchived, homeRaw] = await Promise.all([
        this.deps.wikiStore.listPages(projectId),
        this.deps.wikiStore.listPages(projectId, { includeArchived: true }),
        this.deps.wikiStore.readHome(projectId),
      ]);

      const driftMap = await checkPagesDrift(rootPath, pages);
      const driftedPages = [...driftMap.keys()];

      const globalSettings = this.deps.getGlobalSettings();
      const stalenessCutoffMs =
        Date.now() - Math.max(1, globalSettings.stalenessDays) * 86_400_000;
      const stalePages = pages
        .filter((p) => {
          if (p.section === "episodes" || p.section === "personal") return false;
          const ts = Date.parse(p.frontmatter.last_verified_at);
          return Number.isFinite(ts) && ts < stalenessCutoffMs;
        })
        .map((p) => p.key);

      if (pages.length === 0) {
        const finishedAt = new Date().toISOString();
        const report = CuratorRunReportSchema.parse({
          id: `cur_${randomUUID()}`,
          projectId,
          trigger,
          mode,
          startedAt,
          finishedAt,
          status: "ok",
          summary: "Wiki has no active pages yet; nothing to curate.",
          driftedPages: [],
          stalePages: [],
          brokenLinkCount: 0,
          duplicateClusterCount: 0,
          weakStructureCount: 0,
          homeRebuilt: false,
          autoAppliedCount: 0,
          pendingApprovalCount: 0,
        });
        await this.saveReport(projectId, report);
        await this.deps.wikiStore.updateProjectConfig(projectId, {
          curator: {
            lastRunAt: finishedAt,
            lastStatus: "ok",
            lastSummary: report.summary,
          },
        });
        this.deps.events.emit({ type: "curator_changed", projectId });
        return report;
      }

      const model = await resolveBackgroundModel(
        this.deps.paseo,
        config.curatorModel ?? globalSettings.defaultModel,
      );
      if (!model) {
        throw new Error("No available Paseo provider/model configured for running Curator.");
      }

      const audit = auditProjectWiki({
        projectName,
        homeRaw,
        homeMaxLines: config.homeMaxLines,
        pages: allPagesWithArchived,
        driftedPages,
        stalePages,
      });

      const curatedActive = pages.filter(
        (p) => p.section !== "episodes" && p.section !== "personal",
      );
      const activeByKey = new Map<string, StoredWikiPage>(pages.map((p) => [p.key, p]));

      const recentEpisodesCutoff = Date.now() - 14 * 86_400_000;
      const recentEpisodes = pages
        .filter(
          (p) =>
            p.section === "episodes" &&
            Date.parse(p.frontmatter.valid_from) >= recentEpisodesCutoff,
        )
        .slice(0, 12);

      const manifestLines = curatedActive.map((p) => {
        const drift = driftMap.get(p.key);
        const stale = stalePages.includes(p.key);
        const flags = [
          p.frontmatter.pinned ? "PINNED" : "",
          drift
            ? `DRIFT(${drift.details.map((d) => `${d.ref}:${d.commitHash} ${d.subject}`).join("; ")})`
            : "",
          stale ? "STALE" : "",
        ]
          .filter(Boolean)
          .join(", ");
        return `- [[${p.key}]] [${p.frontmatter.kind}] verified=${p.frontmatter.last_verified_at}${flags ? ` [${flags}]` : ""}: ${p.frontmatter.summary || p.frontmatter.title}`;
      });

      const episodeText = recentEpisodes
        .map((ep) => `### [[${ep.key}]] (${ep.frontmatter.valid_from})\n${ep.body.slice(0, 1400)}`)
        .join("\n\n");

      const inspectKeys: string[] = [];
      const seenKeys = new Set<string>();
      const pushKey = (key: string, maxCap: number) => {
        const cleaned = key.trim().replace(/^\[+|\]+$/g, "");
        if (inspectKeys.length < maxCap && activeByKey.has(cleaned) && !seenKeys.has(cleaned)) {
          seenKeys.add(cleaned);
          inspectKeys.push(cleaned);
        }
      };

      // Always seed deterministic audit targets first
      const seedAuditKeys = (cap: number) => {
        for (const cluster of audit.duplicateClusters) {
          for (const k of cluster.keys) pushKey(k, cap);
        }
        for (const weak of audit.weakStructurePages) pushKey(weak.key, cap);
        for (const q of audit.resolvedActiveQuestions) pushKey(q, cap);
        for (const bl of audit.brokenLinks) {
          if (bl.sourceKey !== "HOME.md") pushKey(bl.sourceKey, cap);
        }
        for (const dp of driftedPages) pushKey(dp, cap);
        for (const sp of stalePages) pushKey(sp, cap);
        for (const dd of audit.doubleDatedEpisodes) pushKey(dd, cap);
      };

      let needsHomeRebuild = mode === "restructure" || audit.homeIssues.length > 0;
      let focusSummary = "";

      if (mode === "audit") {
        seedAuditKeys(16);

        const triagePrompt = [
          `You are Stage 1 (Audit Triage) of the Wiki Memory Curator for project "${projectName}".`,
          "Review the deterministic structural audit, full page manifest, and recent episodes.",
          "Pick up to 16 pages whose FULL content must be inspected before proposing merges, fixes, restructurings, or promotions, and decide whether HOME.md needs a holistic rebuild.",
          "Return ONLY valid JSON matching:",
          JSON.stringify(
            {
              pagesToInspect: ["section/slug"],
              needsHomeRebuild: false,
              focusSummary: "Short summary of maintenance priorities",
            },
            null,
            2,
          ),
          "",
          "## Deterministic Structural Audit",
          formatAuditReportForPrompt(audit),
          "",
          "## Current HOME.md Prose",
          stripWikiMapBlock(homeRaw).slice(0, 5000) || "(empty)",
          "",
          `## Active Curated Wiki Manifest (${manifestLines.length})`,
          manifestLines.join("\n").slice(0, 20000) || "(none)",
          "",
          "## Recent Episodes",
          episodeText.slice(0, 6000) || "(none)",
        ].join("\n");

        const plan = await runBackgroundJsonPrompt({
          paseo: this.deps.paseo,
          cwd: rootPath,
          title: `[Project Memory] Curate Triage (${projectName})`,
          model,
          prompt: triagePrompt,
          schema: CuratorPlanSchema,
        });

        for (const k of plan.pagesToInspect) pushKey(k, 16);
        needsHomeRebuild = needsHomeRebuild || plan.needsHomeRebuild;
        focusSummary = plan.focusSummary;
      } else {
        seedAuditKeys(24);
        for (const page of curatedActive) {
          pushKey(page.key, 24);
        }
        needsHomeRebuild = true;
        focusSummary =
          "Full structural restructure: enforce section blueprints, merge duplicates, repair links/HTML/changelog phrasing, and rebuild HOME.md.";
      }

      const bodyLimit = mode === "restructure" ? 55_000 : 40_000;
      const inspectedBlocks: string[] = [];
      let remaining = bodyLimit;
      for (const key of inspectKeys) {
        const page = activeByKey.get(key);
        if (!page) continue;
        const block = [
          `### [[${page.key}]] — ${page.frontmatter.title} (${page.frontmatter.kind}${page.frontmatter.pinned ? ", PINNED" : ""})`,
          page.frontmatter.summary ? `Summary: ${page.frontmatter.summary}` : "",
          page.frontmatter.refs.length ? `Refs: ${page.frontmatter.refs.join(", ")}` : "",
          page.body,
        ]
          .filter(Boolean)
          .join("\n");
        if (block.length <= remaining || inspectedBlocks.length === 0) {
          inspectedBlocks.push(block.slice(0, remaining));
          remaining -= Math.min(block.length, remaining);
        }
      }

      const stage2Prompt = [
        `You are Stage 2 (${mode === "restructure" ? "Deep Structural Restructure & Audit" : "Wiki Maintenance Curator"}) for project "${projectName}".`,
        "Using the full page contents and deterministic audit findings below, produce clean, structured wiki mutations.",
        "Return ONLY valid JSON matching:",
        JSON.stringify(
          {
            summary: "Short human-readable audit summary",
            proposals: [
              {
                action: "create | update | supersede | retire | merge",
                targetPath: "section/slug",
                supersedeTarget: "optional old section/slug when action is supersede",
                mergeSources: ["optional/source-a", "optional/source-b"],
                title: "Page title",
                section: "concepts | decisions | entities | workflows | questions",
                kind: "fact | decision | constraint | preference | entity | workflow | open_question",
                summary: "1-line current-state summary",
                body: "## Required Blueprint Heading\n...",
                tags: ["tag"],
                refs: ["relative/file/path"],
                confidence: "high | medium | low",
                contradictionDetected: false,
                rationale: "Why the curator proposes this maintenance edit",
              },
            ],
          },
          null,
          2,
        ),
        "",
        renderSectionBlueprintsForPrompt(),
        "",
        "CURATOR MAINTENANCE RULES:",
        "- NEVER propose `update_home` or `HOME.md` here — HOME.md is rebuilt holistically in Stage 3.",
        "- NEVER touch `personal/` pages.",
        "- Merge duplicate/overlapping pages using `action: \"merge\"`, `targetPath` = surviving key, and `mergeSources` listing all merged pages (preserve every verified fact/contract/decision across all merged sources!).",
        "- Rewrite weak-structure pages to follow the canonical `##` blueprint headings for their section, starting directly with `## ...` (no `# Title` H1, no `<span>` HTML, no changelog phrasing).",
        "- Retire or supersede resolved active `questions/` pages once the answer is recorded in `decisions/` or `concepts/`.",
        "- Fix broken `[[wikilinks]]` using only keys from the Active Curated Wiki Manifest or newly created pages in this batch.",
        "- For DRIFT pages, NEVER fabricate unverified code behavior: only update if git commit subjects/inspected context clearly explain the change; otherwise append a concise drift review note or open a concrete question.",
        "- If wiki health is clean and nothing needs maintenance, return `proposals: []`.",
        "",
        focusSummary ? `## Focus\n${focusSummary}` : "",
        "",
        "## Deterministic Audit Findings",
        formatAuditReportForPrompt(audit),
        "",
        `## Active Curated Wiki Manifest (${manifestLines.length})`,
        manifestLines.join("\n").slice(0, 18000) || "(none)",
        "",
        `## Full Content of Inspected Pages (${inspectedBlocks.length})`,
        inspectedBlocks.join("\n\n---\n\n") || "(none)",
        "",
        "## Recent Episodes (last 14 days)",
        episodeText.slice(0, 8000) || "(none)",
      ]
        .filter(Boolean)
        .join("\n");

      const output = await runBackgroundJsonPrompt({
        paseo: this.deps.paseo,
        cwd: rootPath,
        title: `[Project Memory] Curate (${projectName})`,
        model,
        prompt: stage2Prompt,
        schema: CuratorOutputSchema,
      });

      const now = new Date().toISOString();
      const source = { actor: "curator" as const, timestamp: now };
      let autoAppliedCount = 0;
      let pendingApprovalCount = 0;
      let curatedChanged = false;

      for (const prop of output.proposals) {
        try {
          const rawTarget = prop.targetPath.trim();
          if (rawTarget === "HOME.md") continue;
          const parsed = validatePageKey(rawTarget);
          if (parsed.section === "personal") continue;

          const section = validateSectionName(parsed.section);
          const item = await this.deps.mutationEngine.submitProposal(
            projectId,
            {
              action: prop.action,
              targetPath: parsed.key,
              supersedeTarget: prop.supersedeTarget,
              mergeSources: prop.mergeSources,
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
            { displayName: projectName, rootPath },
          );
          if (item.status === "applied") autoAppliedCount += 1;
          else pendingApprovalCount += 1;
          if (section !== "episodes") curatedChanged = true;
        } catch (err) {
          console.error("[project-memory] failed to submit curator proposal", err);
        }
      }

      let homeRebuilt = false;
      if (curatedActive.length > 0 && (needsHomeRebuild || curatedChanged)) {
        try {
          const homeItem = await rebuildHomeProposal({
            paseo: this.deps.paseo,
            wikiStore: this.deps.wikiStore,
            mutationEngine: this.deps.mutationEngine,
            projectId,
            projectName,
            rootPath,
            model,
            actor: "curator",
            triggerReason:
              mode === "restructure"
                ? "Full structural wiki audit & HOME.md current-state rebuild"
                : audit.homeIssues[0] ?? "Keep HOME.md aligned with curated wiki",
          });
          if (homeItem.status === "applied") autoAppliedCount += 1;
          else pendingApprovalCount += 1;
          homeRebuilt = true;
        } catch (err) {
          console.error("[project-memory] Stage 3 curator HOME.md rebuild failed", err);
        }
      }

      const finishedAt = new Date().toISOString();
      const report = CuratorRunReportSchema.parse({
        id: `cur_${randomUUID()}`,
        projectId,
        trigger,
        mode,
        startedAt,
        finishedAt,
        status: "ok",
        summary: output.summary,
        driftedPages,
        stalePages,
        brokenLinkCount: audit.brokenLinks.length,
        duplicateClusterCount: audit.duplicateClusters.length,
        weakStructureCount: audit.weakStructurePages.length,
        homeRebuilt,
        autoAppliedCount,
        pendingApprovalCount,
      });

      await this.saveReport(projectId, report);
      await this.deps.wikiStore.updateProjectConfig(projectId, {
        curator: {
          lastRunAt: finishedAt,
          lastStatus: "ok",
          lastSummary: output.summary,
        },
      });
      this.deps.events.emit({ type: "curator_changed", projectId });
      return report;
    } catch (error) {
      const finishedAt = new Date().toISOString();
      const message = error instanceof Error ? error.message : String(error);
      const report = CuratorRunReportSchema.parse({
        id: `cur_${randomUUID()}`,
        projectId,
        trigger,
        mode,
        startedAt,
        finishedAt,
        status: "error",
        summary: `Curator failed: ${message}`,
        driftedPages: [],
        stalePages: [],
        brokenLinkCount: 0,
        duplicateClusterCount: 0,
        weakStructureCount: 0,
        homeRebuilt: false,
        autoAppliedCount: 0,
        pendingApprovalCount: 0,
        error: message,
      });
      await this.saveReport(projectId, report).catch(() => {});
      await this.deps.wikiStore
        .updateProjectConfig(projectId, {
          curator: {
            lastRunAt: finishedAt,
            lastStatus: "error",
            lastSummary: message,
          },
        })
        .catch(() => {});
      this.deps.events.emit({ type: "curator_changed", projectId });
      return report;
    } finally {
      this.runningProjects.delete(projectId);
    }
  }
}
