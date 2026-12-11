import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WIKI_MAP_END, WIKI_MAP_START } from "../shared/constants.js";
import { serializeWikiPage } from "../server/frontmatter.js";
import { PluginPaths, validatePageKey, validateProjectId } from "../server/paths.js";
import { WikiStore } from "../server/wiki-store.js";

const tempDirs: string[] = [];

async function makeStore() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "paseo-wiki-test-"));
  tempDirs.push(dir);
  const paths = new PluginPaths(dir);
  return { dir, paths, store: new WikiStore(paths) };
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe("wiki-store & paths", () => {
  it("rejects path traversal in project IDs and page keys", () => {
    expect(() => validateProjectId("../etc")).toThrow();
    expect(() => validateProjectId("a/b")).toThrow();
    expect(() => validatePageKey("../../secret")).toThrow();
    expect(() => validatePageKey("only-one-part")).toThrow();
  });

  it("lazily initializes project directory, HOME.md, INSTRUCTIONS.md, and section folders", async () => {
    const { store } = await makeStore();
    const cfg = await store.ensureProjectInitialized("prj_alpha", {
      displayName: "Alpha Project",
      rootPath: "/tmp/alpha",
    });

    expect(cfg.projectId).toBe("prj_alpha");
    expect(cfg.displayName).toBe("Alpha Project");

    const home = await store.readHome("prj_alpha");
    expect(home).toContain("# Alpha Project");
    expect(home).toContain(WIKI_MAP_START);
    expect(home).toContain(WIKI_MAP_END);

    const sections = await store.listSections("prj_alpha");
    expect(sections).toEqual([
      "concepts",
      "decisions",
      "entities",
      "workflows",
      "questions",
      "episodes",
      "personal",
    ]);
  });

  it("auto-updates the HOME.md Wiki Map while preserving user sections outside markers", async () => {
    const { store } = await makeStore();
    await store.ensureProjectInitialized("prj_map", { displayName: "Map Test" });

    const customHome = [
      "# Map Test",
      "",
      "## Overview",
      "My custom project overview that must not be overwritten.",
      "",
      WIKI_MAP_START,
      "## Wiki Map",
      "_No wiki pages yet._",
      WIKI_MAP_END,
      "",
      "## Footer Note",
      "Keep this footer intact too.",
    ].join("\n");
    await store.writeHome("prj_map", customHome);

    const rawPage = serializeWikiPage(
      {
        title: "Use SQLite FTS5",
        section: "decisions",
        kind: "decision",
        status: "active",
        pinned: true,
        confidence: "high",
        summary: "Zero-dependency local BM25 search index",
        tags: ["search"],
        refs: ["server/search-index.ts"],
        valid_from: "2026-12-09T00:00:00.000Z",
        last_verified_at: "2026-12-09T00:00:00.000Z",
        superseded_by: null,
        sources: [{ actor: "user", timestamp: "2026-12-09T00:00:00.000Z" }],
      },
      "Chosen for zero external database setup.",
    );

    await store.writePageRaw("prj_map", "decisions/use-sqlite", rawPage);

    const episodeRaw = serializeWikiPage(
      {
        title: "2026-12-09 Session",
        section: "episodes",
        kind: "episode",
        status: "active",
        pinned: false,
        confidence: "high",
        summary: "Session episode that should stay out of HOME.md Wiki Map",
        tags: [],
        refs: [],
        valid_from: "2026-12-09T01:00:00.000Z",
        last_verified_at: "2026-12-09T01:00:00.000Z",
        superseded_by: null,
        sources: [{ actor: "extractor", timestamp: "2026-12-09T01:00:00.000Z" }],
      },
      "Session log body.",
    );
    await store.writePageRaw("prj_map", "episodes/2026-12-09-session", episodeRaw);

    const updatedHome = await store.readHome("prj_map");
    expect(updatedHome).toContain("My custom project overview that must not be overwritten.");
    expect(updatedHome).toContain("Keep this footer intact too.");
    expect(updatedHome).toContain("[[decisions/use-sqlite]] (decision, pinned)");
    expect(updatedHome).toContain("Zero-dependency local BM25 search index");
    expect(updatedHome).not.toContain("episodes/2026-12-09-session");
  });
});
