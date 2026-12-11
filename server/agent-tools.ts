import { type AgentToolDefinition, defineAgentTool } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  ConfidenceLevelSchema,
  type SourceRef,
  WikiKindSchema,
  WikiStatusSchema,
} from "../shared/schemas.js";
import { extractWikiLinks } from "../shared/wiki-links.js";
import { checkPagesDrift } from "./git-drift.js";
import type { HistoryIndexer } from "./history-indexer.js";
import type {
  HistoryBlockType,
  HistoryRole,
  HistoryStore,
} from "./history-store.js";
import type { MutationEngine } from "./mutation-engine.js";
import { normalizeSlug, validatePageKey, validateSectionName } from "./paths.js";
import type { PersonaStore } from "./persona-store.js";
import type { ResolvedProject } from "./project-resolver.js";
import {
  buildProjectSystemPrompt,
  isCapturePausedMetadata,
  resolveChosenPersonaId,
} from "./prompt-builder.js";
import type { SearchIndex } from "./search-index.js";
import type { WikiStore } from "./wiki-store.js";

export interface AgentToolDeps {
  project: ResolvedProject;
  wikiStore: WikiStore;
  searchIndex: SearchIndex;
  historyStore: HistoryStore;
  historyIndexer?: HistoryIndexer;
  mutationEngine: MutationEngine;
  personaStore: PersonaStore;
  getHomeMaxLines: () => number;
}

function makeAgentSource(agent: { id: string; workspaceId: string | null }): SourceRef {
  return {
    agentId: agent.id,
    workspaceId: agent.workspaceId ?? undefined,
    actor: "agent",
    timestamp: new Date().toISOString(),
  };
}

function isCapturePaused(agent: { metadata: Record<string, unknown> }): boolean {
  return isCapturePausedMetadata(agent.metadata);
}

function formatProposalOutcome(item: {
  id: string;
  status: string;
  risk: string;
  targetPath: string;
  riskReasons: string[];
}): string {
  if (item.status === "applied") {
    return `Auto-applied (low risk) to ${item.targetPath} [id: ${item.id}].`;
  }
  const reasons = item.riskReasons.length > 0 ? item.riskReasons.join("; ") : "high-risk policy";
  return `Queued in Memory Inbox for manual approval (high risk: ${reasons}) targeting ${item.targetPath} [id: ${item.id}].`;
}

export function createWikiAgentTools(deps: AgentToolDeps): AgentToolDefinition[] {
  const {
    project,
    wikiStore,
    searchIndex,
    historyStore,
    historyIndexer,
    mutationEngine,
    personaStore,
    getHomeMaxLines,
  } = deps;
  const projectMeta = { displayName: project.displayName, rootPath: project.rootPath };

  const wikiGetContext = defineAgentTool({
    name: "wiki_get_context",
    title: "Read Active Project Memory Context",
    description:
      "Return the live Project Memory context for this session: active Persona, Project Instructions (INSTRUCTIONS.md), HOME.md brief, and capture status.",
    input: z.object({}),
    async execute(_input, { agent }) {
      const projectConfig = await wikiStore.ensureProjectInitialized(project.projectId, {
        displayName: project.displayName,
        rootPath: project.rootPath,
        homeMaxLines: getHomeMaxLines(),
      });
      const chosenPersonaId = resolveChosenPersonaId(
        agent.metadata,
        projectConfig.defaultPersonaId,
      );
      const [persona, instructions, homeRaw] = await Promise.all([
        chosenPersonaId ? personaStore.getPersona(chosenPersonaId) : Promise.resolve(null),
        wikiStore.readInstructions(project.projectId),
        wikiStore.readHome(project.projectId),
      ]);
      const capturePaused = isCapturePaused(agent);
      const text = buildProjectSystemPrompt({
        projectName: project.displayName,
        projectConfig,
        persona,
        instructions,
        homeRaw,
        capturePaused,
      });

      return {
        text,
        structuredContent: {
          projectId: project.projectId,
          projectName: project.displayName,
          personaId: persona?.id ?? null,
          personaName: persona?.name ?? null,
          personaInstructions: persona?.instructions ?? "",
          hasInstructions: instructions.trim().length > 0,
          instructions,
          home: homeRaw,
          capturePaused,
          context: text,
        },
      };
    },
  });

  const wikiList = defineAgentTool({
    name: "wiki_list",
    title: "List Project Wiki Pages",
    description:
      "List wiki sections and pages in this project's persistent wiki, including summaries, pinned status, and code-drift flags.",
    input: z.object({
      section: z.string().optional().describe("Filter by section name (e.g., decisions, concepts)"),
      includeArchived: z.boolean().optional().describe("Include archived/superseded pages"),
    }),
    async execute({ section, includeArchived }) {
      const sections = await wikiStore.listSections(project.projectId);
      const pages = await wikiStore.listPages(project.projectId, { includeArchived });
      const filtered = section
        ? pages.filter((p) => p.section === section.trim().toLowerCase())
        : pages;
      const driftMap = await checkPagesDrift(project.rootPath, filtered);

      const summaryRows = filtered.map((p) => ({
        key: p.key,
        title: p.frontmatter.title,
        section: p.section,
        kind: p.frontmatter.kind,
        status: p.frontmatter.status,
        pinned: p.frontmatter.pinned,
        summary: p.frontmatter.summary,
        driftedRefs: driftMap.get(p.key)?.driftedRefs ?? [],
      }));

      return {
        text:
          summaryRows.length === 0
            ? `Wiki sections: ${sections.join(", ")}. No pages found.`
            : summaryRows
                .map(
                  (r) =>
                    `- [[${r.key}]] (${r.kind}${r.pinned ? ", pinned" : ""}${r.driftedRefs.length ? ", DRIFT" : ""}): ${r.summary || r.title}`,
                )
                .join("\n"),
        structuredContent: { sections, pages: summaryRows },
      };
    },
  });

  const wikiSearch = defineAgentTool({
    name: "wiki_search",
    title: "Search Project Wiki",
    description:
      "Full-text BM25 search across this project's wiki pages (titles, tags, summaries, and markdown bodies). Pass oneline=true for cheap multi-hit scanning before calling wiki_read.",
    input: z.object({
      query: z.string().min(1).describe("Keywords or terms to search"),
      section: z.string().optional().describe("Optional section filter"),
      kind: WikiKindSchema.optional().describe("Optional kind filter"),
      status: WikiStatusSchema.optional().describe("Optional status filter"),
      limit: z.number().int().min(1).max(30).optional().describe("Max results (default 10)"),
      oneline: z
        .boolean()
        .optional()
        .default(false)
        .describe("Return compact 1-line rows with → wiki_read pointers"),
    }),
    async execute({ query, section, kind, status, limit, oneline }) {
      const pages = await wikiStore.listPages(project.projectId, { includeArchived: true });
      const driftMap = await checkPagesDrift(project.rootPath, pages);
      const driftedByPage = new Map<string, string[]>();
      for (const [k, v] of driftMap.entries()) driftedByPage.set(k, v.driftedRefs);

      let hits = searchIndex.search(project.projectId, query, {
        section,
        kind,
        status,
        limit: limit ?? 10,
        driftedByPage,
      });

      if (hits.length === 0 && pages.length > 0) {
        searchIndex.rebuildIndex(project.projectId, pages);
        hits = searchIndex.search(project.projectId, query, {
          section,
          kind,
          status,
          limit: limit ?? 10,
          driftedByPage,
        });
      }

      if (hits.length === 0) {
        const text = `No wiki pages matched "${query}". Try simpler keywords, set status="archived" to search superseded/archived pages, call wiki_list, or run history_recall("${query}") to search verbatim past chats.`;
        return {
          text,
          structuredContent: oneline
            ? { oneline: true, totalReturned: 0, lines: [] as string[], hint: text }
            : { oneline: false, totalReturned: 0, hits: [], hint: text },
        };
      }

      if (oneline) {
        const lines = hits.map((h) => {
          const blurb = (h.summary || h.snippet || h.title).replace(/\s+/g, " ").slice(0, 120);
          return `[[${h.key}]] (${h.kind}${h.driftedRefs.length ? ", DRIFT" : ""}) → wiki_read("${h.key}") · ${blurb}`;
        });
        return {
          text: lines.map((l) => `- ${l}`).join("\n"),
          structuredContent: {
            oneline: true,
            totalReturned: hits.length,
            lines,
          },
        };
      }

      const text = hits
        .map(
          (h) =>
            `- [[${h.key}]] — ${h.title} (${h.kind}${h.driftedRefs.length ? ", DRIFT" : ""})\n  → wiki_read("${h.key}")\n  ${h.summary || h.snippet}`,
        )
        .join("\n");

      return {
        text,
        structuredContent: {
          oneline: false,
          totalReturned: hits.length,
          hits,
        },
      };
    },
  });

  const wikiRead = defineAgentTool({
    name: "wiki_read",
    title: "Read Project Wiki Page",
    description:
      'Read a wiki page by key ("<section>/<slug>"), or "HOME.md" or "INSTRUCTIONS.md", including frontmatter, backlinks, and drift warnings.',
    input: z.object({
      key: z.string().min(1).describe('"HOME.md", "INSTRUCTIONS.md", or "<section>/<slug>"'),
    }),
    async execute({ key }) {
      const trimmed = key.trim();
      if (trimmed === "HOME.md") {
        const home = await wikiStore.readHome(project.projectId);
        return { text: home, structuredContent: { key: "HOME.md", raw: home } };
      }
      if (trimmed === "INSTRUCTIONS.md") {
        const inst = await wikiStore.readInstructions(project.projectId);
        return {
          text: inst || "(Project Instructions are empty.)",
          structuredContent: { key: "INSTRUCTIONS.md", raw: inst },
        };
      }

      const parsedKey = validatePageKey(trimmed);
      const page = await wikiStore.readPage(project.projectId, parsedKey.key);
      if (!page) {
        return {
          isError: true,
          text: `Wiki page not found: ${parsedKey.key}`,
        };
      }

      const driftMap = await checkPagesDrift(project.rootPath, [page]);
      const driftedRefs = driftMap.get(page.key)?.driftedRefs ?? [];
      const backlinks = searchIndex.getBacklinkKeys(project.projectId, page.key);
      const links = extractWikiLinks(page.body);

      const headerLines = [
        `# ${page.frontmatter.title} (${page.key})`,
        `Kind: ${page.frontmatter.kind} | Status: ${page.frontmatter.status} | Confidence: ${page.frontmatter.confidence} | Pinned: ${page.frontmatter.pinned}`,
        page.frontmatter.summary ? `Summary: ${page.frontmatter.summary}` : "",
        page.frontmatter.refs.length ? `Refs: ${page.frontmatter.refs.join(", ")}` : "",
        driftedRefs.length ? `WARNING - Drifted refs: ${driftedRefs.join(", ")}` : "",
        backlinks.length ? `Backlinks: ${backlinks.map((b) => `[[${b}]]`).join(", ")}` : "",
      ].filter(Boolean);

      return {
        text: `${headerLines.join("\n")}\n\n${page.body}`,
        structuredContent: {
          key: page.key,
          frontmatter: page.frontmatter,
          body: page.body,
          links,
          backlinks,
          driftedRefs,
        },
      };
    },
  });

  const wikiProposeCreate = defineAgentTool({
    name: "wiki_propose_create",
    title: "Propose New Wiki Page",
    description:
      "Create a structured wiki page using canonical section ## headings (decisions: Decision/Context/Alternatives Considered/Consequences & Guardrails; concepts: Overview/Design & Mechanics/Contracts & Edge Cases; entities: Role & Identity/Configuration & Interfaces/Dependencies & Relationships; workflows: When to Use/Prerequisites/Steps/Verification; questions: Question/Context/Evidence & Options/Resolution Criteria) in present-tense current-state framing without a leading `# Title` H1.",
    input: z.object({
      section: z
        .string()
        .min(1)
        .describe(
          "Section: concepts, decisions, entities, workflows, questions, episodes, personal (local-only), or custom",
        ),
      slug: z.string().optional().describe("Optional URL-friendly filename slug (derived from title if omitted)"),
      title: z.string().min(1).describe("Human-readable page title"),
      kind: WikiKindSchema.describe("Semantic category of the memory"),
      summary: z.string().min(1).describe("Concise 1-line summary shown in the HOME.md Wiki Map"),
      body: z
        .string()
        .min(1)
        .describe(
          "Structured Markdown body starting with `## <Heading>` (no `# Title` H1, no raw HTML); use [[section/slug]] links where helpful",
        ),
      tags: z.array(z.string()).optional(),
      refs: z
        .array(z.string())
        .optional()
        .describe("Relative file paths in the project directory (for automatic git drift detection)"),
      confidence: ConfidenceLevelSchema.optional().default("high"),
      contradictionDetected: z.boolean().optional().default(false),
      rationale: z.string().min(1).describe("Why this should be added to project memory"),
    }),
    async execute(input, { agent }) {
      if (isCapturePaused(agent)) {
        return { isError: true, text: "Memory capture is paused for this chat (off-the-record)." };
      }
      const section = validateSectionName(input.section);
      const slug = normalizeSlug(input.slug?.trim() || input.title);
      const key = `${section}/${slug}`;

      const item = await mutationEngine.submitProposal(
        project.projectId,
        {
          action: "create",
          targetPath: key,
          section,
          title: input.title,
          kind: input.kind,
          summary: input.summary,
          tags: input.tags,
          refs: input.refs,
          confidence: input.confidence,
          contradictionDetected: input.contradictionDetected,
          body: input.body,
          rationale: input.rationale,
          source: makeAgentSource(agent),
        },
        projectMeta,
      );

      return { text: formatProposalOutcome(item), structuredContent: { item } };
    },
  });

  const wikiProposeUpdate = defineAgentTool({
    name: "wiki_propose_update",
    title: "Propose Wiki Page Update",
    description:
      "Update an existing wiki page with present-tense current-state prose following its section's `##` blueprint headings (preserve unaffected sections). Small additive edits apply automatically; decisions, pinned pages, large rewrites (>40%), or contradictions queue in the Inbox.",
    input: z.object({
      key: z.string().min(1).describe('Page key "<section>/<slug>"'),
      title: z.string().optional(),
      summary: z.string().optional(),
      body: z.string().min(1).describe("Full updated structured markdown body (starting with `##`, no `# Title` H1)"),
      tags: z.array(z.string()).optional(),
      refs: z.array(z.string()).optional(),
      confidence: ConfidenceLevelSchema.optional().default("high"),
      contradictionDetected: z.boolean().optional().default(false),
      rationale: z.string().min(1).describe("What changed and why"),
    }),
    async execute(input, { agent }) {
      if (isCapturePaused(agent)) {
        return { isError: true, text: "Memory capture is paused for this chat (off-the-record)." };
      }
      const parsed = validatePageKey(input.key);
      const existing = await wikiStore.readPage(project.projectId, parsed.key);
      if (!existing) {
        return {
          isError: true,
          text: `Page "${parsed.key}" does not exist. Use wiki_propose_create instead.`,
        };
      }

      const item = await mutationEngine.submitProposal(
        project.projectId,
        {
          action: "update",
          targetPath: parsed.key,
          title: input.title ?? existing.frontmatter.title,
          summary: input.summary ?? existing.frontmatter.summary,
          tags: input.tags ?? existing.frontmatter.tags,
          refs: input.refs ?? existing.frontmatter.refs,
          confidence: input.confidence,
          contradictionDetected: input.contradictionDetected,
          body: input.body,
          rationale: input.rationale,
          source: makeAgentSource(agent),
        },
        projectMeta,
      );

      return { text: formatProposalOutcome(item), structuredContent: { item } };
    },
  });

  const wikiProposeSupersede = defineAgentTool({
    name: "wiki_propose_supersede",
    title: "Supersede Wiki Page",
    description:
      "Replace an outdated decision or concept with a new page while preserving historical provenance (`status: superseded`, `superseded_by`). Always queued for manual approval.",
    input: z.object({
      oldKey: z.string().min(1).describe('Outdated page key "<section>/<slug>"'),
      newKey: z.string().min(1).describe('Replacement page key "<section>/<slug>"'),
      newTitle: z.string().min(1),
      newKind: WikiKindSchema.optional().default("decision"),
      newSummary: z.string().min(1),
      newBody: z.string().min(1),
      tags: z.array(z.string()).optional(),
      refs: z.array(z.string()).optional(),
      rationale: z.string().min(1),
    }),
    async execute(input, { agent }) {
      if (isCapturePaused(agent)) {
        return { isError: true, text: "Memory capture is paused for this chat (off-the-record)." };
      }
      const oldParsed = validatePageKey(input.oldKey);
      const newParsed = validatePageKey(input.newKey);

      const item = await mutationEngine.submitProposal(
        project.projectId,
        {
          action: "supersede",
          targetPath: newParsed.key,
          supersedeTarget: oldParsed.key,
          title: input.newTitle,
          kind: input.newKind,
          summary: input.newSummary,
          tags: input.tags,
          refs: input.refs,
          confidence: "high",
          body: input.newBody,
          rationale: input.rationale,
          source: makeAgentSource(agent),
        },
        projectMeta,
      );

      return { text: formatProposalOutcome(item), structuredContent: { item } };
    },
  });

  const wikiProposeRetire = defineAgentTool({
    name: "wiki_propose_retire",
    title: "Retire / Archive Wiki Page",
    description:
      "Archive an obsolete wiki page so it leaves active context while keeping history intact. Always queued for manual approval.",
    input: z.object({
      key: z.string().min(1).describe('Page key "<section>/<slug>"'),
      note: z.string().optional().describe("Optional archival note appended to the page"),
      rationale: z.string().min(1),
    }),
    async execute(input, { agent }) {
      if (isCapturePaused(agent)) {
        return { isError: true, text: "Memory capture is paused for this chat (off-the-record)." };
      }
      const parsed = validatePageKey(input.key);
      const existing = await wikiStore.readPage(project.projectId, parsed.key);
      if (!existing) {
        return { isError: true, text: `Wiki page not found: ${parsed.key}` };
      }

      const item = await mutationEngine.submitProposal(
        project.projectId,
        {
          action: "retire",
          targetPath: parsed.key,
          title: existing.frontmatter.title,
          body: input.note ?? "",
          rationale: input.rationale,
          source: makeAgentSource(agent),
        },
        projectMeta,
      );

      return { text: formatProposalOutcome(item), structuredContent: { item } };
    },
  });

  const wikiProposeHomeUpdate = defineAgentTool({
    name: "wiki_propose_home_update",
    title: "Propose HOME.md Core Brief Update",
    description:
      "Replace the always-injected HOME.md Core Brief with a COMPLETE, present-tense current-state document (`# <Project>`, `## Overview`, `## Architecture & Subsystems`, `## Active Decisions & Guardrails`, `## Key Workflows`, `## Open Questions`). NEVER pass delta instructions like 'Add to...' and NEVER include `## Wiki Map` (maintained automatically).",
    input: z.object({
      content: z
        .string()
        .min(1)
        .describe("Complete HOME.md current-state Markdown prose (outside Wiki Map markers; never delta instructions)"),
      rationale: z.string().min(1),
    }),
    async execute(input, { agent }) {
      if (isCapturePaused(agent)) {
        return { isError: true, text: "Memory capture is paused for this chat (off-the-record)." };
      }

      const item = await mutationEngine.submitProposal(
        project.projectId,
        {
          action: "update_home",
          targetPath: "HOME.md",
          title: "Update HOME.md Core Brief",
          body: input.content,
          rationale: input.rationale,
          confidence: "high",
          source: makeAgentSource(agent),
        },
        projectMeta,
      );

      return { text: formatProposalOutcome(item), structuredContent: { item } };
    },
  });

  const historyRoleSchema = z.enum(["user", "assistant", "tool", "system"] as const satisfies readonly HistoryRole[]);
  const historyBlockTypeSchema = z.enum([
    "user_text",
    "assistant_text",
    "tool",
    "reasoning",
    "system",
  ] as const satisfies readonly HistoryBlockType[]);

  const historyRecall = defineAgentTool({
    name: "history_recall",
    title: "Search Verbatim Chat History",
    description:
      "Search raw verbatim passages across past chats in this project (BM25 balanced across user text, assistant text, tools, and reasoning) with exact session/seq drill-down coordinates. Pass oneline=true for cheap scanning.",
    input: z.object({
      query: z.string().min(1).describe("Keywords or phrases to search across past project chats"),
      limit: z.number().int().min(1).max(30).optional().describe("Max hits (default 8)"),
      role: historyRoleSchema.optional().describe("Filter by speaker role"),
      blockType: historyBlockTypeSchema.optional().describe("Filter by block type"),
      provider: z.string().optional().describe("Filter by provider prefix (e.g. mistral-vibe, antigravity)"),
      since: z.string().optional().describe("Keep turns on or after YYYY-MM-DD or ISO timestamp"),
      until: z.string().optional().describe("Keep turns on or before YYYY-MM-DD or ISO timestamp"),
      oneline: z
        .boolean()
        .optional()
        .default(false)
        .describe("Compact 1-line-per-hit listing with → history_get pointers"),
    }),
    async execute(input) {
      await historyIndexer?.ensureProjectBackfilledOnce(project.projectId);
      const result = historyStore.recall(project.projectId, input.query, {
        limit: input.limit,
        role: input.role,
        blockType: input.blockType,
        provider: input.provider,
        since: input.since,
        until: input.until,
        oneline: input.oneline,
      });

      if (result.hits.length === 0) {
        const text =
          result.totalSessions === 0
            ? "No past chat sessions have been indexed for this project yet."
            : `No chat passages matched "${input.query}" across ${result.totalSessions} indexed session(s). Try simpler keywords, broaden filters (role/blockType/since/until), or call history_sessions to browse recent chats.`;
        return {
          text,
          structuredContent: result.oneline
            ? {
                query: result.query,
                oneline: true,
                totalSessions: result.totalSessions,
                totalReturned: 0,
                lines: [] as string[],
                hint: text,
              }
            : {
                ...result,
                totalReturned: 0,
                hint: text,
              },
        };
      }

      if (result.oneline) {
        const lines = result.hits.map((hit) => {
          const typeTag = hit.toolName ? `${hit.blockType}:${hit.toolName}` : hit.blockType;
          const blurb = (hit.snippet || hit.text).replace(/\s+/g, " ").slice(0, 140);
          return `[${hit.timestamp.slice(0, 10)}] ${hit.provider || "agent"} ${hit.agentId.slice(0, 8)} seq=${hit.seq} (${typeTag}, score=${hit.score.toFixed(3)}) → history_get(agentId="${hit.agentId}", from=${hit.drillDown.fromSeq}, to=${hit.drillDown.toSeq}) · ${blurb}`;
        });
        return {
          text: lines.map((l) => `- ${l}`).join("\n"),
          structuredContent: {
            query: result.query,
            oneline: true,
            totalSessions: result.totalSessions,
            totalReturned: result.hits.length,
            lines,
          },
        };
      }

      const seenExchanges = new Set<string>();
      const sections: string[] = [];
      for (const hit of result.hits) {
        const typeTag = hit.toolName ? `${hit.blockType}:${hit.toolName}` : hit.blockType;
        const lines = [
          `[${hit.timestamp}] ${hit.provider || "agent"} ${hit.agentId}${hit.sessionTitle ? ` (${hit.sessionTitle})` : ""} ${typeTag} seq=${hit.seq} score=${hit.score.toFixed(3)}`,
          `  → history_get(agentId="${hit.agentId}", from=${hit.drillDown.fromSeq}, to=${hit.drillDown.toSeq})`,
          hit.text,
        ];
        const exKey = `${hit.agentId}:${hit.exchangeIdx}`;
        if (hit.exchange && !seenExchanges.has(exKey)) {
          seenExchanges.add(exKey);
          if (hit.exchange.openingUser) {
            lines.push(`  ↳ [user seq=${hit.exchange.openingUser.seq}] ${hit.exchange.openingUser.text}`);
          }
          if (hit.exchange.finalAssistant) {
            lines.push(
              `  ↳ [assistant seq=${hit.exchange.finalAssistant.seq}] ${hit.exchange.finalAssistant.text}`,
            );
          }
        }
        sections.push(lines.join("\n"));
      }
      const text = sections.join("\n---\n");

      return {
        text,
        structuredContent: {
          ...result,
          totalReturned: result.hits.length,
        },
      };
    },
  });

  const historyGet = defineAgentTool({
    name: "history_get",
    title: "Read Verbatim Chat Turns",
    description:
      "Read verbatim chat turns from an indexed project session by agentId (or unique ID prefix) and seq range.",
    input: z.object({
      agentId: z.string().min(1).describe("Session agentId (or unambiguous prefix)"),
      from: z.number().int().min(0).optional().describe("First seq to read (default 0)"),
      to: z.number().int().min(0).optional().describe("Last seq to read (defaults to from + 19)"),
      maxChars: z
        .number()
        .int()
        .min(500)
        .max(40000)
        .optional()
        .describe("Character budget per read (default 24000, max 40000)"),
    }),
    async execute({ agentId, from, to, maxChars }) {
      try {
        const res = historyStore.getTurns(project.projectId, agentId, { from, to, maxChars });
        if (res.entries.length === 0) {
          return {
            text: `No turns in requested range for session ${res.session.agentId} (total entries: ${res.totalEntries}).`,
            structuredContent: res,
          };
        }
        const header = `Session ${res.session.agentId}${res.session.title ? ` (${res.session.title})` : ""} — seq ${res.shownFrom}..${res.shownTo} of ${res.totalEntries}`;
        const body = res.entries
          .map((e) => {
            const typeTag = e.toolName ? `${e.blockType}:${e.toolName}` : e.blockType;
            return `[seq=${e.seq} ${typeTag}] (${e.timestamp})\n${e.text}`;
          })
          .join("\n\n");
        const footer = res.hasMore
          ? `---\nMore turns available — continue with history_get(agentId="${res.session.agentId}", from=${res.nextFrom}).`
          : `---\nEnd of requested range (${res.shownFrom}..${res.shownTo} of ${res.totalEntries}).`;

        return {
          text: `${header}\n\n${body}\n\n${footer}`,
          structuredContent: res,
        };
      } catch (error) {
        return {
          isError: true,
          text: error instanceof Error ? error.message : String(error),
        };
      }
    },
  });

  const historySessions = defineAgentTool({
    name: "history_sessions",
    title: "List Project Chat Sessions",
    description:
      "Browse past chat sessions indexed for this project by opening prompt, timestamp span, provider, and turn count.",
    input: z.object({
      since: z.string().optional().describe("Keep sessions active on or after YYYY-MM-DD"),
      until: z.string().optional().describe("Keep sessions active on or before YYYY-MM-DD"),
      provider: z.string().optional().describe("Filter by provider prefix"),
      limit: z.number().int().min(1).max(100).optional().describe("Max sessions to return (default 25)"),
      offset: z.number().int().min(0).optional().describe("Pagination offset (default 0)"),
    }),
    async execute(input) {
      await historyIndexer?.ensureProjectBackfilledOnce(project.projectId);
      const res = historyStore.listSessions(project.projectId, input);
      if (res.sessions.length === 0) {
        return {
          text: "No indexed chat sessions matched the criteria for this project.",
          structuredContent: res,
        };
      }

      const rows = res.sessions.map((s) => {
        const span = `${s.firstTimestamp.slice(0, 10) || "?"}..${s.lastTimestamp.slice(0, 10) || "?"}`;
        return `- ${s.agentId} | ${span} | ${s.provider || "unknown"} | ${s.turnCount} entries | ${s.title || "(untitled)"}\n  Opening prompt: ${s.openingPrompt || "(empty)"}\n  → history_sketch(agentId="${s.agentId}") · history_get(agentId="${s.agentId}", from=0)`;
      });
      const footer = `Showing ${res.sessions.length} of ${res.totalCount} indexed session(s).${
        res.nextOffset !== null ? ` Pass offset=${res.nextOffset} for older sessions.` : ""
      }`;

      return {
        text: `${rows.join("\n")}\n\n${footer}`,
        structuredContent: res,
      };
    },
  });

  const historyScan = defineAgentTool({
    name: "history_scan",
    title: "Literal Substring Scan in Session",
    description:
      "Exhaustive literal substring search inside one indexed chat session (not regex). Proves presence or absence of exact identifiers, error strings, or commands.",
    input: z.object({
      agentId: z.string().min(1).describe("Session agentId (or unambiguous prefix)"),
      needle: z.string().min(1).describe("Exact literal string to find"),
      from: z.number().int().min(0).optional().describe("First seq to scan"),
      to: z.number().int().min(0).optional().describe("Last seq to scan"),
      ignoreCase: z.boolean().optional().default(false).describe("Case-insensitive literal matching"),
      contextChars: z
        .number()
        .int()
        .min(20)
        .max(500)
        .optional()
        .describe("Surrounding characters shown per match (default 120)"),
      maxHits: z.number().int().min(1).max(200).optional().describe("Max hits returned (default 50)"),
    }),
    async execute({ agentId, needle, from, to, ignoreCase, contextChars, maxHits }) {
      try {
        const res = historyStore.scanSession(project.projectId, agentId, needle, {
          from,
          to,
          ignoreCase,
          contextChars,
          maxHits,
        });
        const header = `Scan for literal ${ignoreCase ? "(case-insensitive) " : ""}${JSON.stringify(needle)} in ${res.session.agentId} (seq ${res.scannedFrom ?? 0}..${res.scannedTo ?? 0} of ${res.totalEntries}): ${res.hits.length} match(es)`;
        if (res.hits.length === 0) {
          return {
            text: `${header}\nNo matches found in that range.`,
            structuredContent: res,
          };
        }
        const rows = res.hits.map(
          (h) =>
            `- seq=${h.seq} (${h.blockType}${h.toolName ? `:${h.toolName}` : ""}, ${h.timestamp}) → history_get(agentId="${res.session.agentId}", from=${h.drillDown.fromSeq}, to=${h.drillDown.toSeq})\n  ${h.excerpt}`,
        );
        const footer = res.truncated
          ? `\n---\nTruncated at ${res.hits.length} hits — continue scanning with history_scan(agentId="${res.session.agentId}", needle=${JSON.stringify(needle)}, from=${res.nextFrom}).`
          : "";
        return {
          text: `${header}\n\n${rows.join("\n")}${footer}`,
          structuredContent: res,
        };
      } catch (error) {
        return {
          isError: true,
          text: error instanceof Error ? error.message : String(error),
        };
      }
    },
  });

  const historySketch = defineAgentTool({
    name: "history_sketch",
    title: "Digest Past Chat Session",
    description:
      "Return a fast deterministic outline of a past chat session (opening prompt, representative interior turns, and conclusion) without loading the entire transcript.",
    input: z.object({
      agentId: z.string().min(1).describe("Session agentId (or unambiguous prefix)"),
      units: z.number().int().min(2).max(30).optional().describe("Max turns to sample (default 8)"),
      maxChars: z
        .number()
        .int()
        .min(1000)
        .max(40000)
        .optional()
        .describe("Total character budget (default 8000)"),
      from: z.number().int().min(0).optional().describe("Window start seq"),
      to: z.number().int().min(0).optional().describe("Window end seq"),
    }),
    async execute({ agentId, units, maxChars, from, to }) {
      try {
        const res = historyStore.sketchSession(project.projectId, agentId, {
          units,
          maxChars,
          from,
          to,
        });
        if (res.units.length === 0) {
          return {
            text: `Session ${res.session.agentId} has no indexed entries in that range.`,
            structuredContent: res,
          };
        }
        const header = `Sketch of ${res.session.agentId}${res.session.title ? ` (${res.session.title})` : ""} — ${res.sampledCount} sampled turns across seq ${res.rangeFrom}..${res.rangeTo} of ${res.totalEntries}`;
        const body = res.units
          .map(
            (u) =>
              `- seq=${u.seq} [${u.blockType}${u.toolName ? `:${u.toolName}` : ""}] (${u.timestamp}) → history_get(agentId="${res.session.agentId}", from=${u.drillDown.fromSeq}, to=${u.drillDown.toSeq})\n  ${u.text}`,
          )
          .join("\n\n");
        const footer =
          "Note: A sketch samples representative turns (not exhaustive). Use history_scan for exact literals or history_get for full verbatim turns.";

        return {
          text: `${header}\n\n${body}\n\n${footer}`,
          structuredContent: res,
        };
      } catch (error) {
        return {
          isError: true,
          text: error instanceof Error ? error.message : String(error),
        };
      }
    },
  });

  return [
    wikiGetContext,
    wikiList,
    wikiSearch,
    wikiRead,
    wikiProposeCreate,
    wikiProposeUpdate,
    wikiProposeSupersede,
    wikiProposeRetire,
    wikiProposeHomeUpdate,
    historyRecall,
    historyGet,
    historySessions,
    historyScan,
    historySketch,
  ];
}
