import type { DiffLine } from "./schemas.js";

/**
 * Line-oriented diffing for project-memory pages.
 *
 * These helpers are pure string functions so the same code runs in the server
 * bundle (Node) and in the client bundle (React Native).
 */

/**
 * Largest changed region (in lines, per side) that is diffed with the full LCS
 * table. Above this the table would grow quadratically, so we emit the whole
 * changed region as removals followed by additions instead. The result is still
 * a correct diff, just not a minimal one.
 */
const MAX_LCS_LINES = 1200;

/**
 * Split text into lines.
 *
 * - CRLF and lone CR are normalized to LF so Windows checkouts diff cleanly.
 * - `""` yields `[]`, so creating a file produces only additions and deleting a
 *   file produces only removals.
 * - A single trailing newline is treated as a line terminator, not as an extra
 *   empty line, so `"a\nb\n"` and `"a\nb"` are the same content.
 */
function splitLines(input: string): string[] {
  if (input.length === 0) {
    return [];
  }
  const lines = input.replace(/\r\n?/g, "\n").split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

/**
 * Diff two line arrays into a flat op list that still contains every context
 * line. Callers trim the context down to the window they want to show.
 */
function buildOps(before: string[], after: string[]): DiffLine[] {
  const ops: DiffLine[] = [];

  let prefix = 0;
  const maxPrefix = Math.min(before.length, after.length);
  while (prefix < maxPrefix && before[prefix] === after[prefix]) {
    prefix++;
  }

  let suffix = 0;
  const maxSuffix = Math.min(before.length - prefix, after.length - prefix);
  while (
    suffix < maxSuffix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix++;
  }

  for (let i = 0; i < prefix; i++) {
    ops.push({ type: "context", line: before[i] });
  }

  const changedBefore = before.slice(prefix, before.length - suffix);
  const changedAfter = after.slice(prefix, after.length - suffix);

  if (
    changedBefore.length > MAX_LCS_LINES ||
    changedAfter.length > MAX_LCS_LINES
  ) {
    for (const line of changedBefore) {
      ops.push({ type: "remove", line });
    }
    for (const line of changedAfter) {
      ops.push({ type: "add", line });
    }
  } else {
    ops.push(...lcsOps(changedBefore, changedAfter));
  }

  for (let i = before.length - suffix; i < before.length; i++) {
    ops.push({ type: "context", line: before[i] });
  }

  return ops;
}

/**
 * Longest-common-subsequence line diff over a single changed region.
 *
 * The table is a flat `Int32Array` of `(n + 1) * (m + 1)` entries, filled
 * bottom-up, then walked forward greedily. Consecutive changes are grouped so a
 * replaced block reads as all removals followed by all additions.
 */
function lcsOps(before: string[], after: string[]): DiffLine[] {
  const n = before.length;
  const m = after.length;
  const width = m + 1;
  const table = new Int32Array((n + 1) * width);

  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i * width + j] =
        before[i] === after[j]
          ? table[(i + 1) * width + j + 1] + 1
          : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
    }
  }

  const ops: DiffLine[] = [];
  const removals: string[] = [];
  const additions: string[] = [];

  const flush = (): void => {
    for (const line of removals) {
      ops.push({ type: "remove", line });
    }
    for (const line of additions) {
      ops.push({ type: "add", line });
    }
    removals.length = 0;
    additions.length = 0;
  };

  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (before[i] === after[j]) {
      flush();
      ops.push({ type: "context", line: before[i] });
      i++;
      j++;
    } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) {
      removals.push(before[i]);
      i++;
    } else {
      additions.push(after[j]);
      j++;
    }
  }
  while (i < n) {
    removals.push(before[i]);
    i++;
  }
  while (j < m) {
    additions.push(after[j]);
    j++;
  }
  flush();

  return ops;
}

function normalizeContext(contextLines: number): number {
  if (!Number.isFinite(contextLines)) {
    return 0;
  }
  return Math.max(0, Math.floor(contextLines));
}

/**
 * Keep every changed line plus at most `contextLines` unchanged lines on either
 * side of each change. Unchanged lines further away are dropped, so a one-line
 * edit in a long page reads as a short hunk instead of the whole file.
 */
function windowOps(ops: DiffLine[], contextLines: number): DiffLine[] {
  const keep: boolean[] = new Array<boolean>(ops.length).fill(false);
  let hasChanges = false;

  for (let i = 0; i < ops.length; i++) {
    if (ops[i].type === "context") {
      continue;
    }
    hasChanges = true;
    const start = Math.max(0, i - contextLines);
    const end = Math.min(ops.length - 1, i + contextLines);
    for (let k = start; k <= end; k++) {
      keep[k] = true;
    }
  }

  if (!hasChanges) {
    return [];
  }

  const result: DiffLine[] = [];
  for (let i = 0; i < ops.length; i++) {
    if (keep[i]) {
      result.push(ops[i]);
    }
  }
  return result;
}

function clamp01(value: number): number {
  if (value < 0) {
    return 0;
  }
  if (value > 1) {
    return 1;
  }
  return value;
}

/**
 * Compute a windowed line diff between two text blobs.
 *
 * Returns `[]` when the two texts are line-identical (including when they only
 * differ in line endings). Additions and removals are always preserved in full;
 * surrounding unchanged lines are trimmed to `contextLines` on each side of a
 * change, and distant unchanged lines between two hunks are omitted, so the
 * result is a hunk view rather than a full-file listing.
 */
export function computeLineDiff(
  before: string,
  after: string,
  contextLines = 3,
): DiffLine[] {
  if (before === after) {
    return [];
  }
  const ops = buildOps(splitLines(before), splitLines(after));
  return windowOps(ops, normalizeContext(contextLines));
}

/**
 * Compute how much of the document changed, as a number in `[0, 1]`.
 *
 * The ratio is line churn relative to the larger of the two documents:
 *
 *   (removedLines + addedLines) / max(beforeLines.length, afterLines.length, 1)
 *
 * so a single appended line on a ten-line page is ~0.09 (a small, low-risk
 * edit), replacing half the lines reaches 1.0, and a full rewrite is 1.0. The
 * denominator is the larger document so that pure additions and pure deletions
 * both stay proportional to the file size rather than to the churn total, and
 * the result is clamped to `[0, 1]`. Callers that classify risk compare against
 * a threshold around 0.4 ("at least 40% of the document was rewritten").
 *
 * Edge cases: identical text is 0; creating a file from nothing or deleting a
 * document is 1 (the largest possible change).
 *
 * Very large changed regions (> 1200 lines per side) skip the LCS table, so
 * every line in that region counts as changed and the ratio saturates at 1.
 */
export function computeChangeRatio(before: string, after: string): number {
  if (before === after) {
    return 0;
  }
  if (before.length === 0 || after.length === 0) {
    return 1;
  }

  const beforeLines = splitLines(before);
  const afterLines = splitLines(after);
  if (beforeLines.length === 0 || afterLines.length === 0) {
    return 1;
  }

  let removedLines = 0;
  let addedLines = 0;
  for (const op of buildOps(beforeLines, afterLines)) {
    if (op.type === "remove") {
      removedLines++;
    } else if (op.type === "add") {
      addedLines++;
    }
  }

  const changedLines = removedLines + addedLines;
  if (changedLines === 0) {
    return 0;
  }

  const baseline = Math.max(beforeLines.length, afterLines.length, 1);
  return clamp01(changedLines / baseline);
}
