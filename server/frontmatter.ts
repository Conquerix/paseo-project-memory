import { PersonaSchema, WikiFrontmatterSchema } from "../shared/schemas.js";
import type { Persona, SourceRef, WikiFrontmatter } from "../shared/schemas.js";

/**
 * Deterministic reader/writer for the YAML subset used in Markdown frontmatter.
 *
 * The parser accepts the shapes this plugin writes (scalars, inline string
 * arrays, block string arrays, block arrays of flat objects) plus a few
 * hand-editing conveniences (comments, blank lines, block scalars). Anything it
 * does not understand is skipped instead of raising, so a malformed wiki page
 * never breaks a project load.
 */

type YamlScalar = string | boolean | null;
type YamlNode = YamlScalar | YamlNode[] | YamlMapping;
type YamlMapping = { [key: string]: YamlNode };

interface Line {
  indent: number;
  text: string;
}

interface ParseResult {
  value: YamlNode;
  next: number;
}

export interface ParsedFrontmatter {
  data: Record<string, unknown>;
  body: string;
  hasFrontmatter: boolean;
}

const FRONTMATTER_DELIMITER = /^---\s*$/;
const KEY_LINE = /^([\w.$-]+)\s*:(?:[ \t]+(.*))?$/;
const NUMBER_LIKE = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

const WIKI_KIND_VALUES: ReadonlySet<WikiFrontmatter["kind"]> = new Set<WikiFrontmatter["kind"]>([
  "fact",
  "decision",
  "constraint",
  "preference",
  "entity",
  "workflow",
  "open_question",
  "episode",
]);
const WIKI_STATUS_VALUES: ReadonlySet<WikiFrontmatter["status"]> = new Set<WikiFrontmatter["status"]>([
  "active",
  "superseded",
  "archived",
]);
const CONFIDENCE_VALUES: ReadonlySet<WikiFrontmatter["confidence"]> = new Set<
  WikiFrontmatter["confidence"]
>(["high", "medium", "low"]);
const ACTOR_VALUES: ReadonlySet<SourceRef["actor"]> = new Set<SourceRef["actor"]>([
  "agent",
  "extractor",
  "curator",
  "user",
]);

/* -------------------------------------------------------------------------- */
/* Public API                                                                  */
/* -------------------------------------------------------------------------- */

export function parseFrontmatterRaw(raw: string): ParsedFrontmatter {
  const text = normalizeNewlines(raw);
  const split = splitFrontmatter(text);
  if (!split) {
    return { data: {}, body: text, hasFrontmatter: false };
  }
  const lines = toLines(split.frontmatter);
  let data: YamlMapping = {};
  try {
    const parsed = parseMapping(lines, firstMeaningful(lines, 0), 0);
    if (isMapping(parsed.value)) {
      data = parsed.value;
    }
  } catch {
    data = {};
  }
  return { data: { ...data }, body: split.body, hasFrontmatter: true };
}

export function parseWikiPage(
  raw: string,
  fallback: { section: string; slug: string; now?: string },
): { frontmatter: WikiFrontmatter; body: string; hasFrontmatter: boolean } {
  const parsed = parseFrontmatterRaw(raw);
  const data = parsed.data;
  const now = nonEmptyString(fallback.now) ?? new Date().toISOString();
  const body = parsed.hasFrontmatter ? stripLeadingNewlines(parsed.body) : parsed.body;

  const candidate = {
    title: nonEmptyString(data.title) ?? deriveTitleFromBody(body) ?? fallback.slug,
    section: nonEmptyString(data.section) ?? fallback.section,
    kind: pickEnum(data.kind, WIKI_KIND_VALUES, "fact"),
    status: pickEnum(data.status, WIKI_STATUS_VALUES, "active"),
    pinned: typeof data.pinned === "boolean" ? data.pinned : false,
    confidence: pickEnum(data.confidence, CONFIDENCE_VALUES, "medium"),
    summary: typeof data.summary === "string" ? data.summary : "",
    tags: toStringList(data.tags),
    refs: toStringList(data.refs),
    valid_from: nonEmptyString(data.valid_from) ?? now,
    last_verified_at: nonEmptyString(data.last_verified_at) ?? now,
    superseded_by: nonEmptyString(data.superseded_by),
    sources: toSourceRefs(data.sources),
  };

  return {
    frontmatter: WikiFrontmatterSchema.parse(candidate),
    body,
    hasFrontmatter: parsed.hasFrontmatter,
  };
}

export function serializeWikiPage(frontmatter: WikiFrontmatter, body: string): string {
  const lines: string[] = [
    `title: ${formatScalar(frontmatter.title)}`,
    `section: ${formatScalar(frontmatter.section)}`,
    `kind: ${formatScalar(frontmatter.kind)}`,
    `status: ${formatScalar(frontmatter.status)}`,
    `pinned: ${frontmatter.pinned ? "true" : "false"}`,
    `confidence: ${formatScalar(frontmatter.confidence)}`,
    `summary: ${formatScalar(frontmatter.summary)}`,
    `tags: ${formatStringArray(frontmatter.tags)}`,
    `refs: ${formatStringArray(frontmatter.refs)}`,
    `valid_from: ${formatScalar(frontmatter.valid_from)}`,
    `last_verified_at: ${formatScalar(frontmatter.last_verified_at)}`,
    `superseded_by: ${frontmatter.superseded_by === null ? "null" : formatScalar(frontmatter.superseded_by)}`,
  ];

  if (frontmatter.sources.length === 0) {
    lines.push("sources: []");
  } else {
    lines.push("sources:");
    for (const source of frontmatter.sources) {
      const fields = sourceFields(source);
      fields.forEach(([key, value], index) => {
        const prefix = index === 0 ? "  - " : "    ";
        lines.push(`${prefix}${key}: ${formatScalar(value)}`);
      });
    }
  }

  return composeMarkdown(lines, body);
}

export function parsePersonaMarkdown(raw: string, fallbackId: string): Persona {
  const parsed = parseFrontmatterRaw(raw);
  const data = parsed.data;
  const body = parsed.hasFrontmatter ? stripLeadingNewlines(parsed.body) : parsed.body;
  const id = nonEmptyString(data.id) ?? fallbackId;

  return PersonaSchema.parse({
    id,
    name: nonEmptyString(data.name) ?? deriveTitleFromBody(body) ?? id,
    description: typeof data.description === "string" ? data.description : "",
    instructions: body.trimEnd(),
    builtIn: typeof data.builtIn === "boolean" ? data.builtIn : false,
    updatedAt: nonEmptyString(data.updatedAt) ?? new Date().toISOString(),
  });
}

export function serializePersonaMarkdown(persona: Persona): string {
  const lines: string[] = [
    `id: ${formatScalar(persona.id)}`,
    `name: ${formatScalar(persona.name)}`,
    `description: ${formatScalar(persona.description)}`,
    `builtIn: ${persona.builtIn ? "true" : "false"}`,
    `updatedAt: ${formatScalar(persona.updatedAt)}`,
  ];
  return composeMarkdown(lines, persona.instructions);
}

/* -------------------------------------------------------------------------- */
/* Frontmatter framing                                                         */
/* -------------------------------------------------------------------------- */

function normalizeNewlines(raw: string): string {
  const withoutBom = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  return withoutBom.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function splitFrontmatter(text: string): { frontmatter: string; body: string } | null {
  const lines = text.split("\n");
  const opening = lines[0];
  if (opening === undefined || !FRONTMATTER_DELIMITER.test(opening)) {
    return null;
  }
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i] as string;
    if (!FRONTMATTER_DELIMITER.test(line)) {
      continue;
    }
    const frontmatter = lines.slice(1, i).join("\n");
    // A horizontal rule at the top of a plain Markdown file looks like an
    // opening delimiter; require at least one `key:` line to accept it.
    if (!looksLikeMapping(frontmatter)) {
      return null;
    }
    return { frontmatter, body: lines.slice(i + 1).join("\n") };
  }
  return null;
}

function looksLikeMapping(frontmatter: string): boolean {
  const meaningful = frontmatter
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
  if (meaningful.length === 0) {
    return true;
  }
  return meaningful.some((line) => KEY_LINE.test(line) || sequenceEntryText(line) !== null);
}

function composeMarkdown(frontmatterLines: string[], body: string): string {
  const content = stripLeadingNewlines(body);
  const document = `---\n${frontmatterLines.join("\n")}\n---\n\n${content}`;
  return document.endsWith("\n") ? document : `${document}\n`;
}

function stripLeadingNewlines(text: string): string {
  return text.replace(/^\n+/, "");
}

/* -------------------------------------------------------------------------- */
/* Block parser                                                                */
/* -------------------------------------------------------------------------- */

function toLines(content: string): Line[] {
  return content.split("\n").map((raw) => {
    const leading = /^[ \t]*/.exec(raw)?.[0] ?? "";
    const indent = leading.replace(/\t/g, "  ").length;
    return { indent, text: raw.slice(leading.length) };
  });
}

function isIgnorable(line: Line): boolean {
  return line.text.length === 0 || line.text.startsWith("#");
}

function firstMeaningful(lines: Line[], from: number): number {
  let index = from;
  while (index < lines.length && isIgnorable(lines[index] as Line)) {
    index += 1;
  }
  return index;
}

function skipDeeperLines(lines: Line[], from: number, indent: number): number {
  let index = from;
  while (index < lines.length) {
    const line = lines[index] as Line;
    if (!isIgnorable(line) && line.indent <= indent) {
      break;
    }
    index += 1;
  }
  return index;
}

function sequenceEntryText(text: string): string | null {
  if (!text.startsWith("-")) {
    return null;
  }
  if (text.length === 1) {
    return "";
  }
  const separator = text[1];
  if (separator !== " " && separator !== "\t") {
    return null;
  }
  return text.slice(2).trim();
}

function parseChildBlock(lines: Line[], from: number, parentIndent: number): ParseResult {
  const start = firstMeaningful(lines, from);
  const line = lines[start];
  if (line === undefined || line.indent <= parentIndent) {
    return { value: null, next: start };
  }
  if (sequenceEntryText(line.text) !== null) {
    return parseSequence(lines, start, line.indent);
  }
  return parseMapping(lines, start, line.indent);
}

function parseMapping(lines: Line[], from: number, indent: number): ParseResult {
  const mapping: YamlMapping = {};
  let index = from;
  while (index < lines.length) {
    const line = lines[index] as Line;
    if (isIgnorable(line)) {
      index += 1;
      continue;
    }
    if (line.indent < indent) {
      break;
    }
    if (line.indent > indent) {
      index = skipDeeperLines(lines, index, indent);
      continue;
    }
    const match = KEY_LINE.exec(line.text);
    if (!match) {
      index += 1;
      continue;
    }
    const key = match[1] as string;
    const rest = (match[2] ?? "").trim();
    if (rest === "|" || rest === ">") {
      const folded = rest === ">";
      const collected: string[] = [];
      let next = firstMeaningful(lines, index + 1);
      while (next < lines.length && (lines[next] as Line).indent > indent) {
        collected.push((lines[next] as Line).text);
        next = firstMeaningful(lines, next + 1);
      }
      mapping[key] = collected.join(folded ? " " : "\n");
      index = next;
      continue;
    }
    if (rest.length > 0) {
      mapping[key] = parseInlineValue(rest);
      index += 1;
      continue;
    }
    const child = parseChildBlock(lines, index + 1, indent);
    mapping[key] = child.value;
    index = child.next;
  }
  return { value: mapping, next: index };
}

function parseSequence(lines: Line[], from: number, indent: number): ParseResult {
  const items: YamlNode[] = [];
  let index = from;
  while (index < lines.length) {
    const line = lines[index] as Line;
    if (isIgnorable(line)) {
      index += 1;
      continue;
    }
    if (line.indent < indent) {
      break;
    }
    const entry = sequenceEntryText(line.text);
    if (entry === null) {
      if (line.indent <= indent) {
        break;
      }
      index = skipDeeperLines(lines, index, indent);
      continue;
    }
    if (entry.length === 0) {
      const child = parseChildBlock(lines, index + 1, line.indent);
      items.push(child.value);
      index = child.next;
      continue;
    }
    if (KEY_LINE.test(entry)) {
      // Block array of objects: the first key shares the `- ` line and the
      // remaining keys are indented continuation lines.
      const itemIndent = line.indent + 2;
      const childStart = firstMeaningful(lines, index + 1);
      let end = childStart;
      while (end < lines.length) {
        const candidate = lines[end] as Line;
        if (!isIgnorable(candidate) && candidate.indent <= line.indent) {
          break;
        }
        end += 1;
      }
      const itemLines: Line[] = [{ indent: itemIndent, text: entry }];
      for (let cursor = childStart; cursor < end; cursor += 1) {
        itemLines.push(lines[cursor] as Line);
      }
      items.push(parseMapping(itemLines, 0, itemIndent).value);
      index = end;
      continue;
    }
    items.push(parseInlineValue(entry));
    index += 1;
  }
  return { value: items, next: index };
}

/* -------------------------------------------------------------------------- */
/* Inline scalars                                                              */
/* -------------------------------------------------------------------------- */

function parseInlineValue(text: string): YamlNode {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const first = trimmed[0];
  if (first === '"') {
    return parseDoubleQuoted(trimmed).value;
  }
  if (first === "'") {
    return parseSingleQuoted(trimmed).value;
  }
  if (first === "[") {
    return trimmed.endsWith("]")
      ? parseInlineArray(trimmed.slice(1, -1))
      : stripInlineComment(trimmed);
  }
  return parsePlainScalar(trimmed);
}

function parsePlainScalar(text: string): YamlScalar {
  const value = stripInlineComment(text).trim();
  if (value.length === 0) {
    return null;
  }
  if (value === "~") {
    return null;
  }
  const lowered = value.toLowerCase();
  if (lowered === "null") {
    return null;
  }
  if (lowered === "true") {
    return true;
  }
  if (lowered === "false") {
    return false;
  }
  return value;
}

function stripInlineComment(text: string): string {
  const index = text.search(/[ \t]#/);
  return index === -1 ? text : text.slice(0, index).trimEnd();
}

function parseDoubleQuoted(text: string): { value: string } {
  let value = "";
  let index = 1;
  while (index < text.length) {
    const char = text[index] as string;
    if (char === "\\") {
      const escaped = text[index + 1];
      index += 2;
      if (escaped === undefined) {
        value += "\\";
        break;
      }
      if (escaped === "u") {
        const hex = text.slice(index, index + 4);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          value += String.fromCharCode(Number.parseInt(hex, 16));
          index += 4;
        } else {
          value += "\\u";
        }
        continue;
      }
      value += unescapeCharacter(escaped);
      continue;
    }
    if (char === '"') {
      return { value };
    }
    value += char;
    index += 1;
  }
  return { value };
}

function unescapeCharacter(escaped: string): string {
  switch (escaped) {
    case "n":
      return "\n";
    case "t":
      return "\t";
    case "r":
      return "\r";
    case "0":
      return "\0";
    case '"':
      return '"';
    case "\\":
      return "\\";
    case "/":
      return "/";
    default:
      // Reserved escape: keep it verbatim rather than losing data.
      return `\\${escaped}`;
  }
}

function parseSingleQuoted(text: string): { value: string } {
  let value = "";
  let index = 1;
  while (index < text.length) {
    const char = text[index] as string;
    if (char === "'") {
      if (text[index + 1] === "'") {
        value += "'";
        index += 2;
        continue;
      }
      return { value };
    }
    value += char;
    index += 1;
  }
  return { value };
}

function parseInlineArray(inner: string): YamlNode[] {
  const items: YamlNode[] = [];
  for (const raw of splitInlineItems(inner)) {
    const item = raw.trim();
    if (item.length === 0) {
      continue;
    }
    items.push(parseInlineValue(item));
  }
  return items;
}

function splitInlineItems(inner: string): string[] {
  const items: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let index = 0; index < inner.length; index += 1) {
    const char = inner[index] as string;
    if (quote === '"') {
      current += char;
      if (char === "\\" && index + 1 < inner.length) {
        current += inner[index + 1] as string;
        index += 1;
      } else if (char === '"') {
        quote = null;
      }
      continue;
    }
    if (quote === "'") {
      current += char;
      if (char === "'") {
        if (inner[index + 1] === "'") {
          current += "'";
          index += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      continue;
    }
    if (char === ",") {
      items.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  items.push(current);
  return items;
}

/* -------------------------------------------------------------------------- */
/* Serializer                                                                  */
/* -------------------------------------------------------------------------- */

function formatStringArray(values: readonly string[]): string {
  if (values.length === 0) {
    return "[]";
  }
  return `[${values.map((value) => formatScalar(value, true)).join(", ")}]`;
}

function formatScalar(value: string, inline = false): string {
  if (!needsQuotes(value, inline)) {
    return value;
  }
  if (value === "") {
    return '""';
  }
  if (value.includes("'") || /[\n\r\t]/.test(value) || CONTROL_CHARS.test(value)) {
    return `"${escapeDoubleQuoted(value)}"`;
  }
  return `'${value}'`;
}

function needsQuotes(value: string, inline: boolean): boolean {
  if (value.length === 0) {
    return true;
  }
  if (value !== value.trim()) {
    return true;
  }
  if (CONTROL_CHARS.test(value)) {
    return true;
  }
  if (/[:#[\]{}"']/.test(value)) {
    return true;
  }
  if (inline && value.includes(",")) {
    return true;
  }
  const lowered = value.toLowerCase();
  if (lowered === "true" || lowered === "false" || lowered === "null" || lowered === "~") {
    return true;
  }
  return NUMBER_LIKE.test(value);
}

function escapeDoubleQuoted(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t")
    .replace(/[\u0000-\u001f\u007f]/g, (char) => {
      const code = char.charCodeAt(0).toString(16).padStart(4, "0");
      return `\\u${code}`;
    });
}

function sourceFields(source: SourceRef): Array<[string, string]> {
  const fields: Array<[string, string]> = [];
  if (source.agentId !== undefined) {
    fields.push(["agentId", source.agentId]);
  }
  if (source.workspaceId !== undefined) {
    fields.push(["workspaceId", source.workspaceId]);
  }
  if (source.turnId !== undefined) {
    fields.push(["turnId", source.turnId]);
  }
  if (source.fromSeq !== undefined) {
    fields.push(["fromSeq", String(source.fromSeq)]);
  }
  if (source.toSeq !== undefined) {
    fields.push(["toSeq", String(source.toSeq)]);
  }
  fields.push(["actor", source.actor ?? ""]);
  fields.push(["timestamp", source.timestamp ?? ""]);
  return fields;
}

/* -------------------------------------------------------------------------- */
/* Value coercion                                                              */
/* -------------------------------------------------------------------------- */

function isMapping(value: YamlNode): value is YamlMapping {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  return value.trim().length > 0 ? value : null;
}

function pickEnum<T extends string>(value: unknown, allowed: ReadonlySet<T>, fallback: T): T {
  return typeof value === "string" && allowed.has(value as T) ? (value as T) : fallback;
}

function toStringList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    const single = nonEmptyString(value);
    return single ? [single] : [];
  }
  const out: string[] = [];
  for (const item of value) {
    const text = typeof item === "string" ? item.trim() : typeof item === "boolean" ? String(item) : null;
    if (text) {
      out.push(text);
    }
  }
  return out;
}

function toNonNegativeInt(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number.parseInt(trimmed, 10);
      return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
    }
  }
  return undefined;
}

function toSourceRefs(value: unknown): SourceRef[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const out: SourceRef[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      continue;
    }
    const record = item as Record<string, unknown>;
    const actor = record.actor;
    const timestamp = nonEmptyString(record.timestamp);
    if (typeof actor !== "string" || !ACTOR_VALUES.has(actor as SourceRef["actor"]) || !timestamp) {
      continue;
    }
    const ref: SourceRef = { actor: actor as SourceRef["actor"], timestamp };
    const agentId = nonEmptyString(record.agentId);
    if (agentId) {
      ref.agentId = agentId;
    }
    const workspaceId = nonEmptyString(record.workspaceId);
    if (workspaceId) {
      ref.workspaceId = workspaceId;
    }
    const turnId = nonEmptyString(record.turnId);
    if (turnId) {
      ref.turnId = turnId;
    }
    const fromSeq = toNonNegativeInt(record.fromSeq);
    if (fromSeq !== undefined) {
      ref.fromSeq = fromSeq;
    }
    const toSeq = toNonNegativeInt(record.toSeq);
    if (toSeq !== undefined) {
      ref.toSeq = toSeq;
    }
    out.push(ref);
  }
  return out;
}

function deriveTitleFromBody(body: string): string | null {
  let inFence = false;
  for (const line of body.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      continue;
    }
    const match = /^#\s+(.+)$/.exec(trimmed);
    if (match) {
      const title = (match[1] as string).replace(/\s+#+\s*$/, "").trim();
      if (title.length > 0) {
        return title;
      }
    }
  }
  return null;
}
