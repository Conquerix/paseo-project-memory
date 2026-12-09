import { describe, expect, it } from "vitest";
import { computeChangeRatio, computeLineDiff } from "../shared/diff.js";
import { extractWikiLinks, normalizeWikiKey } from "../shared/wiki-links.js";

function numberedLines(count: number, label = "line"): string[] {
  return Array.from({ length: count }, (_, index) => `${label} ${index}`);
}

describe("computeLineDiff", () => {
  it("returns no lines for identical documents", () => {
    expect(computeLineDiff("", "")).toEqual([]);
    expect(computeLineDiff("a\nb\nc", "a\nb\nc")).toEqual([]);
  });

  it("returns no lines when documents differ only by line endings", () => {
    expect(computeLineDiff("a\r\nb", "a\nb")).toEqual([]);
    expect(computeLineDiff("a\nb\n", "a\nb")).toEqual([]);
  });

  it("treats an empty before as a pure creation", () => {
    const diff = computeLineDiff("", "# Title\n\nBody");
    expect(diff).toEqual([
      { type: "add", line: "# Title" },
      { type: "add", line: "" },
      { type: "add", line: "Body" },
    ]);
    expect(diff.every((entry) => entry.type === "add")).toBe(true);
  });

  it("treats an empty after as a pure deletion", () => {
    const diff = computeLineDiff("# Title\n\nBody", "");
    expect(diff).toEqual([
      { type: "remove", line: "# Title" },
      { type: "remove", line: "" },
      { type: "remove", line: "Body" },
    ]);
    expect(diff.every((entry) => entry.type === "remove")).toBe(true);
  });

  it("diffs a single changed line with surrounding context", () => {
    const diff = computeLineDiff("a\nb\nc", "a\nB\nc");
    expect(diff).toEqual([
      { type: "context", line: "a" },
      { type: "remove", line: "b" },
      { type: "add", line: "B" },
      { type: "context", line: "c" },
    ]);
  });

  it("reports an appended line as an addition only", () => {
    const diff = computeLineDiff("a\nb", "a\nb\nc");
    expect(diff).toEqual([
      { type: "context", line: "a" },
      { type: "context", line: "b" },
      { type: "add", line: "c" },
    ]);
  });

  it("normalizes CRLF input in the reported lines", () => {
    const diff = computeLineDiff("a\r\nb\r\nc", "a\r\nB\r\nc");
    expect(diff).toEqual([
      { type: "context", line: "a" },
      { type: "remove", line: "b" },
      { type: "add", line: "B" },
      { type: "context", line: "c" },
    ]);
    expect(diff.every((entry) => !entry.line.includes("\r"))).toBe(true);
  });

  it("trims unchanged context to three lines by default", () => {
    const before = numberedLines(30).join("\n");
    const after = before.replace("line 15", "line 15 edited");
    const diff = computeLineDiff(before, after);

    expect(diff.filter((entry) => entry.type === "context")).toEqual([
      { type: "context", line: "line 12" },
      { type: "context", line: "line 13" },
      { type: "context", line: "line 14" },
      { type: "context", line: "line 16" },
      { type: "context", line: "line 17" },
      { type: "context", line: "line 18" },
    ]);
    expect(diff.filter((entry) => entry.type === "remove")).toEqual([
      { type: "remove", line: "line 15" },
    ]);
    expect(diff.filter((entry) => entry.type === "add")).toEqual([
      { type: "add", line: "line 15 edited" },
    ]);
  });

  it("honors a custom context size", () => {
    const before = numberedLines(20).join("\n");
    const after = before.replace("line 10", "line 10 edited");
    const diff = computeLineDiff(before, after, 1);

    expect(diff).toEqual([
      { type: "context", line: "line 9" },
      { type: "remove", line: "line 10" },
      { type: "add", line: "line 10 edited" },
      { type: "context", line: "line 11" },
    ]);
  });

  it("drops all context when asked for zero", () => {
    const before = numberedLines(10).join("\n");
    const after = numberedLines(10)
      .map((line, index) => (index === 0 || index === 9 ? `${line} edited` : line))
      .join("\n");
    const diff = computeLineDiff(before, after, 0);

    expect(diff).toEqual([
      { type: "remove", line: "line 0" },
      { type: "add", line: "line 0 edited" },
      { type: "remove", line: "line 9" },
      { type: "add", line: "line 9 edited" },
    ]);
  });

  it("never drops added or removed lines", () => {
    const before = numberedLines(40).join("\n");
    const after = numberedLines(40)
      .map((line, index) => (index % 8 === 0 ? `${line} changed` : line))
      .join("\n");
    const diff = computeLineDiff(before, after, 0);

    expect(diff.filter((entry) => entry.type === "remove")).toHaveLength(5);
    expect(diff.filter((entry) => entry.type === "add")).toHaveLength(5);
    expect(diff.every((entry) => entry.type !== "context")).toBe(true);
  });

  it("falls back to a linear diff for regions above the LCS limit", () => {
    const before = numberedLines(1300, "old").join("\n");
    const after = numberedLines(1300, "new").join("\n");
    const diff = computeLineDiff(before, after, 0);

    expect(diff).toHaveLength(2600);
    expect(diff.slice(0, 1300).every((entry) => entry.type === "remove")).toBe(true);
    expect(diff.slice(1300).every((entry) => entry.type === "add")).toBe(true);
  });

  it("stays cheap for a large file with a small edit", () => {
    const lines = numberedLines(5000);
    const after = [...lines];
    after[2500] = "line 2500 edited";
    const diff = computeLineDiff(lines.join("\n"), after.join("\n"));

    expect(diff).toHaveLength(8);
    expect(diff.filter((entry) => entry.type === "remove")).toEqual([
      { type: "remove", line: "line 2500" },
    ]);
  });

  it("clamps a negative context size to zero", () => {
    const diff = computeLineDiff("a\nb", "a\nB", -4);
    expect(diff).toEqual([
      { type: "remove", line: "b" },
      { type: "add", line: "B" },
    ]);
  });
});

describe("computeChangeRatio", () => {
  it("is zero for identical text", () => {
    expect(computeChangeRatio("", "")).toBe(0);
    expect(computeChangeRatio("a\nb", "a\nb")).toBe(0);
  });

  it("is one for creation and deletion", () => {
    expect(computeChangeRatio("", "a\nb")).toBe(1);
    expect(computeChangeRatio("a\nb", "")).toBe(1);
  });

  it("treats a one line append to a ten line file as a small change", () => {
    const before = numberedLines(10).join("\n");
    const ratio = computeChangeRatio(before, `${before}\nline 10`);

    expect(ratio).toBeGreaterThan(0);
    expect(ratio).toBeLessThanOrEqual(0.4);
    expect(ratio).toBeCloseTo(1 / 11, 5);
  });

  it("reports a single line edit as a small change", () => {
    const before = numberedLines(10).join("\n");
    const after = before.replace("line 4", "line 4 edited");
    expect(computeChangeRatio(before, after)).toBeCloseTo(0.2, 5);
  });

  it("reports a rewrite of most lines as a large change", () => {
    const before = numberedLines(10).join("\n");
    const after = numberedLines(10)
      .map((line, index) => (index < 6 ? `rewritten ${index}` : line))
      .join("\n");

    expect(computeChangeRatio(before, after)).toBeGreaterThan(0.4);
  });

  it("saturates at one for a complete rewrite", () => {
    const before = numberedLines(10, "old").join("\n");
    const after = numberedLines(10, "new").join("\n");
    expect(computeChangeRatio(before, after)).toBe(1);
  });

  it("stays exact for a small edit in a large file", () => {
    const lines = numberedLines(5000);
    const after = [...lines];
    after[2500] = "line 2500 edited";
    expect(computeChangeRatio(lines.join("\n"), after.join("\n"))).toBeCloseTo(
      2 / 5000,
      8,
    );
  });

  it("stays within zero and one and grows with churn", () => {
    const before = numberedLines(12).join("\n");
    const ratios = [0, 1, 2, 3, 4, 5, 6, 12].map((changed) => {
      const after = numberedLines(12)
        .map((line, index) => (index < changed ? `changed ${index}` : line))
        .join("\n");
      return computeChangeRatio(before, after);
    });

    for (const ratio of ratios) {
      expect(ratio).toBeGreaterThanOrEqual(0);
      expect(ratio).toBeLessThanOrEqual(1);
    }
    for (let index = 1; index < ratios.length; index++) {
      expect(ratios[index]).toBeGreaterThanOrEqual(ratios[index - 1]);
    }
  });

  it("saturates for regions above the LCS limit", () => {
    const before = numberedLines(3000, "old").join("\n");
    const after = numberedLines(3000, "new").join("\n");
    expect(computeChangeRatio(before, after)).toBe(1);
  });
});

describe("extractWikiLinks", () => {
  it("returns nothing for an empty document", () => {
    expect(extractWikiLinks("")).toEqual([]);
  });

  it("extracts plain wiki links", () => {
    expect(extractWikiLinks("See [[concepts/auth]] and [[decisions/use-sqlite]]")).toEqual([
      "concepts/auth",
      "decisions/use-sqlite",
    ]);
  });

  it("extracts the target of a labeled wiki link", () => {
    expect(extractWikiLinks("See [[concepts/auth|Auth Flow]] for details.")).toEqual([
      "concepts/auth",
    ]);
  });

  it("normalizes targets", () => {
    expect(
      extractWikiLinks("[[Decisions/Use SQLite.md]] [[  Concepts / Auth  ]]"),
    ).toEqual(["decisions/use-sqlite", "concepts/auth"]);
  });

  it("deduplicates while preserving first-seen order", () => {
    expect(extractWikiLinks("[[b]] [[a]] [[B]] [[b.md]] [[A|Label]]")).toEqual([
      "b",
      "a",
    ]);
  });

  it("ignores links inside fenced code blocks", () => {
    const markdown = [
      "# Doc",
      "[[real/link]]",
      "```ts",
      "const link = '[[ignored/in-fence]]';",
      "```",
      "[[after/fence]]",
    ].join("\n");

    expect(extractWikiLinks(markdown)).toEqual(["real/link", "after/fence"]);
  });

  it("ignores links inside tilde fences and unterminated fences", () => {
    expect(
      extractWikiLinks(["[[visible]]", "~~~", "[[hidden]]", "~~~", "[[also-visible]]"].join("\n")),
    ).toEqual(["visible", "also-visible"]);

    expect(extractWikiLinks(["[[visible]]", "```", "[[hidden]]"].join("\n"))).toEqual([
      "visible",
    ]);
  });

  it("ignores links inside inline code", () => {
    expect(
      extractWikiLinks("Inline `[[ignored/inline]]` but [[kept/link]] outside."),
    ).toEqual(["kept/link"]);
  });

  it("ignores markdown links and malformed brackets", () => {
    expect(
      extractWikiLinks("[label](https://example.com) [[]] [[   ]] [[unclosed"),
    ).toEqual([]);
  });

  it("drops path-traversing targets", () => {
    expect(
      extractWikiLinks("[[concepts/auth]] [[../secrets]] [[../../etc/passwd]]"),
    ).toEqual(["concepts/auth"]);
  });
});

describe("normalizeWikiKey", () => {
  it("normalizes paths, casing, spaces and the markdown suffix", () => {
    expect(normalizeWikiKey("Decisions/Use SQLite.md")).toBe("decisions/use-sqlite");
    expect(normalizeWikiKey("concepts/auth")).toBe("concepts/auth");
    expect(normalizeWikiKey("  Concepts/Auth.MD  ")).toBe("concepts/auth");
    expect(normalizeWikiKey("Workflows/Release  Process")).toBe("workflows/release-process");
  });

  it("collapses repeated and leading or trailing slashes", () => {
    expect(normalizeWikiKey("concepts//auth")).toBe("concepts/auth");
    expect(normalizeWikiKey("/concepts/auth/")).toBe("concepts/auth");
  });

  it("rejects empty and invalid keys", () => {
    expect(normalizeWikiKey("")).toBeNull();
    expect(normalizeWikiKey("   ")).toBeNull();
    expect(normalizeWikiKey(".md")).toBeNull();
    expect(normalizeWikiKey("/")).toBeNull();
    expect(normalizeWikiKey("concepts/\u0000auth")).toBeNull();
  });

  it("rejects path traversal", () => {
    expect(normalizeWikiKey("../secrets")).toBeNull();
    expect(normalizeWikiKey("concepts/../auth")).toBeNull();
    expect(normalizeWikiKey("..")).toBeNull();
  });

  it("is idempotent", () => {
    const key = normalizeWikiKey("Decisions/Use SQLite.md");
    expect(key).toBe("decisions/use-sqlite");
    expect(normalizeWikiKey(key ?? "")).toBe("decisions/use-sqlite");
  });
});
