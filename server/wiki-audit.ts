import { extractWikiLinks, stripWikiMapBlock } from "../shared/wiki-links.js";
import {
  SECTION_BLUEPRINTS,
  detectChangelogPhrasing,
  extractMarkdownH2Headings,
  looksLikeHomeDelta,
  stripHandwrittenWikiMapSection,
  stripInlineHtmlSpans,
  stripLeadingDatePrefixes,
} from "../shared/wiki-templates.js";
import type { StoredWikiPage } from "./wiki-store.js";

export interface WikiAuditReport {
  homeIssues: string[];
  brokenLinks: Array<{ sourceKey: string; missingTarget: string }>;
  duplicateClusters: Array<{ keys: string[]; reason: string; score: number }>;
  weakStructurePages: Array<{ key: string; issues: string[] }>;
  doubleDatedEpisodes: string[];
  resolvedActiveQuestions: string[];
  driftedPages: string[];
  stalePages: string[];
}

const STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "into",
  "that",
  "this",
  "via",
  "use",
  "using",
  "when",
  "how",
  "are",
  "was",
  "were",
  "has",
  "have",
  "had",
  "not",
  "now",
  "can",
  "all",
  "any",
  "our",
  "your",
  "its",
]);

function tokenizeForSimilarity(text: string): Set<string> {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOPWORDS.has(w));
  return new Set(words);
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function normalizeHeadingToken(heading: string): string {
  return heading.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

export function auditProjectWiki(input: {
  projectName: string;
  homeRaw: string;
  homeMaxLines: number;
  pages: readonly StoredWikiPage[];
  driftedPages: readonly string[];
  stalePages: readonly string[];
}): WikiAuditReport {
  const homeIssues: string[] = [];
  const homeStripped = stripWikiMapBlock(input.homeRaw).replace(/\r\n?/g, "\n").trim();

  if (looksLikeHomeDelta(input.homeRaw)) {
    homeIssues.push(
      "HOME.md looks like a delta instruction instead of a full current-state brief",
    );
  }
  if (stripHandwrittenWikiMapSection(homeStripped) !== homeStripped) {
    homeIssues.push("HOME.md contains a hand-written Wiki Map outside WIKI-MAP markers");
  }
  const firstLine = homeStripped
    .split("\n")
    .map((l) => l.trim())
    .find(Boolean);
  if (!firstLine || !/^#\s+/.test(firstLine)) {
    homeIssues.push("HOME.md is missing a top-level '# <Project>' heading");
  }
  if (!/^##\s+overview\b/im.test(homeStripped)) {
    homeIssues.push("HOME.md is missing an '## Overview' section");
  }
  if (homeStripped.includes("_Summarize what this project is")) {
    homeIssues.push("HOME.md still contains untouched default placeholder prose");
  }
  const homeChangelog = detectChangelogPhrasing(homeStripped);
  if (homeChangelog.length > 0) {
    homeIssues.push(
      `HOME.md uses changelog/delta phrasing (${homeChangelog.join(", ")}) instead of current-state prose`,
    );
  }
  const homeLines = input.homeRaw ? input.homeRaw.split("\n").length : 0;
  if (homeLines > input.homeMaxLines) {
    homeIssues.push(`HOME.md exceeds line budget (${homeLines} > ${input.homeMaxLines})`);
  }
  const homeLocalLinks = extractWikiLinks(homeStripped).filter(
    (k) => k.startsWith("episodes/") || k.startsWith("personal/"),
  );
  if (homeLocalLinks.length > 0) {
    homeIssues.push(
      `HOME.md references non-curated local pages (${homeLocalLinks.join(", ")})`,
    );
  }

  const allPageKeys = new Set(input.pages.map((p) => p.key));
  const activePages = input.pages.filter((p) => p.frontmatter.status === "active");

  const brokenLinks: Array<{ sourceKey: string; missingTarget: string }> = [];
  for (const target of extractWikiLinks(homeStripped)) {
    if (!allPageKeys.has(target)) {
      brokenLinks.push({ sourceKey: "HOME.md", missingTarget: target });
    }
  }
  for (const page of activePages) {
    for (const target of extractWikiLinks(page.body)) {
      if (!allPageKeys.has(target)) {
        brokenLinks.push({ sourceKey: page.key, missingTarget: target });
      }
    }
  }

  const doubleDatedEpisodes = activePages
    .filter((p) => /^episodes\/\d{4}-\d{2}-\d{2}-\d{4}-\d{2}-\d{2}-/.test(p.key))
    .map((p) => p.key);

  const resolvedActiveQuestions = activePages
    .filter(
      (p) =>
        p.section === "questions" &&
        /\b(?:resolved|answered|settled|closed|decided)\b/i.test(
          `${p.frontmatter.title} ${p.frontmatter.summary}`,
        ),
    )
    .map((p) => p.key);

  const duplicateClusters: Array<{ keys: string[]; reason: string; score: number }> = [];
  const curatedActive = activePages.filter(
    (p) => p.section !== "episodes" && p.section !== "personal",
  );
  const bySection = new Map<string, StoredWikiPage[]>();
  for (const page of curatedActive) {
    const arr = bySection.get(page.section) ?? [];
    arr.push(page);
    bySection.set(page.section, arr);
  }

  for (const [section, secPages] of bySection.entries()) {
    if (secPages.length < 2) continue;
    const tokensByKey = new Map(
      secPages.map((p) => [
        p.key,
        tokenizeForSimilarity(
          `${p.slug} ${p.frontmatter.title} ${p.frontmatter.summary} ${p.frontmatter.tags.join(" ")}`,
        ),
      ]),
    );
    const adj = new Map<string, Set<string>>();
    const pairScores: number[] = [];

    for (let i = 0; i < secPages.length; i += 1) {
      for (let j = i + 1; j < secPages.length; j += 1) {
        const a = secPages[i]!;
        const b = secPages[j]!;
        const score = jaccardSimilarity(tokensByKey.get(a.key)!, tokensByKey.get(b.key)!);
        if (score >= 0.42) {
          if (!adj.has(a.key)) adj.set(a.key, new Set());
          if (!adj.has(b.key)) adj.set(b.key, new Set());
          adj.get(a.key)!.add(b.key);
          adj.get(b.key)!.add(a.key);
          pairScores.push(score);
        }
      }
    }

    const visited = new Set<string>();
    for (const startKey of adj.keys()) {
      if (visited.has(startKey)) continue;
      const cluster: string[] = [];
      const stack = [startKey];
      visited.add(startKey);
      while (stack.length > 0) {
        const cur = stack.pop()!;
        cluster.push(cur);
        for (const next of adj.get(cur) ?? []) {
          if (!visited.has(next)) {
            visited.add(next);
            stack.push(next);
          }
        }
      }
      if (cluster.length >= 2) {
        const maxScore = Math.max(...pairScores);
        duplicateClusters.push({
          keys: cluster.sort(),
          reason: `Overlapping topic/title tokens in section ${section}/`,
          score: Number(maxScore.toFixed(2)),
        });
      }
    }
  }

  // Group duplicate episode stems stripped of date prefixes
  const episodesByStem = new Map<string, string[]>();
  for (const ep of activePages) {
    if (ep.section !== "episodes") continue;
    const stem = stripLeadingDatePrefixes(ep.slug);
    if (!stem) continue;
    const arr = episodesByStem.get(stem) ?? [];
    arr.push(ep.key);
    episodesByStem.set(stem, arr);
  }
  for (const [stem, keys] of episodesByStem.entries()) {
    if (keys.length >= 2) {
      duplicateClusters.push({
        keys: keys.sort(),
        reason: `Multiple episode files share stem "${stem}"`,
        score: 1,
      });
    }
  }

  const weakStructurePages: Array<{ key: string; issues: string[] }> = [];
  for (const page of curatedActive) {
    const bp = SECTION_BLUEPRINTS[page.section];
    if (!bp) continue;
    const issues: string[] = [];

    const h2s = extractMarkdownH2Headings(page.body).map(normalizeHeadingToken);
    let matchedReqs = 0;
    for (const req of bp.requiredHeadings) {
      const reqNorm = normalizeHeadingToken(req);
      if (
        h2s.some(
          (h) => h === reqNorm || h.includes(reqNorm) || (h.length >= 4 && reqNorm.includes(h)),
        )
      ) {
        matchedReqs += 1;
      }
    }
    if (h2s.length < 2 || matchedReqs < Math.ceil(bp.requiredHeadings.length * 0.5)) {
      issues.push(
        `Missing canonical blueprint headings for ${page.section}/ (expected: ${bp.requiredHeadings.join(", ")})`,
      );
    }

    const firstBodyLine = page.body
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .map((l) => l.trim())
      .find(Boolean);
    if (firstBodyLine && /^#\s+/.test(firstBodyLine)) {
      const hNorm = firstBodyLine
        .slice(2)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "");
      const tNorm = page.frontmatter.title.toLowerCase().replace(/[^a-z0-9]+/g, "");
      if (hNorm && tNorm && (hNorm === tNorm || hNorm.includes(tNorm) || tNorm.includes(hNorm))) {
        issues.push("Body starts with redundant '# Title' H1 heading");
      }
    }

    if (stripInlineHtmlSpans(page.body) !== page.body) {
      issues.push("Body contains raw inline <span> HTML tags");
    }

    const changelogHits = detectChangelogPhrasing(`${page.frontmatter.summary}\n${page.body}`);
    if (changelogHits.length > 0) {
      issues.push(`Contains changelog phrasing (${changelogHits.join(", ")})`);
    }

    if (page.body.trim().length < 120) {
      issues.push("Very thin body (< 120 chars)");
    }

    if (issues.length > 0) {
      weakStructurePages.push({ key: page.key, issues });
    }
  }

  return {
    homeIssues,
    brokenLinks,
    duplicateClusters,
    weakStructurePages,
    doubleDatedEpisodes,
    resolvedActiveQuestions,
    driftedPages: [...input.driftedPages],
    stalePages: [...input.stalePages],
  };
}

export function formatAuditReportForPrompt(report: WikiAuditReport): string {
  const sections: string[] = [];

  sections.push(
    `### HOME.md Health`,
    report.homeIssues.length > 0
      ? report.homeIssues.map((i) => `- ${i}`).join("\n")
      : "- (clean)",
  );

  sections.push(
    `### Duplicate / Overlapping Clusters (${report.duplicateClusters.length})`,
    report.duplicateClusters.length > 0
      ? report.duplicateClusters
          .map((c) => `- [${c.keys.map((k) => `[[${k}]]`).join(", ")}] (score=${c.score}) — ${c.reason}`)
          .join("\n")
      : "- (none)",
  );

  sections.push(
    `### Weak Structure / Formatting Pages (${report.weakStructurePages.length})`,
    report.weakStructurePages.length > 0
      ? report.weakStructurePages
          .map((p) => `- [[${p.key}]]: ${p.issues.join("; ")}`)
          .join("\n")
      : "- (none)",
  );

  sections.push(
    `### Broken Wikilinks (${report.brokenLinks.length})`,
    report.brokenLinks.length > 0
      ? report.brokenLinks
          .map((b) => `- In ${b.sourceKey}: missing target \`[[${b.missingTarget}]]\``)
          .join("\n")
      : "- (none)",
  );

  sections.push(
    `### Resolved Active Questions (${report.resolvedActiveQuestions.length})`,
    report.resolvedActiveQuestions.length > 0
      ? report.resolvedActiveQuestions.map((k) => `- [[${k}]]`).join("\n")
      : "- (none)",
  );

  sections.push(
    `### Double-Dated Episodes (${report.doubleDatedEpisodes.length})`,
    report.doubleDatedEpisodes.length > 0
      ? report.doubleDatedEpisodes.map((k) => `- [[${k}]]`).join("\n")
      : "- (none)",
  );

  sections.push(
    `### Git Drift (${report.driftedPages.length}) & Staleness (${report.stalePages.length})`,
    `- Drifted: ${report.driftedPages.length ? report.driftedPages.join(", ") : "(none)"}`,
    `- Stale: ${report.stalePages.length ? report.stalePages.join(", ") : "(none)"}`,
  );

  return sections.join("\n\n");
}
