import { WIKI_MAP_END, WIKI_MAP_START } from "./constants.js";

/**
 * Wiki-link parsing for the project-memory wiki.
 *
 * Pages reference each other with `[[concepts/auth]]` or
 * `[[concepts/auth|Auth flow]]`. These helpers are pure string functions so the
 * same code runs in the server bundle (Node) and the client bundle (React
 * Native).
 */

/**
 * Normalize a wiki target into a wiki key.
 *
 * - trims surrounding whitespace
 * - drops a trailing `.md` suffix
 * - lowercases
 * - collapses whitespace runs to `-`
 * - collapses repeated `/` and trims empty segments
 *
 * Returns `null` when the input cannot be a key: empty/whitespace only, a bare
 * `.md`, containing `..` (path traversal), or containing control characters.
 */
export function normalizeWikiKey(raw: string): string | null {
  let key = raw.trim();
  if (key.length === 0) {
    return null;
  }
  if (key.includes("..")) {
    return null;
  }
  if (/[\u0000-\u001f\u007f]/.test(key)) {
    return null;
  }

  // Strip the suffix before lowercasing so `Decisions/Use SQLite.MD` works too.
  key = key.replace(/\.md$/i, "");

  const segments = key
    .split("/")
    .map((segment) => segment.trim().toLowerCase().replace(/\s+/g, "-"))
    .filter((segment) => segment.length > 0);

  const normalized = segments.join("/");
  return normalized.length === 0 ? null : normalized;
}

/**
 * Blank out fenced code blocks and inline code spans while keeping the line
 * structure intact, so links that appear in examples are not treated as real
 * links. An unterminated fence runs to the end of the document.
 */
function stripCode(markdown: string): string {
  const lines = markdown.split("\n");
  const kept: string[] = [];
  let fenceChar: string | null = null;
  let fenceLength = 0;

  for (const line of lines) {
    const fence = /^(`{3,}|~{3,})/.exec(line.trimStart());

    if (fenceChar === null) {
      if (fence !== null) {
        fenceChar = fence[1][0];
        fenceLength = fence[1].length;
        kept.push("");
        continue;
      }
      kept.push(line.replace(/`[^`]*`/g, " "));
      continue;
    }

    if (
      fence !== null &&
      fence[1][0] === fenceChar &&
      fence[1].length >= fenceLength
    ) {
      fenceChar = null;
      fenceLength = 0;
    }
    kept.push("");
  }

  return kept.join("\n");
}

/**
 * Extract the normalized targets of every wiki link in a markdown document.
 *
 * Supports `[[target]]` and `[[target|Display Label]]`, skips links inside
 * fenced code blocks and inline code spans, and drops targets that cannot be a
 * wiki key (empty or path-traversing). Duplicates are removed, preserving the
 * order in which each target first appears.
 */
export function extractWikiLinks(markdown: string): string[] {
  if (markdown.length === 0) {
    return [];
  }

  const seen = new Set<string>();
  const links: string[] = [];

  for (const match of stripCode(markdown).matchAll(/\[\[([^[\]]+?)\]\]/g)) {
    const key = normalizeWikiKey(match[1].split("|")[0]);
    if (key === null || seen.has(key)) {
      continue;
    }
    seen.add(key);
    links.push(key);
  }

  return links;
}

export type WikiInlineToken =
  | { type: "text"; text: string }
  | { type: "code"; text: string }
  | { type: "bold"; text: string; children?: WikiInlineToken[] }
  | { type: "italic"; text: string; children?: WikiInlineToken[] }
  | { type: "bold_italic"; text: string; children?: WikiInlineToken[] }
  | { type: "strike"; text: string; children?: WikiInlineToken[] }
  | { type: "link"; label: string; url: string }
  | { type: "wikilink"; key: string; label: string | null; raw: string };

export type WikiMarkdownBlock =
  | { kind: "markdown"; text: string }
  | {
      kind: "rich_line";
      blockType: "paragraph" | "list_item" | "blockquote" | "heading";
      level?: number;
      bullet?: string;
      indent: number;
      tokens: WikiInlineToken[];
    };

/**
 * Remove the auto-generated Wiki Map block (`<!-- WIKI-MAP:START --> ... <!-- WIKI-MAP:END -->`)
 * from `HOME.md` for clean UI rendering without mutating the file on disk.
 */
export function stripWikiMapBlock(homeRaw: string): string {
  const normalized = homeRaw.replace(/\r\n?/g, "\n");
  const startIdx = normalized.indexOf(WIKI_MAP_START);
  const endIdx = normalized.indexOf(WIKI_MAP_END);

  if (startIdx !== -1 && endIdx !== -1 && endIdx >= startIdx) {
    const before = normalized.slice(0, startIdx).replace(/\s+$/, "");
    const after = normalized.slice(endIdx + WIKI_MAP_END.length).replace(/^\s+/, "");
    return [before, after].filter(Boolean).join("\n\n").trim();
  }

  return normalized.trim();
}

/**
 * Convert a normalized wiki key like `concepts/project-memory-storage` into a
 * readable fallback title (`Project Memory Storage`).
 */
export function humanizeWikiKey(key: string): string {
  const trimmed = key.trim().replace(/\.md$/i, "");
  if (!trimmed) return key;
  const slashIdx = trimmed.indexOf("/");
  const slugPart = slashIdx === -1 ? trimmed : trimmed.slice(slashIdx + 1) || trimmed;
  const words = slugPart
    .split(/[-_/]+/)
    .map((w) => w.trim())
    .filter(Boolean);
  if (words.length === 0) return trimmed;
  return words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9]/.test(ch);
}

function findClosingDelimiter(
  text: string,
  from: number,
  delimiter: string,
  requireBoundary = false,
): number {
  let idx = from;
  while (idx < text.length) {
    const found = text.indexOf(delimiter, idx);
    if (found === -1) return -1;
    const prevChar = found > 0 ? text[found - 1] : undefined;
    const nextChar = text[found + delimiter.length];
    if (
      text.slice(found, found + delimiter.length) === delimiter &&
      prevChar !== "\\" &&
      (!requireBoundary || !isWordChar(nextChar))
    ) {
      // Avoid matching the middle of a longer run of the same character (e.g., `**` for `*`).
      const sameBefore = delimiter.length === 1 && prevChar === delimiter;
      const sameAfter = delimiter.length === 1 && nextChar === delimiter;
      if (!sameBefore && !sameAfter) {
        return found;
      }
    }
    idx = found + 1;
  }
  return -1;
}

function tokensContainWikilink(tokens: readonly WikiInlineToken[]): boolean {
  for (const token of tokens) {
    if (token.type === "wikilink") return true;
    if ("children" in token && token.children && tokensContainWikilink(token.children)) {
      return true;
    }
  }
  return false;
}

/**
 * Tokenize inline Markdown + Obsidian `[[section/slug]]` / `[[section/slug|Label]]`
 * wiki links for safe React Native rendering. Inline code spans take precedence so
 * backticked `[[...]]` examples remain literal code spans, and underscore italics do
 * not split snake_case identifiers.
 */
export function tokenizeWikiInline(text: string): WikiInlineToken[] {
  const tokens: WikiInlineToken[] = [];

  const pushText = (chunk: string) => {
    if (!chunk) return;
    const prev = tokens[tokens.length - 1];
    if (prev && prev.type === "text") {
      prev.text += chunk;
    } else {
      tokens.push({ type: "text", text: chunk });
    }
  };

  let pos = 0;
  while (pos < text.length) {
    const ch = text[pos]!;

    // 1. Inline code span (`...` or ``...``)
    if (ch === "`") {
      let ticks = 1;
      while (pos + ticks < text.length && text[pos + ticks] === "`") {
        ticks += 1;
      }
      const fence = "`".repeat(ticks);
      let search = pos + ticks;
      let closePos = -1;
      while (search < text.length) {
        const cand = text.indexOf(fence, search);
        if (cand === -1) break;
        const afterEnd = cand + ticks;
        if (
          (cand === pos + ticks || text[cand - 1] !== "`") &&
          text[afterEnd] !== "`"
        ) {
          closePos = cand;
          break;
        }
        search = cand + 1;
      }
      if (closePos !== -1) {
        let codeText = text.slice(pos + ticks, closePos);
        if (
          codeText.length >= 2 &&
          codeText.startsWith(" ") &&
          codeText.endsWith(" ") &&
          codeText.trim().length > 0
        ) {
          codeText = codeText.slice(1, -1);
        }
        tokens.push({ type: "code", text: codeText });
        pos = closePos + ticks;
        continue;
      }
      pushText(fence);
      pos += ticks;
      continue;
    }

    // 2. Wiki link [[target]] or [[target|label]]
    if (ch === "[" && text[pos + 1] === "[") {
      const closePos = text.indexOf("]]", pos + 2);
      if (closePos !== -1) {
        const inner = text.slice(pos + 2, closePos);
        if (inner.length > 0 && !inner.includes("[") && !inner.includes("\n")) {
          const pipeIdx = inner.indexOf("|");
          const rawTarget = pipeIdx === -1 ? inner : inner.slice(0, pipeIdx);
          const rawLabel = pipeIdx === -1 ? null : inner.slice(pipeIdx + 1);
          const key = normalizeWikiKey(rawTarget);
          if (key !== null) {
            const cleanedLabel = rawLabel?.trim() || null;
            tokens.push({
              type: "wikilink",
              key,
              label: cleanedLabel,
              raw: text.slice(pos, closePos + 2),
            });
            pos = closePos + 2;
            continue;
          }
        }
      }
      pushText("[[");
      pos += 2;
      continue;
    }

    // 3. Standard Markdown link [label](https://...)
    if (ch === "[") {
      const linkMatch = /^\[([^\]\n]+)\]\(((?:https?:\/\/|mailto:)[^\s)\n]+)\)/.exec(
        text.slice(pos),
      );
      if (linkMatch) {
        tokens.push({
          type: "link",
          label: linkMatch[1]!,
          url: linkMatch[2]!,
        });
        pos += linkMatch[0].length;
        continue;
      }
    }

    // 4. Bold-italic ***...***, bold **...**, strike ~~...~~, italic *...* / _..._
    if (text.startsWith("***", pos)) {
      const close = findClosingDelimiter(text, pos + 3, "***");
      if (close > pos + 3) {
        const inner = text.slice(pos + 3, close);
        if (!inner.includes("\n")) {
          const children = tokenizeWikiInline(inner);
          tokens.push(
            children.some((t) => t.type !== "text")
              ? { type: "bold_italic", text: inner, children }
              : { type: "bold_italic", text: inner },
          );
          pos = close + 3;
          continue;
        }
      }
    }

    if (text.startsWith("**", pos)) {
      const close = findClosingDelimiter(text, pos + 2, "**");
      if (close > pos + 2) {
        const inner = text.slice(pos + 2, close);
        if (!inner.includes("\n") && !inner.startsWith(" ") && !inner.endsWith(" ")) {
          const children = tokenizeWikiInline(inner);
          tokens.push(
            children.some((t) => t.type !== "text")
              ? { type: "bold", text: inner, children }
              : { type: "bold", text: inner },
          );
          pos = close + 2;
          continue;
        }
      }
    }

    if (text.startsWith("~~", pos)) {
      const close = findClosingDelimiter(text, pos + 2, "~~");
      if (close > pos + 2) {
        const inner = text.slice(pos + 2, close);
        if (!inner.includes("\n") && !inner.startsWith(" ") && !inner.endsWith(" ")) {
          const children = tokenizeWikiInline(inner);
          tokens.push(
            children.some((t) => t.type !== "text")
              ? { type: "strike", text: inner, children }
              : { type: "strike", text: inner },
          );
          pos = close + 2;
          continue;
        }
      }
    }

    if (ch === "*") {
      const close = findClosingDelimiter(text, pos + 1, "*");
      if (close > pos + 1) {
        const inner = text.slice(pos + 1, close);
        if (!inner.includes("\n") && !inner.startsWith(" ") && !inner.endsWith(" ")) {
          const children = tokenizeWikiInline(inner);
          tokens.push(
            children.some((t) => t.type !== "text")
              ? { type: "italic", text: inner, children }
              : { type: "italic", text: inner },
          );
          pos = close + 1;
          continue;
        }
      }
    }

    if (ch === "_" && !isWordChar(pos > 0 ? text[pos - 1] : undefined)) {
      const close = findClosingDelimiter(text, pos + 1, "_", true);
      if (close > pos + 1) {
        const inner = text.slice(pos + 1, close);
        if (!inner.includes("\n") && !inner.startsWith(" ") && !inner.endsWith(" ")) {
          const children = tokenizeWikiInline(inner);
          tokens.push(
            children.some((t) => t.type !== "text")
              ? { type: "italic", text: inner, children }
              : { type: "italic", text: inner },
          );
          pos = close + 1;
          continue;
        }
      }
    }

    // 5. Consume plain text up to the next potential inline token delimiter
    const rest = text.slice(pos + 1);
    const nextSpecial = rest.search(/[`[*_~]/);
    if (nextSpecial === -1) {
      pushText(text.slice(pos));
      break;
    }
    pushText(text.slice(pos, pos + 1 + nextSpecial));
    pos += 1 + nextSpecial;
  }

  return tokens;
}

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})/;
const HEADING_RE = /^ {0,3}(#{1,6})\s+(.*)$/;
const BLOCKQUOTE_RE = /^ {0,3}>\s?(.*)$/;
const LIST_ITEM_RE = /^(\s*)(?:([-*+])|(\d+\.))\s+(.*)$/;
const THEMATIC_BREAK_RE = /^ {0,3}(?:[-*_]\s*){3,}$/;

function isFenceClosingLine(line: string, fenceChar: string, fenceLength: number): boolean {
  const m = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
  return m !== null && m[1]![0] === fenceChar && m[1]!.length >= fenceLength;
}

function hasWikiLinkInText(text: string): boolean {
  return tokensContainWikilink(tokenizeWikiInline(text));
}

/**
 * Partition Markdown into standard `<Markdown>` chunks (including all fenced code
 * blocks, tables, and plain prose/lists) and `rich_line` blocks whenever real
 * `[[section/slug]]` wiki links are present so they render as clickable links.
 */
export function parseMarkdownBlocksForWikiLinks(markdown: string): WikiMarkdownBlock[] {
  const normalized = markdown.replace(/\r\n?/g, "\n");
  if (!normalized.trim()) return [];

  const lines = normalized.split("\n");
  const blocks: WikiMarkdownBlock[] = [];
  let mdLines: string[] = [];

  const flushMarkdown = () => {
    if (mdLines.length === 0) return;
    const text = mdLines.join("\n").replace(/^\n+|\n+$/g, "");
    mdLines = [];
    if (!text.trim()) return;
    const prev = blocks[blocks.length - 1];
    if (prev && prev.kind === "markdown") {
      prev.text = `${prev.text}\n\n${text}`;
    } else {
      blocks.push({ kind: "markdown", text });
    }
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;

    // 1. Blank line
    if (line.trim() === "") {
      mdLines.push(line);
      i += 1;
      continue;
    }

    // 2. Fenced code block (always raw Markdown)
    const fenceOpen = FENCE_OPEN_RE.exec(line);
    if (fenceOpen) {
      const fenceChar = fenceOpen[1]![0]!;
      const fenceLen = fenceOpen[1]!.length;
      mdLines.push(line);
      i += 1;
      while (i < lines.length) {
        const innerLine = lines[i]!;
        mdLines.push(innerLine);
        i += 1;
        if (isFenceClosingLine(innerLine, fenceChar, fenceLen)) {
          break;
        }
      }
      continue;
    }

    // 3. Heading
    const headingMatch = HEADING_RE.exec(line);
    if (headingMatch) {
      const headingContent = headingMatch[2]!.trim();
      if (hasWikiLinkInText(headingContent)) {
        flushMarkdown();
        blocks.push({
          kind: "rich_line",
          blockType: "heading",
          level: headingMatch[1]!.length,
          indent: 0,
          tokens: tokenizeWikiInline(headingContent),
        });
      } else {
        mdLines.push(line);
      }
      i += 1;
      continue;
    }

    // 4. Thematic break
    if (THEMATIC_BREAK_RE.test(line)) {
      mdLines.push(line);
      i += 1;
      continue;
    }

    // 5. Blockquote run
    if (BLOCKQUOTE_RE.test(line)) {
      const quoteContents: string[] = [];
      const rawQuoteLines: string[] = [];
      while (i < lines.length) {
        const qMatch = BLOCKQUOTE_RE.exec(lines[i]!);
        if (!qMatch) break;
        rawQuoteLines.push(lines[i]!);
        quoteContents.push(qMatch[1]!);
        i += 1;
      }
      if (quoteContents.some((q) => hasWikiLinkInText(q))) {
        flushMarkdown();
        for (const q of quoteContents) {
          if (!q.trim()) continue;
          blocks.push({
            kind: "rich_line",
            blockType: "blockquote",
            indent: 0,
            tokens: tokenizeWikiInline(q.trim()),
          });
        }
      } else {
        mdLines.push(...rawQuoteLines);
      }
      continue;
    }

    // 6. Contiguous list group
    const firstListMatch = LIST_ITEM_RE.exec(line);
    if (firstListMatch) {
      interface CollectedItem {
        indent: number;
        bullet: string;
        parts: string[];
      }
      const items: CollectedItem[] = [];
      const rawListLines: string[] = [];

      while (i < lines.length) {
        const cur = lines[i]!;
        const listMatch = LIST_ITEM_RE.exec(cur);
        if (listMatch) {
          items.push({
            indent: Math.floor(listMatch[1]!.length / 2),
            bullet: listMatch[2] ?? listMatch[3]!,
            parts: [listMatch[4]!.trim()],
          });
          rawListLines.push(cur);
          i += 1;
          continue;
        }
        if (
          items.length > 0 &&
          cur.trim() !== "" &&
          /^\s+\S/.test(cur) &&
          !FENCE_OPEN_RE.test(cur)
        ) {
          items[items.length - 1]!.parts.push(cur.trim());
          rawListLines.push(cur);
          i += 1;
          continue;
        }
        if (
          cur.trim() === "" &&
          i + 1 < lines.length &&
          LIST_ITEM_RE.test(lines[i + 1]!)
        ) {
          rawListLines.push(cur);
          i += 1;
          continue;
        }
        break;
      }

      const listHasLinks = items.some((it) => hasWikiLinkInText(it.parts.join(" ")));
      if (listHasLinks) {
        flushMarkdown();
        for (const it of items) {
          blocks.push({
            kind: "rich_line",
            blockType: "list_item",
            indent: it.indent,
            bullet: it.bullet,
            tokens: tokenizeWikiInline(it.parts.join(" ")),
          });
        }
      } else {
        mdLines.push(...rawListLines);
      }
      continue;
    }

    // 7. Table line (keep in raw markdown so GFM tables render properly)
    if (line.trimStart().startsWith("|")) {
      mdLines.push(line);
      i += 1;
      continue;
    }

    // 8. Contiguous paragraph lines
    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i]!;
      if (
        cur.trim() === "" ||
        FENCE_OPEN_RE.test(cur) ||
        HEADING_RE.test(cur) ||
        THEMATIC_BREAK_RE.test(cur) ||
        BLOCKQUOTE_RE.test(cur) ||
        LIST_ITEM_RE.test(cur) ||
        cur.trimStart().startsWith("|")
      ) {
        break;
      }
      paraLines.push(cur);
      i += 1;
    }

    const joinedPara = paraLines.map((l) => l.trim()).join(" ");
    if (hasWikiLinkInText(joinedPara)) {
      flushMarkdown();
      blocks.push({
        kind: "rich_line",
        blockType: "paragraph",
        indent: 0,
        tokens: tokenizeWikiInline(joinedPara),
      });
    } else {
      mdLines.push(...paraLines);
    }
  }

  flushMarkdown();
  return blocks;
}
