import type { PaseoApi } from "@getpaseo/client";
import { z } from "zod";
import { stripWikiMapBlock } from "../shared/wiki-links.js";
import {
  looksLikeHomeDelta,
  normalizeHomeProse,
  renderHomeBlueprintForPrompt,
} from "../shared/wiki-templates.js";
import type { InboxItem } from "../shared/schemas.js";
import { runBackgroundJsonPrompt } from "./llm-runner.js";
import type { MutationEngine } from "./mutation-engine.js";
import type { StoredWikiPage, WikiStore } from "./wiki-store.js";

const HomeSynthesizerOutputSchema = z.object({
  homeProse: z.string().min(40),
  rationale: z.string().min(1),
});

const SECTION_PRIORITY: Readonly<Record<string, number>> = {
  decisions: 1,
  entities: 2,
  concepts: 3,
  workflows: 4,
  questions: 5,
};

function sortCuratedPages(pages: readonly StoredWikiPage[]): StoredWikiPage[] {
  return [...pages].sort((a, b) => {
    if (a.frontmatter.pinned !== b.frontmatter.pinned) {
      return a.frontmatter.pinned ? -1 : 1;
    }
    const pa = SECTION_PRIORITY[a.section] ?? 99;
    const pb = SECTION_PRIORITY[b.section] ?? 99;
    if (pa !== pb) return pa - pb;
    return b.frontmatter.last_verified_at.localeCompare(a.frontmatter.last_verified_at);
  });
}

export async function synthesizeHomeProse(params: {
  paseo: PaseoApi;
  wikiStore: WikiStore;
  projectId: string;
  projectName: string;
  rootPath: string;
  model: string;
  triggerReason?: string;
}): Promise<{ prose: string; rationale: string }> {
  const { paseo, wikiStore, projectId, projectName, rootPath, model, triggerReason } = params;

  const config = await wikiStore.ensureProjectInitialized(projectId, {
    displayName: projectName,
    rootPath,
  });
  const [currentHomeRaw, instructionsRaw, allPages] = await Promise.all([
    wikiStore.readHome(projectId),
    wikiStore.readInstructions(projectId),
    wikiStore.listPages(projectId),
  ]);

  const curatedPages = sortCuratedPages(
    allPages.filter(
      (p) =>
        p.frontmatter.status === "active" &&
        p.section !== "episodes" &&
        p.section !== "personal",
    ),
  );

  const validKeyList = curatedPages.map((p) => `- [[${p.key}]] (${p.frontmatter.kind}): ${p.frontmatter.summary || p.frontmatter.title}`);

  const digestChunks: string[] = [];
  let charBudget = 36_000;
  for (const page of curatedPages) {
    const header = [
      `### [[${page.key}]] — ${page.frontmatter.title} [${page.frontmatter.kind}${page.frontmatter.pinned ? ", PINNED" : ""}]`,
      page.frontmatter.summary ? `Summary: ${page.frontmatter.summary}` : "",
      page.frontmatter.refs.length ? `Refs: ${page.frontmatter.refs.join(", ")}` : "",
    ]
      .filter(Boolean)
      .join("\n");

    const bodySlice =
      charBudget > 6_000 ? page.body.slice(0, 2_200) : page.frontmatter.summary || "(see summary)";
    const block = `${header}\n${bodySlice}`;
    if (charBudget - block.length >= 0 || digestChunks.length === 0) {
      digestChunks.push(block);
      charBudget -= block.length;
    } else {
      digestChunks.push(header);
    }
  }

  const currentHomeProse = stripWikiMapBlock(currentHomeRaw).trim();

  const prompt = [
    `You are the HOME.md Architect for project "${projectName}".`,
    "Your sole job is to synthesize an authoritative, standalone, present-tense executive brief (`HOME.md`) describing the CURRENT STATE of the project.",
    triggerReason ? `Trigger context: ${triggerReason}` : "",
    "",
    "Return ONLY valid JSON matching:",
    JSON.stringify(
      {
        homeProse: `# ${projectName}\n\n## Overview\n...`,
        rationale: "Short explanation of why HOME.md reflects current state accurately.",
      },
      null,
      2,
    ),
    "",
    renderHomeBlueprintForPrompt(projectName, config.homeMaxLines),
    "",
    `## Valid Curated Wiki Keys (${validKeyList.length})`,
    validKeyList.join("\n") || "(no active curated pages yet)",
    "",
    "## Project Instructions (standing rules excerpt)",
    instructionsRaw.trim().slice(0, 3_000) || "(none)",
    "",
    "## Current HOME.md (may contain stale phrasing, delta fragments, or formatting flaws — rewrite cleanly)",
    currentHomeProse.slice(0, 5_000) || "(empty)",
    "",
    `## Active Curated Wiki Pages (${curatedPages.length})`,
    digestChunks.join("\n\n---\n\n") || "(none)",
  ]
    .filter(Boolean)
    .join("\n");

  const output = await runBackgroundJsonPrompt({
    paseo,
    cwd: rootPath,
    title: `[Project Memory] Rebuild HOME.md (${projectName})`,
    model,
    prompt,
    schema: HomeSynthesizerOutputSchema,
  });

  if (looksLikeHomeDelta(output.homeProse)) {
    throw new Error(
      "Synthesized HOME.md rejected because it still resembles a delta instruction instead of a full current-state brief.",
    );
  }

  const normalized = normalizeHomeProse(output.homeProse, projectName);
  return {
    prose: normalized,
    rationale: output.rationale,
  };
}

export async function rebuildHomeProposal(params: {
  paseo: PaseoApi;
  wikiStore: WikiStore;
  mutationEngine: MutationEngine;
  projectId: string;
  projectName: string;
  rootPath: string;
  model: string;
  actor: "extractor" | "curator" | "user";
  triggerReason?: string;
}): Promise<InboxItem> {
  const { prose, rationale } = await synthesizeHomeProse(params);
  return params.mutationEngine.submitProposal(
    params.projectId,
    {
      action: "update_home",
      targetPath: "HOME.md",
      title: "Rebuild HOME.md (Current State Brief)",
      body: prose,
      confidence: "high",
      rationale,
      source: {
        actor: params.actor,
        timestamp: new Date().toISOString(),
      },
    },
    { displayName: params.projectName, rootPath: params.rootPath },
  );
}
