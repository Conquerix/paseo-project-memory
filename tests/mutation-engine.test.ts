import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { MemoryEvent } from "../shared/schemas.js";
import { MemoryEventBus } from "../server/event-bus.js";
import { MutationEngine } from "../server/mutation-engine.js";
import { PluginPaths } from "../server/paths.js";
import { SearchIndex } from "../server/search-index.js";
import { WikiStore } from "../server/wiki-store.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((fn) => fn()));
});

async function setupEngine() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "paseo-mutation-test-"));
  const paths = new PluginPaths(dir);
  const store = new WikiStore(paths);
  const searchIndex = new SearchIndex(paths);
  const events = new MemoryEventBus();
  const emitted: MemoryEvent[] = [];
  events.subscribe((e) => emitted.push(e));

  const engine = new MutationEngine(store, searchIndex, events, null, () => "balanced");

  cleanups.push(async () => {
    searchIndex.closeAll();
    await rm(dir, { recursive: true, force: true });
  });

  await store.ensureProjectInitialized("prj_mut", { displayName: "Mutation Test" });
  return { store, searchIndex, engine, emitted };
}

describe("mutation-engine (semi-automatic risk gate, approval, undo)", () => {
  it("auto-applies low-risk creations and reverts them cleanly with 1-click undo", async () => {
    const { store, searchIndex, engine, emitted } = await setupEngine();

    const item = await engine.submitProposal("prj_mut", {
      action: "create",
      targetPath: "concepts/domain-model",
      title: "Domain Model",
      kind: "fact",
      summary: "Core entities and relationships",
      body: "Users own Projects and Tasks.",
      confidence: "high",
      rationale: "Captured core project terminology",
      source: { actor: "agent", agentId: "agt_1", timestamp: "2026-12-09T10:00:00.000Z" },
    });

    expect(item.status).toBe("applied");
    expect(item.risk).toBe("low");
    expect(await store.readPage("prj_mut", "concepts/domain-model")).not.toBeNull();
    expect(searchIndex.search("prj_mut", "terminology OR entities").length).toBe(1);
    expect(emitted.some((e) => e.type === "wiki_changed")).toBe(true);

    // Undo should delete the newly created page
    const undone = await engine.undoItem("prj_mut", item.id);
    expect(undone.status).toBe("undone");
    expect(await store.readPage("prj_mut", "concepts/domain-model")).toBeNull();
    expect(searchIndex.search("prj_mut", "entities").length).toBe(0);
  });

  it("holds high-risk changes in Inbox and supports Edit & Approve as well as Reject", async () => {
    const { store, engine } = await setupEngine();

    const pendingHome = await engine.submitProposal("prj_mut", {
      action: "update_home",
      targetPath: "HOME.md",
      title: "Update HOME.md",
      body: "# Mutation Test\n\n## Overview\nUpdated overview via agent.",
      confidence: "high",
      rationale: "Clarify overview",
      source: { actor: "extractor", timestamp: "2026-12-09T10:05:00.000Z" },
    });

    expect(pendingHome.status).toBe("pending");
    expect(pendingHome.risk).toBe("high");
    expect((await engine.getInboxCounts()).totalPending).toBe(1);
    expect(await store.readHome("prj_mut")).not.toContain("Updated overview via agent");

    // Edit & approve
    const approved = await engine.approveItem(
      "prj_mut",
      pendingHome.id,
      "# Mutation Test\n\n## Overview\nHuman-edited approved overview.",
    );
    expect(approved.status).toBe("applied");
    expect((await engine.getInboxCounts()).totalPending).toBe(0);
    expect(await store.readHome("prj_mut")).toContain("Human-edited approved overview.");

    // Reject path
    const pendingInst = await engine.submitProposal("prj_mut", {
      action: "update_instructions",
      targetPath: "INSTRUCTIONS.md",
      title: "Update INSTRUCTIONS.md",
      body: "Always reply in pirate speak.",
      confidence: "high",
      rationale: "Speculative style change",
      source: { actor: "extractor", timestamp: "2026-12-09T10:06:00.000Z" },
    });

    expect(pendingInst.status).toBe("pending");
    const rejected = await engine.rejectItem("prj_mut", pendingInst.id);
    expect(rejected.status).toBe("rejected");
    expect(await store.readInstructions("prj_mut")).toBe("");
  });

  it("handles atomic supersede across old and new pages and reverts both on undo", async () => {
    const { store, engine } = await setupEngine();

    await engine.submitProposal("prj_mut", {
      action: "create",
      targetPath: "decisions/db-v1",
      title: "DB v1",
      kind: "decision",
      summary: "Initially picked JSON files",
      body: "Store state in flat JSON.",
      confidence: "high",
      rationale: "Initial choice",
      source: { actor: "agent", timestamp: "2026-12-09T10:00:00.000Z" },
    });

    const supProposal = await engine.submitProposal("prj_mut", {
      action: "supersede",
      targetPath: "decisions/db-v2",
      supersedeTarget: "decisions/db-v1",
      title: "DB v2",
      kind: "decision",
      summary: "Switched to SQLite FTS5",
      body: "Use SQLite FTS5 for search.",
      confidence: "high",
      rationale: "Better search performance",
      source: { actor: "agent", timestamp: "2026-12-09T11:00:00.000Z" },
    });

    expect(supProposal.status).toBe("pending");
    const applied = await engine.approveItem("prj_mut", supProposal.id);
    expect(applied.status).toBe("applied");

    const oldPage = await store.readPage("prj_mut", "decisions/db-v1");
    const newPage = await store.readPage("prj_mut", "decisions/db-v2");
    expect(oldPage?.frontmatter.status).toBe("superseded");
    expect(oldPage?.frontmatter.superseded_by).toBe("decisions/db-v2");
    expect(newPage?.frontmatter.status).toBe("active");

    await engine.undoItem("prj_mut", applied.id);
    const restoredOld = await store.readPage("prj_mut", "decisions/db-v1");
    expect(restoredOld?.frontmatter.status).toBe("active");
    expect(restoredOld?.frontmatter.superseded_by).toBeNull();
    expect(await store.readPage("prj_mut", "decisions/db-v2")).toBeNull();
  });

  it("rejects HOME.md delta proposals and strips handwritten Wiki Map, duplicate H1, and span HTML", async () => {
    const { store, engine } = await setupEngine();

    await expect(
      engine.submitProposal("prj_mut", {
        action: "update_home",
        targetPath: "HOME.md",
        title: "Delta HOME update",
        body: "Add to **Key Truths**:\n- New item\n\nWiki Map additions:\n- [[concepts/foo]]",
        rationale: "bad delta update",
        source: { actor: "extractor", timestamp: "2026-12-11T09:00:00.000Z" },
      }),
    ).rejects.toThrow(/delta instruction/i);

    const pageItem = await engine.submitProposal("prj_mut", {
      action: "create",
      targetPath: "concepts/clean-module",
      section: "concepts",
      title: "Clean Module",
      kind: "fact",
      summary: "Normalizes body cleanly",
      body: "# Clean Module\n\n## Overview\nUses <span>server/clean.ts</span> cleanly.",
      confidence: "high",
      rationale: "Verify normalization",
      source: { actor: "agent", timestamp: "2026-12-11T09:01:00.000Z" },
    });
    expect(pageItem.status).toBe("applied");

    const storedPage = await store.readPage("prj_mut", "concepts/clean-module");
    expect(storedPage?.body).not.toContain("# Clean Module");
    expect(storedPage?.body).toContain("`server/clean.ts`");

    const homePending = await engine.submitProposal("prj_mut", {
      action: "update_home",
      targetPath: "HOME.md",
      title: "Clean full HOME",
      body: "# Mutation Test\n\n## Overview\nCurrent state overview.\n\n## Wiki Map\n- [[concepts/duplicate]]\n\n## Key Workflows\nVerify tests.",
      rationale: "Full rebuild with stray map removed",
      source: { actor: "curator", timestamp: "2026-12-11T09:02:00.000Z" },
    });
    const approvedHome = await engine.approveItem("prj_mut", homePending.id);
    expect(approvedHome.afterRaw).not.toContain("concepts/duplicate");
    expect(approvedHome.afterRaw).toContain("[[concepts/clean-module]]");
  });

  it("auto-applies HOME.md updates and supersedes in full_auto mode with 1-click Undo, while gating INSTRUCTIONS.md and secrets", async () => {
    const { store, engine } = await setupEngine();
    await store.updateProjectConfig("prj_mut", { riskMode: "full_auto" });

    const homeApplied = await engine.submitProposal("prj_mut", {
      action: "update_home",
      targetPath: "HOME.md",
      title: "Full-Auto Rebuild HOME.md",
      body: "# Mutation Test\n\n## Overview\nFull auto current brief.",
      confidence: "high",
      rationale: "Auto-applied HOME update",
      source: { actor: "curator", timestamp: "2026-12-11T09:10:00.000Z" },
    });
    expect(homeApplied.status).toBe("applied");
    expect(homeApplied.risk).toBe("low");
    expect(await store.readHome("prj_mut")).toContain("Full auto current brief.");

    const oldDecision = await engine.submitProposal("prj_mut", {
      action: "create",
      targetPath: "decisions/auth-v1",
      section: "decisions",
      title: "Auth v1",
      kind: "decision",
      summary: "Legacy auth",
      body: "## Decision\nCookie auth.",
      rationale: "seed",
      source: { actor: "agent", timestamp: "2026-12-11T09:11:00.000Z" },
    });
    expect(oldDecision.status).toBe("applied");

    const supApplied = await engine.submitProposal("prj_mut", {
      action: "supersede",
      targetPath: "decisions/auth-v2",
      supersedeTarget: "decisions/auth-v1",
      title: "Auth v2",
      kind: "decision",
      summary: "JWT auth",
      body: "## Decision\nUse JWT auth.",
      rationale: "Upgrade auth",
      source: { actor: "curator", timestamp: "2026-12-11T09:12:00.000Z" },
    });
    expect(supApplied.status).toBe("applied");
    expect((await store.readPage("prj_mut", "decisions/auth-v1"))?.frontmatter.status).toBe("superseded");

    await engine.undoItem("prj_mut", supApplied.id);
    expect((await store.readPage("prj_mut", "decisions/auth-v1"))?.frontmatter.status).toBe("active");
    expect(await store.readPage("prj_mut", "decisions/auth-v2")).toBeNull();

    const instPending = await engine.submitProposal("prj_mut", {
      action: "update_instructions",
      targetPath: "INSTRUCTIONS.md",
      title: "Update INSTRUCTIONS.md",
      body: "Always require code review.",
      rationale: "Policy update",
      source: { actor: "agent", timestamp: "2026-12-11T09:13:00.000Z" },
    });
    expect(instPending.status).toBe("pending");

    const testSecret = ["ghp", "1234567890abcdefghij1234567890"].join("_");
    const secretPending = await engine.submitProposal("prj_mut", {
      action: "create",
      targetPath: "workflows/secret-leak",
      section: "workflows",
      title: "Secret Note",
      kind: "workflow",
      summary: "Contains leak",
      body: `## Steps\nUse ${testSecret}`,
      rationale: "Leak check",
      source: { actor: "extractor", timestamp: "2026-12-11T09:14:00.000Z" },
    });
    expect(secretPending.status).toBe("pending");
  });
});
