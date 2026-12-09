import { mkdirSync } from "node:fs";
import path from "node:path";
import { PluginPaths } from "./paths.js";
import {
  loadSqlite,
  sanitizeFtsQuery,
  type SqliteDatabaseSync,
  tokenizeSearchTerms,
} from "./sqlite-loader.js";

export type HistoryRole = "user" | "assistant" | "tool" | "system";
export type HistoryBlockType =
  | "user_text"
  | "assistant_text"
  | "tool"
  | "reasoning"
  | "system";

const PRIMARY_BLOCK_TYPES: readonly HistoryBlockType[] = [
  "user_text",
  "assistant_text",
  "tool",
  "reasoning",
];

const MAX_STORED_CHARS = 120_000;
const MAX_FTS_CHARS = 24_000;
const OPENING_PROMPT_MAX_CHARS = 300;
const EXCERPT_MAX_CHARS = 480;

export interface HistorySessionMeta {
  agentId: string;
  workspaceId?: string | null;
  provider?: string;
  title?: string | null;
  cwd?: string;
  epoch: string;
}

export interface HistorySessionRecord {
  agentId: string;
  workspaceId: string;
  provider: string;
  title: string;
  cwd: string;
  epoch: string;
  firstTimestamp: string;
  lastTimestamp: string;
  openingPrompt: string;
  turnCount: number;
  lastSeqEnd: number;
  updatedAt: string;
}

export interface RawTimelineEntryInput {
  paseoSeqStart: number;
  paseoSeqEnd: number;
  turnId?: string;
  timestamp: string;
  role: HistoryRole;
  blockType: HistoryBlockType;
  toolName?: string;
  text: string;
}

export interface HistoryEntryRecord {
  agentId: string;
  seq: number;
  paseoSeqStart: number;
  paseoSeqEnd: number;
  turnId: string;
  exchangeIdx: number;
  role: HistoryRole;
  blockType: HistoryBlockType;
  toolName: string;
  timestamp: string;
  text: string;
}

export interface HistoryExchangeContext {
  openingUser?: { seq: number; text: string; timestamp: string };
  finalAssistant?: { seq: number; text: string; timestamp: string };
}

export interface HistoryDrillDown {
  agentId: string;
  fromSeq: number;
  toSeq: number;
}

export interface HistoryRecallHit {
  agentId: string;
  sessionTitle: string;
  provider: string;
  seq: number;
  exchangeIdx: number;
  role: HistoryRole;
  blockType: HistoryBlockType;
  toolName: string;
  timestamp: string;
  score: number;
  snippet: string;
  text: string;
  exchange?: HistoryExchangeContext;
  drillDown: HistoryDrillDown;
}

export interface HistoryRecallResult {
  query: string;
  oneline: boolean;
  hits: HistoryRecallHit[];
  totalSessions: number;
}

export interface HistoryGetResult {
  session: HistorySessionRecord;
  entries: HistoryEntryRecord[];
  shownFrom: number | null;
  shownTo: number | null;
  totalEntries: number;
  hasMore: boolean;
  nextFrom: number | null;
}

export interface HistoryListSessionsResult {
  sessions: HistorySessionRecord[];
  totalCount: number;
  nextOffset: number | null;
}

export interface HistoryScanHit {
  seq: number;
  role: HistoryRole;
  blockType: HistoryBlockType;
  toolName: string;
  timestamp: string;
  excerpt: string;
  drillDown: HistoryDrillDown;
}

export interface HistoryScanResult {
  session: HistorySessionRecord;
  needle: string;
  ignoreCase: boolean;
  scannedFrom: number | null;
  scannedTo: number | null;
  totalEntries: number;
  hits: HistoryScanHit[];
  truncated: boolean;
  nextFrom: number | null;
}

export interface HistorySketchUnit {
  seq: number;
  role: HistoryRole;
  blockType: HistoryBlockType;
  toolName: string;
  timestamp: string;
  text: string;
  truncated: boolean;
  drillDown: HistoryDrillDown;
}

export interface HistorySketchResult {
  session: HistorySessionRecord;
  units: HistorySketchUnit[];
  sampledCount: number;
  totalEntries: number;
  rangeFrom: number | null;
  rangeTo: number | null;
  totalChars: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(Math.trunc(value), min), max);
}

function normalizeUntilDate(raw: string | undefined): string | undefined {
  if (!raw || !raw.trim()) return undefined;
  const trimmed = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return `${trimmed}T23:59:59.999Z`;
  }
  return trimmed;
}

function normalizeSinceDate(raw: string | undefined): string | undefined {
  if (!raw || !raw.trim()) return undefined;
  const trimmed = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return `${trimmed}T00:00:00.000Z`;
  }
  return trimmed;
}

function escapeSqlLike(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function truncateText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) {
    return { text, truncated: false };
  }
  return { text: `${text.slice(0, maxChars)}… [truncated]`, truncated: true };
}

function mapSessionRow(row: Record<string, unknown>): HistorySessionRecord {
  return {
    agentId: String(row.agent_id),
    workspaceId: String(row.workspace_id ?? ""),
    provider: String(row.provider ?? ""),
    title: String(row.title ?? ""),
    cwd: String(row.cwd ?? ""),
    epoch: String(row.epoch ?? ""),
    firstTimestamp: String(row.first_timestamp ?? ""),
    lastTimestamp: String(row.last_timestamp ?? ""),
    openingPrompt: String(row.opening_prompt ?? ""),
    turnCount: Number(row.turn_count ?? 0),
    lastSeqEnd: Number(row.last_seq_end ?? 0),
    updatedAt: String(row.updated_at ?? ""),
  };
}

function mapEntryRow(row: Record<string, unknown>): HistoryEntryRecord {
  return {
    agentId: String(row.agent_id),
    seq: Number(row.seq),
    paseoSeqStart: Number(row.paseo_seq_start),
    paseoSeqEnd: Number(row.paseo_seq_end),
    turnId: String(row.turn_id ?? ""),
    exchangeIdx: Number(row.exchange_idx ?? 0),
    role: String(row.role) as HistoryRole,
    blockType: String(row.block_type) as HistoryBlockType,
    toolName: String(row.tool_name ?? ""),
    timestamp: String(row.timestamp ?? ""),
    text: String(row.text ?? ""),
  };
}

export class HistoryStore {
  private readonly dbs = new Map<string, SqliteDatabaseSync>();

  constructor(private readonly paths: PluginPaths) {}

  private openDb(projectId: string): SqliteDatabaseSync {
    const existing = this.dbs.get(projectId);
    if (existing) return existing;

    const dbPath = this.paths.historyDbFile(projectId);
    mkdirSync(path.dirname(dbPath), { recursive: true });
    const { DatabaseSync } = loadSqlite();
    const db = new DatabaseSync(dbPath);
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS sessions (
        agent_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL DEFAULT '',
        provider TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL DEFAULT '',
        cwd TEXT NOT NULL DEFAULT '',
        epoch TEXT NOT NULL DEFAULT '',
        first_timestamp TEXT NOT NULL DEFAULT '',
        last_timestamp TEXT NOT NULL DEFAULT '',
        opening_prompt TEXT NOT NULL DEFAULT '',
        turn_count INTEGER NOT NULL DEFAULT 0,
        last_seq_end INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_last_ts ON sessions(last_timestamp DESC);

      CREATE TABLE IF NOT EXISTS entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        agent_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        paseo_seq_start INTEGER NOT NULL,
        paseo_seq_end INTEGER NOT NULL,
        turn_id TEXT NOT NULL DEFAULT '',
        exchange_idx INTEGER NOT NULL DEFAULT 0,
        role TEXT NOT NULL,
        block_type TEXT NOT NULL,
        tool_name TEXT NOT NULL DEFAULT '',
        timestamp TEXT NOT NULL,
        text TEXT NOT NULL,
        UNIQUE(agent_id, seq)
      );
      CREATE INDEX IF NOT EXISTS idx_entries_agent_seq ON entries(agent_id, seq);
      CREATE INDEX IF NOT EXISTS idx_entries_exchange ON entries(agent_id, exchange_idx, seq);
      CREATE INDEX IF NOT EXISTS idx_entries_ts ON entries(timestamp);

      CREATE VIRTUAL TABLE IF NOT EXISTS entries_fts USING fts5(
        agent_id UNINDEXED,
        seq UNINDEXED,
        block_type UNINDEXED,
        role UNINDEXED,
        tool_name,
        text
      );
    `);
    this.dbs.set(projectId, db);
    return db;
  }

  getSession(projectId: string, agentId: string): HistorySessionRecord | null {
    const db = this.openDb(projectId);
    const row = db.prepare("SELECT * FROM sessions WHERE agent_id = ?").get(agentId);
    return row ? mapSessionRow(row) : null;
  }

  resolveSession(projectId: string, agentIdOrPrefix: string): HistorySessionRecord | null {
    const trimmed = agentIdOrPrefix.trim();
    if (!trimmed) return null;
    const exact = this.getSession(projectId, trimmed);
    if (exact) return exact;

    const db = this.openDb(projectId);
    const matches = db
      .prepare("SELECT * FROM sessions WHERE agent_id LIKE ? ESCAPE '\\' LIMIT 2")
      .all(`${escapeSqlLike(trimmed)}%`);
    if (matches.length === 1) {
      return mapSessionRow(matches[0]!);
    }
    if (matches.length > 1) {
      throw new Error(
        `Ambiguous session ID prefix "${trimmed}" matched multiple sessions. Provide a longer prefix or full agentId.`,
      );
    }
    return null;
  }

  getSessionCount(projectId: string): number {
    const db = this.openDb(projectId);
    const row = db.prepare("SELECT COUNT(*) AS cnt FROM sessions").get();
    return Number(row?.cnt ?? 0);
  }

  getSeqSpanForPaseoRange(
    projectId: string,
    agentId: string,
    minPaseoSeq: number,
    maxPaseoSeq: number,
  ): { fromSeq: number; toSeq: number } | null {
    const db = this.openDb(projectId);
    const row = db
      .prepare(
        `SELECT MIN(seq) AS from_seq, MAX(seq) AS to_seq
         FROM entries
         WHERE agent_id = ? AND paseo_seq_end >= ? AND paseo_seq_start <= ?`,
      )
      .get(agentId, minPaseoSeq, maxPaseoSeq);
    if (!row || row.from_seq === null || row.from_seq === undefined || row.to_seq === null || row.to_seq === undefined) {
      return null;
    }
    return { fromSeq: Number(row.from_seq), toSeq: Number(row.to_seq) };
  }

  replaceSession(
    projectId: string,
    meta: HistorySessionMeta,
    entries: readonly RawTimelineEntryInput[],
  ): { inserted: number; fromSeq?: number; toSeq?: number } {
    const db = this.openDb(projectId);
    const now = new Date().toISOString();

    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("DELETE FROM entries WHERE agent_id = ?").run(meta.agentId);
      db.prepare("DELETE FROM entries_fts WHERE agent_id = ?").run(meta.agentId);
      db.prepare("DELETE FROM sessions WHERE agent_id = ?").run(meta.agentId);

      const insertEntry = db.prepare(
        `INSERT INTO entries (
          agent_id, seq, paseo_seq_start, paseo_seq_end, turn_id,
          exchange_idx, role, block_type, tool_name, timestamp, text
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertFts = db.prepare(
        `INSERT INTO entries_fts (agent_id, seq, block_type, role, tool_name, text)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );

      let exchangeIdx = 0;
      let seenUserText = false;
      let firstTs = "";
      let lastTs = "";
      let openingPrompt = "";
      let maxSeqEnd = 0;

      for (let i = 0; i < entries.length; i += 1) {
        const raw = entries[i]!;
        if (raw.blockType === "user_text") {
          if (seenUserText) {
            exchangeIdx += 1;
          } else {
            seenUserText = true;
          }
          if (!openingPrompt && raw.text.trim()) {
            openingPrompt = raw.text.trim().replace(/\s+/g, " ").slice(0, OPENING_PROMPT_MAX_CHARS);
          }
        }
        if (!firstTs && raw.timestamp) firstTs = raw.timestamp;
        if (raw.timestamp && raw.timestamp > lastTs) lastTs = raw.timestamp;
        if (raw.paseoSeqEnd > maxSeqEnd) maxSeqEnd = raw.paseoSeqEnd;

        const storedText = raw.text.slice(0, MAX_STORED_CHARS);
        const ftsText = raw.text.slice(0, MAX_FTS_CHARS);

        insertEntry.run(
          meta.agentId,
          i,
          raw.paseoSeqStart,
          raw.paseoSeqEnd,
          raw.turnId ?? "",
          exchangeIdx,
          raw.role,
          raw.blockType,
          raw.toolName ?? "",
          raw.timestamp,
          storedText,
        );
        insertFts.run(
          meta.agentId,
          i,
          raw.blockType,
          raw.role,
          raw.toolName ?? "",
          ftsText,
        );
      }

      if (!openingPrompt && entries[0]?.text.trim()) {
        openingPrompt = entries[0].text.trim().replace(/\s+/g, " ").slice(0, OPENING_PROMPT_MAX_CHARS);
      }

      db.prepare(
        `INSERT INTO sessions (
          agent_id, workspace_id, provider, title, cwd, epoch,
          first_timestamp, last_timestamp, opening_prompt, turn_count, last_seq_end, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        meta.agentId,
        meta.workspaceId ?? "",
        meta.provider ?? "",
        meta.title ?? "",
        meta.cwd ?? "",
        meta.epoch,
        firstTs,
        lastTs,
        openingPrompt,
        entries.length,
        maxSeqEnd,
        now,
      );

      db.exec("COMMIT");
      if (entries.length === 0) {
        return { inserted: 0 };
      }
      return { inserted: entries.length, fromSeq: 0, toSeq: entries.length - 1 };
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  appendEntries(
    projectId: string,
    meta: HistorySessionMeta,
    entries: readonly RawTimelineEntryInput[],
  ): { inserted: number; fromSeq?: number; toSeq?: number } {
    const existing = this.getSession(projectId, meta.agentId);
    if (!existing || existing.epoch !== meta.epoch) {
      return this.replaceSession(projectId, meta, entries);
    }

    const db = this.openDb(projectId);
    const now = new Date().toISOString();
    const fresh = entries.filter((e) => e.paseoSeqEnd > existing.lastSeqEnd);

    db.exec("BEGIN IMMEDIATE");
    try {
      if (fresh.length === 0) {
        db.prepare(
          `UPDATE sessions
           SET workspace_id = ?, provider = ?, title = ?, cwd = ?, updated_at = ?
           WHERE agent_id = ?`,
        ).run(
          meta.workspaceId ?? existing.workspaceId,
          meta.provider ?? existing.provider,
          meta.title ?? existing.title,
          meta.cwd ?? existing.cwd,
          now,
          meta.agentId,
        );
        db.exec("COMMIT");
        return { inserted: 0 };
      }

      const lastRow = db
        .prepare("SELECT seq, exchange_idx FROM entries WHERE agent_id = ? ORDER BY seq DESC LIMIT 1")
        .get(meta.agentId);
      const hasUserRow = db
        .prepare("SELECT 1 AS has_user FROM entries WHERE agent_id = ? AND block_type = 'user_text' LIMIT 1")
        .get(meta.agentId);

      let nextSeq = lastRow ? Number(lastRow.seq) + 1 : 0;
      const startSeq = nextSeq;
      let exchangeIdx = lastRow ? Number(lastRow.exchange_idx) : 0;
      let seenUserText = Boolean(hasUserRow);
      let firstTs = existing.firstTimestamp;
      let lastTs = existing.lastTimestamp;
      let openingPrompt = existing.openingPrompt;
      let maxSeqEnd = existing.lastSeqEnd;

      const insertEntry = db.prepare(
        `INSERT INTO entries (
          agent_id, seq, paseo_seq_start, paseo_seq_end, turn_id,
          exchange_idx, role, block_type, tool_name, timestamp, text
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertFts = db.prepare(
        `INSERT INTO entries_fts (agent_id, seq, block_type, role, tool_name, text)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );

      for (const raw of fresh) {
        if (raw.blockType === "user_text") {
          if (seenUserText) {
            exchangeIdx += 1;
          } else {
            seenUserText = true;
          }
          if (!openingPrompt && raw.text.trim()) {
            openingPrompt = raw.text.trim().replace(/\s+/g, " ").slice(0, OPENING_PROMPT_MAX_CHARS);
          }
        }
        if (!firstTs && raw.timestamp) firstTs = raw.timestamp;
        if (raw.timestamp && raw.timestamp > lastTs) lastTs = raw.timestamp;
        if (raw.paseoSeqEnd > maxSeqEnd) maxSeqEnd = raw.paseoSeqEnd;

        const storedText = raw.text.slice(0, MAX_STORED_CHARS);
        const ftsText = raw.text.slice(0, MAX_FTS_CHARS);

        insertEntry.run(
          meta.agentId,
          nextSeq,
          raw.paseoSeqStart,
          raw.paseoSeqEnd,
          raw.turnId ?? "",
          exchangeIdx,
          raw.role,
          raw.blockType,
          raw.toolName ?? "",
          raw.timestamp,
          storedText,
        );
        insertFts.run(
          meta.agentId,
          nextSeq,
          raw.blockType,
          raw.role,
          raw.toolName ?? "",
          ftsText,
        );
        nextSeq += 1;
      }

      if (!openingPrompt && fresh[0]?.text.trim()) {
        openingPrompt = fresh[0].text.trim().replace(/\s+/g, " ").slice(0, OPENING_PROMPT_MAX_CHARS);
      }

      db.prepare(
        `UPDATE sessions
         SET workspace_id = ?, provider = ?, title = ?, cwd = ?,
             first_timestamp = ?, last_timestamp = ?, opening_prompt = ?,
             turn_count = ?, last_seq_end = ?, updated_at = ?
         WHERE agent_id = ?`,
      ).run(
        meta.workspaceId ?? existing.workspaceId,
        meta.provider ?? existing.provider,
        meta.title ?? existing.title,
        meta.cwd ?? existing.cwd,
        firstTs,
        lastTs,
        openingPrompt,
        nextSeq,
        maxSeqEnd,
        now,
        meta.agentId,
      );

      db.exec("COMMIT");
      return {
        inserted: fresh.length,
        fromSeq: startSeq,
        toSeq: nextSeq - 1,
      };
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  private getExchangeContext(
    db: SqliteDatabaseSync,
    agentId: string,
    exchangeIdx: number,
    hitSeq: number,
  ): HistoryExchangeContext | undefined {
    const opening = db
      .prepare(
        `SELECT seq, text, timestamp FROM entries
         WHERE agent_id = ? AND exchange_idx = ? AND block_type = 'user_text'
         ORDER BY seq ASC LIMIT 1`,
      )
      .get(agentId, exchangeIdx);

    const closing = db
      .prepare(
        `SELECT seq, text, timestamp FROM entries
         WHERE agent_id = ? AND exchange_idx = ? AND block_type = 'assistant_text'
         ORDER BY seq DESC LIMIT 1`,
      )
      .get(agentId, exchangeIdx);

    const ctx: HistoryExchangeContext = {};
    if (opening && Number(opening.seq) !== hitSeq) {
      ctx.openingUser = {
        seq: Number(opening.seq),
        text: truncateText(String(opening.text ?? ""), 500).text,
        timestamp: String(opening.timestamp ?? ""),
      };
    }
    if (closing && Number(closing.seq) !== hitSeq) {
      ctx.finalAssistant = {
        seq: Number(closing.seq),
        text: truncateText(String(closing.text ?? ""), 700).text,
        timestamp: String(closing.timestamp ?? ""),
      };
    }

    return ctx.openingUser || ctx.finalAssistant ? ctx : undefined;
  }

  recall(
    projectId: string,
    query: string,
    options?: {
      limit?: number;
      role?: HistoryRole;
      blockType?: HistoryBlockType;
      provider?: string;
      since?: string;
      until?: string;
      oneline?: boolean;
    },
  ): HistoryRecallResult {
    const db = this.openDb(projectId);
    const totalSessions = this.getSessionCount(projectId);
    const limit = clamp(options?.limit ?? 8, 1, 30);
    const oneline = Boolean(options?.oneline);
    const tokens = tokenizeSearchTerms(query);
    if (tokens.length === 0 || totalSessions === 0) {
      return { query, oneline, hits: [], totalSessions };
    }

    const since = normalizeSinceDate(options?.since);
    const until = normalizeUntilDate(options?.until);

    const runQueryForBucket = (
      ftsExpr: string,
      bucketType: HistoryBlockType | undefined,
      bucketLimit: number,
    ): HistoryRecallHit[] => {
      const clauses: string[] = ["entries_fts MATCH ?"];
      const params: unknown[] = [ftsExpr];

      if (bucketType) {
        clauses.push("e.block_type = ?");
        params.push(bucketType);
      } else if (options?.blockType) {
        clauses.push("e.block_type = ?");
        params.push(options.blockType);
      }

      if (options?.role) {
        clauses.push("e.role = ?");
        params.push(options.role);
      }
      if (options?.provider?.trim()) {
        clauses.push("s.provider LIKE ? ESCAPE '\\'");
        params.push(`${escapeSqlLike(options.provider.trim())}%`);
      }
      if (since) {
        clauses.push("e.timestamp >= ?");
        params.push(since);
      }
      if (until) {
        clauses.push("e.timestamp <= ?");
        params.push(until);
      }

      params.push(bucketLimit);

      const rows = db
        .prepare(
          `SELECT
             e.agent_id,
             s.title AS session_title,
             s.provider,
             e.seq,
             e.exchange_idx,
             e.role,
             e.block_type,
             e.tool_name,
             e.timestamp,
             e.text,
             bm25(entries_fts, 0.0, 0.0, 0.0, 0.0, 2.0, 1.0) AS score,
             snippet(entries_fts, 5, '[', ']', '...', 24) AS snippet
           FROM entries_fts
           JOIN entries e ON e.agent_id = entries_fts.agent_id AND e.seq = entries_fts.seq
           JOIN sessions s ON s.agent_id = e.agent_id
           WHERE ${clauses.join(" AND ")}
           ORDER BY score ASC, e.timestamp DESC
           LIMIT ?`,
        )
        .all(...params);

      return rows.map((row) => {
        const agentId = String(row.agent_id);
        const seq = Number(row.seq);
        const rawText = String(row.text ?? "");
        const trimmedText = oneline
          ? rawText.replace(/\s+/g, " ").slice(0, 120)
          : truncateText(rawText, 1200).text;
        return {
          agentId,
          sessionTitle: String(row.session_title ?? ""),
          provider: String(row.provider ?? ""),
          seq,
          exchangeIdx: Number(row.exchange_idx ?? 0),
          role: String(row.role) as HistoryRole,
          blockType: String(row.block_type) as HistoryBlockType,
          toolName: String(row.tool_name ?? ""),
          timestamp: String(row.timestamp ?? ""),
          score: Number(row.score ?? 0),
          snippet: String(row.snippet ?? "").replace(/\s+/g, " ").trim(),
          text: trimmedText,
          drillDown: {
            agentId,
            fromSeq: Math.max(0, seq - 2),
            toSeq: seq + 3,
          },
        };
      });
    };

    const runWithAndOrFallback = (
      bucketType: HistoryBlockType | undefined,
      bucketLimit: number,
    ): HistoryRecallHit[] => {
      if (tokens.length <= 2) {
        const strictExpr = sanitizeFtsQuery(query, "and");
        if (strictExpr) {
          const strictHits = runQueryForBucket(strictExpr, bucketType, bucketLimit);
          if (strictHits.length > 0 || tokens.length === 1) {
            return strictHits;
          }
        }
      }
      const orExpr = sanitizeFtsQuery(query, "or");
      return orExpr ? runQueryForBucket(orExpr, bucketType, bucketLimit) : [];
    };

    let selected: HistoryRecallHit[];
    if (options?.blockType || options?.role) {
      selected = runWithAndOrFallback(undefined, limit);
    } else {
      const poolTarget = Math.max(limit * 4, 30);
      const perTypeLimit = Math.max(limit, Math.ceil(poolTarget / PRIMARY_BLOCK_TYPES.length));
      const buckets: HistoryRecallHit[][] = [];

      for (const bt of PRIMARY_BLOCK_TYPES) {
        const bucketHits = runWithAndOrFallback(bt, perTypeLimit);
        if (bucketHits.length > 0) {
          buckets.push(bucketHits);
        }
      }

      if (buckets.length === 0) {
        selected = runWithAndOrFallback("system", limit);
      } else {
        const chosen: HistoryRecallHit[] = [];
        const leftovers: HistoryRecallHit[] = [];
        const baseShare = Math.max(1, Math.floor(limit / buckets.length));

        for (const bucket of buckets) {
          chosen.push(...bucket.slice(0, baseShare));
          leftovers.push(...bucket.slice(baseShare));
        }

        if (chosen.length > limit) {
          chosen.sort((a, b) => a.score - b.score || b.timestamp.localeCompare(a.timestamp));
          selected = chosen.slice(0, limit);
        } else {
          leftovers.sort((a, b) => a.score - b.score || b.timestamp.localeCompare(a.timestamp));
          selected = [...chosen, ...leftovers.slice(0, limit - chosen.length)];
          selected.sort((a, b) => a.score - b.score || b.timestamp.localeCompare(a.timestamp));
        }
      }
    }

    if (!oneline) {
      const exchangeCache = new Map<string, HistoryExchangeContext | undefined>();
      for (const hit of selected) {
        const cacheKey = `${hit.agentId}:${hit.exchangeIdx}:${hit.seq}`;
        if (!exchangeCache.has(cacheKey)) {
          exchangeCache.set(
            cacheKey,
            this.getExchangeContext(db, hit.agentId, hit.exchangeIdx, hit.seq),
          );
        }
        hit.exchange = exchangeCache.get(cacheKey);
      }
    }

    return { query, oneline, hits: selected, totalSessions };
  }

  getTurns(
    projectId: string,
    agentIdOrPrefix: string,
    options?: {
      from?: number;
      to?: number;
      maxChars?: number;
    },
  ): HistoryGetResult {
    const session = this.resolveSession(projectId, agentIdOrPrefix);
    if (!session) {
      throw new Error(`No indexed session found matching "${agentIdOrPrefix}".`);
    }

    const db = this.openDb(projectId);
    const totalRow = db
      .prepare("SELECT COUNT(*) AS cnt FROM entries WHERE agent_id = ?")
      .get(session.agentId);
    const totalEntries = Number(totalRow?.cnt ?? 0);

    if (totalEntries === 0) {
      return {
        session,
        entries: [],
        shownFrom: null,
        shownTo: null,
        totalEntries: 0,
        hasMore: false,
        nextFrom: null,
      };
    }

    const fromSeq = Math.max(0, Math.trunc(options?.from ?? 0));
    const maxTo =
      options?.to !== undefined ? Math.max(fromSeq, Math.trunc(options.to)) : fromSeq + 19;
    const maxChars = clamp(options?.maxChars ?? 24_000, 500, 40_000);

    const rows = db
      .prepare(
        `SELECT * FROM entries
         WHERE agent_id = ? AND seq >= ? AND seq <= ?
         ORDER BY seq ASC`,
      )
      .all(session.agentId, fromSeq, maxTo)
      .map(mapEntryRow);

    const entries: HistoryEntryRecord[] = [];
    let usedChars = 0;
    let budgetExhausted = false;

    for (const row of rows) {
      const len = row.text.length;
      if (entries.length === 0 && len > maxChars) {
        entries.push({
          ...row,
          text: truncateText(row.text, maxChars).text,
        });
        usedChars = maxChars;
        budgetExhausted = true;
        break;
      }
      if (usedChars + len > maxChars) {
        budgetExhausted = true;
        break;
      }
      entries.push(row);
      usedChars += len;
    }

    const shownFrom = entries.length > 0 ? entries[0]!.seq : null;
    const shownTo = entries.length > 0 ? entries[entries.length - 1]!.seq : null;
    const nextCandidate = shownTo !== null ? shownTo + 1 : fromSeq;
    const hasMore =
      (budgetExhausted && nextCandidate < totalEntries) ||
      (shownTo !== null && shownTo + 1 < totalEntries);

    return {
      session,
      entries,
      shownFrom,
      shownTo,
      totalEntries,
      hasMore,
      nextFrom: hasMore ? nextCandidate : null,
    };
  }

  listSessions(
    projectId: string,
    options?: {
      since?: string;
      until?: string;
      provider?: string;
      limit?: number;
      offset?: number;
    },
  ): HistoryListSessionsResult {
    const db = this.openDb(projectId);
    const limit = clamp(options?.limit ?? 25, 1, 100);
    const offset = Math.max(0, Math.trunc(options?.offset ?? 0));
    const since = normalizeSinceDate(options?.since);
    const until = normalizeUntilDate(options?.until);

    const clauses: string[] = [];
    const params: unknown[] = [];

    if (since) {
      clauses.push("last_timestamp >= ?");
      params.push(since);
    }
    if (until) {
      clauses.push("first_timestamp <= ?");
      params.push(until);
    }
    if (options?.provider?.trim()) {
      clauses.push("provider LIKE ? ESCAPE '\\'");
      params.push(`${escapeSqlLike(options.provider.trim())}%`);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const countRow = db
      .prepare(`SELECT COUNT(*) AS cnt FROM sessions ${where}`)
      .get(...params);
    const totalCount = Number(countRow?.cnt ?? 0);

    const rows = db
      .prepare(
        `SELECT * FROM sessions ${where}
         ORDER BY last_timestamp DESC, updated_at DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset)
      .map(mapSessionRow);

    const nextOffset = offset + rows.length < totalCount ? offset + rows.length : null;
    return { sessions: rows, totalCount, nextOffset };
  }

  scanSession(
    projectId: string,
    agentIdOrPrefix: string,
    needle: string,
    options?: {
      from?: number;
      to?: number;
      ignoreCase?: boolean;
      contextChars?: number;
      maxHits?: number;
    },
  ): HistoryScanResult {
    const trimmedNeedle = needle;
    if (!trimmedNeedle) {
      throw new Error("Search needle must be non-empty.");
    }
    const session = this.resolveSession(projectId, agentIdOrPrefix);
    if (!session) {
      throw new Error(`No indexed session found matching "${agentIdOrPrefix}".`);
    }

    const db = this.openDb(projectId);
    const totalRow = db
      .prepare("SELECT COUNT(*) AS cnt FROM entries WHERE agent_id = ?")
      .get(session.agentId);
    const totalEntries = Number(totalRow?.cnt ?? 0);

    const fromSeq = Math.max(0, Math.trunc(options?.from ?? 0));
    const toSeq =
      options?.to !== undefined ? Math.max(fromSeq, Math.trunc(options.to)) : Number.MAX_SAFE_INTEGER;
    const ignoreCase = Boolean(options?.ignoreCase);
    const contextChars = clamp(options?.contextChars ?? 120, 20, 500);
    const maxHits = clamp(options?.maxHits ?? 50, 1, 200);

    const rows = db
      .prepare(
        `SELECT * FROM entries
         WHERE agent_id = ? AND seq >= ? AND seq <= ?
         ORDER BY seq ASC`,
      )
      .all(session.agentId, fromSeq, toSeq)
      .map(mapEntryRow);

    const needleCheck = ignoreCase ? trimmedNeedle.toLowerCase() : trimmedNeedle;
    const hits: HistoryScanHit[] = [];
    let truncated = false;
    let nextFrom: number | null = null;
    let lastScannedSeq: number | null = null;

    for (const row of rows) {
      const haystack = ignoreCase ? row.text.toLowerCase() : row.text;
      let cursor = 0;
      let entryMatched = false;

      while (cursor < haystack.length) {
        const matchIdx = haystack.indexOf(needleCheck, cursor);
        if (matchIdx === -1) break;

        if (hits.length >= maxHits) {
          truncated = true;
          nextFrom = entryMatched ? row.seq + 1 : row.seq;
          break;
        }

        const start = Math.max(0, matchIdx - contextChars);
        const end = Math.min(row.text.length, matchIdx + trimmedNeedle.length + contextChars);
        const prefix = start > 0 ? "…" : "";
        const suffix = end < row.text.length ? "…" : "";
        const excerpt = `${prefix}${row.text.slice(start, end)}${suffix}`.slice(0, EXCERPT_MAX_CHARS);

        hits.push({
          seq: row.seq,
          role: row.role,
          blockType: row.blockType,
          toolName: row.toolName,
          timestamp: row.timestamp,
          excerpt,
          drillDown: {
            agentId: session.agentId,
            fromSeq: Math.max(0, row.seq - 2),
            toSeq: row.seq + 3,
          },
        });
        entryMatched = true;
        cursor = matchIdx + Math.max(1, trimmedNeedle.length);
      }

      if (truncated) break;
      lastScannedSeq = row.seq;
    }

    return {
      session,
      needle: trimmedNeedle,
      ignoreCase,
      scannedFrom: rows.length > 0 ? rows[0]!.seq : null,
      scannedTo: lastScannedSeq ?? (rows.length > 0 ? rows[rows.length - 1]!.seq : null),
      totalEntries,
      hits,
      truncated,
      nextFrom: truncated && nextFrom !== null && nextFrom < totalEntries ? nextFrom : null,
    };
  }

  sketchSession(
    projectId: string,
    agentIdOrPrefix: string,
    options?: {
      units?: number;
      maxChars?: number;
      from?: number;
      to?: number;
    },
  ): HistorySketchResult {
    const session = this.resolveSession(projectId, agentIdOrPrefix);
    if (!session) {
      throw new Error(`No indexed session found matching "${agentIdOrPrefix}".`);
    }

    const db = this.openDb(projectId);
    const totalRow = db
      .prepare("SELECT COUNT(*) AS cnt FROM entries WHERE agent_id = ?")
      .get(session.agentId);
    const totalEntries = Number(totalRow?.cnt ?? 0);

    const unitsLimit = clamp(options?.units ?? 8, 2, 30);
    const maxChars = clamp(options?.maxChars ?? 8_000, 1_000, 40_000);
    const fromSeq = Math.max(0, Math.trunc(options?.from ?? 0));
    const toSeq =
      options?.to !== undefined ? Math.max(fromSeq, Math.trunc(options.to)) : Number.MAX_SAFE_INTEGER;

    const rows = db
      .prepare(
        `SELECT * FROM entries
         WHERE agent_id = ? AND seq >= ? AND seq <= ?
         ORDER BY seq ASC`,
      )
      .all(session.agentId, fromSeq, toSeq)
      .map(mapEntryRow);

    if (rows.length === 0) {
      return {
        session,
        units: [],
        sampledCount: 0,
        totalEntries,
        rangeFrom: null,
        rangeTo: null,
        totalChars: 0,
      };
    }

    const pickedIndices: number[] = [];
    const pickedSet = new Set<number>();
    const seenNormalized = new Set<string>();

    const tryPick = (idx: number): boolean => {
      if (idx < 0 || idx >= rows.length || pickedSet.has(idx)) return false;
      const entry = rows[idx]!;
      const norm = entry.text.trim().replace(/\s+/g, " ").toLowerCase();
      if (!norm) return false;
      const dedupeKey = norm.slice(0, 160);
      if (seenNormalized.has(dedupeKey)) return false;
      pickedSet.add(idx);
      seenNormalized.add(dedupeKey);
      pickedIndices.push(idx);
      return true;
    };

    // 1. Always anchor with opening user ask (or first entry) and final assistant conclusion (or last entry)
    const firstUserIdx = rows.findIndex((r) => r.blockType === "user_text" && r.text.trim().length > 0);
    tryPick(firstUserIdx !== -1 ? firstUserIdx : 0);

    let lastAssistantIdx = -1;
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      if (rows[i]!.blockType === "assistant_text" && rows[i]!.text.trim().length > 0) {
        lastAssistantIdx = i;
        break;
      }
    }
    tryPick(lastAssistantIdx !== -1 ? lastAssistantIdx : rows.length - 1);

    // 2. Sample substantive interior turns evenly (prioritizing prose over noisy tool outputs)
    const eligibleInterior: number[] = [];
    for (let i = 0; i < rows.length; i += 1) {
      if (pickedSet.has(i)) continue;
      const r = rows[i]!;
      if (r.text.trim().length < 12) continue;
      if (r.blockType === "user_text" || r.blockType === "assistant_text") {
        eligibleInterior.push(i);
      }
    }
    if (eligibleInterior.length < unitsLimit - pickedIndices.length) {
      for (let i = 0; i < rows.length; i += 1) {
        if (pickedSet.has(i) || eligibleInterior.includes(i)) continue;
        if (rows[i]!.text.trim().length >= 24) {
          eligibleInterior.push(i);
        }
      }
      eligibleInterior.sort((a, b) => a - b);
    }

    const remainingSlots = Math.max(0, unitsLimit - pickedIndices.length);
    if (remainingSlots > 0 && eligibleInterior.length > 0) {
      if (eligibleInterior.length <= remainingSlots) {
        for (const idx of eligibleInterior) {
          if (pickedIndices.length >= unitsLimit) break;
          tryPick(idx);
        }
      } else {
        const step = eligibleInterior.length / remainingSlots;
        for (let k = 0; k < remainingSlots; k += 1) {
          if (pickedIndices.length >= unitsLimit) break;
          const idx = eligibleInterior[Math.min(eligibleInterior.length - 1, Math.floor(k * step + step / 2))]!;
          tryPick(idx);
        }
      }
    }

    pickedIndices.sort((a, b) => a - b);

    const perUnitBudget = Math.max(240, Math.floor(maxChars / Math.max(1, pickedIndices.length)));
    const units: HistorySketchUnit[] = [];
    let totalChars = 0;

    for (const idx of pickedIndices) {
      const entry = rows[idx]!;
      const available = maxChars - totalChars;
      if (available < 120) break;
      const cap = Math.min(perUnitBudget, available);
      const { text, truncated } = truncateText(entry.text.trim(), cap);
      totalChars += text.length;
      units.push({
        seq: entry.seq,
        role: entry.role,
        blockType: entry.blockType,
        toolName: entry.toolName,
        timestamp: entry.timestamp,
        text,
        truncated,
        drillDown: {
          agentId: session.agentId,
          fromSeq: Math.max(0, entry.seq - 2),
          toSeq: entry.seq + 3,
        },
      });
    }

    return {
      session,
      units,
      sampledCount: units.length,
      totalEntries,
      rangeFrom: rows[0]!.seq,
      rangeTo: rows[rows.length - 1]!.seq,
      totalChars,
    };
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
