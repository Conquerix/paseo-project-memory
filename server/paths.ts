import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { PLUGIN_ID } from "../shared/constants.js";

const SAFE_SEGMENT_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SAFE_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,79}$/;

export function getDefaultDataRoot(): string {
  const paseoHome = process.env.PASEO_HOME?.trim() || path.join(os.homedir(), ".paseo");
  return path.join(paseoHome, "plugin-data", PLUGIN_ID);
}

export function normalizeSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/\.md$/i, "")
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  if (!cleaned) {
    throw new Error(`Invalid slug: "${raw}"`);
  }
  return cleaned.slice(0, 80);
}

export function validateSectionName(section: string): string {
  const normalized = section.trim().toLowerCase();
  if (!SAFE_SLUG_RE.test(normalized)) {
    throw new Error(`Invalid wiki section name: "${section}"`);
  }
  return normalized;
}

export function validatePageKey(key: string): { section: string; slug: string; key: string } {
  const cleaned = key.trim().replace(/\.md$/i, "");
  const parts = cleaned.split("/").filter(Boolean);
  if (parts.length !== 2) {
    throw new Error(`Wiki page key must be "<section>/<slug>", got "${key}"`);
  }
  const section = validateSectionName(parts[0]!);
  const slug = parts[1]!.toLowerCase();
  if (!SAFE_SLUG_RE.test(slug)) {
    throw new Error(`Invalid wiki page slug: "${parts[1]}"`);
  }
  return { section, slug, key: `${section}/${slug}` };
}

export function validateSafeId(id: string, label = "identifier"): string {
  const trimmed = id.trim();
  if (!SAFE_SEGMENT_RE.test(trimmed)) {
    throw new Error(`Invalid ${label}: "${id}"`);
  }
  return trimmed;
}

export function validateProjectId(projectId: string): string {
  const trimmed = projectId.trim();
  if (!trimmed || trimmed.includes("..") || trimmed.includes("/") || trimmed.includes("\\")) {
    throw new Error(`Invalid projectId: "${projectId}"`);
  }
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(trimmed)) {
    throw new Error(`Invalid projectId characters: "${projectId}"`);
  }
  return trimmed;
}

export function assertInside(baseDir: string, candidatePath: string): string {
  const resolvedBase = path.resolve(baseDir);
  const resolvedCandidate = path.resolve(candidatePath);
  if (
    resolvedCandidate !== resolvedBase &&
    !resolvedCandidate.startsWith(`${resolvedBase}${path.sep}`)
  ) {
    throw new Error(`Path traversal rejected: "${candidatePath}" is outside "${baseDir}"`);
  }
  return resolvedCandidate;
}

export class PluginPaths {
  readonly rootDir: string;

  constructor(rootDir = getDefaultDataRoot()) {
    this.rootDir = path.resolve(rootDir);
  }

  personasDir(): string {
    return assertInside(this.rootDir, path.join(this.rootDir, "personas"));
  }

  personaFile(id: string): string {
    const safeId = validateSafeId(id.toLowerCase(), "persona id");
    return assertInside(this.personasDir(), path.join(this.personasDir(), `${safeId}.md`));
  }

  projectsRootDir(): string {
    return assertInside(this.rootDir, path.join(this.rootDir, "projects"));
  }

  projectDir(projectId: string): string {
    const safeProject = validateProjectId(projectId);
    return assertInside(this.projectsRootDir(), path.join(this.projectsRootDir(), safeProject));
  }

  projectConfigFile(projectId: string): string {
    return assertInside(this.projectDir(projectId), path.join(this.projectDir(projectId), "project.json"));
  }

  instructionsFile(projectId: string): string {
    return assertInside(this.projectDir(projectId), path.join(this.projectDir(projectId), "INSTRUCTIONS.md"));
  }

  wikiDir(projectId: string): string {
    return assertInside(this.projectDir(projectId), path.join(this.projectDir(projectId), "wiki"));
  }

  homeFile(projectId: string): string {
    return assertInside(this.wikiDir(projectId), path.join(this.wikiDir(projectId), "HOME.md"));
  }

  sectionDir(projectId: string, section: string): string {
    const safeSection = validateSectionName(section);
    return assertInside(this.wikiDir(projectId), path.join(this.wikiDir(projectId), safeSection));
  }

  pageFile(projectId: string, key: string): string {
    const parsed = validatePageKey(key);
    return assertInside(
      this.sectionDir(projectId, parsed.section),
      path.join(this.sectionDir(projectId, parsed.section), `${parsed.slug}.md`),
    );
  }

  inboxDir(projectId: string): string {
    return assertInside(this.projectDir(projectId), path.join(this.projectDir(projectId), "inbox"));
  }

  inboxQueueFile(projectId: string): string {
    return assertInside(this.inboxDir(projectId), path.join(this.inboxDir(projectId), "queue.json"));
  }

  inboxHistoryFile(projectId: string): string {
    return assertInside(this.inboxDir(projectId), path.join(this.inboxDir(projectId), "history.json"));
  }

  indexDbFile(projectId: string): string {
    return assertInside(this.projectDir(projectId), path.join(this.projectDir(projectId), "index.sqlite"));
  }

  historyDbFile(projectId: string): string {
    return assertInside(this.projectDir(projectId), path.join(this.projectDir(projectId), "history.sqlite"));
  }

  watermarksFile(projectId: string): string {
    return assertInside(this.projectDir(projectId), path.join(this.projectDir(projectId), "watermarks.json"));
  }

  curatorRunsFile(projectId: string): string {
    return assertInside(this.projectDir(projectId), path.join(this.projectDir(projectId), "curator-runs.json"));
  }

  syncRepoDir(projectId: string): string {
    return assertInside(this.projectDir(projectId), path.join(this.projectDir(projectId), "sync-repo"));
  }

  syncBaseDir(projectId: string): string {
    return assertInside(this.projectDir(projectId), path.join(this.projectDir(projectId), "sync-base"));
  }

  syncStateFile(projectId: string): string {
    return assertInside(this.projectDir(projectId), path.join(this.projectDir(projectId), "sync-state.json"));
  }

  runtimeDir(): string {
    return assertInside(this.rootDir, path.join(this.rootDir, "runtime"));
  }

  acpBridgeScriptFile(): string {
    return assertInside(this.runtimeDir(), path.join(this.runtimeDir(), "acp-bridge.mjs"));
  }

  acpBridgeLauncherFile(platform: NodeJS.Platform = process.platform): string {
    const ext = platform === "win32" ? "cmd" : "sh";
    return assertInside(
      this.runtimeDir(),
      path.join(this.runtimeDir(), `acp-bridge-launcher.${ext}`),
    );
  }

  acpSessionsDir(): string {
    return assertInside(this.runtimeDir(), path.join(this.runtimeDir(), "sessions"));
  }

  acpSessionContextFile(agentId: string): string {
    const digest = createHash("sha256").update(agentId).digest("hex").slice(0, 32);
    return assertInside(
      this.acpSessionsDir(),
      path.join(this.acpSessionsDir(), `agent-${digest}.json`),
    );
  }
}
