import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HistoryStore } from "../server/history-store.js";
import { PluginPaths } from "../server/paths.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((fn) => fn()));
});

async function setupStore() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pm-hist-store-"));
  const store = new HistoryStore(new PluginPaths(dir));
  cleanups.push(async () => {
    store.closeAll();
    await rm(dir, { recursive: true, force: true });
  });
  return { store, projectId: "prj_hist" };
}

describe("HistoryStore", () => {
  it("supports replaceSession, incremental appendEntries, and epoch rewind replacement", async () => {
    const { store, projectId } = await setupStore();

    const first = store.replaceSession(
      projectId,
      {
        agentId: "agt_alpha_1234",
        workspaceId: "wks_1",
        provider: "mistral-vibe",
        title: "Auth Migration",
        cwd: "/repo",
        epoch: "ep-1",
      },
      [
        {
          paseoSeqStart: 1,
          paseoSeqEnd: 2,
          timestamp: "2026-12-08T10:00:00.000Z",
          role: "user",
          blockType: "user_text",
          text: "How should we handle session auth?",
        },
        {
          paseoSeqStart: 3,
          paseoSeqEnd: 4,
          timestamp: "2026-12-08T10:00:05.000Z",
          role: "assistant",
          blockType: "assistant_text",
          text: "Use signed HTTP-only cookies with short TTL.",
        },
      ],
    );
    expect(first).toEqual({ inserted: 2, fromSeq: 0, toSeq: 1 });

    // Append duplicate + new entry
    const appended = store.appendEntries(
      projectId,
      {
        agentId: "agt_alpha_1234",
        epoch: "ep-1",
        title: "Auth Migration Updated",
      },
      [
        {
          paseoSeqStart: 3,
          paseoSeqEnd: 4,
          timestamp: "2026-12-08T10:00:05.000Z",
          role: "assistant",
          blockType: "assistant_text",
          text: "duplicate",
        },
        {
          paseoSeqStart: 5,
          paseoSeqEnd: 6,
          timestamp: "2026-12-08T10:01:00.000Z",
          role: "user",
          blockType: "user_text",
          text: "Check token rotation [PM-CHECK].",
        },
      ],
    );
    expect(appended).toEqual({ inserted: 1, fromSeq: 2, toSeq: 2 });

    expect(store.getSeqSpanForPaseoRange(projectId, "agt_alpha_1234", 5, 6)).toEqual({
      fromSeq: 2,
      toSeq: 2,
    });

    // Prefix resolution + turn reading
    const turns = store.getTurns(projectId, "agt_alpha", { from: 0, to: 10 });
    expect(turns.session.title).toBe("Auth Migration Updated");
    expect(turns.totalEntries).toBe(3);
    expect(turns.entries.map((e) => e.exchangeIdx)).toEqual([0, 0, 1]);

    // Epoch change triggers clean replacement
    const rewound = store.appendEntries(
      projectId,
      {
        agentId: "agt_alpha_1234",
        epoch: "ep-2",
      },
      [
        {
          paseoSeqStart: 1,
          paseoSeqEnd: 1,
          timestamp: "2026-12-08T11:00:00.000Z",
          role: "user",
          blockType: "user_text",
          text: "Rewound turn zero.",
        },
      ],
    );
    expect(rewound).toEqual({ inserted: 1, fromSeq: 0, toSeq: 0 });
    expect(store.getTurns(projectId, "agt_alpha_1234").totalEntries).toBe(1);
  });

  it("balances recall pools across block types so verbose tool logs do not drown prose", async () => {
    const { store, projectId } = await setupStore();

    const noisyTools = Array.from({ length: 18 }, (_, i) => ({
      paseoSeqStart: 10 + i * 2,
      paseoSeqEnd: 11 + i * 2,
      timestamp: `2026-12-08T12:00:${String(i).padStart(2, "0")}.000Z`,
      role: "tool" as const,
      blockType: "tool" as const,
      toolName: "shell",
      text: `deployment deployment deployment step ${i} build output deployment log`,
    }));

    store.replaceSession(
      projectId,
      {
        agentId: "agt_deploy",
        provider: "codex",
        title: "Deploy Pipeline",
        epoch: "ep-1",
      },
      [
        {
          paseoSeqStart: 1,
          paseoSeqEnd: 2,
          timestamp: "2026-12-08T11:59:00.000Z",
          role: "user",
          blockType: "user_text",
          text: "Why did our blue-green deployment switch back to Canary?",
        },
        ...noisyTools,
        {
          paseoSeqStart: 100,
          paseoSeqEnd: 101,
          timestamp: "2026-12-08T12:05:00.000Z",
          role: "assistant",
          blockType: "assistant_text",
          text: "We rolled back the deployment because health check latency doubled.",
        },
      ],
    );

    const balanced = store.recall(projectId, "deployment", { limit: 4 });
    const types = balanced.hits.map((h) => h.blockType);
    expect(balanced.hits).toHaveLength(4);
    expect(types).toContain("user_text");
    expect(types).toContain("assistant_text");
    expect(types).toContain("tool");

    // Exchange context attached cleanly on prose/tool hits
    const toolHit = balanced.hits.find((h) => h.blockType === "tool");
    expect(toolHit?.exchange?.openingUser?.text).toContain("blue-green deployment");
    expect(toolHit?.exchange?.finalAssistant?.text).toContain("health check latency");

    // Oneline mode omits exchange expansion and compacts text
    const oneline = store.recall(projectId, "deployment", { limit: 3, oneline: true });
    expect(oneline.oneline).toBe(true);
    expect(oneline.hits.every((h) => h.exchange === undefined)).toBe(true);

    // Date and blockType filters
    const userOnly = store.recall(projectId, "deployment", {
      blockType: "user_text",
      since: "2026-12-08",
      until: "2026-12-08",
    });
    expect(userOnly.hits).toHaveLength(1);
    expect(userOnly.hits[0]!.blockType).toBe("user_text");
  });

  it("supports getTurns char budgets, listSessions pagination, literal scanSession, and deterministic sketchSession", async () => {
    const { store, projectId } = await setupStore();

    store.replaceSession(
      projectId,
      { agentId: "agt_old", provider: "antigravity", title: "Older Session", epoch: "ep-1" },
      [
        {
          paseoSeqStart: 1,
          paseoSeqEnd: 2,
          timestamp: "2026-12-01T08:00:00.000Z",
          role: "user",
          blockType: "user_text",
          text: "Initial setup ask.",
        },
      ],
    );

    store.replaceSession(
      projectId,
      { agentId: "agt_scan", provider: "mistral-vibe", title: "Bug Hunt", epoch: "ep-1" },
      [
        {
          paseoSeqStart: 1,
          paseoSeqEnd: 2,
          timestamp: "2026-12-09T09:00:00.000Z",
          role: "user",
          blockType: "user_text",
          text: "Find error ERR_[A-Z]+* literally.",
        },
        {
          paseoSeqStart: 3,
          paseoSeqEnd: 4,
          timestamp: "2026-12-09T09:00:10.000Z",
          role: "assistant",
          blockType: "assistant_text",
          text: "Investigating token parsing and config validation in detail.",
        },
        {
          paseoSeqStart: 5,
          paseoSeqEnd: 6,
          timestamp: "2026-12-09T09:00:20.000Z",
          role: "tool",
          blockType: "tool",
          toolName: "shell",
          text: "grep matched ERR_[A-Z]+* in config.ts:42\n" + "x".repeat(600),
        },
        {
          paseoSeqStart: 7,
          paseoSeqEnd: 8,
          timestamp: "2026-12-09T09:01:00.000Z",
          role: "assistant",
          blockType: "assistant_text",
          text: "Root cause fixed: unquoted YAML scalar in config.ts.",
        },
      ],
    );

    // listSessions newest first + pagination
    const page1 = store.listSessions(projectId, { limit: 1, offset: 0 });
    expect(page1.totalCount).toBe(2);
    expect(page1.sessions[0]!.agentId).toBe("agt_scan");
    expect(page1.nextOffset).toBe(1);

    // scanSession matches regex metacharacters literally
    const literalScan = store.scanSession(projectId, "agt_scan", "ERR_[A-Z]+*");
    expect(literalScan.hits).toHaveLength(2);
    expect(literalScan.hits.map((h) => h.seq)).toEqual([0, 2]);
    const ciScan = store.scanSession(projectId, "agt_scan", "err_[a-z]+*", { ignoreCase: true });
    expect(ciScan.hits).toHaveLength(2);

    // getTurns char budget triggers hasMore + nextFrom
    const chunked = store.getTurns(projectId, "agt_scan", { from: 0, to: 10, maxChars: 550 });
    expect(chunked.hasMore).toBe(true);
    expect(chunked.nextFrom).toBe(2);

    // sketchSession always includes opening user prompt and final assistant response
    const sketch = store.sketchSession(projectId, "agt_scan", { units: 3, maxChars: 4000 });
    expect(sketch.units.length).toBeGreaterThanOrEqual(2);
    expect(sketch.units[0]!.seq).toBe(0);
    expect(sketch.units[sketch.units.length - 1]!.seq).toBe(3);
  });
});
