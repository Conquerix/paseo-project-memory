import type { PluginNotifications } from "@getpaseo/plugin/server";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { DEFAULT_SYNC_DEBOUNCE_SEC } from "../shared/constants.js";
import {
  type SourceRef,
  type TeamSyncBlockedFile,
  type TeamSyncConfig,
  type TeamSyncConflict,
  type TeamSyncState,
  TeamSyncStateSchema,
  type WikiFrontmatter,
} from "../shared/schemas.js";
import { stripWikiMapBlock } from "../shared/wiki-links.js";
import type { MemoryEventBus } from "./event-bus.js";
import { parseWikiPage, serializeWikiPage } from "./frontmatter.js";
import type { MutationEngine } from "./mutation-engine.js";
import { assertInside, validatePageKey, validateSectionName } from "./paths.js";
import {
  reattachLocalSources,
  sanitizePlainTextForExport,
  sanitizeWikiPageForExport,
  scanTextForSecrets,
} from "./secrets-gate.js";
import type { SearchIndex } from "./search-index.js";
import {
  applyWikiMapToHome,
  readFileIfExists,
  renderDefaultHomeTemplate,
  type StoredWikiPage,
  WikiStore,
  writeFileAtomic,
} from "./wiki-store.js";

const execFileAsync = promisify(execFile);

const BRANCH_NAME_RE = /^[A-Za-z0-9._/-]{1,120}$/;

export interface TeamSyncDeps {
  wikiStore: WikiStore;
  searchIndex: SearchIndex;
  mutationEngine: MutationEngine;
  events: MemoryEventBus;
  notifications?: PluginNotifications | null;
  homeDir?: string;
}

interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

function ensureTrailingNewline(text: string): string {
  if (!text) return "";
  return text.endsWith("\n") ? text : `${text}\n`;
}

function validateRemoteUrl(rawUrl: string): string {
  const url = rawUrl.trim();
  if (!url) {
    throw new Error("Git remote URL is empty.");
  }
  if (url.startsWith("-") || /[\r\n\0]/.test(url)) {
    throw new Error("Invalid Git remote URL.");
  }
  return url;
}

function validateBranchName(rawBranch: string): string {
  const branch = rawBranch.trim();
  if (
    !branch ||
    !BRANCH_NAME_RE.test(branch) ||
    branch.includes("..") ||
    branch.startsWith("/") ||
    branch.endsWith("/") ||
    branch.startsWith("-") ||
    branch.endsWith(".lock")
  ) {
    throw new Error(`Invalid Git branch name: "${rawBranch}"`);
  }
  return branch;
}

function parseSyncPageRelPath(
  relPath: string,
): { key: string; section: string; slug: string } | null {
  if (!relPath.endsWith(".md") || !relPath.includes("/")) return null;
  try {
    return validatePageKey(relPath);
  } catch {
    return null;
  }
}

function sectionFromRelPath(relPath: string): string | null {
  const idx = relPath.indexOf("/");
  if (idx <= 0) return null;
  return relPath.slice(0, idx).toLowerCase();
}

function mergeStringSet3Way(
  base: readonly string[],
  local: readonly string[],
  remote: readonly string[],
): string[] {
  const baseSet = new Set(base);
  const localSet = new Set(local);
  const remoteSet = new Set(remote);
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (val: string) => {
    if (!seen.has(val)) {
      seen.add(val);
      out.push(val);
    }
  };
  for (const val of remote) {
    if (!baseSet.has(val) || localSet.has(val)) {
      push(val);
    }
  }
  for (const val of local) {
    if (!baseSet.has(val) || remoteSet.has(val)) {
      push(val);
    }
  }
  return out;
}

function mergeScalar3Way<T>(base: T, local: T, remote: T): { ok: true; value: T } | { ok: false } {
  if (local === remote) return { ok: true, value: remote };
  if (local === base) return { ok: true, value: remote };
  if (remote === base) return { ok: true, value: local };
  return { ok: false };
}

function mergeSourcesUnion(
  base: readonly SourceRef[],
  local: readonly SourceRef[],
  remote: readonly SourceRef[],
): SourceRef[] {
  const byKey = new Map<string, SourceRef>();
  for (const src of [...base, ...remote, ...local]) {
    const k = `${src.actor}\0${src.timestamp}`;
    if (!byKey.has(k)) {
      byKey.set(k, { actor: src.actor, timestamp: src.timestamp });
    }
  }
  return [...byKey.values()]
    .sort((a, b) => a.timestamp.localeCompare(b.timestamp))
    .slice(-25);
}

function pickEarlierIso(a: string, b: string): string {
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (Number.isFinite(ta) && Number.isFinite(tb)) {
    return ta <= tb ? a : b;
  }
  return a <= b ? a : b;
}

function pickLaterIso(a: string, b: string): string {
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (Number.isFinite(ta) && Number.isFinite(tb)) {
    return ta >= tb ? a : b;
  }
  return a >= b ? a : b;
}

function mergeSourcesLists(
  existing: readonly SourceRef[],
  extra: readonly SourceRef[],
): SourceRef[] {
  const result = [...existing];
  const seen = new Set(
    existing.map(
      (s) =>
        `${s.actor}\0${s.timestamp}\0${s.agentId ?? ""}\0${s.fromSeq ?? ""}\0${s.toSeq ?? ""}`,
    ),
  );
  for (const src of extra) {
    const key = `${src.actor}\0${src.timestamp}\0${src.agentId ?? ""}\0${src.fromSeq ?? ""}\0${src.toSeq ?? ""}`;
    if (!seen.has(key)) {
      seen.add(key);
      result.push(src);
    }
  }
  return result.slice(-25);
}

export class TeamSyncManager {
  private readonly inFlight = new Map<string, Promise<TeamSyncState>>();
  private readonly debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly applyingPull = new Set<string>();
  private intervalTimer: ReturnType<typeof setInterval> | null = null;
  private startupTimer: ReturnType<typeof setTimeout> | null = null;
  private unsubEvents: (() => void) | null = null;
  private periodicTicking = false;

  constructor(private readonly deps: TeamSyncDeps) {}

  private async runGit(
    cwd: string,
    args: string[],
    allowExitCodes: readonly number[] = [0],
  ): Promise<GitResult> {
    try {
      const res = await execFileAsync("git", args, {
        cwd,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          GIT_ASKPASS: "",
        },
        maxBuffer: 10 * 1024 * 1024,
      });
      return {
        code: 0,
        stdout: String(res.stdout ?? ""),
        stderr: String(res.stderr ?? ""),
      };
    } catch (err) {
      const execErr = err as {
        code?: number | string;
        stdout?: string;
        stderr?: string;
        message?: string;
      };
      const code = typeof execErr.code === "number" ? execErr.code : -1;
      if (allowExitCodes.includes(code)) {
        return {
          code,
          stdout: String(execErr.stdout ?? ""),
          stderr: String(execErr.stderr ?? ""),
        };
      }
      const stderr = String(execErr.stderr ?? "").trim();
      const stdout = String(execErr.stdout ?? "").trim();
      throw new Error(stderr || stdout || execErr.message || `git ${args[0]} failed`);
    }
  }

  private async mergeText3Way(
    localText: string,
    baseText: string,
    remoteText: string,
  ): Promise<{ clean: boolean; merged: string }> {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pm-merge-"));
    try {
      const localPath = path.join(tmpDir, "local.md");
      const basePath = path.join(tmpDir, "base.md");
      const remotePath = path.join(tmpDir, "remote.md");
      await writeFileAtomic(localPath, ensureTrailingNewline(normalizeNewlines(localText)));
      await writeFileAtomic(basePath, ensureTrailingNewline(normalizeNewlines(baseText)));
      await writeFileAtomic(remotePath, ensureTrailingNewline(normalizeNewlines(remoteText)));

      const allowCodes = Array.from({ length: 127 }, (_, i) => i);
      const res = await this.runGit(tmpDir, ["merge-file", "-p", localPath, basePath, remotePath], allowCodes);
      return {
        clean: res.code === 0,
        merged: res.stdout,
      };
    } finally {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  private async mergeWikiPage3Way(input: {
    section: string;
    slug: string;
    baseRaw?: string;
    localRaw: string;
    remoteRaw: string;
  }): Promise<{ clean: true; mergedRaw: string } | { clean: false }> {
    const parsedL = parseWikiPage(input.localRaw, { section: input.section, slug: input.slug });
    const parsedR = parseWikiPage(input.remoteRaw, { section: input.section, slug: input.slug });
    const parsedB = input.baseRaw
      ? parseWikiPage(input.baseRaw, { section: input.section, slug: input.slug })
      : null;

    if (!parsedB) {
      if (normalizeNewlines(input.localRaw) === normalizeNewlines(input.remoteRaw)) {
        return { clean: true, mergedRaw: input.remoteRaw };
      }
      return { clean: false };
    }

    const bodyMerge = await this.mergeText3Way(parsedL.body, parsedB.body, parsedR.body);
    if (!bodyMerge.clean) {
      return { clean: false };
    }

    const title = mergeScalar3Way(
      parsedB.frontmatter.title,
      parsedL.frontmatter.title,
      parsedR.frontmatter.title,
    );
    const kind = mergeScalar3Way(
      parsedB.frontmatter.kind,
      parsedL.frontmatter.kind,
      parsedR.frontmatter.kind,
    );
    const status = mergeScalar3Way(
      parsedB.frontmatter.status,
      parsedL.frontmatter.status,
      parsedR.frontmatter.status,
    );
    const pinned = mergeScalar3Way(
      parsedB.frontmatter.pinned,
      parsedL.frontmatter.pinned,
      parsedR.frontmatter.pinned,
    );
    const confidence = mergeScalar3Way(
      parsedB.frontmatter.confidence,
      parsedL.frontmatter.confidence,
      parsedR.frontmatter.confidence,
    );
    const summary = mergeScalar3Way(
      parsedB.frontmatter.summary,
      parsedL.frontmatter.summary,
      parsedR.frontmatter.summary,
    );
    const supersededBy = mergeScalar3Way(
      parsedB.frontmatter.superseded_by,
      parsedL.frontmatter.superseded_by,
      parsedR.frontmatter.superseded_by,
    );

    if (
      !title.ok ||
      !kind.ok ||
      !status.ok ||
      !pinned.ok ||
      !confidence.ok ||
      !summary.ok ||
      !supersededBy.ok
    ) {
      return { clean: false };
    }

    const mergedFm: WikiFrontmatter = {
      title: title.value,
      section: input.section,
      kind: kind.value,
      status: status.value,
      pinned: pinned.value,
      confidence: confidence.value,
      summary: summary.value,
      tags: mergeStringSet3Way(
        parsedB.frontmatter.tags,
        parsedL.frontmatter.tags,
        parsedR.frontmatter.tags,
      ),
      refs: mergeStringSet3Way(
        parsedB.frontmatter.refs,
        parsedL.frontmatter.refs,
        parsedR.frontmatter.refs,
      ),
      valid_from: pickEarlierIso(
        parsedL.frontmatter.valid_from,
        parsedR.frontmatter.valid_from,
      ),
      last_verified_at: pickLaterIso(
        parsedL.frontmatter.last_verified_at,
        parsedR.frontmatter.last_verified_at,
      ),
      superseded_by: supersededBy.value,
      sources: mergeSourcesUnion(
        parsedB.frontmatter.sources,
        parsedL.frontmatter.sources,
        parsedR.frontmatter.sources,
      ),
    };

    const mergedRaw = serializeWikiPage(mergedFm, bodyMerge.merged.trimEnd());
    return { clean: true, mergedRaw };
  }

  private async loadState(projectId: string): Promise<TeamSyncState> {
    const raw = await readFileIfExists(this.deps.wikiStore.paths.syncStateFile(projectId));
    if (!raw) return TeamSyncStateSchema.parse({});
    try {
      return TeamSyncStateSchema.parse(JSON.parse(raw));
    } catch {
      return TeamSyncStateSchema.parse({});
    }
  }

  private async saveState(projectId: string, state: TeamSyncState): Promise<void> {
    await writeFileAtomic(
      this.deps.wikiStore.paths.syncStateFile(projectId),
      JSON.stringify(state, null, 2) + "\n",
    );
  }

  async getStatus(
    projectId: string,
  ): Promise<{ config: TeamSyncConfig; state: TeamSyncState }> {
    const config = await this.deps.wikiStore.readProjectConfig(projectId);
    const state = await this.loadState(projectId);
    return { config: config.sync, state };
  }

  async getCachedState(projectId: string): Promise<TeamSyncState> {
    return this.loadState(projectId);
  }

  private async readBaseFiles(
    projectId: string,
    baseHashes: Readonly<Record<string, string>>,
    excludedSet: ReadonlySet<string>,
  ): Promise<Map<string, string>> {
    const baseDir = this.deps.wikiStore.paths.syncBaseDir(projectId);
    const files = new Map<string, string>();
    for (const relPath of Object.keys(baseHashes)) {
      const sec = sectionFromRelPath(relPath);
      if (sec && excludedSet.has(sec)) continue;
      try {
        const target = assertInside(baseDir, path.join(baseDir, relPath));
        const raw = await readFileIfExists(target);
        if (raw !== null) {
          files.set(relPath, normalizeNewlines(raw));
        }
      } catch {
        // ignore invalid base path
      }
    }
    return files;
  }

  private async readRemoteFiles(
    syncRepoDir: string,
    syncInstructions: boolean,
    excludedSet: ReadonlySet<string>,
  ): Promise<{ files: Map<string, string>; rawHomeFile: string | null }> {
    const files = new Map<string, string>();

    const rawHome = await readFileIfExists(path.join(syncRepoDir, "HOME.md"));
    if (rawHome !== null) {
      const stripped = stripWikiMapBlock(rawHome);
      const prose = stripped.trim() ? `${stripped.trimEnd()}\n` : "";
      files.set("HOME.md", normalizeNewlines(prose));
    }

    if (syncInstructions) {
      const rawInst = await readFileIfExists(path.join(syncRepoDir, "INSTRUCTIONS.md"));
      if (rawInst !== null) {
        files.set("INSTRUCTIONS.md", normalizeNewlines(rawInst));
      }
    }

    try {
      const entries = await readdir(syncRepoDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name === ".git") continue;
        let section: string;
        try {
          section = validateSectionName(entry.name);
        } catch {
          continue;
        }
        if (excludedSet.has(section)) continue;
        const secDir = path.join(syncRepoDir, entry.name);
        const pageEntries = await readdir(secDir, { withFileTypes: true });
        for (const pageEntry of pageEntries) {
          if (!pageEntry.isFile() || !pageEntry.name.endsWith(".md")) continue;
          const slug = pageEntry.name.slice(0, -3).toLowerCase();
          try {
            const parsed = validatePageKey(`${section}/${slug}`);
            const raw = await readFile(path.join(secDir, pageEntry.name), "utf8");
            files.set(`${parsed.key}.md`, normalizeNewlines(raw));
          } catch {
            // skip invalid page filenames
          }
        }
      }
    } catch {
      // ignore missing dirs
    }

    return { files, rawHomeFile: rawHome };
  }

  private async ensureSyncRepoCheckedOut(
    projectId: string,
    remoteUrl: string,
    branch: string,
    state: TeamSyncState,
  ): Promise<{ syncRepoDir: string; remoteBranchExists: boolean; nextState: TeamSyncState }> {
    const syncRepoDir = this.deps.wikiStore.paths.syncRepoDir(projectId);
    await mkdir(syncRepoDir, { recursive: true });

    let nextState = state;
    let isGitRepo = false;
    try {
      const gitStat = await stat(path.join(syncRepoDir, ".git"));
      isGitRepo = gitStat.isDirectory() || gitStat.isFile();
    } catch {
      isGitRepo = false;
    }

    if (!isGitRepo) {
      await this.runGit(syncRepoDir, ["init", "-b", branch]);
    }

    await this.runGit(syncRepoDir, ["config", "user.name", "Paseo Project Memory"]);
    await this.runGit(syncRepoDir, ["config", "user.email", "project-memory@paseo.local"]);

    const originRes = await this.runGit(syncRepoDir, ["remote", "get-url", "origin"], [0, 2, 128]);
    const currentOrigin = originRes.code === 0 ? originRes.stdout.trim() : "";

    if (!currentOrigin) {
      await this.runGit(syncRepoDir, ["remote", "add", "origin", "--", remoteUrl]);
    } else if (currentOrigin !== remoteUrl) {
      await this.runGit(syncRepoDir, ["remote", "set-url", "origin", "--", remoteUrl]);
      await rm(this.deps.wikiStore.paths.syncBaseDir(projectId), {
        recursive: true,
        force: true,
      });
      nextState = {
        ...nextState,
        baseHashes: {},
      };
    }

    const lsRemote = await this.runGit(syncRepoDir, [
      "ls-remote",
      "--heads",
      "origin",
      `refs/heads/${branch}`,
    ]);
    const remoteBranchExists = lsRemote.stdout.trim().length > 0;

    if (remoteBranchExists) {
      await this.runGit(syncRepoDir, ["fetch", "origin", branch]);
      await this.runGit(syncRepoDir, ["checkout", "-B", branch, `origin/${branch}`]);
      await this.runGit(syncRepoDir, ["clean", "-fd"]);
    } else {
      await this.runGit(syncRepoDir, ["symbolic-ref", "HEAD", `refs/heads/${branch}`]);
      await this.runGit(syncRepoDir, ["clean", "-fd"]);
    }

    return { syncRepoDir, remoteBranchExists, nextState };
  }

  private async clearSyncRepoCleanWorkingTree(syncRepoDir: string, branch: string): Promise<void> {
    await this.runGit(syncRepoDir, ["reset", "--hard"], [0, 128]);
    await this.runGit(syncRepoDir, ["clean", "-fd"]);
    await this.runGit(syncRepoDir, ["checkout", "-B", branch], [0, 1, 128]);
  }

  async syncProject(projectId: string): Promise<TeamSyncState> {
    const existing = this.inFlight.get(projectId);
    if (existing) return existing;

    const promise = this.runSyncInternal(projectId).finally(() => {
      if (this.inFlight.get(projectId) === promise) {
        this.inFlight.delete(projectId);
      }
    });
    this.inFlight.set(projectId, promise);
    return promise;
  }

  private async runSyncInternal(projectId: string): Promise<TeamSyncState> {
    const config = await this.deps.wikiStore.readProjectConfig(projectId);
    const prevState = await this.loadState(projectId);

    if (!config.sync.enabled || !config.sync.remoteUrl.trim()) {
      return prevState;
    }

    let remoteUrl: string;
    let branch: string;
    try {
      remoteUrl = validateRemoteUrl(config.sync.remoteUrl);
      branch = validateBranchName(config.sync.branch);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const errState = TeamSyncStateSchema.parse({
        ...prevState,
        lastStatus: "error",
        lastError: msg,
        lastSummary: msg,
      });
      await this.saveState(projectId, errState);
      this.deps.events.emit({ type: "sync_changed", projectId });
      return errState;
    }

    const excludedSet = new Set(
      config.sync.excludedSections.map((s) => s.trim().toLowerCase()).filter(Boolean),
    );
    const sanitizeOpts = {
      projectRootPath: config.rootPath,
      homeDir: this.deps.homeDir,
    };

    try {
      let currentState = prevState;

      for (let attempt = 0; attempt < 3; attempt += 1) {
        const { syncRepoDir, remoteBranchExists, nextState } =
          await this.ensureSyncRepoCheckedOut(projectId, remoteUrl, branch, currentState);
        currentState = nextState;

        let pulledCount = 0;
        let pushedCount = 0;
        let localPagesTouched = false;
        let localHomeProseTouched = false;
        let queuedConflicts: TeamSyncConflict[] = [];
        const blockedFiles: TeamSyncBlockedFile[] = [];

        const nextBaseFiles = new Map<string, string>();
        let nextLocalSources: Record<string, SourceRef[]> = {};
        let remoteTargetFiles = new Map<string, string>();

        await this.deps.wikiStore.withProjectLock(projectId, async () => {
          const freshConfig = await this.deps.wikiStore.ensureProjectInitializedUnlocked(projectId);
          const projectName = freshConfig.displayName ?? projectId;

          const { files: remoteFiles, rawHomeFile } = await this.readRemoteFiles(
            syncRepoDir,
            freshConfig.sync.syncInstructions,
            excludedSet,
          );
          const baseFiles = await this.readBaseFiles(
            projectId,
            currentState.baseHashes,
            excludedSet,
          );

          const localRawByRelPath = new Map<string, string>();
          const localExportByRelPath = new Map<string, string>();
          const localRichSourcesByPageKey = new Map<string, SourceRef[]>();

          const rawHome =
            (await readFileIfExists(this.deps.wikiStore.paths.homeFile(projectId))) ?? "";
          const strippedLocalHome = stripWikiMapBlock(rawHome);
          const sanitizedLocalHome = sanitizePlainTextForExport(strippedLocalHome, sanitizeOpts);
          const normalizedLocalHome = sanitizedLocalHome.trim()
            ? `${sanitizedLocalHome.trimEnd()}\n`
            : "";
          localRawByRelPath.set("HOME.md", rawHome);
          localExportByRelPath.set("HOME.md", normalizedLocalHome);

          if (freshConfig.sync.syncInstructions) {
            const rawInst = normalizeNewlines(
              (await readFileIfExists(this.deps.wikiStore.paths.instructionsFile(projectId))) ?? "",
            );
            const sanitizedInst = sanitizePlainTextForExport(rawInst, sanitizeOpts);
            if (
              sanitizedInst.length > 0 ||
              remoteFiles.has("INSTRUCTIONS.md") ||
              baseFiles.has("INSTRUCTIONS.md")
            ) {
              localRawByRelPath.set("INSTRUCTIONS.md", rawInst);
              localExportByRelPath.set("INSTRUCTIONS.md", sanitizedInst);
            }
          }

          const localPages = await this.deps.wikiStore.listPagesUnlocked(projectId, {
            includeArchived: true,
          });
          for (const page of localPages) {
            if (excludedSet.has(page.section)) continue;
            const relPath = `${page.key}.md`;
            const { exportedRaw, localRichSources } = sanitizeWikiPageForExport(page.raw, {
              section: page.section,
              slug: page.slug,
              ...sanitizeOpts,
            });
            localRawByRelPath.set(relPath, page.raw);
            localExportByRelPath.set(relPath, normalizeNewlines(exportedRaw));
            localRichSourcesByPageKey.set(page.key, localRichSources);
          }

          const allRelPaths = new Set<string>([
            ...remoteFiles.keys(),
            ...localExportByRelPath.keys(),
            ...baseFiles.keys(),
          ]);

          const desiredRemoteFiles = new Map<string, string>();
          const localWrites = new Map<string, string>();
          const localDeletions = new Set<string>();

          const reattachForPage = (relPath: string, sanitizedRaw: string): string => {
            const pageRef = parseSyncPageRelPath(relPath);
            if (!pageRef) return sanitizedRaw;
            const priorRich = mergeSourcesLists(
              currentState.localSources[pageRef.key] ?? [],
              localRichSourcesByPageKey.get(pageRef.key) ?? [],
            );
            if (priorRich.length === 0) return sanitizedRaw;
            const parsed = parseWikiPage(sanitizedRaw, {
              section: pageRef.section,
              slug: pageRef.slug,
            });
            const reattached = reattachLocalSources(parsed.frontmatter.sources, priorRich);
            return serializeWikiPage(
              { ...parsed.frontmatter, section: pageRef.section, sources: reattached },
              parsed.body,
            );
          };

          const queueConflict = async (
            relPath: string,
            remoteContent: string,
            localContentForInbox: string,
          ) => {
            const pageRef = parseSyncPageRelPath(relPath);
            const targetPath = pageRef ? pageRef.key : relPath;
            const remoteForInbox = pageRef
              ? reattachForPage(relPath, remoteContent)
              : remoteContent;
            const item = await this.deps.mutationEngine.queueSyncConflictItemUnlocked(projectId, {
              projectName,
              targetPath,
              remoteRaw: remoteForInbox,
              localRaw: localContentForInbox,
            });
            queuedConflicts.push({
              filePath: targetPath,
              inboxItemId: item.id,
              detectedAt: item.createdAt,
            });
          };

          for (const relPath of allRelPaths) {
            const L = localExportByRelPath.get(relPath);
            const R = remoteFiles.get(relPath);
            const B = baseFiles.get(relPath);
            const hL = L !== undefined ? sha256(L) : undefined;
            const hR = R !== undefined ? sha256(R) : undefined;
            const hB = B !== undefined ? sha256(B) : undefined;

            if (L === undefined && R === undefined) {
              continue;
            }

            if (L !== undefined && R === undefined) {
              if (hB === undefined) {
                // New local file -> push to remote
                desiredRemoteFiles.set(relPath, L);
                nextBaseFiles.set(relPath, L);
              } else if (hL === hB) {
                // Deleted on remote, untouched locally -> delete locally
                localDeletions.add(relPath);
              } else {
                // Deleted on remote, modified locally -> keep remote outcome (deleted) + queue restore conflict
                localDeletions.add(relPath);
                await queueConflict(relPath, "", localRawByRelPath.get(relPath) ?? L);
              }
              continue;
            }

            if (L === undefined && R !== undefined) {
              if (hB === undefined) {
                // New remote file -> pull to local
                localWrites.set(relPath, R);
                desiredRemoteFiles.set(relPath, R);
                nextBaseFiles.set(relPath, R);
              } else if (hR === hB) {
                // Deleted locally, untouched remotely -> delete remotely
                // (omitted from desiredRemoteFiles -> removed from sync-repo)
              } else {
                // Deleted locally, modified remotely -> pull remote version
                localWrites.set(relPath, R);
                desiredRemoteFiles.set(relPath, R);
                nextBaseFiles.set(relPath, R);
              }
              continue;
            }

            // Both L and R exist
            const LStr = L!;
            const RStr = R!;

            if (hL === hR) {
              desiredRemoteFiles.set(relPath, RStr);
              nextBaseFiles.set(relPath, RStr);
              continue;
            }

            if (hB !== undefined && hL === hB) {
              // Fast-forward pull from remote
              localWrites.set(relPath, RStr);
              desiredRemoteFiles.set(relPath, RStr);
              nextBaseFiles.set(relPath, RStr);
              continue;
            }

            if (hB !== undefined && hR === hB) {
              // Fast-forward push from local
              desiredRemoteFiles.set(relPath, LStr);
              nextBaseFiles.set(relPath, LStr);
              continue;
            }

            // Both sides changed (or first sync with differing L and R)
            if (relPath === "HOME.md" && hB === undefined) {
              const defaultTemplates = new Set(
                [freshConfig.displayName ?? "", projectId]
                  .filter(Boolean)
                  .map((name) => {
                    const stripped = sanitizePlainTextForExport(
                      stripWikiMapBlock(renderDefaultHomeTemplate(name)),
                      sanitizeOpts,
                    ).trim();
                    return stripped ? `${stripped}\n` : "";
                  }),
              );
              if (defaultTemplates.has(LStr)) {
                localWrites.set(relPath, RStr);
                desiredRemoteFiles.set(relPath, RStr);
                nextBaseFiles.set(relPath, RStr);
                continue;
              }
              if (defaultTemplates.has(RStr)) {
                desiredRemoteFiles.set(relPath, LStr);
                nextBaseFiles.set(relPath, LStr);
                continue;
              }
            }

            if (relPath === "INSTRUCTIONS.md" && hB === undefined) {
              if (LStr.trim() === "") {
                localWrites.set(relPath, RStr);
                desiredRemoteFiles.set(relPath, RStr);
                nextBaseFiles.set(relPath, RStr);
                continue;
              }
              if (RStr.trim() === "") {
                desiredRemoteFiles.set(relPath, LStr);
                nextBaseFiles.set(relPath, LStr);
                continue;
              }
            }

            const pageRef = parseSyncPageRelPath(relPath);
            if (pageRef) {
              const merged = await this.mergeWikiPage3Way({
                section: pageRef.section,
                slug: pageRef.slug,
                baseRaw: B,
                localRaw: LStr,
                remoteRaw: RStr,
              });
              if (merged.clean) {
                localWrites.set(relPath, merged.mergedRaw);
                desiredRemoteFiles.set(relPath, merged.mergedRaw);
                nextBaseFiles.set(relPath, merged.mergedRaw);
              } else {
                localWrites.set(relPath, RStr);
                desiredRemoteFiles.set(relPath, RStr);
                nextBaseFiles.set(relPath, RStr);
                await queueConflict(relPath, RStr, localRawByRelPath.get(relPath) ?? LStr);
              }
            } else {
              const mergeRes = await this.mergeText3Way(LStr, B ?? "", RStr);
              if (mergeRes.clean) {
                localWrites.set(relPath, mergeRes.merged);
                desiredRemoteFiles.set(relPath, mergeRes.merged);
                nextBaseFiles.set(relPath, mergeRes.merged);
              } else {
                localWrites.set(relPath, RStr);
                desiredRemoteFiles.set(relPath, RStr);
                nextBaseFiles.set(relPath, RStr);
                await queueConflict(relPath, RStr, localRawByRelPath.get(relPath) ?? LStr);
              }
            }
          }

          // Fail-closed secrets gate on all outgoing remote mutations
          remoteTargetFiles = new Map<string, string>();
          for (const [relPath, desiredContent] of desiredRemoteFiles.entries()) {
            const remoteContent = remoteFiles.get(relPath);
            if (desiredContent === remoteContent) {
              remoteTargetFiles.set(relPath, desiredContent);
              continue;
            }

            const findings = scanTextForSecrets(
              relPath,
              desiredContent,
              freshConfig.sync.allowlistedFingerprints,
            );
            if (findings.length > 0) {
              blockedFiles.push({ filePath: relPath, findings });
              if (remoteContent !== undefined) {
                remoteTargetFiles.set(relPath, remoteContent);
              }
              if (B_Fallback(baseFiles, relPath) !== undefined) {
                nextBaseFiles.set(relPath, B_Fallback(baseFiles, relPath)!);
              } else {
                nextBaseFiles.delete(relPath);
              }
            } else {
              remoteTargetFiles.set(relPath, desiredContent);
              pushedCount += 1;
            }
          }

          // Count remote deletions initiated by local deletions
          for (const relPath of remoteFiles.keys()) {
            if (!desiredRemoteFiles.has(relPath)) {
              pushedCount += 1;
            }
          }

          // Reconcile sync-repo non-HOME files
          for (const relPath of remoteFiles.keys()) {
            if (relPath === "HOME.md") continue;
            if (!remoteTargetFiles.has(relPath)) {
              const target = assertInside(syncRepoDir, path.join(syncRepoDir, relPath));
              await rm(target, { force: true });
            }
          }
          for (const [relPath, content] of remoteTargetFiles.entries()) {
            if (relPath === "HOME.md") continue;
            if (remoteFiles.get(relPath) === content) continue;
            const target = assertInside(syncRepoDir, path.join(syncRepoDir, relPath));
            await writeFileAtomic(target, content);
          }

          // Deterministically regenerate sync-repo/HOME.md from final synced pages + clean HOME prose
          const finalSyncedPages: StoredWikiPage[] = [];
          for (const [relPath, content] of remoteTargetFiles.entries()) {
            const pageRef = parseSyncPageRelPath(relPath);
            if (!pageRef) continue;
            const parsed = parseWikiPage(content, {
              section: pageRef.section,
              slug: pageRef.slug,
            });
            finalSyncedPages.push({
              key: pageRef.key,
              section: pageRef.section,
              slug: pageRef.slug,
              frontmatter: { ...parsed.frontmatter, section: pageRef.section },
              body: parsed.body,
              raw: content,
            });
          }

          const finalRemoteProse = remoteTargetFiles.get("HOME.md") ?? "";
          if (finalRemoteProse || finalSyncedPages.length > 0 || rawHomeFile !== null) {
            const fullRemoteHome = applyWikiMapToHome(finalRemoteProse, finalSyncedPages);
            const homeFindings = scanTextForSecrets(
              "HOME.md",
              fullRemoteHome,
              freshConfig.sync.allowlistedFingerprints,
            );
            if (homeFindings.length > 0) {
              if (!blockedFiles.some((b) => b.filePath === "HOME.md")) {
                blockedFiles.push({ filePath: "HOME.md", findings: homeFindings });
              }
            } else if (normalizeNewlines(rawHomeFile ?? "") !== normalizeNewlines(fullRemoteHome)) {
              await writeFileAtomic(assertInside(syncRepoDir, path.join(syncRepoDir, "HOME.md")), fullRemoteHome);
            }
          }

          // Apply local writes & deletions
          for (const relPath of localDeletions) {
            const pageRef = parseSyncPageRelPath(relPath);
            if (pageRef) {
              await this.deps.wikiStore.deletePageUnlocked(projectId, pageRef.key);
              this.deps.searchIndex.removePage(projectId, pageRef.key);
              localPagesTouched = true;
              pulledCount += 1;
            } else if (relPath === "INSTRUCTIONS.md" && freshConfig.sync.syncInstructions) {
              await writeFileAtomic(this.deps.wikiStore.paths.instructionsFile(projectId), "");
              pulledCount += 1;
            }
          }

          let pendingHomeProsePull: string | null = null;
          for (const [relPath, content] of localWrites.entries()) {
            if (relPath === "HOME.md") {
              pendingHomeProsePull = content;
              localHomeProseTouched = true;
              pulledCount += 1;
              continue;
            }
            if (relPath === "INSTRUCTIONS.md") {
              await writeFileAtomic(
                this.deps.wikiStore.paths.instructionsFile(projectId),
                content,
              );
              pulledCount += 1;
              continue;
            }
            const pageRef = parseSyncPageRelPath(relPath);
            if (pageRef) {
              const withLocalSources = reattachForPage(relPath, content);
              const stored = await this.deps.wikiStore.writePageRawUnlocked(
                projectId,
                pageRef.key,
                withLocalSources,
              );
              this.deps.searchIndex.upsertPage(projectId, stored);
              const { localRichSources } = sanitizeWikiPageForExport(stored.raw, {
                section: stored.section,
                slug: stored.slug,
                ...sanitizeOpts,
              });
              localRichSourcesByPageKey.set(pageRef.key, localRichSources);
              localPagesTouched = true;
              pulledCount += 1;
            }
          }

          if (pendingHomeProsePull !== null) {
            await this.deps.wikiStore.writeHomeUnlocked(projectId, pendingHomeProsePull);
          } else if (localPagesTouched) {
            await this.deps.wikiStore.syncHomeWikiMapUnlocked(projectId);
          }

          // Retain local rich sources for remaining curated pages
          nextLocalSources = {};
          for (const [k, rich] of localRichSourcesByPageKey.entries()) {
            if (rich.length > 0 && !localDeletions.has(`${k}.md`)) {
              nextLocalSources[k] = rich;
            }
          }

          // Reconcile unresolved conflicts with Inbox queue
          const activePendingIds = await this.deps.mutationEngine.getPendingIdsUnlocked(projectId);
          const mergedConflicts = new Map<string, TeamSyncConflict>();
          for (const oldConflict of currentState.conflicts) {
            if (activePendingIds.has(oldConflict.inboxItemId)) {
              mergedConflicts.set(oldConflict.filePath, oldConflict);
            }
          }
          for (const freshConflict of queuedConflicts) {
            mergedConflicts.set(freshConflict.filePath, freshConflict);
          }
          queuedConflicts = [...mergedConflicts.values()];
        });

        // Phase 3: Stage, defense-in-depth scan, commit, push
        const statusPorcelain = await this.runGit(syncRepoDir, ["status", "--porcelain"]);
        let remoteHeadCommit: string | null = currentState.lastRemoteCommit;

        if (statusPorcelain.stdout.trim().length > 0) {
          await this.runGit(syncRepoDir, ["add", "-A"]);

          // Fail-closed defense-in-depth scan over all staged blobs before commit
          const stagedList = await this.runGit(syncRepoDir, [
            "diff",
            "--cached",
            "--name-only",
            "--diff-filter=ACMR",
          ]);
          const stagedFiles = stagedList.stdout
            .split("\n")
            .map((s) => s.trim())
            .filter(Boolean);

          for (const stagedRel of stagedFiles) {
            const blob = await this.runGit(syncRepoDir, ["show", `:${stagedRel}`]);
            const findings = scanTextForSecrets(
              stagedRel,
              blob.stdout,
              config.sync.allowlistedFingerprints,
            );
            if (findings.length > 0) {
              await this.clearSyncRepoCleanWorkingTree(syncRepoDir, branch);
              const errMsg = `Fail-closed gate aborted commit: secret detected in staged file ${stagedRel}.`;
              const blockedState = TeamSyncStateSchema.parse({
                ...currentState,
                lastStatus: "blocked",
                lastError: errMsg,
                lastSummary: errMsg,
                blockedFiles: blockedFiles.length
                  ? blockedFiles
                  : [{ filePath: stagedRel, findings }],
                conflicts: queuedConflicts,
              });
              await this.saveState(projectId, blockedState);
              this.deps.events.emit({ type: "sync_changed", projectId });
              return blockedState;
            }
          }

          await this.runGit(syncRepoDir, [
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-m",
            "chore(wiki): sync curated project memory",
          ]);

          const pushRes = await this.runGit(
            syncRepoDir,
            ["push", "-u", "origin", branch],
            [0, 1, 128],
          );
          if (pushRes.code !== 0) {
            const errMsg = `${pushRes.stderr}\n${pushRes.stdout}`.toLowerCase();
            if (
              attempt < 2 &&
              (errMsg.includes("non-fast-forward") ||
                errMsg.includes("fetch first") ||
                errMsg.includes("rejected"))
            ) {
              continue;
            }
            throw new Error(pushRes.stderr.trim() || pushRes.stdout.trim() || "git push failed");
          }
        }

        if (remoteBranchExists || statusPorcelain.stdout.trim().length > 0) {
          const revRes = await this.runGit(syncRepoDir, ["rev-parse", "HEAD"], [0, 128]);
          if (revRes.code === 0 && revRes.stdout.trim()) {
            remoteHeadCommit = revRes.stdout.trim();
          }
        }

        // Persist updated sync-base snapshots
        const syncBaseDir = this.deps.wikiStore.paths.syncBaseDir(projectId);
        await rm(syncBaseDir, { recursive: true, force: true });
        const nextBaseHashes: Record<string, string> = {};
        for (const [relPath, content] of nextBaseFiles.entries()) {
          const dst = assertInside(syncBaseDir, path.join(syncBaseDir, relPath));
          await writeFileAtomic(dst, content);
          nextBaseHashes[relPath] = sha256(content);
        }

        const now = new Date().toISOString();
        const status =
          blockedFiles.length > 0
            ? ("blocked" as const)
            : queuedConflicts.length > 0
              ? ("conflict" as const)
              : ("ok" as const);

        const summaryParts: string[] = [];
        if (pulledCount > 0) summaryParts.push(`${pulledCount} pulled`);
        if (pushedCount > 0) summaryParts.push(`${pushedCount} pushed`);
        if (summaryParts.length === 0) summaryParts.push("Up to date");
        if (blockedFiles.length > 0) {
          summaryParts.push(`${blockedFiles.length} blocked by secrets gate`);
        }
        if (queuedConflicts.length > 0) {
          summaryParts.push(`${queuedConflicts.length} conflict(s) in Inbox`);
        }

        const finalState = TeamSyncStateSchema.parse({
          lastSyncedAt: now,
          lastRemoteCommit: remoteHeadCommit,
          lastStatus: status,
          lastSummary: summaryParts.join(" · "),
          lastError: null,
          pulledCount,
          pushedCount,
          blockedFiles,
          conflicts: queuedConflicts,
          baseHashes: nextBaseHashes,
          localSources: nextLocalSources,
        });

        await this.saveState(projectId, finalState);

        if (localPagesTouched || localHomeProseTouched || pulledCount > 0) {
          this.applyingPull.add(projectId);
          try {
            this.deps.events.emit({ type: "wiki_changed", projectId });
          } finally {
            this.applyingPull.delete(projectId);
          }
        }

        if (queuedConflicts.length > 0) {
          this.deps.events.emit({ type: "inbox_changed", projectId });
        }

        this.deps.events.emit({ type: "sync_changed", projectId });

        if (this.deps.notifications && (blockedFiles.length > 0 || queuedConflicts.length > 0)) {
          const title = `Team wiki sync (${config.displayName ?? projectId})`;
          const body =
            blockedFiles.length > 0
              ? `${blockedFiles.length} file(s) blocked by the secrets gate before pushing.`
              : `${queuedConflicts.length} overlapping edit(s) need resolution in Memory Inbox.`;
          void this.deps.notifications
            .send({
              title,
              body,
              key: `sync-${projectId}-${randomUUID().slice(0, 6)}`,
              open: {
                type: "screen",
                screenId: "inbox",
                params: { projectId },
              },
            })
            .catch(() => {});
        }

        return finalState;
      }

      throw new Error("Exceeded sync push retry attempts due to concurrent remote updates.");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const errState = TeamSyncStateSchema.parse({
        ...prevState,
        lastStatus: "error",
        lastError: msg,
        lastSummary: msg,
      });
      await this.saveState(projectId, errState);
      this.deps.events.emit({ type: "sync_changed", projectId });
      return errState;
    }
  }

  async allowlistFinding(
    projectId: string,
    fingerprint: string,
  ): Promise<{ config: TeamSyncConfig; state: TeamSyncState }> {
    const current = await this.deps.wikiStore.readProjectConfig(projectId);
    const merged = Array.from(
      new Set([...current.sync.allowlistedFingerprints, fingerprint.trim()].filter(Boolean)),
    );
    const updated = await this.deps.wikiStore.updateProjectConfig(projectId, {
      sync: { allowlistedFingerprints: merged },
    });
    const state = await this.syncProject(projectId);
    return { config: updated.sync, state };
  }

  scheduleDebouncedSync(
    projectId: string,
    delayMs = DEFAULT_SYNC_DEBOUNCE_SEC * 1000,
  ): void {
    const existing = this.debounceTimers.get(projectId);
    if (existing) clearTimeout(existing);

    const timer = setTimeout(() => {
      this.debounceTimers.delete(projectId);
      void (async () => {
        try {
          const cfg = await this.deps.wikiStore.readProjectConfig(projectId);
          if (cfg.sync.enabled && cfg.sync.autoSync && cfg.sync.remoteUrl.trim()) {
            await this.syncProject(projectId);
          }
        } catch (err) {
          console.error(`[project-memory] debounced sync failed for ${projectId}`, err);
        }
      })();
    }, delayMs);

    this.debounceTimers.set(projectId, timer);
  }

  async tickPeriodicSync(now = new Date()): Promise<void> {
    if (this.periodicTicking) return;
    this.periodicTicking = true;
    try {
      const projectIds = await this.deps.wikiStore.listStoredProjectIds();
      for (const projectId of projectIds) {
        try {
          const config = await this.deps.wikiStore.readProjectConfig(projectId);
          if (!config.sync.enabled || !config.sync.autoSync || !config.sync.remoteUrl.trim()) {
            continue;
          }
          const state = await this.loadState(projectId);
          const lastMs = state.lastSyncedAt ? Date.parse(state.lastSyncedAt) : 0;
          const intervalMs = Math.max(1, config.sync.intervalMin) * 60_000;
          if (!Number.isFinite(lastMs) || lastMs <= 0 || now.getTime() - lastMs >= intervalMs) {
            await this.syncProject(projectId);
          }
        } catch (err) {
          console.error(`[project-memory] periodic sync error for ${projectId}`, err);
        }
      }
    } finally {
      this.periodicTicking = false;
    }
  }

  private async runStartupSync(): Promise<void> {
    try {
      const projectIds = await this.deps.wikiStore.listStoredProjectIds();
      for (const projectId of projectIds) {
        try {
          const config = await this.deps.wikiStore.readProjectConfig(projectId);
          if (config.sync.enabled && config.sync.autoSync && config.sync.remoteUrl.trim()) {
            await this.syncProject(projectId);
          }
        } catch (err) {
          console.error(`[project-memory] startup sync error for ${projectId}`, err);
        }
      }
    } catch (err) {
      console.error("[project-memory] startup sync scan failed", err);
    }
  }

  start(intervalMs = 60_000): () => void {
    this.stop();

    this.unsubEvents = this.deps.events.subscribe((event) => {
      if (event.type === "wiki_changed" && event.projectId) {
        if (this.applyingPull.has(event.projectId)) return;
        this.scheduleDebouncedSync(event.projectId);
      }
    });

    this.startupTimer = setTimeout(() => {
      this.startupTimer = null;
      void this.runStartupSync();
    }, 3_000);

    this.intervalTimer = setInterval(() => {
      void this.tickPeriodicSync();
    }, intervalMs);

    return () => this.stop();
  }

  stop(): void {
    if (this.unsubEvents) {
      this.unsubEvents();
      this.unsubEvents = null;
    }
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();
  }

  dispose(): void {
    this.stop();
  }
}

function B_Fallback(baseFiles: Map<string, string>, relPath: string): string | undefined {
  return baseFiles.get(relPath);
}
