import type { PaseoAgentTimelineHandle, PaseoApi } from "@getpaseo/client";
import type { ToolCallDetail } from "@getpaseo/protocol/agent-types";
import { INTERNAL_AGENT_LABEL, META_CAPTURE_PAUSED } from "../shared/constants.js";
import type { HistoryStore, RawTimelineEntryInput } from "./history-store.js";
import type { ProjectResolver } from "./project-resolver.js";
import type { WikiStore } from "./wiki-store.js";

export type TimelineEntryItem =
  Awaited<ReturnType<PaseoAgentTimelineHandle["refetch"]>>["entries"][number];

export interface HistoryAgentInput {
  id: string;
  workspaceId?: string | null;
  provider: string;
  cwd: string;
  title: string | null;
  background?: boolean;
  internal?: boolean;
  labels?: Readonly<Record<string, string>>;
  metadata?: Readonly<Record<string, unknown>>;
}

export interface HistoryIndexerDeps {
  paseo: PaseoApi;
  historyStore: HistoryStore;
  projectResolver: ProjectResolver;
  wikiStore?: WikiStore;
}

export interface IndexAgentResult {
  projectId: string;
  inserted: number;
  fromSeq?: number;
  toSeq?: number;
  totalEntries: number;
}

const MAX_TOOL_TEXT_CHARS = 8000;

function trimClip(text: string | undefined, maxChars = 4000): string {
  if (!text) return "";
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}…`;
}

function renderToolDetail(detail: ToolCallDetail): string {
  switch (detail.type) {
    case "shell": {
      const parts = [`$ ${detail.command}`];
      if (detail.cwd) parts.push(`cwd: ${detail.cwd}`);
      if (detail.exitCode !== undefined && detail.exitCode !== null) {
        parts.push(`exit: ${detail.exitCode}`);
      }
      const out = trimClip(detail.output, 3500);
      if (out) parts.push(out);
      return parts.join("\n");
    }
    case "read": {
      const range =
        detail.offset !== undefined || detail.limit !== undefined
          ? ` (offset=${detail.offset ?? 0}, limit=${detail.limit ?? ""})`
          : "";
      const content = trimClip(detail.content, 2500);
      return content
        ? `read ${detail.filePath}${range}\n${content}`
        : `read ${detail.filePath}${range}`;
    }
    case "edit": {
      const diff = trimClip(detail.unifiedDiff, 3500);
      if (diff) return `edit ${detail.filePath}\n${diff}`;
      const before = trimClip(detail.oldString, 1000);
      const after = trimClip(detail.newString, 1000);
      return [`edit ${detail.filePath}`, before ? `- ${before}` : "", after ? `+ ${after}` : ""]
        .filter(Boolean)
        .join("\n");
    }
    case "write": {
      const content = trimClip(detail.content, 2500);
      return content ? `write ${detail.filePath}\n${content}` : `write ${detail.filePath}`;
    }
    case "search": {
      const parts = [`${detail.toolName ?? "search"}: "${detail.query}"`];
      if (detail.filePaths && detail.filePaths.length > 0) {
        parts.push(`files: ${detail.filePaths.slice(0, 20).join(", ")}`);
      }
      if (detail.webResults && detail.webResults.length > 0) {
        parts.push(
          detail.webResults
            .slice(0, 10)
            .map((r) => `- ${r.title} (${r.url})`)
            .join("\n"),
        );
      }
      const content = trimClip(detail.content, 2500);
      if (content) parts.push(content);
      return parts.join("\n");
    }
    case "fetch": {
      const parts = [`fetch ${detail.url}${detail.code !== undefined ? ` [${detail.code}]` : ""}`];
      const res = trimClip(detail.result, 3000);
      if (res) parts.push(res);
      return parts.join("\n");
    }
    case "worktree_setup":
      return `worktree_setup ${detail.worktreePath} (${detail.branchName})\n${trimClip(detail.log, 2000)}`;
    case "sub_agent":
      return `sub_agent ${detail.subAgentType ?? ""} ${detail.description ?? ""}\n${trimClip(detail.log, 2500)}`.trim();
    case "plain_text":
      return [detail.label, trimClip(detail.text, 3000)].filter(Boolean).join(": ");
    case "plan":
      return `plan:\n${trimClip(detail.text, 3000)}`;
    case "unknown": {
      const inputStr = detail.input !== undefined ? trimClip(JSON.stringify(detail.input), 1500) : "";
      const outStr = detail.output !== undefined ? trimClip(JSON.stringify(detail.output), 2000) : "";
      return [inputStr ? `input: ${inputStr}` : "", outStr ? `output: ${outStr}` : ""]
        .filter(Boolean)
        .join("\n");
    }
  }
}

export function convertTimelineEntry(entry: TimelineEntryItem): RawTimelineEntryInput | null {
  const item = entry.item;

  switch (item.type) {
    case "user_message": {
      const text = item.text.trim();
      if (!text) return null;
      return {
        paseoSeqStart: entry.seqStart,
        paseoSeqEnd: entry.seqEnd,
        turnId: entry.turnId,
        timestamp: entry.timestamp,
        role: "user",
        blockType: "user_text",
        text,
      };
    }
    case "assistant_message": {
      const text = item.text.trim();
      if (!text) return null;
      return {
        paseoSeqStart: entry.seqStart,
        paseoSeqEnd: entry.seqEnd,
        turnId: entry.turnId,
        timestamp: entry.timestamp,
        role: "assistant",
        blockType: "assistant_text",
        text,
      };
    }
    case "reasoning": {
      const text = item.text.trim();
      if (!text) return null;
      return {
        paseoSeqStart: entry.seqStart,
        paseoSeqEnd: entry.seqEnd,
        turnId: entry.turnId,
        timestamp: entry.timestamp,
        role: "assistant",
        blockType: "reasoning",
        text,
      };
    }
    case "tool_call": {
      if (item.status === "running") return null;
      const body = renderToolDetail(item.detail);
      const errStr =
        item.status === "failed" && item.error !== undefined && item.error !== null
          ? `\nerror: ${trimClip(typeof item.error === "string" ? item.error : JSON.stringify(item.error), 1000)}`
          : "";
      const full = `[tool ${item.name} (${item.status})]\n${body}${errStr}`
        .trim()
        .slice(0, MAX_TOOL_TEXT_CHARS);
      if (!full) return null;
      return {
        paseoSeqStart: entry.seqStart,
        paseoSeqEnd: entry.seqEnd,
        turnId: entry.turnId,
        timestamp: entry.timestamp,
        role: "tool",
        blockType: "tool",
        toolName: item.name,
        text: full,
      };
    }
    case "error": {
      const msg = item.message.trim();
      if (!msg) return null;
      return {
        paseoSeqStart: entry.seqStart,
        paseoSeqEnd: entry.seqEnd,
        turnId: entry.turnId,
        timestamp: entry.timestamp,
        role: "system",
        blockType: "system",
        text: `[error] ${msg}`,
      };
    }
    default:
      return null;
  }
}

function isAgentExcluded(agent: {
  background?: boolean;
  internal?: boolean;
  labels?: Readonly<Record<string, string>>;
  metadata?: Readonly<Record<string, unknown>>;
}): boolean {
  if (agent.background) return true;
  if (agent.internal) return true;
  if (agent.labels?.[INTERNAL_AGENT_LABEL] === "true") return true;
  if (agent.metadata?.[META_CAPTURE_PAUSED] === true) return true;
  return false;
}

export class HistoryIndexer {
  private readonly inFlightAgents = new Map<string, Promise<IndexAgentResult | null>>();
  private readonly backfilledProjects = new Set<string>();
  private readonly backfillPromises = new Map<
    string,
    Promise<{ indexedSessions: number; indexedEntries: number }>
  >();

  constructor(private readonly deps: HistoryIndexerDeps) {}

  async indexAgent(
    agent: HistoryAgentInput,
    knownProjectId?: string,
  ): Promise<IndexAgentResult | null> {
    const existingFlight = this.inFlightAgents.get(agent.id);
    const run = async (): Promise<IndexAgentResult | null> => {
      if (isAgentExcluded(agent)) return null;

      const ref = this.deps.paseo.agents.ref(agent.id);
      const refreshed = await ref.refresh().catch(() => null);
      const snapAgent = refreshed?.agent;
      if (snapAgent && isAgentExcluded(snapAgent)) {
        return null;
      }

      const effectiveWorkspaceId = snapAgent?.workspaceId ?? agent.workspaceId ?? null;
      const effectiveCwd = snapAgent?.cwd ?? agent.cwd;
      const effectiveTitle = snapAgent?.title ?? agent.title ?? "";
      const effectiveProvider = snapAgent?.provider ?? agent.provider;

      let projectId = knownProjectId;
      if (!projectId) {
        const resolved = await this.deps.projectResolver.resolveForAgent({
          workspaceId: effectiveWorkspaceId,
          cwd: effectiveCwd,
        });
        if (!resolved) return null;
        projectId = resolved.projectId;
      }

      const existing = this.deps.historyStore.getSession(projectId, agent.id);
      let usedIncremental = false;

      if (existing) {
        const incEntries = new Map<number, TimelineEntryItem>();
        let cursor = { epoch: existing.epoch, seq: existing.lastSeqEnd };
        let currentEpoch = existing.epoch;
        let fallbackToFull = false;

        for (let pageIdx = 0; pageIdx < 50; pageIdx += 1) {
          const page = await ref.timeline.refetch({
            direction: "after",
            cursor,
            limit: 100,
          });
          if (page.staleCursor || page.reset || page.epoch !== existing.epoch) {
            fallbackToFull = true;
            break;
          }
          currentEpoch = page.epoch;
          for (const entry of page.entries) {
            incEntries.set(entry.seqStart, entry);
          }
          if (!page.hasNewer || !page.endCursor || page.entries.length === 0) {
            break;
          }
          if (page.endCursor.seq <= cursor.seq) {
            break;
          }
          cursor = page.endCursor;
        }

        if (!fallbackToFull) {
          usedIncremental = true;
          const sorted = [...incEntries.values()].sort((a, b) => a.seqStart - b.seqStart);
          const converted = sorted
            .map(convertTimelineEntry)
            .filter((item): item is RawTimelineEntryInput => item !== null);
          const res = this.deps.historyStore.appendEntries(
            projectId,
            {
              agentId: agent.id,
              workspaceId: effectiveWorkspaceId,
              provider: effectiveProvider,
              title: effectiveTitle,
              cwd: effectiveCwd,
              epoch: currentEpoch,
            },
            converted,
          );
          const session = this.deps.historyStore.getSession(projectId, agent.id);
          return {
            projectId,
            ...res,
            totalEntries: session?.turnCount ?? existing.turnCount,
          };
        }
      }

      if (!usedIncremental) {
        const fullEntries = new Map<number, TimelineEntryItem>();
        let cursor: { epoch: string; seq: number } | undefined;
        let epoch = existing?.epoch ?? "";

        for (let pageIdx = 0; pageIdx < 20; pageIdx += 1) {
          const page = await ref.timeline.refetch(
            cursor
              ? { direction: "before", cursor, limit: 200 }
              : { direction: "tail", limit: 200 },
          );
          epoch = page.epoch || epoch;
          for (const entry of page.entries) {
            fullEntries.set(entry.seqStart, entry);
          }
          if (!page.hasOlder || !page.startCursor || page.entries.length === 0) {
            break;
          }
          if (cursor && page.startCursor.seq >= cursor.seq) {
            break;
          }
          cursor = page.startCursor;
        }

        const sorted = [...fullEntries.values()].sort((a, b) => a.seqStart - b.seqStart);
        const converted = sorted
          .map(convertTimelineEntry)
          .filter((item): item is RawTimelineEntryInput => item !== null);

        const res = this.deps.historyStore.replaceSession(
          projectId,
          {
            agentId: agent.id,
            workspaceId: effectiveWorkspaceId,
            provider: effectiveProvider,
            title: effectiveTitle,
            cwd: effectiveCwd,
            epoch,
          },
          converted,
        );
        return {
          projectId,
          ...res,
          totalEntries: res.inserted,
        };
      }

      return null;
    };

    const next = existingFlight
      ? existingFlight.catch(() => null).then(run)
      : run();
    this.inFlightAgents.set(agent.id, next);
    try {
      return await next;
    } finally {
      if (this.inFlightAgents.get(agent.id) === next) {
        this.inFlightAgents.delete(agent.id);
      }
    }
  }

  async backfillProject(
    projectId: string,
  ): Promise<{ indexedSessions: number; indexedEntries: number }> {
    let cursor: string | undefined;
    let indexedSessions = 0;
    let indexedEntries = 0;

    for (let pageIdx = 0; pageIdx < 20; pageIdx += 1) {
      const listRes = await this.deps.paseo.agents.list({
        filter: { includeArchived: true },
        page: { limit: 100, ...(cursor ? { cursor } : {}) },
      });

      for (const entry of listRes.entries) {
        const agent = entry.agent;
        if (isAgentExcluded(agent)) continue;
        const resolved = await this.deps.projectResolver.resolveForAgent({
          workspaceId: agent.workspaceId ?? null,
          cwd: agent.cwd,
        });
        if (!resolved || resolved.projectId !== projectId) continue;

        try {
          const res = await this.indexAgent(agent, projectId);
          if (res && res.totalEntries > 0) {
            indexedSessions += 1;
            indexedEntries += res.totalEntries;
          }
        } catch (err) {
          console.error(`[project-memory] failed to backfill agent ${agent.id}`, err);
        }
      }

      if (!listRes.pageInfo.hasMore || !listRes.pageInfo.nextCursor) {
        break;
      }
      cursor = listRes.pageInfo.nextCursor;
    }

    this.backfilledProjects.add(projectId);
    return { indexedSessions, indexedEntries };
  }

  async ensureProjectBackfilledOnce(projectId: string): Promise<void> {
    if (this.backfilledProjects.has(projectId)) return;
    if (this.deps.historyStore.getSessionCount(projectId) > 0) {
      this.backfilledProjects.add(projectId);
      return;
    }

    let pending = this.backfillPromises.get(projectId);
    if (!pending) {
      pending = this.backfillProject(projectId).finally(() => {
        if (this.backfillPromises.get(projectId) === pending) {
          this.backfillPromises.delete(projectId);
        }
      });
      this.backfillPromises.set(projectId, pending);
    }
    await pending;
  }
}
