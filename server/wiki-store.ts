import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  DEFAULT_HOME_MAX_LINES,
  DEFAULT_WIKI_SECTIONS,
  WIKI_MAP_END,
  WIKI_MAP_START,
} from "../shared/constants.js";
import { stripHandwrittenWikiMapSection } from "../shared/wiki-templates.js";
import {
  ProjectConfigSchema,
  type ProjectConfig,
  type RiskPolicyMode,
  type WikiFrontmatter,
} from "../shared/schemas.js";
import { parseWikiPage, serializeWikiPage } from "./frontmatter.js";
import { PluginPaths, validatePageKey, validateSectionName } from "./paths.js";

export interface StoredWikiPage {
  key: string;
  section: string;
  slug: string;
  frontmatter: WikiFrontmatter;
  body: string;
  raw: string;
}

export async function writeFileAtomic(targetPath: string, content: string): Promise<void> {
  await mkdir(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${randomUUID()}.tmp`;
  await writeFile(tmpPath, content, "utf8");
  await rename(tmpPath, targetPath);
}

export async function readFileIfExists(targetPath: string): Promise<string | null> {
  try {
    return await readFile(targetPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

export function renderDefaultHomeTemplate(displayName: string): string {
  const heading = displayName.trim() || "Project";
  return [
    `# ${heading}`,
    "",
    "## Overview",
    "_Summarize what this project is about, its primary goals, and current focus._",
    "",
    "## Architecture & Subsystems",
    "- _Document core components and data flows as knowledge is captured._",
    "",
    "## Active Decisions & Guardrails",
    "- _Core architectural decisions, constraints, and pinned truths belong here or in linked `[[decisions/...]]` pages._",
    "",
    "## Key Workflows",
    "- _Standing workflows and verification steps belong in `[[workflows/...]]` pages._",
    "",
    WIKI_MAP_START,
    "## Wiki Map",
    "_No active curated wiki pages yet._",
    WIKI_MAP_END,
    "",
  ].join("\n");
}

export function buildWikiMapBlock(pages: readonly StoredWikiPage[]): string {
  const activePages = pages.filter(
    (p) => p.frontmatter.status === "active" && p.frontmatter.section !== "episodes",
  );
  if (activePages.length === 0) {
    return [
      WIKI_MAP_START,
      "## Wiki Map",
      "_No active curated wiki pages yet._",
      WIKI_MAP_END,
    ].join("\n");
  }

  const bySection = new Map<string, StoredWikiPage[]>();
  for (const page of activePages) {
    const arr = bySection.get(page.frontmatter.section) ?? [];
    arr.push(page);
    bySection.set(page.frontmatter.section, arr);
  }

  const sectionOrder = [
    ...DEFAULT_WIKI_SECTIONS,
    ...[...bySection.keys()].filter(
      (sec) => !(DEFAULT_WIKI_SECTIONS as readonly string[]).includes(sec),
    ).sort(),
  ];

  const lines: string[] = [WIKI_MAP_START, "## Wiki Map"];
  for (const sec of sectionOrder) {
    const entries = bySection.get(sec);
    if (!entries || entries.length === 0) continue;
    lines.push(`### ${sec}`);
    const sorted = [...entries].sort((a, b) => {
      if (a.frontmatter.pinned !== b.frontmatter.pinned) {
        return a.frontmatter.pinned ? -1 : 1;
      }
      return a.frontmatter.title.localeCompare(b.frontmatter.title);
    });
    for (const entry of sorted) {
      const tags: string[] = [entry.frontmatter.kind];
      if (entry.frontmatter.pinned) tags.push("pinned");
      const summary = entry.frontmatter.summary.trim() || entry.frontmatter.title;
      lines.push(`- [[${entry.key}]] (${tags.join(", ")}) — ${summary}`);
    }
  }
  lines.push(WIKI_MAP_END);
  return lines.join("\n");
}

export function applyWikiMapToHome(currentHomeRaw: string, pages: readonly StoredWikiPage[]): string {
  const mapBlock = buildWikiMapBlock(pages);
  const normalized = currentHomeRaw.replace(/\r\n?/g, "\n");
  const startIdx = normalized.indexOf(WIKI_MAP_START);
  const endIdx = normalized.indexOf(WIKI_MAP_END);

  if (startIdx !== -1 && endIdx !== -1 && endIdx >= startIdx) {
    const before = stripHandwrittenWikiMapSection(normalized.slice(0, startIdx)).replace(
      /\s+$/,
      "",
    );
    const after = stripHandwrittenWikiMapSection(
      normalized.slice(endIdx + WIKI_MAP_END.length),
    ).replace(/^\s+/, "");
    return [before, mapBlock, after].filter(Boolean).join("\n\n") + "\n";
  }

  const cleaned = stripHandwrittenWikiMapSection(normalized).replace(/\s+$/, "");
  return cleaned ? `${cleaned}\n\n${mapBlock}\n` : `${mapBlock}\n`;
}

export class WikiStore {
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(readonly paths: PluginPaths) {}

  async withProjectLock<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(projectId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const nextChain = prev.then(() => gate, () => gate);
    this.locks.set(projectId, nextChain);

    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(projectId) === nextChain) {
        this.locks.delete(projectId);
      }
    }
  }

  async ensureProjectInitialized(
    projectId: string,
    defaults?: {
      displayName?: string;
      rootPath?: string;
      riskMode?: RiskPolicyMode;
      homeMaxLines?: number;
      autoExtract?: boolean;
    },
  ): Promise<ProjectConfig> {
    return this.withProjectLock(projectId, () =>
      this.ensureProjectInitializedUnlocked(projectId, defaults),
    );
  }

  async ensureProjectInitializedUnlocked(
    projectId: string,
    defaults?: {
      displayName?: string;
      rootPath?: string;
      riskMode?: RiskPolicyMode;
      homeMaxLines?: number;
      autoExtract?: boolean;
    },
  ): Promise<ProjectConfig> {
    await mkdir(this.paths.projectDir(projectId), { recursive: true });
    await mkdir(this.paths.wikiDir(projectId), { recursive: true });
    await mkdir(this.paths.inboxDir(projectId), { recursive: true });

    for (const section of DEFAULT_WIKI_SECTIONS) {
      await mkdir(this.paths.sectionDir(projectId, section), { recursive: true });
    }

    const configPath = this.paths.projectConfigFile(projectId);
    const existingConfigRaw = await readFileIfExists(configPath);
    let config: ProjectConfig;

    if (existingConfigRaw === null) {
      config = ProjectConfigSchema.parse({
        projectId,
        displayName: defaults?.displayName,
        rootPath: defaults?.rootPath,
        riskMode: defaults?.riskMode ?? "balanced",
        homeMaxLines: defaults?.homeMaxLines ?? DEFAULT_HOME_MAX_LINES,
        autoExtract: defaults?.autoExtract ?? true,
      });
      await writeFileAtomic(configPath, JSON.stringify(config, null, 2) + "\n");
    } else {
      const parsed = ProjectConfigSchema.parse(JSON.parse(existingConfigRaw));
      let changed = false;
      if (defaults?.displayName && defaults.displayName !== parsed.displayName) {
        parsed.displayName = defaults.displayName;
        changed = true;
      }
      if (defaults?.rootPath && defaults.rootPath !== parsed.rootPath) {
        parsed.rootPath = defaults.rootPath;
        changed = true;
      }
      if (changed) {
        await writeFileAtomic(configPath, JSON.stringify(parsed, null, 2) + "\n");
      }
      config = parsed;
    }

    const instructionsPath = this.paths.instructionsFile(projectId);
    if ((await readFileIfExists(instructionsPath)) === null) {
      await writeFileAtomic(instructionsPath, "");
    }

    const homePath = this.paths.homeFile(projectId);
    if ((await readFileIfExists(homePath)) === null) {
      await writeFileAtomic(
        homePath,
        renderDefaultHomeTemplate(config.displayName ?? projectId),
      );
    }

    const queuePath = this.paths.inboxQueueFile(projectId);
    if ((await readFileIfExists(queuePath)) === null) {
      await writeFileAtomic(queuePath, "[]\n");
    }

    const historyPath = this.paths.inboxHistoryFile(projectId);
    if ((await readFileIfExists(historyPath)) === null) {
      await writeFileAtomic(historyPath, "[]\n");
    }

    return config;
  }

  async readProjectConfig(projectId: string): Promise<ProjectConfig> {
    return this.ensureProjectInitialized(projectId);
  }

  async updateProjectConfig(
    projectId: string,
    patch: {
      displayName?: string;
      rootPath?: string;
      defaultPersonaId?: string | null;
      riskMode?: RiskPolicyMode;
      autoExtract?: boolean;
      extractionModel?: string | null;
      curatorModel?: string | null;
      customSections?: string[];
      homeMaxLines?: number;
      curator?: Partial<ProjectConfig["curator"]>;
      sync?: Partial<ProjectConfig["sync"]>;
    },
  ): Promise<ProjectConfig> {
    return this.withProjectLock(projectId, async () => {
      const current = await this.ensureProjectInitializedUnlocked(projectId);
      const customSections = patch.customSections
        ? patch.customSections.map((s) => validateSectionName(s))
        : current.customSections;

      for (const sec of customSections) {
        await mkdir(this.paths.sectionDir(projectId, sec), { recursive: true });
      }

      const nextSync = {
        ...current.sync,
        ...(patch.sync ?? {}),
        ...(patch.sync?.excludedSections !== undefined
          ? { excludedSections: patch.sync.excludedSections.map((s) => validateSectionName(s)) }
          : {}),
      };

      const next = ProjectConfigSchema.parse({
        ...current,
        ...patch,
        customSections,
        curator: {
          ...current.curator,
          ...(patch.curator ?? {}),
        },
        sync: nextSync,
      });
      await writeFileAtomic(
        this.paths.projectConfigFile(projectId),
        JSON.stringify(next, null, 2) + "\n",
      );
      return next;
    });
  }

  async listSections(projectId: string): Promise<string[]> {
    const config = await this.ensureProjectInitialized(projectId);
    const seen = new Set<string>(DEFAULT_WIKI_SECTIONS);
    for (const sec of config.customSections) {
      seen.add(sec);
    }
    try {
      const entries = await readdir(this.paths.wikiDir(projectId), { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        try {
          seen.add(validateSectionName(entry.name));
        } catch {
          // ignore non-section directories
        }
      }
    } catch {
      // ignore
    }
    return [...seen];
  }

  async listPages(
    projectId: string,
    opts?: { includeArchived?: boolean },
  ): Promise<StoredWikiPage[]> {
    await this.ensureProjectInitialized(projectId);
    const sections = await this.listSections(projectId);
    const pages: StoredWikiPage[] = [];

    for (const section of sections) {
      const secDir = this.paths.sectionDir(projectId, section);
      let entries;
      try {
        entries = await readdir(secDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
        const slug = entry.name.slice(0, -3).toLowerCase();
        const key = `${section}/${slug}`;
        const raw = await readFile(path.join(secDir, entry.name), "utf8");
        const parsed = parseWikiPage(raw, { section, slug });
        if (!opts?.includeArchived && parsed.frontmatter.status !== "active") {
          continue;
        }
        pages.push({
          key,
          section,
          slug,
          frontmatter: parsed.frontmatter,
          body: parsed.body,
          raw,
        });
      }
    }

    pages.sort((a, b) => {
      if (a.frontmatter.pinned !== b.frontmatter.pinned) {
        return a.frontmatter.pinned ? -1 : 1;
      }
      return a.frontmatter.title.localeCompare(b.frontmatter.title);
    });

    return pages;
  }

  async readPage(projectId: string, key: string): Promise<StoredWikiPage | null> {
    const parsedKey = validatePageKey(key);
    const filePath = this.paths.pageFile(projectId, parsedKey.key);
    const raw = await readFileIfExists(filePath);
    if (raw === null) return null;
    const parsed = parseWikiPage(raw, { section: parsedKey.section, slug: parsedKey.slug });
    return {
      key: parsedKey.key,
      section: parsedKey.section,
      slug: parsedKey.slug,
      frontmatter: parsed.frontmatter,
      body: parsed.body,
      raw,
    };
  }

  async readPageRaw(projectId: string, targetPath: string): Promise<string | null> {
    if (targetPath === "HOME.md") {
      return this.readHome(projectId);
    }
    if (targetPath === "INSTRUCTIONS.md") {
      return this.readInstructions(projectId);
    }
    const page = await this.readPage(projectId, targetPath);
    return page?.raw ?? null;
  }

  async writePageRawUnlocked(projectId: string, key: string, raw: string): Promise<StoredWikiPage> {
    const parsedKey = validatePageKey(key);
    const parsed = parseWikiPage(raw, { section: parsedKey.section, slug: parsedKey.slug });
    const normalizedRaw = serializeWikiPage(
      { ...parsed.frontmatter, section: parsedKey.section },
      parsed.body,
    );
    await writeFileAtomic(this.paths.pageFile(projectId, parsedKey.key), normalizedRaw);
    return {
      key: parsedKey.key,
      section: parsedKey.section,
      slug: parsedKey.slug,
      frontmatter: { ...parsed.frontmatter, section: parsedKey.section },
      body: parsed.body,
      raw: normalizedRaw,
    };
  }

  async writePageRaw(projectId: string, key: string, raw: string): Promise<StoredWikiPage> {
    return this.withProjectLock(projectId, async () => {
      await this.ensureProjectInitializedUnlocked(projectId);
      const written = await this.writePageRawUnlocked(projectId, key, raw);
      await this.syncHomeWikiMapUnlocked(projectId);
      return written;
    });
  }

  async deletePageUnlocked(projectId: string, key: string): Promise<void> {
    const parsedKey = validatePageKey(key);
    await rm(this.paths.pageFile(projectId, parsedKey.key), { force: true });
  }

  async readHome(projectId: string): Promise<string> {
    await this.ensureProjectInitialized(projectId);
    return (await readFileIfExists(this.paths.homeFile(projectId))) ?? "";
  }

  async writeHomeUnlocked(projectId: string, raw: string): Promise<string> {
    const pages = await this.listPagesUnlocked(projectId);
    const synced = applyWikiMapToHome(raw, pages);
    await writeFileAtomic(this.paths.homeFile(projectId), synced);
    return synced;
  }

  async writeHome(projectId: string, raw: string): Promise<string> {
    return this.withProjectLock(projectId, async () => {
      await this.ensureProjectInitializedUnlocked(projectId);
      return this.writeHomeUnlocked(projectId, raw);
    });
  }

  async syncHomeWikiMapUnlocked(projectId: string): Promise<string> {
    const current = (await readFileIfExists(this.paths.homeFile(projectId))) ?? "";
    const pages = await this.listPagesUnlocked(projectId);
    const synced = applyWikiMapToHome(current, pages);
    await writeFileAtomic(this.paths.homeFile(projectId), synced);
    return synced;
  }

  async listPagesUnlocked(
    projectId: string,
    opts?: { includeArchived?: boolean },
  ): Promise<StoredWikiPage[]> {
    const configRaw = await readFileIfExists(this.paths.projectConfigFile(projectId));
    const config = configRaw
      ? ProjectConfigSchema.parse(JSON.parse(configRaw))
      : ProjectConfigSchema.parse({ projectId });
    const seen = new Set<string>(DEFAULT_WIKI_SECTIONS);
    for (const sec of config.customSections) seen.add(sec);

    try {
      const entries = await readdir(this.paths.wikiDir(projectId), { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        try {
          seen.add(validateSectionName(entry.name));
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }

    const pages: StoredWikiPage[] = [];
    for (const section of seen) {
      const secDir = this.paths.sectionDir(projectId, section);
      let entries;
      try {
        entries = await readdir(secDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
        const slug = entry.name.slice(0, -3).toLowerCase();
        const key = `${section}/${slug}`;
        const raw = await readFile(path.join(secDir, entry.name), "utf8");
        const parsed = parseWikiPage(raw, { section, slug });
        if (!opts?.includeArchived && parsed.frontmatter.status !== "active") {
          continue;
        }
        pages.push({
          key,
          section,
          slug,
          frontmatter: parsed.frontmatter,
          body: parsed.body,
          raw,
        });
      }
    }

    pages.sort((a, b) => {
      if (a.frontmatter.pinned !== b.frontmatter.pinned) {
        return a.frontmatter.pinned ? -1 : 1;
      }
      return a.frontmatter.title.localeCompare(b.frontmatter.title);
    });

    return pages;
  }

  async readInstructions(projectId: string): Promise<string> {
    await this.ensureProjectInitialized(projectId);
    return (await readFileIfExists(this.paths.instructionsFile(projectId))) ?? "";
  }

  async writeInstructions(projectId: string, instructions: string): Promise<string> {
    return this.withProjectLock(projectId, async () => {
      await this.ensureProjectInitializedUnlocked(projectId);
      await writeFileAtomic(this.paths.instructionsFile(projectId), instructions);
      return instructions;
    });
  }

  async listStoredProjectIds(): Promise<string[]> {
    try {
      const entries = await readdir(this.paths.projectsRootDir(), { withFileTypes: true });
      const ids: string[] = [];
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        try {
          const cfgStat = await stat(this.paths.projectConfigFile(entry.name));
          if (cfgStat.isFile()) ids.push(entry.name);
        } catch {
          // ignore uninitialized dirs
        }
      }
      return ids;
    } catch {
      return [];
    }
  }
}
