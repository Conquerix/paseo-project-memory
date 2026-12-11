import {
  DEFAULT_HOME_MAX_CHARS,
  DEFAULT_HOME_MAX_LINES,
  META_CAPTURE_PAUSED,
  META_PERSONA_ID,
} from "../shared/constants.js";
import type { Persona, ProjectConfig } from "../shared/schemas.js";

export function resolveChosenPersonaId(
  metadata: Readonly<Record<string, unknown>>,
  defaultPersonaId: string | null,
): string | null {
  const rawPersonaMeta = metadata[META_PERSONA_ID];
  if (rawPersonaMeta === "") {
    return null;
  }
  if (typeof rawPersonaMeta === "string" && rawPersonaMeta.trim()) {
    return rawPersonaMeta.trim();
  }
  return defaultPersonaId;
}

export function isCapturePausedMetadata(metadata: Readonly<Record<string, unknown>>): boolean {
  return metadata[META_CAPTURE_PAUSED] === true;
}

export interface PromptBuildInput {
  projectName: string;
  projectConfig: ProjectConfig;
  persona: Persona | null;
  instructions: string;
  homeRaw: string;
  capturePaused: boolean;
}

export function truncateHomeBrief(
  homeRaw: string,
  maxLines = DEFAULT_HOME_MAX_LINES,
  maxChars = DEFAULT_HOME_MAX_CHARS,
): { text: string; truncated: boolean } {
  const lines = homeRaw.split("\n");
  let truncated = false;
  let result = homeRaw;

  if (lines.length > maxLines) {
    result = lines.slice(0, maxLines).join("\n");
    truncated = true;
  }

  if (result.length > maxChars) {
    result = result.slice(0, maxChars);
    truncated = true;
  }

  return { text: result.trim(), truncated };
}

export function buildProjectSystemPrompt(input: PromptBuildInput): string {
  const sections: string[] = [];

  sections.push(
    `# Project Memory Context (${input.projectName})`,
    "This session has access to a structured, persistent Project Wiki maintained across conversations in this project.",
  );

  if (input.persona) {
    sections.push(
      `## Active Persona: ${input.persona.name}`,
      input.persona.instructions.trim() || input.persona.description.trim(),
    );
  }

  const trimmedInstructions = input.instructions.trim();
  if (trimmedInstructions) {
    sections.push("## Project Instructions", trimmedInstructions);
  }

  const { text: homeText, truncated } = truncateHomeBrief(
    input.homeRaw,
    input.projectConfig.homeMaxLines,
  );
  if (homeText) {
    sections.push(
      "## Project Wiki Brief (HOME.md)",
      homeText +
        (truncated
          ? "\n\n_[HOME.md truncated to budget; use `wiki_read` on `HOME.md` or `wiki_search` for full details.]_"
          : ""),
    );
  }

  if (input.capturePaused) {
    sections.push(
      "## Memory Policy (Off-the-record)",
      "Memory capture is PAUSED for this chat. You may still read the wiki and verbatim past chats (`wiki_list`, `wiki_search`, `wiki_read`, `history_recall`, `history_sessions`, `history_get`), but do NOT propose or write wiki changes.",
    );
  } else {
    sections.push(
      "## Wiki Memory Guidelines",
      [
        "- Prefer `wiki_read` and `wiki_search` (pass `oneline: true` for cheap multi-hit scanning) to load relevant `[[section/slug]]` pages on demand rather than guessing prior project context.",
        "- Use `history_recall` (or `history_sessions` / `history_sketch` / `history_scan` / `history_get`) when you need verbatim passages, commands, errors, or rejected approaches from past project chats that may not appear in distilled wiki pages.",
        "- Call `wiki_get_context` if you ever need to reload the latest active Persona, Project Instructions, or HOME.md brief mid-session.",
        "- Proactively record durable project knowledge (decisions, architecture, domain concepts, entities, workflows, preferences, and open questions) using `wiki_propose_create`, `wiki_propose_update`, `wiki_propose_supersede`, `wiki_propose_retire`, or `wiki_propose_home_update`.",
        "- Structure page bodies with clear `##` blueprint headings (no leading `# Title` H1, no raw HTML): `decisions/` uses `## Decision`, `## Context`, `## Alternatives Considered`, `## Consequences & Guardrails`; `concepts/` uses `## Overview`, `## Design & Mechanics`, `## Contracts & Edge Cases`; `entities/` uses `## Role & Identity`, `## Configuration & Interfaces`, `## Dependencies & Relationships`; `workflows/` uses `## When to Use`, `## Prerequisites`, `## Steps`, `## Verification`; `questions/` uses `## Question`, `## Context`, `## Evidence & Options`, `## Resolution Criteria`.",
        "- Write curated pages and `HOME.md` in present-tense CURRENT STATE framing (no changelog phrases like 'Add to...' or 'recently shipped'). When calling `wiki_propose_home_update`, always pass the COMPLETE `HOME.md` prose document (excluding `<!-- WIKI-MAP -->`).",
        "- Place shared knowledge in canonical sections: `concepts`, `decisions`, `entities`, `workflows`, `questions`; use `episodes` for local session logs and `personal` for private local-only notes that never sync to shared team wikis.",
        "- For coding projects, keep `refs` populated with relative file paths (code is ground truth for implementation; the wiki stores rationale, contracts, and context). Never store secrets, tokens, or credentials.",
        input.projectConfig.riskMode === "full_auto"
          ? "- Risk policy is FULL AUTO: wiki proposals (including HOME.md rebuilds, decisions, supersedes, and retirements) apply automatically with 1-click Undo; only potential secrets and `INSTRUCTIONS.md` queue in the Memory Inbox."
          : "- All proposals undergo automatic risk evaluation: low-risk additions/updates apply immediately; high-risk edits (HOME.md, pinned pages, decisions, contradictions, retirements) queue in the user's Memory Inbox for approval.",
      ].join("\n"),
    );
  }

  return sections.join("\n\n");
}
