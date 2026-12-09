import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { META_CAPTURE_PAUSED, META_PERSONA_ID } from "../shared/constants.js";
import { createWikiAgentTools } from "../server/agent-tools.js";
import { MemoryEventBus } from "../server/event-bus.js";
import { MutationEngine } from "../server/mutation-engine.js";
import { PluginPaths } from "../server/paths.js";
import { PersonaStore } from "../server/persona-store.js";
import { SearchIndex } from "../server/search-index.js";
import { WikiStore } from "../server/wiki-store.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe("agent-tools wiki_get_context", () => {
  it("returns live Persona, Project Instructions, HOME.md, and reflects metadata overrides", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pm-tools-"));
    tempDirs.push(tmp);
    const paths = new PluginPaths(tmp);
    const wikiStore = new WikiStore(paths);
    const searchIndex = new SearchIndex(paths);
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
    expect(
      (defaultRes.structuredContent as { personaInstructions: string; home: string })
        .personaInstructions,
    ).toBeTruthy();
    expect(
      (defaultRes.structuredContent as { personaInstructions: string; home: string }).home,
    ).toContain("# Context Project");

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
  });
});
