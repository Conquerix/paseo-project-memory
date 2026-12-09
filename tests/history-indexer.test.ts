import type { PaseoApi } from "@getpaseo/client";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { INTERNAL_AGENT_LABEL, META_CAPTURE_PAUSED } from "../shared/constants.js";
import { convertTimelineEntry, HistoryIndexer, type TimelineEntryItem } from "../server/history-indexer.js";
import { HistoryStore } from "../server/history-store.js";
import { PluginPaths } from "../server/paths.js";
import { ProjectResolver } from "../server/project-resolver.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((fn) => fn()));
});

function makeTimelineEntry(
  seq: number,
  item: TimelineEntryItem["item"],
  timestamp = `2026-12-09T10:00:${String(seq).padStart(2, "0")}.000Z`,
): TimelineEntryItem {
  return {
    provider: "mistral-vibe",
    item,
    timestamp,
    seqStart: seq,
    seqEnd: seq,
    sourceSeqRanges: [{ startSeq: seq, endSeq: seq }],
    collapsed: [],
  };
}

describe("HistoryIndexer", () => {
  it("converts user, assistant, reasoning, completed tools, errors, and skips running/UI items", () => {
    expect(
      convertTimelineEntry(makeTimelineEntry(1, { type: "user_message", text: "Hello" })),
    ).toMatchObject({ role: "user", blockType: "user_text", text: "Hello" });

    expect(
      convertTimelineEntry(makeTimelineEntry(2, { type: "reasoning", text: "Thinking..." })),
    ).toMatchObject({ role: "assistant", blockType: "reasoning", text: "Thinking..." });

    expect(
      convertTimelineEntry(
        makeTimelineEntry(3, {
          type: "tool_call",
          callId: "c1",
          name: "bash",
          status: "running",
          error: null,
          detail: { type: "shell", command: "ls" },
        }),
      ),
    ).toBeNull();

    const completedTool = convertTimelineEntry(
      makeTimelineEntry(4, {
        type: "tool_call",
        callId: "c2",
        name: "bash",
        status: "failed",
        error: "non-zero exit",
        detail: { type: "shell", command: "npm test", exitCode: 1, output: "FAIL foo.test.ts" },
      }),
    );
    expect(completedTool?.blockType).toBe("tool");
    expect(completedTool?.toolName).toBe("bash");
    expect(completedTool?.text).toContain("$ npm test");
    expect(completedTool?.text).toContain("non-zero exit");

    expect(
      convertTimelineEntry(makeTimelineEntry(5, { type: "todo", items: [] })),
    ).toBeNull();

    expect(
      convertTimelineEntry(makeTimelineEntry(6, { type: "error", message: "boom" })),
    ).toMatchObject({ role: "system", blockType: "system", text: "[error] boom" });
  });

  it("indexes initial full history backward, appends incrementally, re-indexes on epoch change, and respects off-the-record flags", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "pm-hist-idx-"));
    const paths = new PluginPaths(dir);
    const historyStore = new HistoryStore(paths);
    cleanups.push(async () => {
      historyStore.closeAll();
      await rm(dir, { recursive: true, force: true });
    });

    const refetchCalls: unknown[] = [];
    let currentEpoch = "ep-A";
    let entriesPhase: "initial" | "incremental" | "rewound" = "initial";

    const fakePaseo = {
      projects: {
        list: vi.fn(async () => ({
          projects: [
            {
              projectId: "prj_1",
              projectDisplayName: "Demo",
              projectRootPath: dir,
              projectKind: "directory",
            },
          ],
        })),
      },
      workspaces: {
        list: vi.fn(async () => ({
          entries: [{ id: "wks_1", projectId: "prj_1", projectDisplayName: "Demo", projectRootPath: dir, projectKind: "directory" }],
          pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
        })),
      },
      agents: {
        list: vi.fn(async () => ({
          entries: [
            {
              agent: {
                id: "agt_main",
                workspaceId: "wks_1",
                provider: "mistral-vibe",
                cwd: dir,
                title: "Main Chat",
                labels: {},
                metadata: {},
              },
            },
            {
              agent: {
                id: "agt_paused",
                workspaceId: "wks_1",
                provider: "mistral-vibe",
                cwd: dir,
                title: "Paused Chat",
                labels: {},
                metadata: { [META_CAPTURE_PAUSED]: true },
              },
            },
          ],
          pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
        })),
        ref: vi.fn((id: string) => ({
          refresh: vi.fn(async () => ({
            agent: {
              id,
              workspaceId: "wks_1",
              provider: "mistral-vibe",
              cwd: dir,
              title: "Main Chat",
              labels: id === "agt_internal" ? { [INTERNAL_AGENT_LABEL]: "true" } : {},
              metadata: id === "agt_paused" ? { [META_CAPTURE_PAUSED]: true } : {},
            },
          })),
          timeline: {
            refetch: vi.fn(async (opts: { direction?: string; cursor?: { seq: number } }) => {
              refetchCalls.push(opts);
              if (entriesPhase === "initial") {
                if (opts.direction === "tail") {
                  return {
                    epoch: currentEpoch,
                    entries: [makeTimelineEntry(2, { type: "assistant_message", text: "Answer 1" })],
                    hasOlder: true,
                    hasNewer: false,
                    staleCursor: false,
                    reset: false,
                    startCursor: { epoch: currentEpoch, seq: 2 },
                    endCursor: { epoch: currentEpoch, seq: 2 },
                  };
                }
                return {
                  epoch: currentEpoch,
                  entries: [makeTimelineEntry(1, { type: "user_message", text: "Question 1" })],
                  hasOlder: false,
                  hasNewer: false,
                  staleCursor: false,
                  reset: false,
                  startCursor: { epoch: currentEpoch, seq: 1 },
                  endCursor: { epoch: currentEpoch, seq: 1 },
                };
              }
              if (entriesPhase === "incremental") {
                return {
                  epoch: currentEpoch,
                  entries: [
                    makeTimelineEntry(3, { type: "user_message", text: "Follow-up Question" }),
                  ],
                  hasOlder: false,
                  hasNewer: false,
                  staleCursor: false,
                  reset: false,
                  startCursor: { epoch: currentEpoch, seq: 3 },
                  endCursor: { epoch: currentEpoch, seq: 3 },
                };
              }
              return {
                epoch: "ep-B",
                entries: [makeTimelineEntry(1, { type: "user_message", text: "After Rewind" })],
                hasOlder: false,
                hasNewer: false,
                staleCursor: false,
                reset: false,
                startCursor: { epoch: "ep-B", seq: 1 },
                endCursor: { epoch: "ep-B", seq: 1 },
              };
            }),
          },
        })),
      },
    } as unknown as PaseoApi;

    const resolver = new ProjectResolver(fakePaseo);
    const indexer = new HistoryIndexer({
      paseo: fakePaseo,
      historyStore,
      projectResolver: resolver,
    });

    // Excluded agents never index
    expect(
      await indexer.indexAgent({
        id: "agt_bg",
        workspaceId: "wks_1",
        provider: "mistral-vibe",
        cwd: dir,
        title: "bg",
        background: true,
      }),
    ).toBeNull();
    expect(
      await indexer.indexAgent({
        id: "agt_internal",
        workspaceId: "wks_1",
        provider: "mistral-vibe",
        cwd: dir,
        title: "internal",
      }),
    ).toBeNull();

    // Initial backfill skips paused agent and indexes agt_main across 2 pages
    const bf = await indexer.backfillProject("prj_1");
    expect(bf).toEqual({ indexedSessions: 1, indexedEntries: 2 });
    expect(historyStore.getSessionCount("prj_1")).toBe(1);
    expect(historyStore.getTurns("prj_1", "agt_main").entries.map((e) => e.text)).toEqual([
      "Question 1",
      "Answer 1",
    ]);

    // Incremental turn
    entriesPhase = "incremental";
    const inc = await indexer.indexAgent({
      id: "agt_main",
      workspaceId: "wks_1",
      provider: "mistral-vibe",
      cwd: dir,
      title: "Main Chat",
    });
    expect(inc?.inserted).toBe(1);
    expect(inc?.totalEntries).toBe(3);

    // Epoch change resets and replaces cleanly
    currentEpoch = "ep-B";
    entriesPhase = "rewound";
    const rew = await indexer.indexAgent({
      id: "agt_main",
      workspaceId: "wks_1",
      provider: "mistral-vibe",
      cwd: dir,
      title: "Main Chat",
    });
    expect(rew?.totalEntries).toBe(1);
    expect(historyStore.getTurns("prj_1", "agt_main").entries[0]!.text).toBe("After Rewind");
  });
});
