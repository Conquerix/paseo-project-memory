import { stripWikiMapBlock } from "./wiki-links.js";

export interface WikiSectionBlueprint {
  section: string;
  label: string;
  purpose: string;
  requiredHeadings: readonly string[];
  optionalHeadings: readonly string[];
  writingRules: readonly string[];
  templateMarkdown: string;
}

export const HOME_CANONICAL_SECTIONS = [
  "Overview",
  "Architecture & Subsystems",
  "Active Decisions & Guardrails",
  "Key Workflows",
  "Open Questions",
] as const;

export const SECTION_BLUEPRINTS: Readonly<Record<string, WikiSectionBlueprint>> = {
  concepts: {
    section: "concepts",
    label: "Concept / Subsystem / Constraint",
    purpose: "Durable domain model, subsystem mechanics, invariants, constraints, or mental models.",
    requiredHeadings: ["Overview", "Design & Mechanics", "Contracts & Edge Cases"],
    optionalHeadings: ["Related"],
    writingRules: [
      "Describe the current architecture and constraints in present tense.",
      "Name concrete modules, data flows, schemas, and invariants.",
      "Do not include a leading `# Title` H1 (title comes from YAML frontmatter).",
    ],
    templateMarkdown: [
      "## Overview",
      "_What this concept or subsystem is and what problem it solves._",
      "",
      "## Design & Mechanics",
      "_How it works today, key components, data flow, and boundaries._",
      "",
      "## Contracts & Edge Cases",
      "_Hard constraints, guarantees, failure modes, and invariants._",
      "",
      "## Related",
      "- [[decisions/...]]",
    ].join("\n"),
  },
  decisions: {
    section: "decisions",
    label: "Architecture / Project Decision (ADR)",
    purpose: "Authoritative current decision with context, rejected alternatives, and trade-offs.",
    requiredHeadings: [
      "Decision",
      "Context",
      "Alternatives Considered",
      "Consequences & Guardrails",
    ],
    optionalHeadings: ["Related"],
    writingRules: [
      "State the active decision crisply under `## Decision` in present tense.",
      "Capture rejected options and why under `## Alternatives Considered`.",
      "When a new decision reverses an old one, supersede the old page rather than writing narration in both.",
    ],
    templateMarkdown: [
      "## Decision",
      "_Concise statement of the chosen approach currently in effect._",
      "",
      "## Context",
      "_Drivers, requirements, and constraints that shaped this choice._",
      "",
      "## Alternatives Considered",
      "- **Alternative A**: _Why it was not chosen._",
      "",
      "## Consequences & Guardrails",
      "- _Trade-offs, operational rules, and follow-up obligations._",
      "",
      "## Related",
      "- [[concepts/...]]",
    ].join("\n"),
  },
  entities: {
    section: "entities",
    label: "Entity / Component / Service / Stakeholder",
    purpose: "Reference dossier for a repository, host, service, plugin, external tool, or person.",
    requiredHeadings: [
      "Role & Identity",
      "Configuration & Interfaces",
      "Dependencies & Relationships",
    ],
    optionalHeadings: ["Operational Notes", "Related"],
    writingRules: [
      "State the current authoritative properties (host, versions, paths, ports, owners, APIs).",
      "Cross-link connected subsystems and decisions with `[[section/slug]]`.",
    ],
    templateMarkdown: [
      "## Role & Identity",
      "_What this entity is and its responsibility in the project._",
      "",
      "## Configuration & Interfaces",
      "_Where it lives, exposed entry points/APIs/ports, and configuration surface._",
      "",
      "## Dependencies & Relationships",
      "- Depends on / interacts with [[entities/...]] or [[concepts/...]].",
      "",
      "## Operational Notes",
      "_Key maintenance facts, gotchas, or runtime limits._",
    ].join("\n"),
  },
  workflows: {
    section: "workflows",
    label: "Workflow / Runbook / Preference",
    purpose: "Repeatable procedure, operational playbook, verification gate, or standing preference.",
    requiredHeadings: ["When to Use", "Prerequisites", "Steps", "Verification"],
    optionalHeadings: ["Pitfalls", "Related"],
    writingRules: [
      "Write exact, actionable numbered steps with concrete commands, paths, or checks.",
      "Separate pre-conditions, steps, and verification criteria cleanly.",
    ],
    templateMarkdown: [
      "## When to Use",
      "_Trigger condition or task scope for this workflow._",
      "",
      "## Prerequisites",
      "- _Required access, environment, or state before starting._",
      "",
      "## Steps",
      "1. _Step one._",
      "2. _Step two._",
      "",
      "## Verification",
      "- _Expected output or checks that prove success._",
      "",
      "## Pitfalls",
      "- _Common mistakes or failure modes to avoid._",
    ].join("\n"),
  },
  questions: {
    section: "questions",
    label: "Open Question / Hypothesis",
    purpose: "Unresolved architectural or domain question with evidence and resolution criteria.",
    requiredHeadings: ["Question", "Context", "Evidence & Options", "Resolution Criteria"],
    optionalHeadings: ["Related"],
    writingRules: [
      "Keep ONLY genuinely open threads active here; once answered, retire or supersede this page immediately.",
      "Specify concrete criteria that will close the question.",
    ],
    templateMarkdown: [
      "## Question",
      "_Clear statement of the open question or hypothesis._",
      "",
      "## Context",
      "_Why this question matters now._",
      "",
      "## Evidence & Options",
      "- **Option 1**: _Known facts, pros, cons._",
      "",
      "## Resolution Criteria",
      "- _What test, measurement, or user decision settles this thread._",
    ].join("\n"),
  },
  episodes: {
    section: "episodes",
    label: "Living Session Episode",
    purpose: "Chronological log of one Paseo chat session (updated in place across turns, local-only).",
    requiredHeadings: ["Session Goal", "Outcomes", "Knowledge Captured"],
    optionalHeadings: ["Open Loops"],
    writingRules: [
      "Update the session's existing episode page in place as the conversation evolves.",
      "Cite curated wiki pages created/updated (`[[concepts/...]]`, `[[decisions/...]]`).",
    ],
    templateMarkdown: [
      "## Session Goal",
      "_What the user and agent set out to accomplish in this session._",
      "",
      "## Outcomes",
      "- _Concrete deliverables, decisions made, verifications run, or blocks hit._",
      "",
      "## Knowledge Captured",
      "- [[concepts/...]]",
      "",
      "## Open Loops",
      "- _Deferred follow-ups if any._",
    ].join("\n"),
  },
  personal: {
    section: "personal",
    label: "Personal Local-Only Note",
    purpose: "Private scratchpad, personal shortcuts, or local preferences excluded from team sync.",
    requiredHeadings: ["Note"],
    optionalHeadings: ["Context", "Preferences"],
    writingRules: ["Keep concise; never link from shared team pages or HOME.md."],
    templateMarkdown: ["## Note", "_Personal local-only note._"].join("\n"),
  },
};

export function renderSectionBlueprintsForPrompt(
  sections: readonly string[] = [
    "concepts",
    "decisions",
    "entities",
    "workflows",
    "questions",
    "episodes",
  ],
): string {
  const blocks: string[] = [
    "## Canonical Wiki Section Blueprints",
    "Every page body MUST start with `## <Heading>` (no leading `# Title` H1, no raw HTML like `<span>`, use backticks for code/paths/identifiers, and write in present-tense current-state framing for curated sections):",
  ];

  for (const sec of sections) {
    const bp = SECTION_BLUEPRINTS[sec];
    if (!bp) continue;
    blocks.push(
      `### Section \`${bp.section}/\` — ${bp.label}`,
      `- Purpose: ${bp.purpose}`,
      `- Required \`##\` headings: ${bp.requiredHeadings.map((h) => `\`## ${h}\``).join(", ")}${
        bp.optionalHeadings.length > 0
          ? ` (optional: ${bp.optionalHeadings.map((h) => `\`## ${h}\``).join(", ")})`
          : ""
      }`,
      `- Rules: ${bp.writingRules.join(" ")}`,
    );
  }

  return blocks.join("\n");
}

export function renderHomeBlueprintForPrompt(
  projectName: string,
  homeMaxLines: number,
): string {
  const proseBudget = Math.max(45, Math.min(120, Math.floor(homeMaxLines * 0.6)));
  return [
    "## HOME.md Blueprint (Current-State Executive Brief)",
    `Write a clean, authoritative, self-contained Markdown document representing the CURRENT state of "${projectName}" right now.`,
    "Required structure:",
    "```markdown",
    `# ${projectName}`,
    "",
    "## Overview",
    "2-4 concise sentences describing what the project IS today, its tech stack / domain, and overall scope.",
    "",
    "## Architecture & Subsystems",
    "- Crisp bullets naming the major subsystems/modules and linking [[concepts/...]] and [[entities/...]].",
    "",
    "## Active Decisions & Guardrails",
    "- Authoritative current decisions, invariants, and hard constraints linking [[decisions/...]] and [[concepts/...]].",
    "",
    "## Key Workflows",
    "- Core operational/development workflows linking [[workflows/...]].",
    "",
    "## Open Questions",
    "- Only currently unresolved threads linking [[questions/...]] (omit this section or write `None.` if empty).",
    "```",
    "STRICT RULES FOR HOME.md:",
    `- Keep total HOME.md prose under ~${proseBudget} lines (total file budget with auto-generated Wiki Map is ${homeMaxLines} lines).`,
    "- Present-tense CURRENT STATE ONLY. NEVER write changelog narration ('Add to...', 'recently shipped', 'previously deferred', 'no longer', 'reverted before commit', git commit hashes, or session updates).",
    "- NEVER include `## Wiki Map`, `Wiki Map additions:`, or `<!-- WIKI-MAP -->` markers — the plugin generates the interactive Wiki Map automatically below your prose.",
    "- NEVER reference `episodes/` or `personal/` pages inside HOME.md.",
    "- Only use `[[section/slug]]` links that appear in the Valid Curated Wiki Keys list provided.",
  ].join("\n");
}

export function stripLeadingDatePrefixes(slug: string): string {
  let cleaned = slug.trim().toLowerCase();
  while (/^\d{4}[-_]\d{2}[-_]\d{2}(?:[-_]|$)/.test(cleaned)) {
    cleaned = cleaned.replace(/^\d{4}[-_]\d{2}[-_]\d{2}(?:[-_]+|$)/, "");
  }
  return cleaned.replace(/^-+|-+$/g, "");
}

export function buildEpisodeSlug(datePrefix: string, rawSlug: string): string {
  const normalizedRaw = rawSlug
    .trim()
    .toLowerCase()
    .replace(/\.md$/i, "")
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  const stem = stripLeadingDatePrefixes(normalizedRaw) || "session";
  const prefix = datePrefix.trim().slice(0, 10);
  const full = prefix ? `${prefix}-${stem}` : stem;
  return full.slice(0, 80).replace(/-+$/g, "");
}

export function extractMarkdownH2Headings(body: string): string[] {
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  const headings: string[] = [];
  let fenceChar: string | null = null;
  let fenceLen = 0;

  for (const line of lines) {
    const fence = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceChar === null) {
      if (fence) {
        fenceChar = fence[1]![0]!;
        fenceLen = fence[1]!.length;
        continue;
      }
    } else {
      if (fence && fence[1]![0] === fenceChar && fence[1]!.length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }

    const h2 = /^ {0,3}##\s+(.+?)\s*#*\s*$/.exec(line);
    if (h2?.[1]) {
      headings.push(h2[1].trim());
    }
  }

  return headings;
}

function mapOutsideCodeBlocksAndSpans(
  markdown: string,
  transformProseLine: (line: string) => string,
): string {
  const lines = markdown.split("\n");
  const out: string[] = [];
  let fenceChar: string | null = null;
  let fenceLen = 0;

  for (const line of lines) {
    const fence = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceChar === null) {
      if (fence) {
        fenceChar = fence[1]![0]!;
        fenceLen = fence[1]!.length;
        out.push(line);
        continue;
      }
    } else {
      out.push(line);
      if (fence && fence[1]![0] === fenceChar && fence[1]!.length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }

    // Preserve inline code spans verbatim while transforming prose segments
    let result = "";
    let pos = 0;
    while (pos < line.length) {
      const tickStart = line.indexOf("`", pos);
      if (tickStart === -1) {
        result += transformProseLine(line.slice(pos));
        break;
      }
      if (tickStart > pos) {
        result += transformProseLine(line.slice(pos, tickStart));
      }
      let ticks = 1;
      while (tickStart + ticks < line.length && line[tickStart + ticks] === "`") {
        ticks += 1;
      }
      const fenceStr = "`".repeat(ticks);
      let search = tickStart + ticks;
      let closePos = -1;
      while (search < line.length) {
        const cand = line.indexOf(fenceStr, search);
        if (cand === -1) break;
        if (
          (cand === tickStart + ticks || line[cand - 1] !== "`") &&
          line[cand + ticks] !== "`"
        ) {
          closePos = cand;
          break;
        }
        search = cand + 1;
      }
      if (closePos === -1) {
        result += line.slice(tickStart);
        break;
      }
      result += line.slice(tickStart, closePos + ticks);
      pos = closePos + ticks;
    }

    out.push(result);
  }

  return out.join("\n");
}

export function stripInlineHtmlSpans(markdown: string): string {
  const spanRe = /<span(?:\s[^>]*)?>([^<\n]*?)<\/span>/gi;
  return mapOutsideCodeBlocksAndSpans(markdown, (segment) =>
    segment.replace(spanRe, (_m, inner: string) => {
      const trimmed = inner.trim();
      if (!trimmed) return "";
      if (
        trimmed.length <= 120 &&
        !/\s/.test(trimmed) &&
        /[/.()_-]/.test(trimmed)
      ) {
        return `\`${trimmed}\``;
      }
      return trimmed;
    }),
  );
}

function normalizeTitleCompare(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

export function normalizeWikiPageBody(body: string, title?: string): string {
  const normalized = stripInlineHtmlSpans(body.replace(/\r\n?/g, "\n"));
  const lines = normalized.split("\n");

  let firstIdx = 0;
  while (firstIdx < lines.length && lines[firstIdx]!.trim() === "") {
    firstIdx += 1;
  }

  if (firstIdx < lines.length && title?.trim()) {
    const h1 = /^#\s+(.+?)\s*$/.exec(lines[firstIdx]!);
    if (h1?.[1]) {
      const hNorm = normalizeTitleCompare(h1[1]);
      const tNorm = normalizeTitleCompare(title);
      if (
        hNorm &&
        tNorm &&
        (hNorm === tNorm ||
          (Math.min(hNorm.length, tNorm.length) >= 6 &&
            (hNorm.includes(tNorm) || tNorm.includes(hNorm))))
      ) {
        lines.splice(firstIdx, 1);
      }
    }
  }

  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

export function looksLikeHomeDelta(raw: string): boolean {
  const prose = stripWikiMapBlock(raw).replace(/\r\n?/g, "\n").trim();
  if (!prose) return false;

  const nonEmptyLines = prose
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const firstLine = nonEmptyLines[0] ?? "";

  if (
    /^(?:add|append|insert|remove|delete|update|replace|merge)\s+(?:to|into|in|from)\b/i.test(
      firstLine,
    ) ||
    /^(?:wiki\s+map\s+additions|changes\s+to\s+home\.md)\b/i.test(firstLine)
  ) {
    return true;
  }

  const hasTopH1 = /^#\s+/.test(firstLine);
  if (!hasTopH1 && /^wiki\s+map\s+additions\s*:/im.test(prose)) {
    return true;
  }

  return false;
}

export function stripHandwrittenWikiMapSection(prose: string): string {
  const lines = prose.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let fenceChar: string | null = null;
  let fenceLen = 0;
  let skippingLevel: number | null = null;

  for (const line of lines) {
    const fence = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceChar === null && fence) {
      fenceChar = fence[1]![0]!;
      fenceLen = fence[1]!.length;
      if (skippingLevel === null) out.push(line);
      continue;
    }
    if (fenceChar !== null) {
      if (fence && fence[1]![0] === fenceChar && fence[1]!.length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
      if (skippingLevel === null) out.push(line);
      continue;
    }

    const headingMatch = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (skippingLevel !== null) {
      if (headingMatch && headingMatch[1]!.length <= skippingLevel) {
        skippingLevel = null;
      } else {
        continue;
      }
    }

    if (headingMatch && /^wiki\s+map(?:\s+additions)?\b/i.test(headingMatch[2]!)) {
      skippingLevel = headingMatch[1]!.length;
      continue;
    }

    if (/^(?:wiki\s+map(?:\s+additions)?)\s*:?\s*$/i.test(line.trim())) {
      skippingLevel = 2;
      continue;
    }

    out.push(line);
  }

  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

export function normalizeHomeProse(raw: string, projectName?: string): string {
  let prose = stripWikiMapBlock(raw).replace(/\r\n?/g, "\n");
  prose = stripHandwrittenWikiMapSection(prose);
  prose = stripInlineHtmlSpans(prose);
  prose = prose.replace(/\n{3,}/g, "\n\n").trim();

  if (prose && projectName?.trim()) {
    const firstNonEmpty = prose
      .split("\n")
      .map((l) => l.trim())
      .find(Boolean);
    if (firstNonEmpty && !/^#\s+/.test(firstNonEmpty)) {
      prose = `# ${projectName.trim()}\n\n${prose}`;
    }
  }

  return prose.trim();
}

const CHANGELOG_PHRASE_PATTERNS: readonly RegExp[] = [
  /\b(?:no longer|design is now implemented|shipped after|recently added|previously deferred|was reverted before)\b/gi,
  /\bwiki map additions\b/gi,
  /add to \*\*[^*\n]+\*\*/gi,
];

export function detectChangelogPhrasing(text: string): string[] {
  const hits: string[] = [];
  const seen = new Set<string>();

  mapOutsideCodeBlocksAndSpans(text.replace(/\r\n?/g, "\n"), (segment) => {
    for (const pattern of CHANGELOG_PHRASE_PATTERNS) {
      const re = new RegExp(pattern.source, pattern.flags);
      let m: RegExpExecArray | null;
      while ((m = re.exec(segment)) !== null) {
        const phrase = m[0].trim();
        const key = phrase.toLowerCase();
        if (phrase && !seen.has(key)) {
          seen.add(key);
          hits.push(phrase);
        }
      }
    }
    return segment;
  });

  return hits;
}
