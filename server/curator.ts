import type { PaseoApi } from "@getpaseo/client";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { MAX_CURATOR_RUN_REPORTS } from "../shared/constants.js";
import {
  ConfidenceLevelSchema,
  type CuratorRunReport,
  CuratorRunReportSchema,
  WikiKindSchema,
} from "../shared/schemas.js";
import type { MemoryEventBus } from "./event-bus.js";
import { checkPagesDrift } from "./git-drift.js";
import { resolveBackgroundModel, runBackgroundJsonPrompt } from "./llm-runner.js";
import type { MutationEngine } from "./mutation-engine.js";
import { validatePageKey, validateSectionName } from "./paths.js";
import type { ProjectResolver } from "./project-resolver.js";
import { readFileIfExists, type WikiStore, writeFileAtomic } from "./wiki-store.js";

const CuratorReportsSchema = z.array(CuratorRunReportSchema);

const CuratorProposalSchema = z.object({
  action: z.enum(["create", "update", "supersede", "retire", "update_home", "merge"]),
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

  async runCurator(
    projectId: string,
    trigger: "manual" | "scheduled",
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
      const pages = await this.deps.wikiStore.listPages(projectId);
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

      const homeRaw = await this.deps.wikiStore.readHome(projectId);

      if (pages.length === 0) {
        const finishedAt = new Date().toISOString();
        const report = CuratorRunReportSchema.parse({
          id: `cur_${randomUUID()}`,
          projectId,
          trigger,
          startedAt,
          finishedAt,
          status: "ok",
          summary: "Wiki has no active pages yet; nothing to curate.",
          driftedPages: [],
          stalePages: [],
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

      const recentEpisodesCutoff = Date.now() - 14 * 86_400_000;
      const recentEpisodes = pages
        .filter(
          (p) =>
            p.section === "episodes" &&
            Date.parse(p.frontmatter.valid_from) >= recentEpisodesCutoff,
        )
        .slice(0, 12);

      const manifestLines = pages
        .filter((p) => p.section !== "episodes")
        .map((p) => {
          const drift = driftMap.get(p.key);
          const stale = stalePages.includes(p.key);
          const flags = [
            p.frontmatter.pinned ? "PINNED" : "",
            drift ? `DRIFT(${drift.details.map((d) => `${d.ref}:${d.commitHash} ${d.subject}`).join("; ")})` : "",
            stale ? "STALE" : "",
          ]
            .filter(Boolean)
            .join(", ");
          return `- [[${p.key}]] [${p.frontmatter.kind}] verified=${p.frontmatter.last_verified_at}${flags ? ` [${flags}]` : ""}: ${p.frontmatter.summary || p.frontmatter.title}`;
        });

      const episodeText = recentEpisodes
        .map((ep) => `### [[${ep.key}]] (${ep.frontmatter.valid_from})\n${ep.body.slice(0, 800)}`)
        .join("\n\n");

      const homeLinesCount = homeRaw.split("\n").length;

      const prompt = [
        `You are the scheduled Wiki Memory Curator for project "${projectName}".`,
        "Audit the wiki for staleness, git code drift, duplicate/overlapping pages, missing [[wikilinks]], unpromoted episode patterns, and HOME.md budget compliance.",
        "Return ONLY valid JSON matching:",
        JSON.stringify(
          {
            summary: "Short human-readable audit summary",
            proposals: [
              {
                action: "create | update | supersede | retire | update_home | merge",
                targetPath: "section/slug or HOME.md",
                supersedeTarget: "optional old section/slug",
                mergeSources: ["optional/source-a", "optional/source-b"],
                title: "Page title",
                section: "concepts | decisions | entities | workflows | questions",
                kind: "fact | decision | constraint | preference | entity | workflow | open_question",
                summary: "1-line summary",
                body: "Updated markdown body",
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
        "Rules:",
        `- HOME.md is currently ${homeLinesCount} lines (budget: ${config.homeMaxLines}). Only propose update_home if HOME.md needs compaction or structural cleanup.`,
        "- Do NOT fabricate code behavior you did not verify: for DRIFT pages, propose either adding a drift review note or flagging the question unless git commit subjects clearly explain the change.",
        "- If wiki health is clean, return `proposals: []` with a brief summary.",
        "",
        "## HOME.md",
        homeRaw.slice(0, 5000),
        "",
        `## Active Wiki Pages (${manifestLines.length})`,
        manifestLines.join("\n").slice(0, 12000),
        "",
        "## Recent Episodes (last 14 days)",
        episodeText.slice(0, 6000) || "(none)",
      ].join("\n");

      const output = await runBackgroundJsonPrompt({
        paseo: this.deps.paseo,
        cwd: rootPath,
        title: `[Project Memory] Curate (${projectName})`,
        model,
        prompt,
        schema: CuratorOutputSchema,
      });

      const now = new Date().toISOString();
      const source = { actor: "curator" as const, timestamp: now };
      let autoAppliedCount = 0;
      let pendingApprovalCount = 0;

      for (const prop of output.proposals) {
        try {
          let targetPath = prop.targetPath.trim();
          let section = prop.section;
          if (targetPath !== "HOME.md" && prop.action !== "update_home") {
            const parsed = validatePageKey(targetPath);
            targetPath = parsed.key;
            section = validateSectionName(parsed.section);
          }

          const item = await this.deps.mutationEngine.submitProposal(
            projectId,
            {
              action: prop.action,
              targetPath,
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
        } catch (err) {
          console.error("[project-memory] failed to submit curator proposal", err);
        }
      }

      const finishedAt = new Date().toISOString();
      const report = CuratorRunReportSchema.parse({
        id: `cur_${randomUUID()}`,
        projectId,
        trigger,
        startedAt,
        finishedAt,
        status: "ok",
        summary: output.summary,
        driftedPages,
        stalePages,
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
        startedAt,
        finishedAt,
        status: "error",
        summary: `Curator failed: ${message}`,
        driftedPages: [],
        stalePages: [],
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
