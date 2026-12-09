import { execFile } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { WikiPageSummary } from "../shared/schemas.js";

const execFileAsync = promisify(execFile);

const COMMIT_FORMAT = "%cI%x00%h%x00%s";
const FIELD_SEPARATOR = "\u0000";
const MAX_REPO_DEPTH = 2;
const IGNORED_DIR_NAMES = new Set(["node_modules", ".git"]);
const GIT_MAX_BUFFER = 4 * 1024 * 1024;

export interface RepoInfo {
  name: string;
  rootPath: string;
}

export interface RefCommitInfo {
  ref: string;
  repoName: string;
  commitHash: string;
  committedAt: string;
  subject: string;
}

export interface PageDriftResult {
  pageKey: string;
  driftedRefs: string[];
  details: RefCommitInfo[];
}

export interface DriftPageInput {
  key: string;
  frontmatter: {
    refs: string[];
    last_verified_at: string;
    status: string;
  };
}

type AssertTrue<T extends true> = T;

// Compile-time proof that callers may pass WikiPageSummary values straight in.
type PageSummaryIsDriftInput = AssertTrue<
  WikiPageSummary extends DriftPageInput ? true : false
>;

interface ResolvedRef {
  repo: RepoInfo;
  relInRepo: string;
  cacheKey: string;
}

interface RawCommit {
  commitHash: string;
  committedAt: string;
  subject: string;
}

async function exists(targetPath: string): Promise<boolean> {
  try {
    await stat(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function isDirectory(targetPath: string): Promise<boolean> {
  try {
    return (await stat(targetPath)).isDirectory();
  } catch {
    return false;
  }
}

async function hasGitEntry(dirPath: string): Promise<boolean> {
  return exists(path.join(dirPath, ".git"));
}

function isStrictlyInside(baseAbs: string, candidateAbs: string): boolean {
  const rel = path.relative(baseAbs, candidateAbs);
  if (!rel || rel === ".") {
    return false;
  }
  return !rel.startsWith("..") && !path.isAbsolute(rel);
}

function toRepoRelative(repoRoot: string, targetAbs: string): string {
  return path.relative(repoRoot, targetAbs).split(path.sep).join("/");
}

function toRepoName(rootAbs: string, repoAbs: string): string {
  const rel = toRepoRelative(rootAbs, repoAbs);
  return rel === "." ? path.basename(rootAbs) || rootAbs : rel;
}

async function collectNestedRepos(rootAbs: string): Promise<RepoInfo[]> {
  const repos: RepoInfo[] = [];
  let frontier: string[] = [rootAbs];

  for (let depth = 0; depth < MAX_REPO_DEPTH && frontier.length > 0; depth += 1) {
    const next: string[] = [];
    for (const dirPath of frontier) {
      let entries;
      try {
        entries = await readdir(dirPath, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || IGNORED_DIR_NAMES.has(entry.name) || entry.name.startsWith(".")) {
          continue;
        }
        const childDir = path.join(dirPath, entry.name);
        if (await hasGitEntry(childDir)) {
          repos.push({ name: toRepoName(rootAbs, childDir), rootPath: childDir });
          continue;
        }
        next.push(childDir);
      }
    }
    frontier = next;
  }

  return repos;
}

export async function discoverGitRepos(projectRootPath: string): Promise<RepoInfo[]> {
  if (!projectRootPath) {
    return [];
  }
  const rootAbs = path.resolve(projectRootPath);
  if (!(await isDirectory(rootAbs))) {
    return [];
  }
  if (await hasGitEntry(rootAbs)) {
    return [{ name: path.basename(rootAbs) || rootAbs, rootPath: rootAbs }];
  }
  const repos = await collectNestedRepos(rootAbs);
  return repos.sort((a, b) => a.rootPath.localeCompare(b.rootPath));
}

function findOwningRepo(repos: readonly RepoInfo[], targetAbs: string): RepoInfo | null {
  let best: RepoInfo | null = null;
  let bestLength = -1;
  for (const repo of repos) {
    const repoAbs = path.resolve(repo.rootPath);
    if (!isStrictlyInside(repoAbs, targetAbs)) {
      continue;
    }
    if (repoAbs.length > bestLength) {
      best = repo;
      bestLength = repoAbs.length;
    }
  }
  return best;
}

function resolveRefTarget(
  rootAbs: string,
  repos: readonly RepoInfo[],
  refPath: string,
): ResolvedRef | null {
  if (repos.length === 0 || typeof refPath !== "string") {
    return null;
  }
  const trimmedRef = refPath.trim();
  if (!trimmedRef || path.isAbsolute(trimmedRef)) {
    return null;
  }
  const targetAbs = path.resolve(rootAbs, trimmedRef);
  if (!isStrictlyInside(rootAbs, targetAbs)) {
    return null;
  }
  const repo = findOwningRepo(repos, targetAbs);
  if (!repo) {
    return null;
  }
  const repoAbs = path.resolve(repo.rootPath);
  const relInRepo = toRepoRelative(repoAbs, targetAbs);
  if (!relInRepo || relInRepo === "." || relInRepo.startsWith("../")) {
    return null;
  }
  return {
    repo,
    relInRepo,
    cacheKey: `${repoAbs}${FIELD_SEPARATOR}${relInRepo}`,
  };
}

async function readLatestCommit(repoRoot: string, relInRepo: string): Promise<RawCommit | null> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["log", "-1", `--format=${COMMIT_FORMAT}`, "--", relInRepo],
      { cwd: repoRoot, maxBuffer: GIT_MAX_BUFFER },
    );
    const output = String(stdout).replace(/\r?\n$/, "");
    if (!output.trim()) {
      return null;
    }
    const [committedAt = "", commitHash = "", subject = ""] = output.split(FIELD_SEPARATOR);
    if (!committedAt || !commitHash) {
      return null;
    }
    return { commitHash, committedAt, subject };
  } catch {
    return null;
  }
}

export async function getLatestCommitForRef(
  projectRootPath: string,
  repos: readonly RepoInfo[],
  refPath: string,
): Promise<RefCommitInfo | null> {
  if (!projectRootPath || repos.length === 0) {
    return null;
  }
  const rootAbs = path.resolve(projectRootPath);
  const resolved = resolveRefTarget(rootAbs, repos, refPath);
  if (!resolved) {
    return null;
  }
  const commit = await readLatestCommit(path.resolve(resolved.repo.rootPath), resolved.relInRepo);
  if (!commit) {
    return null;
  }
  return {
    ref: refPath,
    repoName: resolved.repo.name,
    commitHash: commit.commitHash,
    committedAt: commit.committedAt,
    subject: commit.subject,
  };
}

async function lookupRefCommit(
  rootAbs: string,
  repos: readonly RepoInfo[],
  ref: string,
  cache: Map<string, RefCommitInfo | null>,
): Promise<RefCommitInfo | null> {
  const resolved = resolveRefTarget(rootAbs, repos, ref);
  if (!resolved) {
    return null;
  }
  if (cache.has(resolved.cacheKey)) {
    const cached = cache.get(resolved.cacheKey) ?? null;
    return cached ? { ...cached, ref } : null;
  }
  const commit = await readLatestCommit(path.resolve(resolved.repo.rootPath), resolved.relInRepo);
  const info: RefCommitInfo | null = commit
    ? {
        ref,
        repoName: resolved.repo.name,
        commitHash: commit.commitHash,
        committedAt: commit.committedAt,
        subject: commit.subject,
      }
    : null;
  cache.set(resolved.cacheKey, info);
  return info;
}

/**
 * Returns only the pages whose referenced files changed after `last_verified_at`.
 * Pages that are archived/superseded, have no refs, or live outside any git repo
 * are omitted from the result map.
 */
export async function checkPagesDrift(
  projectRootPath: string | undefined,
  pages: ReadonlyArray<DriftPageInput>,
): Promise<Map<string, PageDriftResult>> {
  const results = new Map<string, PageDriftResult>();
  if (!projectRootPath || !projectRootPath.trim()) {
    return results;
  }
  const rootAbs = path.resolve(projectRootPath);
  if (!(await isDirectory(rootAbs))) {
    return results;
  }

  const candidates = pages.filter(
    (page) =>
      page.frontmatter.refs.length > 0 &&
      page.frontmatter.status !== "archived" &&
      page.frontmatter.status !== "superseded",
  );
  if (candidates.length === 0) {
    return results;
  }

  const repos = await discoverGitRepos(rootAbs);
  if (repos.length === 0) {
    return results;
  }

  const commitCache = new Map<string, RefCommitInfo | null>();

  for (const page of candidates) {
    const verifiedAt = Date.parse(page.frontmatter.last_verified_at);
    if (Number.isNaN(verifiedAt)) {
      continue;
    }
    const driftedRefs: string[] = [];
    const details: RefCommitInfo[] = [];
    for (const ref of page.frontmatter.refs) {
      const info = await lookupRefCommit(rootAbs, repos, ref, commitCache);
      if (!info) {
        continue;
      }
      const committedAt = Date.parse(info.committedAt);
      if (Number.isNaN(committedAt) || committedAt <= verifiedAt) {
        continue;
      }
      driftedRefs.push(ref);
      details.push(info);
    }
    if (driftedRefs.length > 0) {
      results.set(page.key, { pageKey: page.key, driftedRefs, details });
    }
  }

  return results;
}
