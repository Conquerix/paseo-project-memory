import { describe, expect, it } from "vitest";
import { WIKI_MAP_END, WIKI_MAP_START } from "../shared/constants.js";
import {
  humanizeWikiKey,
  parseMarkdownBlocksForWikiLinks,
  stripWikiMapBlock,
  tokenizeWikiInline,
} from "../shared/wiki-links.js";

describe("wiki-links UI helpers", () => {
  it("stripWikiMapBlock removes generated map markers cleanly without altering surrounding prose", () => {
    const raw = [
      "# Paseo",
      "",
      "## Overview",
      "Main brief.",
      "",
      WIKI_MAP_START,
      "## Wiki Map",
      "- [[concepts/a]] (fact) — Summary",
      WIKI_MAP_END,
      "",
      "## Footer Notes",
      "Preserved section.",
      "",
    ].join("\n");

    expect(stripWikiMapBlock(raw)).toBe(
      "# Paseo\n\n## Overview\nMain brief.\n\n## Footer Notes\nPreserved section.",
    );

    const noMarkers = "# Simple\n\nNo map block here.\n";
    expect(stripWikiMapBlock(noMarkers)).toBe("# Simple\n\nNo map block here.");
  });

  it("humanizeWikiKey turns keys into readable fallback titles", () => {
    expect(humanizeWikiKey("concepts/project-memory-storage-layout")).toBe(
      "Project Memory Storage Layout",
    );
    expect(humanizeWikiKey("decisions/no_toolpolicy_in_bg")).toBe("No Toolpolicy In Bg");
    expect(humanizeWikiKey("auth-flow")).toBe("Auth Flow");
  });

  it("tokenizeWikiInline parses wikilinks, formatting, external links, and protects code & snake_case", () => {
    expect(tokenizeWikiInline("See [[concepts/auth]] and [[concepts/auth|Auth Flow]].")).toEqual([
      { type: "text", text: "See " },
      { type: "wikilink", key: "concepts/auth", label: null, raw: "[[concepts/auth]]" },
      { type: "text", text: " and " },
      {
        type: "wikilink",
        key: "concepts/auth",
        label: "Auth Flow",
        raw: "[[concepts/auth|Auth Flow]]",
      },
      { type: "text", text: "." },
    ]);

    expect(
      tokenizeWikiInline("Examples `[[section/slug]]` and ``[[nested]]`` stay literal code."),
    ).toEqual([
      { type: "text", text: "Examples " },
      { type: "code", text: "[[section/slug]]" },
      { type: "text", text: " and " },
      { type: "code", text: "[[nested]]" },
      { type: "text", text: " stay literal code." },
    ]);

    expect(
      tokenizeWikiInline(
        "Check **bold** *italic* ***both*** _em_ ~~old~~ [Docs](https://paseo.sh).",
      ),
    ).toEqual([
      { type: "text", text: "Check " },
      { type: "bold", text: "bold" },
      { type: "text", text: " " },
      { type: "italic", text: "italic" },
      { type: "text", text: " " },
      { type: "bold_italic", text: "both" },
      { type: "text", text: " " },
      { type: "italic", text: "em" },
      { type: "text", text: " " },
      { type: "strike", text: "old" },
      { type: "text", text: " " },
      { type: "link", label: "Docs", url: "https://paseo.sh" },
      { type: "text", text: "." },
    ]);

    // Underscores in identifiers must NOT turn into italics
    expect(
      tokenizeWikiInline("Call wiki_get_context, check last_verified_at and paseo_project_memory."),
    ).toEqual([
      {
        type: "text",
        text: "Call wiki_get_context, check last_verified_at and paseo_project_memory.",
      },
    ]);

    // Bold wrapping a real wikilink retains children tokens
    expect(tokenizeWikiInline("**See [[concepts/auth]]**")).toEqual([
      {
        type: "bold",
        text: "See [[concepts/auth]]",
        children: [
          { type: "text", text: "See " },
          { type: "wikilink", key: "concepts/auth", label: null, raw: "[[concepts/auth]]" },
        ],
      },
    ]);

    // Path traversal stays literal text
    expect(tokenizeWikiInline("Bad [[../secrets]] link")).toEqual([
      { type: "text", text: "Bad [[../secrets]] link" },
    ]);
  });

  it("parseMarkdownBlocksForWikiLinks preserves plain markdown and converts linked blocks consistently", () => {
    const plainDoc = [
      "# Title",
      "",
      "No real links here, only `[[concepts/inline-code]]`.",
      "",
      "```md",
      "- [[concepts/in-fence]]",
      "```",
      "",
      "- Bullet A",
      "- Bullet B",
    ].join("\n");

    expect(parseMarkdownBlocksForWikiLinks(plainDoc)).toEqual([
      { kind: "markdown", text: plainDoc },
    ]);

    const mixedDoc = [
      "# Heading",
      "",
      "Overview paragraph.",
      "",
      "## Related [[concepts/architecture]]",
      "",
      "> Quote referencing [[decisions/use-sqlite]].",
      "",
      "- First item without link",
      "- Second item referencing [[concepts/storage]]",
      "  wrapped on next line",
      "",
      "~~~",
      "[[should/stay-in-fence]]",
      "~~~",
      "",
      "Final paragraph citing [[entities/paseo]]",
      "across two lines.",
    ].join("\n");

    const blocks = parseMarkdownBlocksForWikiLinks(mixedDoc);
    expect(blocks[0]).toEqual({
      kind: "markdown",
      text: "# Heading\n\nOverview paragraph.",
    });
    expect(blocks[1]).toMatchObject({
      kind: "rich_line",
      blockType: "heading",
      level: 2,
    });
    expect(blocks[2]).toMatchObject({
      kind: "rich_line",
      blockType: "blockquote",
    });
    expect(blocks[3]).toMatchObject({
      kind: "rich_line",
      blockType: "list_item",
      bullet: "-",
      tokens: [{ type: "text", text: "First item without link" }],
    });
    expect(blocks[4]).toMatchObject({
      kind: "rich_line",
      blockType: "list_item",
      bullet: "-",
      tokens: [
        { type: "text", text: "Second item referencing " },
        { type: "wikilink", key: "concepts/storage", label: null, raw: "[[concepts/storage]]" },
        { type: "text", text: " wrapped on next line" },
      ],
    });
    expect(blocks[5]).toEqual({
      kind: "markdown",
      text: "~~~\n[[should/stay-in-fence]]\n~~~",
    });
    expect(blocks[6]).toEqual({
      kind: "rich_line",
      blockType: "paragraph",
      indent: 0,
      tokens: [
        { type: "text", text: "Final paragraph citing " },
        { type: "wikilink", key: "entities/paseo", label: null, raw: "[[entities/paseo]]" },
        { type: "text", text: " across two lines." },
      ],
    });
  });
});
