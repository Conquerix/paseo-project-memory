import { describe, expect, it } from "vitest";
import { serializeWikiPage } from "../server/frontmatter.js";
import { auditProjectWiki, formatAuditReportForPrompt } from "../server/wiki-audit.js";
import type { StoredWikiPage } from "../server/wiki-store.js";
import type { WikiFrontmatter } from "../shared/schemas.js";

function makePage(
  key: string,
  overrides: Partial<WikiFrontmatter>,
  body: string,
): StoredWikiPage {
  const [section, slug] = key.split("/") as [string, string];
  const fm: WikiFrontmatter = {
    title: overrides.title ?? slug,
    section,
    kind: overrides.kind ?? "fact",
    status: overrides.status ?? "active",
    pinned: overrides.pinned ?? false,
    confidence: overrides.confidence ?? "high",
    summary: overrides.summary ?? "",
    tags: overrides.tags ?? [],
    refs: overrides.refs ?? [],
    valid_from: overrides.valid_from ?? "2026-12-09T10:00:00.000Z",
    last_verified_at: overrides.last_verified_at ?? "2026-12-09T10:00:00.000Z",
    superseded_by: overrides.superseded_by ?? null,
    sources: overrides.sources ?? [{ actor: "extractor", timestamp: "2026-12-09T10:00:00.000Z" }],
  };
  return {
    key,
    section,
    slug,
    frontmatter: fm,
    body,
    raw: serializeWikiPage(fm, body),
  };
}

describe("wiki-audit deterministic structural checker", () => {
  it("flags delta HOME.md, broken wikilinks, duplicate clusters, weak structure, double-dated episodes, and resolved questions", () => {
    const pages: StoredWikiPage[] = [
      makePage(
        "concepts/oneline-compact-lines-output",
        {
          title: "Oneline compact lines output",
          summary: "history_recall and wiki_search return compact lines array when oneline is true",
          tags: ["oneline", "recall", "search"],
        },
        `# Oneline compact lines output\n\nUses <span>agent-tools.ts</span> and links [[concepts/nonexistent-page]]. This is now no longer returning hits.`,
      ),
      makePage(
        "concepts/history-recall-oneline-compact-lines",
        {
          title: "history_recall and wiki_search oneline compact lines",
          summary: "When oneline is true both wiki_search and history_recall return compact lines arrays",
          tags: ["oneline", "recall", "search"],
        },
        "Short note.",
      ),
      makePage(
        "questions/replace-pocket-id",
        {
          title: "Replace Pocket ID with another IdP",
          kind: "open_question",
          summary: "Resolved: Pocket ID v3 is retained.",
        },
        "## Question\nShould we replace Pocket ID?\n\n## Context\nEvaluated Logto.\n\n## Evidence & Options\n- Pocket ID v3.\n\n## Resolution Criteria\nUser decision.",
      ),
      makePage(
        "episodes/2026-12-09-2026-12-09-acp-bridge-live",
        {
          title: "ACP Bridge Verification",
          kind: "episode",
          summary: "Live verification session.",
        },
        "## Session Goal\nVerify ACP.",
      ),
    ];

    const deltaHome = [
      "Add to **Key Truths & Guardrails**:",
      "",
      "- Some changelog bullet referring to [[concepts/missing-in-home]].",
      "",
      "## Wiki Map",
      "- [[concepts/oneline-compact-lines-output]]",
    ].join("\n");

    const report = auditProjectWiki({
      projectName: "Paseo",
      homeRaw: deltaHome,
      homeMaxLines: 200,
      pages,
      driftedPages: ["concepts/oneline-compact-lines-output"],
      stalePages: [],
    });

    expect(report.homeIssues.some((i) => i.includes("delta instruction"))).toBe(true);
    expect(report.homeIssues.some((i) => i.includes("hand-written Wiki Map"))).toBe(true);
    expect(report.brokenLinks).toEqual(
      expect.arrayContaining([
        { sourceKey: "HOME.md", missingTarget: "concepts/missing-in-home" },
        { sourceKey: "concepts/oneline-compact-lines-output", missingTarget: "concepts/nonexistent-page" },
      ]),
    );
    expect(report.duplicateClusters.length).toBeGreaterThanOrEqual(1);
    expect(
      report.duplicateClusters.some(
        (c) =>
          c.keys.includes("concepts/oneline-compact-lines-output") &&
          c.keys.includes("concepts/history-recall-oneline-compact-lines"),
      ),
    ).toBe(true);
    expect(report.doubleDatedEpisodes).toEqual(["episodes/2026-12-09-2026-12-09-acp-bridge-live"]);
    expect(report.resolvedActiveQuestions).toEqual(["questions/replace-pocket-id"]);

    const weakFirst = report.weakStructurePages.find(
      (p) => p.key === "concepts/oneline-compact-lines-output",
    );
    expect(weakFirst).toBeDefined();
    expect(weakFirst?.issues.some((i) => i.includes("Missing canonical blueprint headings"))).toBe(
      true,
    );
    expect(weakFirst?.issues.some((i) => i.includes("redundant '# Title' H1"))).toBe(true);
    expect(weakFirst?.issues.some((i) => i.includes("<span>"))).toBe(true);

    const formatted = formatAuditReportForPrompt(report);
    expect(formatted).toContain("Broken Wikilinks");
    expect(formatted).toContain("Double-Dated Episodes");
  });
});
