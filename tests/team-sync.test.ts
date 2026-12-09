import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryEventBus } from "../server/event-bus.js";
import { MutationEngine } from "../server/mutation-engine.js";
import { PluginPaths } from "../server/paths.js";
import { SearchIndex } from "../server/search-index.js";
import { TeamSyncManager } from "../server/team-sync.js";
import { WikiStore } from "../server/wiki-store.js";

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];

interface TestPeer {
  dataDir: string;
  homeDir: string;
  projectRoot: string;
  wikiStore: WikiStore;
  searchIndex: SearchIndex;
  mutationEngine: MutationEngine;
  sync: TeamSyncManager;
}

const activePeers: TestPeer[] = [];

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd });
  return stdout.trim();
}

async function createBareRemote(): Promise<string> {
  const bareDir = await mkdtemp(path.join(os.tmpdir(), "pm-sync-remote-"));
  tempDirs.push(bareDir);
  await runGit(bareDir, ["init", "--bare", "-b", "main"]);
  return bareDir;
}

async function createPeer(
  label: string,
  projectId: string,
  bareRemote: string,
): Promise<TestPeer> {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), `pm-sync-${label}-`));
  const homeDir = `/Users/${label}`;
  const projectRoot = `/Users/${label}/code/team-proj`;
  tempDirs.push(dataDir);

  const paths = new PluginPaths(dataDir);
  const wikiStore = new WikiStore(paths);
  const searchIndex = new SearchIndex(paths);
  const events = new MemoryEventBus();
  const mutationEngine = new MutationEngine(wikiStore, searchIndex, events, null, () => "balanced");
  const sync = new TeamSyncManager({
    wikiStore,
    searchIndex,
    mutationEngine,
    events,
    notifications: null,
    homeDir,
  });

  await wikiStore.ensureProjectInitialized(projectId, {
    displayName: "Team Project",
    rootPath: projectRoot,
  });
  await wikiStore.updateProjectConfig(projectId, {
    sync: {
      enabled: true,
      remoteUrl: bareRemote,
      branch: "main",
      syncInstructions: true,
      autoSync: false,
    },
  });

  const peer: TestPeer = {
    dataDir,
    homeDir,
    projectRoot,
    wikiStore,
    searchIndex,
    mutationEngine,
    sync,
  };
  activePeers.push(peer);
  return peer;
}

afterEach(async () => {
  for (const peer of activePeers.splice(0)) {
    peer.sync.dispose();
    peer.searchIndex.closeAll();
  }
  await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe("team-sync manager", () => {
  it("syncs curated wiki, HOME.md, and INSTRUCTIONS.md while keeping episodes, personal, and local provenance private", async () => {
    const projectId = "prj_sync_1";
    const remote = await createBareRemote();
    const alice = await createPeer("alice", projectId, remote);
    const bob = await createPeer("bob", projectId, remote);

    await alice.wikiStore.writeHome(
      projectId,
      `# Team Project\n\n## Overview\nEntrypoint at ${alice.projectRoot}/src/main.ts and config at ${alice.homeDir}/.paseo/cfg.json.\n`,
    );
    await alice.wikiStore.writeInstructions(projectId, "Use strict TypeScript across packages.");

    await alice.mutationEngine.submitProposal(
      projectId,
      {
        action: "create",
        targetPath: "concepts/architecture",
        section: "concepts",
        title: "Architecture Overview",
        kind: "fact",
        summary: `Core module in ${alice.projectRoot}/server/app.ts`,
        refs: [`${alice.projectRoot}/server/app.ts`],
        body: `Primary server lives in ${alice.projectRoot}/server/app.ts.`,
        confidence: "high",
        rationale: "Initial architecture note",
        source: {
          agentId: "agt_alice_secret",
          workspaceId: "wks_alice_secret",
          fromSeq: 2,
          toSeq: 7,
          actor: "extractor",
          timestamp: "2026-12-09T10:00:00.000Z",
        },
      },
      { displayName: "Team Project", rootPath: alice.projectRoot },
    );

    await alice.mutationEngine.submitProposal(
      projectId,
      {
        action: "create",
        targetPath: "episodes/2026-12-09-chat-log",
        section: "episodes",
        title: "Daily Chat Log",
        kind: "episode",
        summary: "Raw session summary",
        body: "Private session chatter.",
        confidence: "high",
        rationale: "episode note",
        source: { actor: "extractor", timestamp: "2026-12-09T10:05:00.000Z" },
      },
      { displayName: "Team Project", rootPath: alice.projectRoot },
    );

    await alice.mutationEngine.submitProposal(
      projectId,
      {
        action: "create",
        targetPath: "personal/scratch-ideas",
        section: "personal",
        title: "Personal Scratch",
        kind: "preference",
        summary: "My private shortcuts",
        body: "Prefer vim bindings locally.",
        confidence: "high",
        rationale: "personal note",
        source: { actor: "user", timestamp: "2026-12-09T10:06:00.000Z" },
      },
      { displayName: "Team Project", rootPath: alice.projectRoot },
    );

    const aliceState = await alice.sync.syncProject(projectId);
    expect(aliceState.lastStatus).toBe("ok");
    expect(aliceState.pushedCount).toBeGreaterThanOrEqual(2);

    const tree = (await runGit(remote, ["ls-tree", "-r", "--name-only", "HEAD"])).split("\n");
    expect(tree).toContain("HOME.md");
    expect(tree).toContain("INSTRUCTIONS.md");
    expect(tree).toContain("concepts/architecture.md");
    expect(tree.some((f) => f.startsWith("episodes/"))).toBe(false);
    expect(tree.some((f) => f.startsWith("personal/"))).toBe(false);

    const remoteHome = await runGit(remote, ["show", "HEAD:HOME.md"]);
    expect(remoteHome).toContain("[[concepts/architecture]]");
    expect(remoteHome).toContain("src/main.ts");
    expect(remoteHome).toContain("~/.paseo/cfg.json");
    expect(remoteHome).not.toContain("/Users/alice");
    expect(remoteHome).not.toContain("episodes/2026-12-09-chat-log");
    expect(remoteHome).not.toContain("personal/scratch-ideas");

    const remoteArch = await runGit(remote, ["show", "HEAD:concepts/architecture.md"]);
    expect(remoteArch).not.toContain("agt_alice_secret");
    expect(remoteArch).not.toContain("wks_alice_secret");
    expect(remoteArch).not.toContain("fromSeq");
    expect(remoteArch).toContain("server/app.ts");

    // Local provenance on Alice stays intact
    const aliceLocalPage = await alice.wikiStore.readPage(projectId, "concepts/architecture");
    expect(aliceLocalPage?.frontmatter.sources[0]?.agentId).toBe("agt_alice_secret");
    expect(aliceLocalPage?.frontmatter.sources[0]?.fromSeq).toBe(2);

    // Bob pulls
    const bobState = await bob.sync.syncProject(projectId);
    expect(bobState.lastStatus).toBe("ok");
    expect(bobState.pulledCount).toBeGreaterThanOrEqual(3);

    const bobInst = await bob.wikiStore.readInstructions(projectId);
    expect(bobInst).toBe("Use strict TypeScript across packages.");
    const bobPage = await bob.wikiStore.readPage(projectId, "concepts/architecture");
    expect(bobPage?.frontmatter.title).toBe("Architecture Overview");
    expect(await bob.wikiStore.readPage(projectId, "personal/scratch-ideas")).toBeNull();
  });

  it("merges concurrent additions without HOME.md Wiki Map conflicts", async () => {
    const projectId = "prj_sync_2";
    const remote = await createBareRemote();
    const alice = await createPeer("alice", projectId, remote);
    const bob = await createPeer("bob", projectId, remote);

    await alice.mutationEngine.submitProposal(
      projectId,
      {
        action: "create",
        targetPath: "concepts/base-doc",
        section: "concepts",
        title: "Base Doc",
        kind: "fact",
        summary: "Shared baseline",
        body: "Baseline body.",
        rationale: "seed",
        source: { actor: "user", timestamp: "2026-12-09T09:00:00.000Z" },
      },
      { displayName: "Team Project", rootPath: alice.projectRoot },
    );
    await alice.sync.syncProject(projectId);
    await bob.sync.syncProject(projectId);

    // Concurrent independent additions before either pulls the other
    await alice.mutationEngine.submitProposal(
      projectId,
      {
        action: "create",
        targetPath: "concepts/alpha",
        section: "concepts",
        title: "Alpha Feature",
        kind: "fact",
        summary: "Added by Alice",
        body: "Alpha notes.",
        rationale: "alpha",
        source: { actor: "user", timestamp: "2026-12-09T09:05:00.000Z" },
      },
      { displayName: "Team Project", rootPath: alice.projectRoot },
    );

    await bob.mutationEngine.submitProposal(
      projectId,
      {
        action: "create",
        targetPath: "concepts/beta",
        section: "concepts",
        title: "Beta Feature",
        kind: "fact",
        summary: "Added by Bob",
        body: "Beta notes.",
        rationale: "beta",
        source: { actor: "user", timestamp: "2026-12-09T09:06:00.000Z" },
      },
      { displayName: "Team Project", rootPath: bob.projectRoot },
    );

    expect((await alice.sync.syncProject(projectId)).lastStatus).toBe("ok");
    const bobSync = await bob.sync.syncProject(projectId);
    expect(bobSync.lastStatus).toBe("ok");
    expect(bobSync.conflicts).toEqual([]);
    expect((await alice.sync.syncProject(projectId)).lastStatus).toBe("ok");

    expect(await alice.wikiStore.readPage(projectId, "concepts/beta")).not.toBeNull();
    expect(await bob.wikiStore.readPage(projectId, "concepts/alpha")).not.toBeNull();

    const remoteHome = await runGit(remote, ["show", "HEAD:HOME.md"]);
    expect(remoteHome).toContain("[[concepts/base-doc]]");
    expect(remoteHome).toContain("[[concepts/alpha]]");
    expect(remoteHome).toContain("[[concepts/beta]]");
  });

  it("auto-merges non-overlapping concurrent edits on the same page with zero Inbox conflicts", async () => {
    const projectId = "prj_sync_3";
    const remote = await createBareRemote();
    const alice = await createPeer("alice", projectId, remote);
    const bob = await createPeer("bob", projectId, remote);

    const baseBody = [
      "## Section A",
      "Initial A1",
      "Initial A2",
      "",
      "## Context Line 1",
      "Context Line 2",
      "Context Line 3",
      "Context Line 4",
      "",
      "## Section B",
      "Initial B1",
      "Initial B2",
    ].join("\n");

    await alice.mutationEngine.saveDirectUserEdit(projectId, {
      targetPath: "concepts/guide",
      title: "Team Guide",
      kind: "fact",
      summary: "Engineering conventions",
      body: baseBody,
    });
    await alice.sync.syncProject(projectId);
    await bob.sync.syncProject(projectId);

    // Alice edits top section; Bob edits bottom section
    await alice.mutationEngine.saveDirectUserEdit(projectId, {
      targetPath: "concepts/guide",
      body: baseBody.replace("Initial A2", "Updated A2 by Alice"),
    });
    await bob.mutationEngine.saveDirectUserEdit(projectId, {
      targetPath: "concepts/guide",
      body: baseBody.replace("Initial B2", "Updated B2 by Bob"),
    });

    await alice.sync.syncProject(projectId);
    const bobState = await bob.sync.syncProject(projectId);
    expect(bobState.lastStatus).toBe("ok");
    expect(bobState.conflicts).toEqual([]);
    expect((await bob.mutationEngine.listInbox(projectId)).pending).toEqual([]);

    await alice.sync.syncProject(projectId);

    const aliceGuide = await alice.wikiStore.readPage(projectId, "concepts/guide");
    const bobGuide = await bob.wikiStore.readPage(projectId, "concepts/guide");
    expect(aliceGuide?.body).toContain("Updated A2 by Alice");
    expect(aliceGuide?.body).toContain("Updated B2 by Bob");
    expect(bobGuide?.body).toContain("Updated A2 by Alice");
    expect(bobGuide?.body).toContain("Updated B2 by Bob");
  });

  it("routes overlapping same-line conflicts to Memory Inbox without polluting Git and pushes resolution on approve", async () => {
    const projectId = "prj_sync_4";
    const remote = await createBareRemote();
    const alice = await createPeer("alice", projectId, remote);
    const bob = await createPeer("bob", projectId, remote);

    await alice.mutationEngine.saveDirectUserEdit(projectId, {
      targetPath: "decisions/db-engine",
      title: "Database Engine",
      kind: "decision",
      summary: "Storage backend choice",
      body: "Primary database: Postgres 16.\nKeep migrations reversible.",
    });
    await alice.sync.syncProject(projectId);
    await bob.sync.syncProject(projectId);

    await alice.mutationEngine.saveDirectUserEdit(projectId, {
      targetPath: "decisions/db-engine",
      body: "Primary database: SQLite with WAL mode.\nKeep migrations reversible.",
    });
    await alice.sync.syncProject(projectId);

    await bob.mutationEngine.saveDirectUserEdit(projectId, {
      targetPath: "decisions/db-engine",
      body: "Primary database: DuckDB embedded.\nKeep migrations reversible.",
    });

    const bobState = await bob.sync.syncProject(projectId);
    expect(bobState.lastStatus).toBe("conflict");
    expect(bobState.conflicts).toHaveLength(1);

    // Git & Bob local stay clean (no <<<<<<< conflict markers) on remote version
    const bobLocal = await bob.wikiStore.readPage(projectId, "decisions/db-engine");
    expect(bobLocal?.body).toContain("SQLite with WAL mode");
    expect(bobLocal?.body).not.toContain("<<<<<<<");

    const inbox = await bob.mutationEngine.listInbox(projectId);
    expect(inbox.pending).toHaveLength(1);
    expect(inbox.pending[0]?.targetPath).toBe("decisions/db-engine");

    // Approve keeping Bob's DuckDB choice, then sync pushes it cleanly
    await bob.mutationEngine.approveItem(projectId, inbox.pending[0]!.id);
    const afterApprove = await bob.sync.syncProject(projectId);
    expect(afterApprove.lastStatus).toBe("ok");
    expect(afterApprove.conflicts).toEqual([]);

    await alice.sync.syncProject(projectId);
    const aliceFinal = await alice.wikiStore.readPage(projectId, "decisions/db-engine");
    expect(aliceFinal?.body).toContain("DuckDB embedded");
  });

  it("blocks secret-bearing pages fail-closed before git add/commit and pushes after allowlisting", async () => {
    const projectId = "prj_sync_5";
    const remote = await createBareRemote();
    const alice = await createPeer("alice", projectId, remote);
    const secretToken = ["ghp", "1234567890abcdefghij1234567890"].join("_");

    await alice.mutationEngine.saveDirectUserEdit(projectId, {
      targetPath: "concepts/clean-note",
      title: "Clean Note",
      kind: "fact",
      summary: "Safe curated fact",
      body: "This page is safe to sync.",
    });

    await alice.mutationEngine.saveDirectUserEdit(projectId, {
      targetPath: "workflows/ci-secret",
      title: "CI Token Note",
      kind: "workflow",
      summary: "Contains token",
      body: `Accidentally pasted ${secretToken} in CI workflow docs.`,
    });

    const blockedState = await alice.sync.syncProject(projectId);
    expect(blockedState.lastStatus).toBe("blocked");
    expect(blockedState.blockedFiles).toHaveLength(1);
    expect(blockedState.blockedFiles[0]?.filePath).toBe("workflows/ci-secret.md");
    const finding = blockedState.blockedFiles[0]?.findings[0];
    expect(finding).toBeDefined();
    expect(finding?.excerpt).not.toContain(secretToken);

    const treeAfterBlock = (await runGit(remote, ["ls-tree", "-r", "--name-only", "HEAD"])).split(
      "\n",
    );
    expect(treeAfterBlock).toContain("concepts/clean-note.md");
    expect(treeAfterBlock).not.toContain("workflows/ci-secret.md");

    const historyPatch = await runGit(remote, ["log", "--all", "-p"]);
    expect(historyPatch).not.toContain(secretToken);
    expect(historyPatch).not.toContain("workflows/ci-secret.md");

    // Allowlist finding and verify retry unblocks cleanly
    const retry = await alice.sync.allowlistFinding(projectId, finding!.fingerprint);
    expect(retry.state.lastStatus).toBe("ok");
    expect(retry.state.blockedFiles).toEqual([]);

    const treeAfterAllowlist = (
      await runGit(remote, ["ls-tree", "-r", "--name-only", "HEAD"])
    ).split("\n");
    expect(treeAfterAllowlist).toContain("workflows/ci-secret.md");
  });

  it("propagates remote deletions while preserving local personal pages", async () => {
    const projectId = "prj_sync_6";
    const remote = await createBareRemote();
    const alice = await createPeer("alice", projectId, remote);
    const bob = await createPeer("bob", projectId, remote);

    await alice.mutationEngine.saveDirectUserEdit(projectId, {
      targetPath: "concepts/temp-note",
      title: "Temp Note",
      kind: "fact",
      summary: "Soon removed",
      body: "Temporary content.",
    });
    await alice.sync.syncProject(projectId);

    await bob.mutationEngine.saveDirectUserEdit(projectId, {
      targetPath: "personal/diary",
      title: "Bob Private Diary",
      kind: "preference",
      summary: "Private only",
      body: "My private workflow preferences.",
    });
    await bob.sync.syncProject(projectId);
    expect(await bob.wikiStore.readPage(projectId, "concepts/temp-note")).not.toBeNull();

    // Delete on Alice and sync
    await alice.wikiStore.withProjectLock(projectId, async () => {
      await alice.wikiStore.deletePageUnlocked(projectId, "concepts/temp-note");
    });
    await alice.sync.syncProject(projectId);

    const bobAfterDelete = await bob.sync.syncProject(projectId);
    expect(bobAfterDelete.lastStatus).toBe("ok");
    expect(await bob.wikiStore.readPage(projectId, "concepts/temp-note")).toBeNull();
    expect(await bob.wikiStore.readPage(projectId, "personal/diary")).not.toBeNull();
  });
});
