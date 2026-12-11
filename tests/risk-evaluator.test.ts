import { describe, expect, it } from "vitest";
import { detectPotentialSecrets, evaluateMutationRisk } from "../server/risk-evaluator.js";
import type { WikiFrontmatter } from "../shared/schemas.js";

function makeFrontmatter(overrides: Partial<WikiFrontmatter> = {}): WikiFrontmatter {
  return {
    title: "Test Page",
    section: "concepts",
    kind: "fact",
    status: "active",
    pinned: false,
    confidence: "high",
    summary: "Summary",
    tags: [],
    refs: [],
    valid_from: "2026-12-01T00:00:00.000Z",
    last_verified_at: "2026-12-01T00:00:00.000Z",
    superseded_by: null,
    sources: [],
    ...overrides,
  };
}

describe("risk-evaluator", () => {
  it("auto-applies (low risk) non-contradictory page creations in balanced mode", () => {
    const res = evaluateMutationRisk({
      riskMode: "balanced",
      action: "create",
      targetPath: "concepts/auth-flow",
      beforeRaw: null,
      afterRaw: "---\ntitle: Auth Flow\n---\n\nUses JWT cookies.",
      existingFrontmatter: null,
      confidence: "high",
    });
    expect(res.risk).toBe("low");
    expect(res.reasons).toEqual([]);
  });

  it("auto-applies small additive updates to unpinned non-decision pages", () => {
    const before = Array.from({ length: 10 }, (_, i) => `Line ${i + 1}`).join("\n");
    const after = `${before}\nLine 11: minor clarification.`;
    const res = evaluateMutationRisk({
      riskMode: "balanced",
      action: "update",
      targetPath: "concepts/auth-flow",
      beforeRaw: before,
      afterRaw: after,
      existingFrontmatter: makeFrontmatter(),
      confidence: "high",
    });
    expect(res.risk).toBe("low");
  });

  it("flags >40% rewrites in balanced mode", () => {
    const before = Array.from({ length: 10 }, (_, i) => `Old line ${i + 1}`).join("\n");
    const after = Array.from({ length: 10 }, (_, i) => `New line ${i + 1}`).join("\n");
    const res = evaluateMutationRisk({
      riskMode: "balanced",
      action: "update",
      targetPath: "concepts/auth-flow",
      beforeRaw: before,
      afterRaw: after,
      existingFrontmatter: makeFrontmatter(),
      confidence: "high",
    });
    expect(res.risk).toBe("high");
    expect(res.reasons.some((r) => r.includes("Large rewrite"))).toBe(true);
  });

  it("flags HOME.md, INSTRUCTIONS.md, pinned pages, decisions, retire/supersede/merge, contradictions, and low confidence", () => {
    expect(
      evaluateMutationRisk({
        riskMode: "balanced",
        action: "update_home",
        targetPath: "HOME.md",
        beforeRaw: "# Home",
        afterRaw: "# Home\nUpdated",
        existingFrontmatter: null,
      }).risk,
    ).toBe("high");

    expect(
      evaluateMutationRisk({
        riskMode: "balanced",
        action: "update_instructions",
        targetPath: "INSTRUCTIONS.md",
        beforeRaw: "Old",
        afterRaw: "New",
        existingFrontmatter: null,
      }).risk,
    ).toBe("high");

    expect(
      evaluateMutationRisk({
        riskMode: "balanced",
        action: "update",
        targetPath: "concepts/core",
        beforeRaw: "a\nb\nc\nd\ne",
        afterRaw: "a\nb\nc\nd\ne\nf",
        existingFrontmatter: makeFrontmatter({ pinned: true }),
      }).risk,
    ).toBe("high");

    expect(
      evaluateMutationRisk({
        riskMode: "balanced",
        action: "update",
        targetPath: "decisions/db",
        beforeRaw: "a\nb\nc\nd\ne",
        afterRaw: "a\nb\nc\nd\ne\nf",
        existingFrontmatter: makeFrontmatter({ section: "decisions", kind: "decision" }),
      }).risk,
    ).toBe("high");

    for (const action of ["supersede", "retire", "merge"] as const) {
      expect(
        evaluateMutationRisk({
          riskMode: "balanced",
          action,
          targetPath: "concepts/old",
          beforeRaw: "old",
          afterRaw: "new",
          existingFrontmatter: makeFrontmatter(),
        }).risk,
      ).toBe("high");
    }

    expect(
      evaluateMutationRisk({
        riskMode: "balanced",
        action: "create",
        targetPath: "concepts/x",
        beforeRaw: null,
        afterRaw: "contradicts",
        existingFrontmatter: null,
        contradictionDetected: true,
      }).risk,
    ).toBe("high");

    expect(
      evaluateMutationRisk({
        riskMode: "balanced",
        action: "create",
        targetPath: "concepts/speculative",
        beforeRaw: null,
        afterRaw: "maybe",
        existingFrontmatter: null,
        confidence: "low",
      }).risk,
    ).toBe("high");
  });

  it("respects strict and relaxed modes while always gating secrets", () => {
    expect(
      evaluateMutationRisk({
        riskMode: "strict",
        action: "create",
        targetPath: "concepts/note",
        beforeRaw: null,
        afterRaw: "normal note",
        existingFrontmatter: null,
      }).risk,
    ).toBe("high");

    expect(
      evaluateMutationRisk({
        riskMode: "relaxed",
        action: "update_home",
        targetPath: "HOME.md",
        beforeRaw: "# Home",
        afterRaw: "# Home\nUpdated",
        existingFrontmatter: null,
      }).risk,
    ).toBe("low");

    const secretText = "Use token ghp_1234567890abcdefghij1234567890 for CI";
    expect(detectPotentialSecrets(secretText).length).toBeGreaterThan(0);
    expect(
      evaluateMutationRisk({
        riskMode: "relaxed",
        action: "create",
        targetPath: "workflows/ci",
        beforeRaw: null,
        afterRaw: secretText,
        existingFrontmatter: null,
      }).risk,
    ).toBe("high");
  });

  it("allows >40% rewrites on living episodes in balanced mode while keeping curated pages gated", () => {
    const before = Array.from({ length: 10 }, (_, i) => `Old episode line ${i + 1}`).join("\n");
    const after = Array.from({ length: 10 }, (_, i) => `Refreshed episode line ${i + 1}`).join("\n");

    const episodeRes = evaluateMutationRisk({
      riskMode: "balanced",
      action: "update",
      targetPath: "episodes/2026-12-11-session",
      beforeRaw: before,
      afterRaw: after,
      existingFrontmatter: makeFrontmatter({ section: "episodes", kind: "episode" }),
      confidence: "high",
    });
    expect(episodeRes.risk).toBe("low");
  });

  it("auto-applies all wiki mutations in full_auto mode while still gating secrets and INSTRUCTIONS.md", () => {
    for (const testCase of [
      {
        action: "update_home" as const,
        targetPath: "HOME.md",
        beforeRaw: "# Project",
        afterRaw: "# Project\n\n## Overview\nRebuilt brief.",
        existingFrontmatter: null,
      },
      {
        action: "update" as const,
        targetPath: "concepts/core",
        beforeRaw: "Line 1\nLine 2\nLine 3",
        afterRaw: "Completely rewritten line A\nLine B\nLine C",
        existingFrontmatter: makeFrontmatter({ pinned: true }),
      },
      {
        action: "update" as const,
        targetPath: "decisions/db",
        beforeRaw: "Old decision.",
        afterRaw: "Updated decision.",
        existingFrontmatter: makeFrontmatter({ section: "decisions", kind: "decision" }),
      },
      {
        action: "supersede" as const,
        targetPath: "decisions/db-v2",
        beforeRaw: null,
        afterRaw: "Superseding body.",
        existingFrontmatter: null,
      },
      {
        action: "retire" as const,
        targetPath: "questions/old",
        beforeRaw: "Question?",
        afterRaw: "Question?\n> Archived",
        existingFrontmatter: makeFrontmatter({ section: "questions", kind: "open_question" }),
      },
      {
        action: "merge" as const,
        targetPath: "concepts/merged",
        beforeRaw: "Part A",
        afterRaw: "Part A + Part B",
        existingFrontmatter: makeFrontmatter(),
        mergeSourceCount: 2,
      },
    ]) {
      expect(
        evaluateMutationRisk({
          riskMode: "full_auto",
          confidence: "low",
          contradictionDetected: true,
          ...testCase,
        }).risk,
      ).toBe("low");
    }

    const instRes = evaluateMutationRisk({
      riskMode: "full_auto",
      action: "update_instructions",
      targetPath: "INSTRUCTIONS.md",
      beforeRaw: "Old",
      afterRaw: "New",
      existingFrontmatter: null,
    });
    expect(instRes.risk).toBe("high");
    expect(instRes.reasons.some((r) => r.includes("INSTRUCTIONS.md"))).toBe(true);

    const testSecret = ["ghp", "1234567890abcdefghij1234567890"].join("_");
    const secretRes = evaluateMutationRisk({
      riskMode: "full_auto",
      action: "create",
      targetPath: "workflows/ci",
      beforeRaw: null,
      afterRaw: `Use ${testSecret}`,
      existingFrontmatter: null,
    });
    expect(secretRes.risk).toBe("high");
    expect(secretRes.reasons.some((r) => r.includes("secret"))).toBe(true);
  });
});
