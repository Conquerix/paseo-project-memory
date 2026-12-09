import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkPagesDrift,
  discoverGitRepos,
  getLatestCommitForRef,
} from "../server/git-drift.js";

const execFileAsync = promisify(execFile);

const BEFORE_VERIFIED = "2024-01-01T00:00:00Z";
const AFTER_VERIFIED = "2024-09-01T00:00:00Z";
const VERIFIED_AT = "2024-06-01T00:00:00Z";
const VERIFIED_AFTER = "2024-12-01T00:00:00Z";

const tempDirs: string[] = [];

async function makeTempDir(label: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), `paseo-drift-${label}-`));
  tempDirs.push(dir);
  return dir;
}

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
  });
  return String(stdout);
}

async function initRepo(repoDir: string): Promise<void> {
  await mkdir(repoDir, { recursive: true });
  await runGit(repoDir, ["init", "-q", "-b", "main"]);
  await runGit(repoDir, ["config", "user.email", "drift-test@example.com"]);
  await runGit(repoDir, ["config", "user.name", "Drift Test"]);
  await runGit(repoDir, ["config", "commit.gpgsign", "false"]);
}

async function commitFile(
  repoDir: string,
  relPath: string,
  content: string,
  isoDate: string,
  message: string,
): Promise<void> {
  const target = path.join(repoDir, relPath);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content, "utf8");
  await runGit(repoDir, ["add", "--", relPath]);
  const stamp = new Date(isoDate).toISOString();
  await execFileAsync("git", ["commit", "-q", "-m", message], {
    cwd: repoDir,
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_DATE: stamp,
      GIT_COMMITTER_DATE: stamp,
    },
  });
}

function page(key: string, refs: string[], lastVerifiedAt: string, status = "active") {
  return { key, frontmatter: { refs, last_verified_at: lastVerifiedAt, status } };
}

afterEach(async () => {
  const dirs = tempDirs.splice(0, tempDirs.length);
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("discoverGitRepos", () => {
  it("returns nothing for a non-git project directory or a missing path", async () => {
    const baseDir = await makeTempDir("norepo");
    await writeFile(path.join(baseDir, "README.md"), "no git here\n", "utf8");
    await mkdir(path.join(baseDir, "src"), { recursive: true });

    expect(await discoverGitRepos(baseDir)).toEqual([]);
    expect(await discoverGitRepos(path.join(baseDir, "does-not-exist"))).toEqual([]);
    expect(await discoverGitRepos("")).toEqual([]);
  });

  it("detects a repo at the project root itself", async () => {
    const baseDir = await makeTempDir("rootrepo");
    const repoDir = path.join(baseDir, "project");
    await initRepo(repoDir);

    const repos = await discoverGitRepos(repoDir);
    expect(repos).toHaveLength(1);
    expect(repos[0]!.rootPath).toBe(repoDir);
    expect(repos[0]!.name).toBe("project");
  });

  it("detects cloned repos in immediate child directories", async () => {
    const baseDir = await makeTempDir("multirepo");
    const projectDir = path.join(baseDir, "project");
    await initRepo(path.join(projectDir, "repo-a"));
    await initRepo(path.join(projectDir, "repo-b"));
    await mkdir(path.join(projectDir, "node_modules", "ignored"), { recursive: true });

    const repos = await discoverGitRepos(projectDir);
    expect(repos.map((repo) => repo.name)).toEqual(["repo-a", "repo-b"]);
  });
});

describe("checkPagesDrift with no git repo", () => {
  it("returns an empty drift map instead of throwing", async () => {
    const baseDir = await makeTempDir("nogit");
    await writeFile(path.join(baseDir, "notes.md"), "plain files only\n", "utf8");

    const drift = await checkPagesDrift(baseDir, [
      page("architecture/core", ["src/app.ts"], BEFORE_VERIFIED),
      page("workflows/deploy", ["scripts/deploy.sh"], BEFORE_VERIFIED),
    ]);

    expect(drift.size).toBe(0);
  });

  it("returns an empty drift map for a missing or undefined project root", async () => {
    const baseDir = await makeTempDir("missing");
    const pages = [page("architecture/core", ["src/app.ts"], BEFORE_VERIFIED)];

    expect((await checkPagesDrift(path.join(baseDir, "nope"), pages)).size).toBe(0);
    expect((await checkPagesDrift(undefined, pages)).size).toBe(0);
    expect((await checkPagesDrift("", pages)).size).toBe(0);
  });
});

describe("checkPagesDrift with a single root repo", () => {
  it("flags refs committed after last_verified_at and ignores older or unknown refs", async () => {
    const baseDir = await makeTempDir("singlerepo");
    const repoDir = path.join(baseDir, "project");
    await initRepo(repoDir);
    await commitFile(repoDir, "src/app.ts", "export const app = 1;\n", AFTER_VERIFIED, "add src/app.ts");
    const shortHash = (await runGit(repoDir, ["rev-parse", "--short", "HEAD"])).trim();

    const drift = await checkPagesDrift(repoDir, [
      // commit (2024-09-01) is newer than the verification -> drifted
      page("architecture/stale", ["src/app.ts"], VERIFIED_AT),
      // verification happened after the commit -> not drifted
      page("architecture/fresh", ["src/app.ts"], VERIFIED_AFTER),
      page("architecture/untracked", ["src/missing.ts"], VERIFIED_AT),
      page("architecture/archived", ["src/app.ts"], VERIFIED_AT, "archived"),
      page("architecture/superseded", ["src/app.ts"], VERIFIED_AT, "superseded"),
      page("architecture/no-refs", [], VERIFIED_AT),
    ]);

    expect(drift.size).toBe(1);
    expect(drift.has("architecture/stale")).toBe(true);
    expect(drift.has("architecture/fresh")).toBe(false);
    expect(drift.has("architecture/untracked")).toBe(false);
    expect(drift.has("architecture/archived")).toBe(false);
    expect(drift.has("architecture/superseded")).toBe(false);
    expect(drift.has("architecture/no-refs")).toBe(false);

    const stale = drift.get("architecture/stale")!;
    expect(stale.pageKey).toBe("architecture/stale");
    expect(stale.driftedRefs).toEqual(["src/app.ts"]);
    expect(stale.details).toHaveLength(1);
    expect(stale.details[0]).toMatchObject({
      ref: "src/app.ts",
      repoName: "project",
      commitHash: shortHash,
      subject: "add src/app.ts",
    });
    expect(Date.parse(stale.details[0]!.committedAt)).toBe(Date.parse(AFTER_VERIFIED));
  });

  it("reports the latest commit metadata for a ref", async () => {
    const baseDir = await makeTempDir("meta");
    const repoDir = path.join(baseDir, "project");
    await initRepo(repoDir);
    await commitFile(repoDir, "src/one.ts", "one\n", BEFORE_VERIFIED, "first one");
    await commitFile(repoDir, "src/one.ts", "one two\n", AFTER_VERIFIED, "second one");
    const shortHash = (await runGit(repoDir, ["rev-parse", "--short", "HEAD"])).trim();

    const repos = await discoverGitRepos(repoDir);
    const info = await getLatestCommitForRef(repoDir, repos, "src/one.ts");

    expect(info).not.toBeNull();
    expect(info!.ref).toBe("src/one.ts");
    expect(info!.repoName).toBe("project");
    expect(info!.commitHash).toBe(shortHash);
    expect(info!.subject).toBe("second one");
    expect(Date.parse(info!.committedAt)).toBe(Date.parse(AFTER_VERIFIED));

    expect(await getLatestCommitForRef(repoDir, [], "src/one.ts")).toBeNull();
    expect(await getLatestCommitForRef(repoDir, repos, "src/never-committed.ts")).toBeNull();
  });
});

describe("checkPagesDrift with multiple repos", () => {
  it("attributes each ref to its own repo and detects drift per repo", async () => {
    const baseDir = await makeTempDir("multi");
    const projectDir = path.join(baseDir, "project");
    const repoA = path.join(projectDir, "repo-a");
    const repoB = path.join(projectDir, "repo-b");
    await initRepo(repoA);
    await initRepo(repoB);

    await commitFile(repoA, "src/index.ts", "export const a = 1;\n", AFTER_VERIFIED, "a: touch index");
    await commitFile(repoB, "lib/api.ts", "export const b = 1;\n", BEFORE_VERIFIED, "b: touch api");
    const hashA = (await runGit(repoA, ["rev-parse", "--short", "HEAD"])).trim();
    const hashB = (await runGit(repoB, ["rev-parse", "--short", "HEAD"])).trim();

    const repos = await discoverGitRepos(projectDir);
    expect(repos.map((repo) => repo.name)).toEqual(["repo-a", "repo-b"]);

    const drift = await checkPagesDrift(projectDir, [
      page("architecture/repo-a", ["repo-a/src/index.ts"], VERIFIED_AT),
      page("architecture/repo-b", ["repo-b/lib/api.ts"], VERIFIED_AT),
      page("architecture/both", ["repo-a/src/index.ts", "repo-b/lib/api.ts"], VERIFIED_AT),
    ]);

    expect(drift.size).toBe(2);
    expect(drift.has("architecture/repo-b")).toBe(false);

    const pageA = drift.get("architecture/repo-a")!;
    expect(pageA.driftedRefs).toEqual(["repo-a/src/index.ts"]);
    expect(pageA.details[0]).toMatchObject({
      ref: "repo-a/src/index.ts",
      repoName: "repo-a",
      commitHash: hashA,
      subject: "a: touch index",
    });

    const both = drift.get("architecture/both")!;
    expect(both.driftedRefs).toEqual(["repo-a/src/index.ts"]);
    expect(both.details).toHaveLength(1);
    expect(both.details[0]!.repoName).toBe("repo-a");

    expect(await getLatestCommitForRef(projectDir, repos, "repo-b/lib/api.ts")).toMatchObject({
      repoName: "repo-b",
      commitHash: hashB,
    });
  });
});

describe("path traversal", () => {
  it("rejects refs that escape the project root", async () => {
    const baseDir = await makeTempDir("traversal");
    const repoDir = path.join(baseDir, "project");
    await initRepo(repoDir);
    await commitFile(repoDir, "src/app.ts", "export const app = 1;\n", BEFORE_VERIFIED, "add src/app.ts");
    const repos = await discoverGitRepos(repoDir);

    const escaping = ["../../etc/passwd", "../outside.ts", "/etc/passwd", "src/../../etc/passwd"];
    for (const ref of escaping) {
      expect(await getLatestCommitForRef(repoDir, repos, ref)).toBeNull();
    }

    const drift = await checkPagesDrift(
      repoDir,
      escaping.map((ref, index) => page(`security/ref-${index}`, [ref], BEFORE_VERIFIED)),
    );
    expect(drift.size).toBe(0);
  });
});
