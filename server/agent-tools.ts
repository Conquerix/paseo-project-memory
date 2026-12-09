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
  const { project, wikiStore, searchIndex, mutationEngine, personaStore, getHomeMaxLines } = deps;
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
      "Full-text BM25 search across this project's wiki pages (titles, tags, summaries, and markdown bodies).",
    input: z.object({
      query: z.string().min(1).describe("Keywords or terms to search"),
      section: z.string().optional().describe("Optional section filter"),
      kind: WikiKindSchema.optional().describe("Optional kind filter"),
      status: WikiStatusSchema.optional().describe("Optional status filter"),
      limit: z.number().int().min(1).max(30).optional().describe("Max results (default 10)"),
    }),
    async execute({ query, section, kind, status, limit }) {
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

      return {
        text:
          hits.length === 0
            ? `No wiki pages matched "${query}".`
            : hits
                .map(
                  (h) =>
                    `- [[${h.key}]] — ${h.title} (${h.kind}${h.driftedRefs.length ? ", DRIFT" : ""})\n  ${h.summary || h.snippet}`,
                )
                .join("\n"),
        structuredContent: { hits },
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
      "Create a structured wiki page in a section. Evaluated for risk: low-risk creations apply immediately; high-risk creations queue in the Memory Inbox.",
    input: z.object({
      section: z
        .string()
        .min(1)
        .describe("Section: concepts, decisions, entities, workflows, questions, episodes, or custom"),
      slug: z.string().optional().describe("Optional URL-friendly filename slug (derived from title if omitted)"),
      title: z.string().min(1).describe("Human-readable page title"),
      kind: WikiKindSchema.describe("Semantic category of the memory"),
      summary: z.string().min(1).describe("Concise 1-line summary shown in the HOME.md Wiki Map"),
      body: z.string().min(1).describe("Markdown body; use [[section/slug]] links where helpful"),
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
      "Update an existing wiki page. Evaluated for risk: small additive edits apply automatically; decisions, pinned pages, large rewrites (>40%), or contradictions queue in the Inbox.",
    input: z.object({
      key: z.string().min(1).describe('Page key "<section>/<slug>"'),
      title: z.string().optional(),
      summary: z.string().optional(),
      body: z.string().min(1).describe("Full updated markdown body of the page"),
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
      "Propose updating the always-injected HOME.md Core Brief (Overview / Key Truths). Note: the Wiki Map section is maintained automatically.",
    input: z.object({
      content: z.string().min(1).describe("Updated HOME.md markdown content (outside the Wiki Map markers)"),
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
  ];
}
