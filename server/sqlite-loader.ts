import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

export interface SqliteStatementSync {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Record<string, unknown>[];
}

export interface SqliteDatabaseSync {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatementSync;
  close(): void;
}

export interface NodeSqliteModule {
  DatabaseSync: new (path: string) => SqliteDatabaseSync;
}

let cachedSqlite: NodeSqliteModule | null = null;

export function loadSqlite(): NodeSqliteModule {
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
