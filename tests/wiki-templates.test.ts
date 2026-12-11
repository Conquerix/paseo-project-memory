import { describe, expect, it } from "vitest";
import {
  buildEpisodeSlug,
  detectChangelogPhrasing,
  extractMarkdownH2Headings,
  looksLikeHomeDelta,
  normalizeHomeProse,
  normalizeWikiPageBody,
  renderHomeBlueprintForPrompt,
  renderSectionBlueprintsForPrompt,
  stripHandwrittenWikiMapSection,
  stripInlineHtmlSpans,
  stripLeadingDatePrefixes,
} from "../shared/wiki-templates.js";

describe("wiki-templates & normalizers", () => {
  it("prevents double-dated episode slugs cleanly", () => {
    expect(stripLeadingDatePrefixes("2026-12-09-2026-12-09-acp-bridge")).toBe("acp-bridge");
    expect(buildEpisodeSlug("2026-12-11", "2026-12-09-2026-12-09-acp-bridge")).toBe(
      "2026-12-11-acp-bridge",
    );
    expect(buildEpisodeSlug("2026-12-11", "New Feature Release")).toBe(
      "2026-12-11-new-feature-release",
    );
    expect(buildEpisodeSlug("2026-12-11", "2026-12-11")).toBe("2026-12-11-session");
  });

  it("extracts H2 headings outside fenced code and normalizes HTML spans and duplicate H1s", () => {
    const body = [
      "# Retain Pocket ID as the IdP (v3)",
      "",
      "## Decision",
      "Uses `Pocket ID` and <span>secrets-gate.ts</span> cleanly, plus <span>plain text note</span>.",
      "",
      "```markdown",
      "## Fake Code Heading",
      "<span>inside_code_stays_literal</span>",
      "```",
      "",
      "## Context",
      "Current state overview.",
    ].join("\n");

    const normalized = normalizeWikiPageBody(body, "Retain Pocket ID as the IdP (v3), abandon Logto");
    expect(normalized).not.toContain("# Retain Pocket ID");
    expect(normalized).toContain("Uses `Pocket ID` and `secrets-gate.ts` cleanly, plus plain text note.");
    expect(normalized).toContain("<span>inside_code_stays_literal</span>");
    expect(extractMarkdownH2Headings(normalized)).toEqual(["Decision", "Context"]);
    expect(stripInlineHtmlSpans("`<span>literal</span>`")).toBe("`<span>literal</span>`");
  });

  it("detects HOME.md delta instructions and strips handwritten Wiki Maps", () => {
    const delta = [
      "Add to **Key Truths & Guardrails**:",
      "",
      "- Shipped v1.1.0",
      "",
      "Wiki Map additions:",
      "- [[concepts/foo]]",
    ].join("\n");
    expect(looksLikeHomeDelta(delta)).toBe(true);
    expect(looksLikeHomeDelta("# Paseo\n\n## Overview\nCurrent architecture overview.")).toBe(false);

    const messyHome = [
      "# shulker",
      "",
      "## Overview",
      "NixOS infrastructure repo.",
      "",
      "## Wiki Map",
      "- [[concepts/a]] — duplicate hand-written map",
      "- [[decisions/b]] — should be stripped",
      "",
      "## Key Workflows",
      "Run `nix flake check`.",
    ].join("\n");

    const cleaned = normalizeHomeProse(messyHome, "shulker");
    expect(cleaned).not.toContain("duplicate hand-written map");
    expect(cleaned).toContain("## Overview");
    expect(cleaned).toContain("## Key Workflows");
    expect(stripHandwrittenWikiMapSection("No heading yet\n\n## Wiki Map\n- x")).toBe("No heading yet");
  });

  it("detects changelog phrasing outside code blocks and renders prompt blueprints", () => {
    const badText = [
      "Add to **Overview**: This subsystem is no longer experimental and shipped after GH013.",
      "`design is now implemented`",
    ].join("\n");
    const hits = detectChangelogPhrasing(badText);
    expect(hits.some((h) => /no longer/i.test(h))).toBe(true);
    expect(hits.some((h) => /shipped after/i.test(h))).toBe(true);
    expect(hits.some((h) => /design is now implemented/i.test(h))).toBe(false);

    expect(renderSectionBlueprintsForPrompt(["decisions", "concepts"])).toContain("## Decision");
    expect(renderHomeBlueprintForPrompt("Paseo", 200)).toContain("CURRENT STATE ONLY");
  });
});
