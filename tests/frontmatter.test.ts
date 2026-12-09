import { describe, expect, it } from "vitest";
import type { Persona, SourceRef, WikiFrontmatter } from "../shared/schemas.js";
import {
  parseFrontmatterRaw,
  parsePersonaMarkdown,
  parseWikiPage,
  serializePersonaMarkdown,
  serializeWikiPage,
} from "../server/frontmatter.js";

const NOW = "2026-03-04T05:06:07Z";
const FALLBACK = { section: "concepts", slug: "auth-design", now: NOW };

const SOURCE_FULL: SourceRef = {
  agentId: "agt_123",
  workspaceId: "ws_9",
  turnId: "turn_7",
  actor: "agent",
  timestamp: "2026-12-09T10:00:00Z",
};
const SOURCE_MINIMAL: SourceRef = {
  actor: "curator",
  timestamp: "2026-12-10T11:00:00Z",
};

function makeFrontmatter(overrides: Partial<WikiFrontmatter> = {}): WikiFrontmatter {
  return {
    title: "Auth: Design Notes",
    section: "concepts",
    kind: "decision",
    status: "active",
    pinned: true,
    confidence: "high",
    summary: "Uses #filters, [brackets] and {braces}.",
    tags: ["auth", "two words", "c: d"],
    refs: ["src/auth.ts", "docs/api.md", "weird: ref"],
    valid_from: "2026-01-02T03:04:05Z",
    last_verified_at: "2026-02-03T04:05:06Z",
    superseded_by: null,
    sources: [SOURCE_FULL, SOURCE_MINIMAL],
    ...overrides,
  };
}

const BODY = "# Auth\n\nSessions are stored server side.\n";

describe("parseFrontmatterRaw", () => {
  it("returns the raw markdown when no frontmatter is present", () => {
    const raw = "# Heading\n\nJust prose.\n";
    const parsed = parseFrontmatterRaw(raw);
    expect(parsed.hasFrontmatter).toBe(false);
    expect(parsed.data).toEqual({});
    expect(parsed.body).toBe(raw);
  });

  it("parses scalars, booleans, nulls and quoted strings", () => {
    const raw = [
      "---",
      "title: Plain title",
      "section: concepts",
      'summary: "line one\\nline two \\"quoted\\" \\\\ backslash"',
      "single: 'it''s fine'",
      "pinned: true",
      "archived: false",
      "removed: null",
      "tilde: ~",
      "empty:",
      "numeric: 42",
      "---",
      "",
      "Body line",
    ].join("\n");

    const parsed = parseFrontmatterRaw(raw);
    expect(parsed.hasFrontmatter).toBe(true);
    expect(parsed.data).toMatchObject({
      title: "Plain title",
      section: "concepts",
      summary: 'line one\nline two "quoted" \\ backslash',
      single: "it's fine",
      pinned: true,
      archived: false,
      removed: null,
      tilde: null,
      empty: null,
      numeric: "42",
    });
    expect(parsed.body).toBe("\nBody line");
  });

  it("parses inline arrays including empty ones and quoted members", () => {
    const raw = ["---", "tags: [a, b, 'c: d', \"e, f\"]", "refs: []", "---", "", "Body"].join("\n");
    const parsed = parseFrontmatterRaw(raw);
    expect(parsed.data.tags).toEqual(["a", "b", "c: d", "e, f"]);
    expect(parsed.data.refs).toEqual([]);
  });

  it("parses block string arrays", () => {
    const raw = [
      "---",
      "refs:",
      "  - src/auth.ts",
      '  - "docs/api.md"',
      "tags:",
      "  - auth",
      "  - sessions",
      "---",
      "",
      "Body",
    ].join("\n");

    const parsed = parseFrontmatterRaw(raw);
    expect(parsed.data.refs).toEqual(["src/auth.ts", "docs/api.md"]);
    expect(parsed.data.tags).toEqual(["auth", "sessions"]);
  });

  it("flattens de-duplicated-dash nested block arrays instead of failing", () => {
    const parsed = parseFrontmatterRaw(["---", "refs:", "  - a", "    - b", "---", ""].join("\n"));
    expect(parsed.data.refs).toEqual(["a", "b"]);
  });

  it("parses a block array of flat objects", () => {
    const raw = [
      "---",
      "sources:",
      "  - actor: agent",
      '    agentId: "agt_123"',
      '    timestamp: "2026-12-09T10:00:00Z"',
      "  - actor: curator",
      '    timestamp: "2026-12-10T11:00:00Z"',
      "---",
      "",
      "Body",
    ].join("\n");

    const parsed = parseFrontmatterRaw(raw);
    expect(parsed.data.sources).toEqual([
      { actor: "agent", agentId: "agt_123", timestamp: "2026-12-09T10:00:00Z" },
      { actor: "curator", timestamp: "2026-12-10T11:00:00Z" },
    ]);
  });

  it("skips comments, blank lines and malformed lines without throwing", () => {
    const raw = [
      "---",
      "# a comment",
      "title: Survives",
      "",
      ":::not yaml",
      "  - orphan deeper",
      "tags: [unclosed",
      'summary: "unterminated',
      "plain malformed line",
      "---",
      "",
      "Body",
    ].join("\n");

    const parsed = parseFrontmatterRaw(raw);
    expect(parsed.hasFrontmatter).toBe(true);
    expect(parsed.data.title).toBe("Survives");
    expect(parsed.data.tags).toBe("[unclosed");
    expect(parsed.data.summary).toBe("unterminated");
  });

  it("normalizes CRLF input", () => {
    const raw = "---\r\ntitle: CRLF\r\npinned: true\r\n---\r\n\r\nBody\r\n";
    const parsed = parseFrontmatterRaw(raw);
    expect(parsed.hasFrontmatter).toBe(true);
    expect(parsed.data).toEqual({ title: "CRLF", pinned: true });
    expect(parsed.body).toBe("\nBody\n");
  });

  it("accepts a closing delimiter at EOF and empty frontmatter", () => {
    const atEof = parseFrontmatterRaw("---\ntitle: At EOF\n---");
    expect(atEof.hasFrontmatter).toBe(true);
    expect(atEof.data).toEqual({ title: "At EOF" });
    expect(atEof.body).toBe("");

    const empty = parseFrontmatterRaw("---\n---\n\nBody\n");
    expect(empty.hasFrontmatter).toBe(true);
    expect(empty.data).toEqual({});
    expect(empty.body).toBe("\nBody\n");
  });

  it("treats an unterminated block or a leading horizontal rule as plain markdown", () => {
    const unterminated = "---\ntitle: Broken\n\nBody\n";
    expect(parseFrontmatterRaw(unterminated)).toEqual({
      data: {},
      body: unterminated,
      hasFrontmatter: false,
    });

    const horizontalRule = "---\nJust a paragraph of prose.\n---\n\nMore prose.\n";
    const parsed = parseFrontmatterRaw(horizontalRule);
    expect(parsed.hasFrontmatter).toBe(false);
    expect(parsed.body).toBe(horizontalRule);
  });
});

describe("parseWikiPage", () => {
  it("derives defaults when frontmatter is missing and a heading exists", () => {
    const { frontmatter, body, hasFrontmatter } = parseWikiPage("# Auth Design\n\nBody.\n", FALLBACK);
    expect(hasFrontmatter).toBe(false);
    expect(body).toBe("# Auth Design\n\nBody.\n");
    expect(frontmatter).toEqual({
      title: "Auth Design",
      section: "concepts",
      kind: "fact",
      status: "active",
      pinned: false,
      confidence: "medium",
      summary: "",
      tags: [],
      refs: [],
      valid_from: NOW,
      last_verified_at: NOW,
      superseded_by: null,
      sources: [],
    });
  });

  it("falls back to the slug when there is no heading", () => {
    const { frontmatter, body } = parseWikiPage("Just prose, no heading.\n", FALLBACK);
    expect(frontmatter.title).toBe("auth-design");
    expect(body).toBe("Just prose, no heading.\n");
  });

  it("ignores headings inside fenced code blocks", () => {
    const raw = "```\n# not a title\n```\n\n# Real Title\n";
    expect(parseWikiPage(raw, FALLBACK).frontmatter.title).toBe("Real Title");
  });

  it("merges partial frontmatter with defaults", () => {
    const raw = [
      "---",
      "title: Partial",
      "kind: workflow",
      "tags: [one]",
      "---",
      "",
      "# Heading ignored",
    ].join("\n");

    const { frontmatter, body } = parseWikiPage(raw, FALLBACK);
    expect(frontmatter.title).toBe("Partial");
    expect(frontmatter.kind).toBe("workflow");
    expect(frontmatter.section).toBe("concepts");
    expect(frontmatter.confidence).toBe("medium");
    expect(frontmatter.tags).toEqual(["one"]);
    expect(frontmatter.valid_from).toBe(NOW);
    expect(body).toBe("# Heading ignored");
  });

  it("coerces unusable values to safe defaults", () => {
    const raw = [
      "---",
      "title: ''",
      "kind: nonsense",
      "status: gone",
      "confidence: certain",
      "pinned: yes",
      "superseded_by: concepts/other",
      "sources:",
      "  - actor: robot",
      "    timestamp: nope",
      "  - timestamp: missing-actor",
      "---",
      "",
      "# Derived Title",
    ].join("\n");

    const { frontmatter } = parseWikiPage(raw, FALLBACK);
    expect(frontmatter.title).toBe("Derived Title");
    expect(frontmatter.kind).toBe("fact");
    expect(frontmatter.status).toBe("active");
    expect(frontmatter.confidence).toBe("medium");
    expect(frontmatter.pinned).toBe(false);
    expect(frontmatter.superseded_by).toBe("concepts/other");
    expect(frontmatter.sources).toEqual([]);
  });

  it("keeps sources that match the schema", () => {
    const raw = [
      "---",
      "title: With Sources",
      "sources:",
      "  - actor: extractor",
      '    agentId: "agt_1"',
      '    timestamp: "2026-12-09T10:00:00Z"',
      "---",
    ].join("\n");

    const { frontmatter } = parseWikiPage(raw, FALLBACK);
    expect(frontmatter.sources).toEqual([
      { actor: "extractor", agentId: "agt_1", timestamp: "2026-12-09T10:00:00Z" },
    ]);
    expect(frontmatter.superseded_by).toBeNull();
  });

  it("defaults timestamps to the current time when now is omitted", () => {
    const { frontmatter } = parseWikiPage("Body.\n", { section: "concepts", slug: "s" });
    expect(frontmatter.valid_from).toMatch(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/);
    expect(frontmatter.last_verified_at).toBe(frontmatter.valid_from);
  });

  it("never throws on structurally odd input", () => {
    const inputs = [
      "",
      "\n\n",
      "---\n",
      "---\r\n---\r\n",
      "---\n\tkey:\tvalue\n---\n",
      "---\ntitle: First\ntitle: Second\n---\nBody",
      "---\nsources:\n  - actor: agent\n    timestamp: t\n    extra:\n      nested: 1\n---",
      "---\ntags: [a, [b]]\n---",
      "---\ntitle: |\n  block\n  lines\n---\nBody",
      "---\n  indented: value\n---",
      "---\n- just\n- a list\n---",
    ];

    for (const input of inputs) {
      const parsed = parseWikiPage(input, FALLBACK);
      expect(parsed.frontmatter.title.length, JSON.stringify(input)).toBeGreaterThan(0);
      expect(parsed.frontmatter.section).toBe("concepts");
      expect(parsed.frontmatter.sources.every((source) => source.actor === "agent")).toBe(true);
    }
  });
});

describe("serializeWikiPage", () => {
  it("emits an ordered, delimiter-framed document", () => {
    const out = serializeWikiPage(makeFrontmatter(), BODY);
    const keys = out
      .split("\n")
      .filter((line) => /^[a-z_]+:/.test(line))
      .map((line) => line.slice(0, line.indexOf(":")));

    expect(keys).toEqual([
      "title",
      "section",
      "kind",
      "status",
      "pinned",
      "confidence",
      "summary",
      "tags",
      "refs",
      "valid_from",
      "last_verified_at",
      "superseded_by",
      "sources",
    ]);
    expect(out.startsWith("---\n")).toBe(true);
    expect(out).toContain("\n---\n\n# Auth\n");
    expect(out.endsWith("\n")).toBe(true);
  });

  it("is deterministic", () => {
    const frontmatter = makeFrontmatter();
    expect(serializeWikiPage(frontmatter, BODY)).toBe(serializeWikiPage(frontmatter, BODY));
  });

  it("quotes values that would otherwise parse differently", () => {
    const out = serializeWikiPage(makeFrontmatter(), BODY);
    expect(out).toContain("title: 'Auth: Design Notes'");
    expect(out).toContain("summary: 'Uses #filters, [brackets] and {braces}.'");
    expect(out).toContain("tags: [auth, two words, 'c: d']");
    expect(out).toContain("refs: [src/auth.ts, docs/api.md, 'weird: ref']");
    expect(out).toContain("superseded_by: null");
    expect(out).toContain("pinned: true");
  });

  it("writes empty arrays and null supersessions explicitly", () => {
    const out = serializeWikiPage(
      makeFrontmatter({ tags: [], refs: [], summary: "", sources: [], superseded_by: null }),
      BODY,
    );
    expect(out).toContain("summary: \"\"");
    expect(out).toContain("tags: []");
    expect(out).toContain("refs: []");
    expect(out).toContain("sources: []");
    expect(out).toContain("superseded_by: null");
  });

  it("writes sources as a block array of flat objects", () => {
    const out = serializeWikiPage(makeFrontmatter(), BODY);
    expect(out).toContain(
      [
        "sources:",
        "  - agentId: agt_123",
        "    workspaceId: ws_9",
        "    turnId: turn_7",
        "    actor: agent",
        "    timestamp: '2026-12-09T10:00:00Z'",
        "  - actor: curator",
        "    timestamp: '2026-12-10T11:00:00Z'",
      ].join("\n"),
    );
  });

  it("strips leading body newlines and guarantees a trailing newline", () => {
    const frontmatter = makeFrontmatter();
    expect(serializeWikiPage(frontmatter, "\n\n# Auth\n")).toContain("\n---\n\n# Auth\n");
    expect(serializeWikiPage(frontmatter, "# Auth").endsWith("# Auth\n")).toBe(true);
    expect(serializeWikiPage(frontmatter, "")).toMatch(/\n---\n\n$/);
  });
});

describe("wiki round-trip", () => {
  it("preserves a full frontmatter and body", () => {
    const frontmatter = makeFrontmatter();
    const serialized = serializeWikiPage(frontmatter, BODY);
    const parsed = parseWikiPage(serialized, FALLBACK);

    expect(parsed.hasFrontmatter).toBe(true);
    expect(parsed.frontmatter).toEqual(frontmatter);
    expect(parsed.body).toBe(BODY);
    expect(serializeWikiPage(parsed.frontmatter, parsed.body)).toBe(serialized);
  });

  it("round-trips optional SourceRef fromSeq and toSeq provenance bounds", () => {
    const frontmatter = makeFrontmatter({
      sources: [
        {
          agentId: "agt_hist_1",
          workspaceId: "ws_1",
          fromSeq: 0,
          toSeq: 14,
          actor: "extractor",
          timestamp: "2026-12-09T12:00:00Z",
        },
      ],
    });
    const serialized = serializeWikiPage(frontmatter, BODY);
    expect(serialized).toContain("fromSeq: '0'");
    expect(serialized).toContain("toSeq: '14'");
    const parsed = parseWikiPage(serialized, FALLBACK);
    expect(parsed.frontmatter.sources[0]).toEqual({
      agentId: "agt_hist_1",
      workspaceId: "ws_1",
      fromSeq: 0,
      toSeq: 14,
      actor: "extractor",
      timestamp: "2026-12-09T12:00:00Z",
    });
  });

  it("round-trips every field independently", () => {
    const variants: Array<Partial<WikiFrontmatter>> = [
      { title: "Plain" },
      { title: "- leading dash" },
      { title: "trailing spaces  " },
      { title: "  leading spaces" },
      { title: "true" },
      { title: "42" },
      { title: "quotes ' and \" mixed" },
      { title: "newline\nin title", summary: "line\nbreak" },
      { title: "tab\there" },
      { title: "hash # inside" },
      { title: "braces {a} and [b]" },
      { status: "superseded", superseded_by: "concepts/replacement" },
      { status: "archived", pinned: false, confidence: "low" },
      { kind: "open_question", tags: [], refs: [], sources: [] },
      { summary: "comma, inside, plain" },
      { tags: ["comma, inside", "true", "null", "7"] },
      { refs: [] },
      { sources: [] },
    ];

    for (const overrides of variants) {
      const frontmatter = makeFrontmatter(overrides);
      const serialized = serializeWikiPage(frontmatter, BODY);
      const parsed = parseWikiPage(serialized, FALLBACK);
      expect(parsed.frontmatter, JSON.stringify(overrides)).toEqual(frontmatter);
      expect(parsed.body).toBe(BODY);
    }
  });
});

describe("persona markdown", () => {
  const persona: Persona = {
    id: "architect",
    name: "Architect: Lead",
    description: 'Systems thinking with "trade-offs" & constraints.',
    instructions: "First line.\n\nSecond paragraph.\n  - indented bullet\nLast line.",
    builtIn: true,
    updatedAt: "2026-05-06T07:08:09Z",
  };

  it("round-trips a persona with multiline instructions", () => {
    const serialized = serializePersonaMarkdown(persona);
    const parsed = parsePersonaMarkdown(serialized, "fallback-id");

    expect(parsed).toEqual(persona);
    expect(serializePersonaMarkdown(parsed)).toBe(serialized);
  });

  it("writes the five documented frontmatter fields in order", () => {
    const serialized = serializePersonaMarkdown(persona);
    const keys = serialized
      .split("\n")
      .filter((line) => /^[A-Za-z]+:/.test(line))
      .map((line) => line.slice(0, line.indexOf(":")));

    expect(keys).toEqual(["id", "name", "description", "builtIn", "updatedAt"]);
    expect(serialized).toContain("name: 'Architect: Lead'");
    expect(serialized).toContain("builtIn: true");
    expect(serialized).toContain("\n---\n\nFirst line.\n");
  });

  it("derives missing fields from the body and fallback id", () => {
    const raw = "# Pragmatic Maker\n\nBe direct.\n";
    const parsed = parsePersonaMarkdown(raw, "pragmatic-coder");
    expect(parsed.id).toBe("pragmatic-coder");
    expect(parsed.name).toBe("Pragmatic Maker");
    expect(parsed.description).toBe("");
    expect(parsed.builtIn).toBe(false);
    expect(parsed.instructions).toBe("# Pragmatic Maker\n\nBe direct.");
    expect(parsed.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/);
  });

  it("prefers frontmatter id and name when present", () => {
    const raw = [
      "---",
      "id: editor",
      "name: Editor",
      "description: Sharpens prose.",
      "builtIn: false",
      "updatedAt: 2026-01-01T00:00:00Z",
      "---",
      "",
      "Tighten sentences.",
    ].join("\n");

    const parsed = parsePersonaMarkdown(raw, "ignored-id");
    expect(parsed).toEqual({
      id: "editor",
      name: "Editor",
      description: "Sharpens prose.",
      instructions: "Tighten sentences.",
      builtIn: false,
      updatedAt: "2026-01-01T00:00:00Z",
    });
  });

  it("handles an empty instructions body", () => {
    const serialized = serializePersonaMarkdown({ ...persona, instructions: "" });
    const parsed = parsePersonaMarkdown(serialized, "architect");
    expect(parsed.instructions).toBe("");
    expect(parsed.id).toBe("architect");
  });
});
