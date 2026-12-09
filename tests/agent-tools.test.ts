import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { META_CAPTURE_PAUSED, META_PERSONA_ID } from "../shared/constants.js";
import { createWikiAgentTools } from "../server/agent-tools.js";
import { MemoryEventBus } from "../server/event-bus.js";
import type { HistoryIndexer } from "../server/history-indexer.js";
import { HistoryStore } from "../server/history-store.js";
import { MutationEngine } from "../server/mutation-engine.js";
import { PluginPaths } from "../server/paths.js";
import { PersonaStore } from "../server/persona-store.js";
import { SearchIndex } from "../server/search-index.js";
import { WikiStore } from "../server/wiki-store.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe("agent-tools wiki & history suite", () => {
  it("wiki_get_context returns live Persona, Project Instructions, HOME.md, and reflects metadata overrides", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pm-tools-"));
    tempDirs.push(tmp);
    const paths = new PluginPaths(tmp);
    const wikiStore = new WikiStore(paths);
    const searchIndex = new SearchIndex(paths);
    const historyStore = new HistoryStore(paths);
    const personaStore = new PersonaStore(paths);
    const events = new MemoryEventBus();
    const mutationEngine = new MutationEngine(
      wikiStore,
      searchIndex,
      events,
      null,
      () => "balanced",
    );

    await personaStore.ensureSeeded();
    await wikiStore.ensureProjectInitialized("prj_ctx", {
      displayName: "Context Project",
      rootPath: tmp,
    });
    await wikiStore.updateProjectConfig("prj_ctx", {
      defaultPersonaId: "architect",
    });
    await wikiStore.writeInstructions("prj_ctx", "Always verify edge cases carefully.");

    const tools = createWikiAgentTools({
      project: {
        projectId: "prj_ctx",
        displayName: "Context Project",
        rootPath: tmp,
        kind: "directory",
      },
      wikiStore,
      searchIndex,
      historyStore,
      mutationEngine,
      personaStore,
      getHomeMaxLines: () => 200,
    });

    const getContextTool = tools.find((t) => t.name === "wiki_get_context");
    expect(getContextTool).toBeDefined();

    const makeCtx = (metadata: Record<string, unknown>) => ({
      agent: {
        id: "agt_1",
        workspaceId: "wks_1",
        parentAgentId: null,
        provider: "mistral-vibe",
        cwd: tmp,
        title: "Test",
        background: false,
        metadata: metadata as Record<string, never>,
      },
      paseo: {} as never,
      signal: new AbortController().signal,
    });

    const defaultRes = await getContextTool!.execute({}, makeCtx({}));
    expect(defaultRes.text).toContain("## Active Persona: Architect");
    expect(defaultRes.text).toContain("Always verify edge cases carefully.");
    expect(defaultRes.text).toContain("## Project Wiki Brief (HOME.md)");
    expect(defaultRes.structuredContent).toMatchObject({
      projectId: "prj_ctx",
      personaId: "architect",
      personaName: "Architect",
      hasInstructions: true,
      instructions: "Always verify edge cases carefully.",
      capturePaused: false,
      context: defaultRes.text,
    });

    const overrideRes = await getContextTool!.execute(
      {},
      makeCtx({ [META_PERSONA_ID]: "editor", [META_CAPTURE_PAUSED]: true }),
    );
    expect(overrideRes.text).toContain("## Active Persona: Editor");
    expect(overrideRes.text).toContain("Memory capture is PAUSED");
    expect(overrideRes.structuredContent).toMatchObject({
      personaId: "editor",
      personaName: "Editor",
      capturePaused: true,
    });

    const noPersonaRes = await getContextTool!.execute({}, makeCtx({ [META_PERSONA_ID]: "" }));
    expect(noPersonaRes.text).not.toContain("## Active Persona:");
    expect(noPersonaRes.structuredContent).toMatchObject({
      personaId: null,
      personaName: null,
    });

    searchIndex.closeAll();
    historyStore.closeAll();
  });

  it("supports upgraded wiki_search (oneline/recovery) and all 5 history_* tools", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pm-tools-hist-"));
    tempDirs.push(tmp);
    const paths = new PluginPaths(tmp);
    const wikiStore = new WikiStore(paths);
    const searchIndex = new SearchIndex(paths);
    const historyStore = new HistoryStore(paths);
    const personaStore = new PersonaStore(paths);
    const events = new MemoryEventBus();
    const mutationEngine = new MutationEngine(wikiStore, searchIndex, events, null, () => "balanced");

    await wikiStore.ensureProjectInitialized("prj_h", { displayName: "History Tools", rootPath: tmp });
    await mutationEngine.submitProposal(
      "prj_h",
      {
        action: "create",
        targetPath: "concepts/sqlite-storage",
        section: "concepts",
        title: "SQLite Storage",
        kind: "fact",
        summary: "Uses built-in node:sqlite FTS5 without native addons.",
        body: "Uses node:sqlite FTS5 with WAL mode.",
        confidence: "high",
        rationale: "test seed",
        source: { actor: "user", timestamp: "2026-12-09T00:00:00Z" },
      },
      { displayName: "History Tools", rootPath: tmp },
    );

    historyStore.replaceSession(
      "prj_h",
      {
        agentId: "agt_session_999",
        provider: "mistral-vibe",
        title: "SQLite Discussion",
        epoch: "ep-1",
      },
      [
        {
          paseoSeqStart: 1,
          paseoSeqEnd: 2,
          timestamp: "2026-12-09T08:00:00.000Z",
          role: "user",
          blockType: "user_text",
          text: "Should we avoid native sqlite addons because of NixOS Electron compatibility?",
        },
        {
          paseoSeqStart: 3,
          paseoSeqEnd: 4,
          timestamp: "2026-12-09T08:00:15.000Z",
          role: "tool",
          blockType: "tool",
          toolName: "bash",
          text: "$ node -e 'require(\"node:sqlite\")' # [NATIVE_SQLITE_ERR]",
        },
        {
          paseoSeqStart: 5,
          paseoSeqEnd: 6,
          timestamp: "2026-12-09T08:00:30.000Z",
          role: "assistant",
          blockType: "assistant_text",
          text: "Yes, Electron 44 bundles Node 24 built-in node:sqlite cleanly.",
        },
      ],
    );

    const ensureProjectBackfilledOnce = vi.fn(async () => {});
    const tools = createWikiAgentTools({
      project: { projectId: "prj_h", displayName: "History Tools", rootPath: tmp, kind: "directory" },
      wikiStore,
      searchIndex,
      historyStore,
      historyIndexer: { ensureProjectBackfilledOnce } as unknown as HistoryIndexer,
      mutationEngine,
      personaStore,
      getHomeMaxLines: () => 200,
    });

    const ctx = {
      agent: {
        id: "agt_cur",
        workspaceId: "wks_1",
        parentAgentId: null,
        provider: "mistral-vibe",
        cwd: tmp,
        title: "Cur",
        background: false,
        metadata: {},
      },
      paseo: {} as never,
      signal: new AbortController().signal,
    };

    const byName = new Map(tools.map((t) => [t.name, t]));

    // 1. wiki_search oneline + zero-hit recovery hint
    const wsOneline = await byName.get("wiki_search")!.execute({ query: "sqlite", oneline: true }, ctx);
    expect(wsOneline.text).toContain('→ wiki_read("concepts/sqlite-storage")');
    expect(wsOneline.structuredContent).toMatchObject({ oneline: true, totalReturned: 1 });
    const wsStruct = wsOneline.structuredContent as Record<string, unknown>;
    expect(Array.isArray(wsStruct.lines)).toBe(true);
    expect(wsStruct.lines).toHaveLength(1);
    expect(String((wsStruct.lines as unknown[])[0])).toContain('→ wiki_read("concepts/sqlite-storage")');
    expect("hits" in wsStruct).toBe(false);

    const wsMiss = await byName.get("wiki_search")!.execute({ query: "nonexistentxyz" }, ctx);
    expect(wsMiss.text).toContain("history_recall");
    expect((wsMiss.structuredContent as Record<string, unknown>).hint).toEqual(
      expect.stringContaining("history_recall"),
    );

    // 2. history_recall (detailed + oneline + zero-hit)
    const hrFull = await byName.get("history_recall")!.execute({ query: "sqlite" }, ctx);
    expect(hrFull.text).toContain('→ history_get(agentId="agt_session_999"');
    expect(hrFull.text).toContain("↳ [user seq=0]");
    expect(ensureProjectBackfilledOnce).toHaveBeenCalledWith("prj_h");

    const hrLine = await byName.get("history_recall")!.execute({ query: "sqlite", oneline: true }, ctx);
    expect(hrLine.text).not.toContain("↳");
    expect(hrLine.structuredContent).toMatchObject({
      oneline: true,
      totalReturned: expect.any(Number),
    });
    const hrStruct = hrLine.structuredContent as Record<string, unknown>;
    expect(Array.isArray(hrStruct.lines)).toBe(true);
    expect((hrStruct.lines as unknown[]).length).toBeGreaterThan(0);
    expect(String((hrStruct.lines as unknown[])[0])).toContain('→ history_get(agentId="agt_session_999"');
    expect("hits" in hrStruct).toBe(false);

    const hrMiss = await byName.get("history_recall")!.execute({ query: "nonexistentxyz", oneline: true }, ctx);
    expect(hrMiss.structuredContent).toMatchObject({
      oneline: true,
      totalReturned: 0,
      lines: [],
    });
    expect((hrMiss.structuredContent as Record<string, unknown>).hint).toEqual(
      expect.stringContaining("history_sessions"),
    );
    expect("hits" in (hrMiss.structuredContent as Record<string, unknown>)).toBe(false);

    // 3. history_sessions
    const hs = await byName.get("history_sessions")!.execute({}, ctx);
    expect(hs.text).toContain("agt_session_999");
    expect(hs.text).toContain("SQLite Discussion");

    // 4. history_scan
    const hscan = await byName
      .get("history_scan")!
      .execute({ agentId: "agt_session_999", needle: "[NATIVE_SQLITE_ERR]" }, ctx);
    expect(hscan.text).toContain("1 match(es)");
    expect(hscan.text).toContain("seq=1");

    // 5. history_get
    const hget = await byName.get("history_get")!.execute({ agentId: "agt_session", from: 0, to: 2 }, ctx);
    expect(hget.text).toContain("seq 0..2 of 3");
    expect(hget.text).toContain("Electron 44 bundles Node 24");

    // 6. history_sketch
    const hsketch = await byName.get("history_sketch")!.execute({ agentId: "agt_session_999" }, ctx);
    expect(hsketch.text).toContain("Sketch of agt_session_999");
    expect(hsketch.text).toContain("not exhaustive");

    // Missing session returns graceful isError result instead of throwing
    const hmissing = await byName.get("history_get")!.execute({ agentId: "missing_id" }, ctx);
    expect(hmissing.isError).toBe(true);

    searchIndex.closeAll();
    historyStore.closeAll();
  });
});
