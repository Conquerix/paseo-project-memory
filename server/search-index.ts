import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { SearchHit, WikiKind, WikiStatus } from "../shared/schemas.js";
import { extractWikiLinks } from "../shared/wiki-links.js";
import { PluginPaths } from "./paths.js";
import type { StoredWikiPage } from "./wiki-store.js";

interface SqliteStatementSync {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Record<string, unknown>[];
}

interface SqliteDatabaseSync {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatementSync;
  close(): void;
}

interface NodeSqliteModule {
  DatabaseSync: new (path: string) => SqliteDatabaseSync;
}

let cachedSqlite: NodeSqliteModule | null = null;

function loadSqlite(): NodeSqliteModule {
  if (cachedSqlite) return cachedSqlite;
  const reqOrigin =
    typeof import.meta !== "undefined" && typeof import.meta.url === "string"
      ? import.meta.url
      : pathToFileURL(path.join(process.cwd(), "package.json")).href;
  const req = createRequire(reqOrigin);
  cachedSqlite = req("node:sqlite") as NodeSqliteModule;
  return cachedSqlite;
}

const STOP_WORDS = new Set([
  "and",
  "or",
  "not",
  "near",
  "the",
  "for",
  "with",
  "that",
  "this",
  "from",
  "into",
  "have",
  "has",
  "had",
  "are",
  "was",
  "were",
  "will",
  "would",
  "could",
  "should",
  "about",
  "what",
  "when",
  "where",
  "which",
  "who",
  "how",
  "why",
  "you",
  "your",
  "our",
  "they",
  "them",
  "user",
  "assistant",
]);

export function tokenizeSearchTerms(raw: string): string[] {
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const part of raw.trim().split(/[^a-zA-Z0-9_]+/)) {
    const lower = part.trim().toLowerCase();
    if (!lower) continue;
    if (lower.length === 1 && !/^[a-z0-9]$/.test(lower)) continue;
    if (STOP_WORDS.has(lower)) continue;
    if (!seen.has(lower)) {
      seen.add(lower);
      tokens.push(lower);
      if (tokens.length >= 24) break;
    }
  }
  return tokens;
}

export function sanitizeFtsQuery(raw: string, mode: "and" | "or" = "and"): string | null {
  const tokens = tokenizeSearchTerms(raw);
  if (tokens.length === 0) return null;
  const quoted = tokens.map((t) => `"${t}"*`);
  return mode === "or" && quoted.length > 1 ? quoted.join(" OR ") : quoted.join(" ");
}

export class SearchIndex {
  private readonly dbs = new Map<string, SqliteDatabaseSync>();

  constructor(private readonly paths: PluginPaths) {}

  private openDb(projectId: string): SqliteDatabaseSync {
    const existing = this.dbs.get(projectId);
    if (existing) return existing;

    const dbPath = this.paths.indexDbFile(projectId);
    mkdirSync(path.dirname(dbPath), { recursive: true });
    const { DatabaseSync } = loadSqlite();
    const db = new DatabaseSync(dbPath);
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS pages_meta (
        page_key TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        section TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        pinned INTEGER NOT NULL,
        summary TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS pages_fts USING fts5(
        page_key UNINDEXED,
        title,
        section,
        kind,
        tags,
        summary,
        body
      );
      CREATE TABLE IF NOT EXISTS links (
        from_key TEXT NOT NULL,
        to_key TEXT NOT NULL,
        PRIMARY KEY (from_key, to_key)
      );
      CREATE INDEX IF NOT EXISTS idx_links_to ON links(to_key);
    `);
    this.dbs.set(projectId, db);
    return db;
  }

  private upsertPageInternal(db: SqliteDatabaseSync, page: StoredWikiPage): void {
    db.prepare("DELETE FROM pages_meta WHERE page_key = ?").run(page.key);
    db.prepare("DELETE FROM pages_fts WHERE page_key = ?").run(page.key);
    db.prepare("DELETE FROM links WHERE from_key = ?").run(page.key);

    db.prepare(
      `INSERT INTO pages_meta (page_key, title, section, kind, status, pinned, summary)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      page.key,
      page.frontmatter.title,
      page.frontmatter.section,
      page.frontmatter.kind,
      page.frontmatter.status,
      page.frontmatter.pinned ? 1 : 0,
      page.frontmatter.summary,
    );

    db.prepare(
      `INSERT INTO pages_fts (page_key, title, section, kind, tags, summary, body)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      page.key,
      page.frontmatter.title,
      page.frontmatter.section,
      page.frontmatter.kind,
      page.frontmatter.tags.join(" "),
      page.frontmatter.summary,
      page.body,
    );

    const outgoing = extractWikiLinks(page.body);
    const insertLink = db.prepare(
      "INSERT OR IGNORE INTO links (from_key, to_key) VALUES (?, ?)",
    );
    for (const target of outgoing) {
      if (target !== page.key) {
        insertLink.run(page.key, target);
      }
    }
  }

  upsertPage(projectId: string, page: StoredWikiPage): void {
    const db = this.openDb(projectId);
    db.exec("BEGIN IMMEDIATE");
    try {
      this.upsertPageInternal(db, page);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  removePage(projectId: string, pageKey: string): void {
    const db = this.openDb(projectId);
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("DELETE FROM pages_meta WHERE page_key = ?").run(pageKey);
      db.prepare("DELETE FROM pages_fts WHERE page_key = ?").run(pageKey);
      db.prepare("DELETE FROM links WHERE from_key = ?").run(pageKey);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  rebuildIndex(projectId: string, pages: readonly StoredWikiPage[]): number {
    const db = this.openDb(projectId);
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec("DELETE FROM pages_meta; DELETE FROM pages_fts; DELETE FROM links;");
      for (const page of pages) {
        this.upsertPageInternal(db, page);
      }
      db.exec("COMMIT");
      return pages.length;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  search(
    projectId: string,
    query: string,
    filters?: {
      section?: string;
      kind?: WikiKind;
      status?: WikiStatus;
      limit?: number;
      driftedByPage?: Map<string, string[]>;
    },
  ): SearchHit[] {
    const db = this.openDb(projectId);
    const tokens = tokenizeSearchTerms(query);
    if (tokens.length === 0) {
      return [];
    }

    const executeSearch = (ftsQuery: string): SearchHit[] => {
      const clauses: string[] = ["pages_fts MATCH ?"];
      const params: unknown[] = [ftsQuery];

      if (filters?.section) {
        clauses.push("m.section = ?");
        params.push(filters.section);
      }
      if (filters?.kind) {
        clauses.push("m.kind = ?");
        params.push(filters.kind);
      }
      if (filters?.status) {
        clauses.push("m.status = ?");
        params.push(filters.status);
      } else {
        clauses.push("m.status != 'archived'");
      }

      const limit = Math.min(Math.max(filters?.limit ?? 15, 1), 50);
      params.push(limit);

      const rows = db
        .prepare(
          `SELECT
            m.page_key,
            m.title,
            m.section,
            m.kind,
            m.status,
            m.pinned,
            m.summary,
            bm25(pages_fts, 0.0, 5.0, 1.0, 1.0, 3.0, 4.0, 1.0) AS score,
            snippet(pages_fts, 6, '[', ']', '...', 20) AS snippet
          FROM pages_fts
          JOIN pages_meta m ON m.page_key = pages_fts.page_key
          WHERE ${clauses.join(" AND ")}
          ORDER BY m.pinned DESC, score ASC
          LIMIT ?`,
        )
        .all(...params);

      return rows.map((row) => {
        const key = String(row.page_key);
        return {
          key,
          title: String(row.title),
          section: String(row.section),
          kind: String(row.kind) as WikiKind,
          status: String(row.status) as WikiStatus,
          pinned: Number(row.pinned) === 1,
          summary: String(row.summary),
          score: Number(row.score ?? 0),
          snippet: String(row.snippet ?? ""),
          driftedRefs: filters?.driftedByPage?.get(key) ?? [],
        };
      });
    };

    if (tokens.length <= 2) {
      const strictQuery = sanitizeFtsQuery(query, "and");
      if (strictQuery) {
        const strictHits = executeSearch(strictQuery);
        if (strictHits.length > 0 || tokens.length === 1) {
          return strictHits;
        }
      }
    }

    const orQuery = sanitizeFtsQuery(query, "or");
    return orQuery ? executeSearch(orQuery) : [];
  }

  getBacklinkKeys(projectId: string, targetKey: string): string[] {
    const db = this.openDb(projectId);
    const rows = db
      .prepare("SELECT from_key FROM links WHERE to_key = ? ORDER BY from_key ASC")
      .all(targetKey);
    return rows.map((r) => String(r.from_key));
  }

  getBacklinkCounts(projectId: string): Map<string, number> {
    const db = this.openDb(projectId);
    const rows = db
      .prepare("SELECT to_key, COUNT(*) AS cnt FROM links GROUP BY to_key")
      .all();
    const map = new Map<string, number>();
    for (const row of rows) {
      map.set(String(row.to_key), Number(row.cnt));
    }
    return map;
  }

  closeProject(projectId: string): void {
    const db = this.dbs.get(projectId);
    if (db) {
      this.dbs.delete(projectId);
      db.close();
    }
  }

  closeAll(): void {
    for (const db of this.dbs.values()) {
      try {
        db.close();
      } catch {
        // ignore close error
      }
    }
    this.dbs.clear();
  }
}
