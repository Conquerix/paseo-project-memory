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
