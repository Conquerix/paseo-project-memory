import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { serializeWikiPage } from "../server/frontmatter.js";
import { PluginPaths } from "../server/paths.js";
import { sanitizeFtsQuery, SearchIndex } from "../server/search-index.js";
import { WikiStore } from "../server/wiki-store.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((fn) => fn()));
});

describe("search-index (SQLite FTS5 + backlinks)", () => {
  it("sanitizes tricky FTS punctuation and stopwords safely", () => {
    expect(sanitizeFtsQuery("c++ foo-bar 'quoted'")).toBe('"c"* "foo"* "bar"* "quoted"*');
    expect(sanitizeFtsQuery("auth OR login", "or")).toBe('"auth"* OR "login"*');
    expect(sanitizeFtsQuery("   ---   ")).toBeNull();
  });

  it("indexes pages, ranks BM25 matches, tracks backlinks, and rebuilds cleanly", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "paseo-search-test-"));
    const paths = new PluginPaths(dir);
    const store = new WikiStore(paths);
    const index = new SearchIndex(paths);
    cleanups.push(async () => {
      index.closeAll();
      await rm(dir, { recursive: true, force: true });
    });

    await store.ensureProjectInitialized("prj_fts", { displayName: "FTS Test" });

    const pageA = await store.writePageRaw(
      "prj_fts",
      "concepts/auth-cookies",
      serializeWikiPage(
        {
          title: "Auth Cookies",
          section: "concepts",
          kind: "fact",
          status: "active",
          pinned: true,
          confidence: "high",
          summary: "Rotating JWT refresh cookies",
          tags: ["auth", "security"],
          refs: [],
          valid_from: "2026-12-09T00:00:00.000Z",
          last_verified_at: "2026-12-09T00:00:00.000Z",
          superseded_by: null,
          sources: [],
        },
        "Sessions rotate JWT cookies every 15 minutes.",
      ),
    );

    const pageB = await store.writePageRaw(
      "prj_fts",
      "decisions/login-flow",
      serializeWikiPage(
        {
          title: "Login Flow",
          section: "decisions",
          kind: "decision",
          status: "active",
          pinned: false,
          confidence: "high",
          summary: "Depends on Auth Cookies",
          tags: ["auth"],
          refs: [],
          valid_from: "2026-12-09T00:00:00.000Z",
          last_verified_at: "2026-12-09T00:00:00.000Z",
          superseded_by: null,
          sources: [],
        },
        "Uses [[concepts/auth-cookies|Auth Cookies]] for session rotation.",
      ),
    );

    index.upsertPage("prj_fts", pageA);
    index.upsertPage("prj_fts", pageB);

    const hits = index.search("prj_fts", "rotating jwt");
    expect(hits.length).toBe(1);
    expect(hits[0]?.key).toBe("concepts/auth-cookies");

    const backlinks = index.getBacklinkKeys("prj_fts", "concepts/auth-cookies");
    expect(backlinks).toEqual(["decisions/login-flow"]);

    const counts = index.getBacklinkCounts("prj_fts");
    expect(counts.get("concepts/auth-cookies")).toBe(1);

    // Delete sqlite file and verify rebuildIndex restores everything from disk
    index.closeAll();
    await rm(paths.indexDbFile("prj_fts"), { force: true });

    const allPages = await store.listPages("prj_fts", { includeArchived: true });
    const count = index.rebuildIndex("prj_fts", allPages);
    expect(count).toBe(2);
    expect(index.search("prj_fts", "auth-cookies").length).toBeGreaterThan(0);
    expect(index.getBacklinkKeys("prj_fts", "concepts/auth-cookies")).toEqual([
      "decisions/login-flow",
    ]);
  });
});
