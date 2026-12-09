import type { PaseoApi } from "@getpaseo/client";
import type { PluginLaunchWrap } from "@getpaseo/plugin/server";
import { createHash } from "node:crypto";
import { chmod, mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  buildAcpBridgeScriptSource,
  buildPosixElectronLauncher,
  buildWindowsElectronLauncher,
} from "./acp-bridge-script.js";
import type { PluginPaths } from "./paths.js";
import { readFileIfExists, writeFileAtomic } from "./wiki-store.js";

const KNOWN_ACP_BUILTIN_PROVIDERS = new Set(["copilot"]);
const SNAPSHOT_TTL_MS = 30_000;
const SNAPSHOT_MISS_REFRESH_MIN_AGE_MS = 2_000;

export type AcpDeliveryMode = "auto" | "resource" | "text";

export interface AcpBridgeTarget {
  needed: boolean;
  targetCommand?: string[];
  reason?: string;
}

export interface SnapshotProviderInfo {
  provider: string;
  source?: string;
  launchWrap?: boolean;
}

export interface CustomProviderConfigEntry {
  extends?: unknown;
  command?: unknown;
}

export interface SessionContextPayload {
  agentId: string;
  projectId: string;
  projectName: string;
  prompt: string;
  hash: string;
  lastInjectedHash: string | null;
  targetCommand?: string[];
  deliveryMode: AcpDeliveryMode;
}

export interface TrackedBridgeSession {
  agentId: string;
  projectId: string;
  projectName: string;
  rootPath: string;
  personaOverride?: string;
  capturePaused: boolean;
  targetCommand?: string[];
  deliveryMode: AcpDeliveryMode;
}

export interface AcpBridgeOptions {
  isElectron?: boolean;
  execPath?: string;
  platform?: NodeJS.Platform;
  paseoHome?: string;
}

export function parseExtraProviders(raw: string | undefined): Set<string> {
  if (!raw || !raw.trim()) return new Set();
  return new Set(
    raw
      .split(/[\s,]+/)
      .map((item) => item.trim())
      .filter(Boolean),
  );
}

export function hashContextPrompt(prompt: string): string {
  return createHash("sha256").update(prompt, "utf8").digest("hex");
}

function normalizeTargetCommand(rawCommand: unknown): string[] | undefined {
  if (!Array.isArray(rawCommand) || rawCommand.length === 0) {
    return undefined;
  }
  const items: string[] = [];
  for (const part of rawCommand) {
    if (typeof part !== "string" || part.trim().length === 0) {
      return undefined;
    }
    items.push(part);
  }
  return items;
}

export function detectAcpBridgeNeed(input: {
  providerId: string;
  snapshotEntry?: SnapshotProviderInfo;
  customConfig?: CustomProviderConfigEntry;
  extraProviders: ReadonlySet<string>;
}): AcpBridgeTarget {
  const { providerId, snapshotEntry, customConfig, extraProviders } = input;
  if (!snapshotEntry || snapshotEntry.launchWrap !== true) {
    return { needed: false, reason: "launch_wrap_unsupported" };
  }

  const isKnownBuiltin = KNOWN_ACP_BUILTIN_PROVIDERS.has(providerId);
  const isCustomAcp =
    typeof customConfig?.extends === "string" && customConfig.extends.trim() === "acp";
  const isExtra = extraProviders.has(providerId);

  if (!isKnownBuiltin && !isCustomAcp && !isExtra) {
    return { needed: false, reason: "native_system_prompt_provider" };
  }

  return {
    needed: true,
    targetCommand: normalizeTargetCommand(customConfig?.command),
  };
}

export class AcpBridgeManager {
  private readonly paths: PluginPaths;
  private readonly isElectron: boolean;
  private readonly execPath: string;
  private readonly platform: NodeJS.Platform;
  private readonly paseoHome: string;

  private readonly activeSessions = new Map<string, TrackedBridgeSession>();
  private snapshotCache: {
    fetchedAt: number;
    entries: Map<string, SnapshotProviderInfo>;
  } | null = null;
  private configCache: {
    mtimeMs: number;
    providers: Record<string, CustomProviderConfigEntry>;
  } | null = null;
  private materializePromise: Promise<readonly [string, ...string[]]> | null = null;

  constructor(paths: PluginPaths, options: AcpBridgeOptions = {}) {
    this.paths = paths;
    this.isElectron = options.isElectron ?? Boolean(process.versions.electron);
    this.execPath = options.execPath ?? process.execPath;
    this.platform = options.platform ?? process.platform;
    this.paseoHome =
      options.paseoHome?.trim() ||
      process.env.PASEO_HOME?.trim() ||
      path.join(os.homedir(), ".paseo");
  }

  getTrackedSessions(): ReadonlyArray<TrackedBridgeSession> {
    return [...this.activeSessions.values()];
  }

  untrackSession(agentId: string): void {
    this.activeSessions.delete(agentId);
  }

  async cleanupArchivedSession(agentId: string): Promise<void> {
    this.activeSessions.delete(agentId);
    const contextFile = this.paths.acpSessionContextFile(agentId);
    await rm(contextFile, { force: true }).catch(() => {});
  }

  async pruneStaleSessionFiles(maxAgeMs = 30 * 86_400_000): Promise<number> {
    const dir = this.paths.acpSessionsDir();
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0;
      throw err;
    }

    const cutoff = Date.now() - maxAgeMs;
    let removed = 0;
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.startsWith("agent-") || !entry.name.endsWith(".json")) {
        continue;
      }
      const fullPath = path.join(dir, entry.name);
      try {
        const info = await stat(fullPath);
        if (info.mtimeMs < cutoff) {
          await rm(fullPath, { force: true });
          removed += 1;
        }
      } catch {
        // ignore race on concurrent removal
      }
    }
    return removed;
  }

  private async getSnapshotEntry(
    paseo: PaseoApi,
    rawProviderId: string,
  ): Promise<{ providerId: string; entry?: SnapshotProviderInfo }> {
    const now = Date.now();
    const lookup = (map: Map<string, SnapshotProviderInfo>) => {
      const direct = map.get(rawProviderId);
      if (direct) return { providerId: rawProviderId, entry: direct };
      const base = rawProviderId.includes("/") ? rawProviderId.split("/")[0]! : rawProviderId;
      return { providerId: base, entry: map.get(base) };
    };

    if (this.snapshotCache && now - this.snapshotCache.fetchedAt < SNAPSHOT_TTL_MS) {
      const hit = lookup(this.snapshotCache.entries);
      if (hit.entry || now - this.snapshotCache.fetchedAt < SNAPSHOT_MISS_REFRESH_MIN_AGE_MS) {
        return hit;
      }
    }

    const snap = await paseo.providers.snapshot();
    const entries = new Map<string, SnapshotProviderInfo>();
    for (const entry of snap.entries) {
      entries.set(entry.provider, {
        provider: entry.provider,
        source: entry.source,
        launchWrap: entry.launchWrap,
      });
    }
    this.snapshotCache = { fetchedAt: Date.now(), entries };
    return lookup(entries);
  }

  private async getCustomProviderConfig(
    paseo: PaseoApi,
    providerId: string,
  ): Promise<CustomProviderConfigEntry | undefined> {
    const configPath = path.join(this.paseoHome, "config.json");
    try {
      const info = await stat(configPath);
      if (this.configCache && this.configCache.mtimeMs === info.mtimeMs) {
        return this.configCache.providers[providerId];
      }
      const raw = await readFile(configPath, "utf8");
      const parsed = JSON.parse(raw) as {
        agents?: { providers?: Record<string, CustomProviderConfigEntry> };
      };
      const providers = parsed?.agents?.providers ?? {};
      this.configCache = { mtimeMs: info.mtimeMs, providers };
      return providers[providerId];
    } catch {
      // Fall back to paseo.config.get() if config.json is not readable locally.
      try {
        const res = await paseo.config.get();
        const cfg = res.config as {
          agents?: { providers?: Record<string, CustomProviderConfigEntry> };
          providers?: Record<string, CustomProviderConfigEntry>;
        };
        return cfg.agents?.providers?.[providerId] ?? cfg.providers?.[providerId];
      } catch {
        return undefined;
      }
    }
  }

  async resolveBridgeTarget(
    paseo: PaseoApi,
    rawProviderId: string,
    extraProvidersCsv: string,
  ): Promise<AcpBridgeTarget> {
    const { providerId, entry } = await this.getSnapshotEntry(paseo, rawProviderId);
    const extraProviders = parseExtraProviders(extraProvidersCsv);
    const customConfig = await this.getCustomProviderConfig(paseo, providerId);

    return detectAcpBridgeNeed({
      providerId,
      snapshotEntry: entry,
      customConfig,
      extraProviders,
    });
  }

  async ensureMaterialized(): Promise<readonly [string, ...string[]]> {
    if (!this.materializePromise) {
      this.materializePromise = this.materializeFiles().catch((err) => {
        this.materializePromise = null;
        throw err;
      });
    }
    return this.materializePromise;
  }

  private async materializeFiles(): Promise<readonly [string, ...string[]]> {
    await mkdir(this.paths.runtimeDir(), { recursive: true });
    await mkdir(this.paths.acpSessionsDir(), { recursive: true });

    const scriptPath = this.paths.acpBridgeScriptFile();
    const scriptSource = buildAcpBridgeScriptSource();
    const existingScript = await readFileIfExists(scriptPath);
    if (existingScript !== scriptSource) {
      await writeFileAtomic(scriptPath, scriptSource);
    }

    if (!this.isElectron) {
      return [this.execPath, scriptPath];
    }

    const launcherPath = this.paths.acpBridgeLauncherFile(this.platform);
    const launcherSource =
      this.platform === "win32"
        ? buildWindowsElectronLauncher(this.execPath, scriptPath)
        : buildPosixElectronLauncher(this.execPath, scriptPath);
    const existingLauncher = await readFileIfExists(launcherPath);
    if (existingLauncher !== launcherSource) {
      await writeFileAtomic(launcherPath, launcherSource);
    }
    if (this.platform !== "win32") {
      await chmod(launcherPath, 0o755);
    }
    return [launcherPath];
  }

  private async readExistingInjectedHash(contextFile: string): Promise<string | null> {
    const raw = await readFileIfExists(contextFile);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as Partial<SessionContextPayload>;
      return typeof parsed.lastInjectedHash === "string" ? parsed.lastInjectedHash : null;
    } catch {
      return null;
    }
  }

  async writeSessionContext(
    session: TrackedBridgeSession,
    prompt: string,
  ): Promise<string> {
    const contextFile = this.paths.acpSessionContextFile(session.agentId);
    const hash = hashContextPrompt(prompt);
    const lastInjectedHash = await this.readExistingInjectedHash(contextFile);

    const payload: SessionContextPayload = {
      agentId: session.agentId,
      projectId: session.projectId,
      projectName: session.projectName,
      prompt,
      hash,
      lastInjectedHash,
      ...(session.targetCommand ? { targetCommand: session.targetCommand } : {}),
      deliveryMode: session.deliveryMode,
    };

    await writeFileAtomic(contextFile, JSON.stringify(payload, null, 2));
    this.activeSessions.set(session.agentId, session);
    return contextFile;
  }

  async prepareSessionWrap(input: TrackedBridgeSession & { prompt: string }): Promise<PluginLaunchWrap> {
    const { prompt, ...session } = input;
    const launcherPrefix = await this.ensureMaterialized();
    const contextFile = await this.writeSessionContext(session, prompt);
    return [...launcherPrefix, "--context", contextFile, "--"];
  }

  async refreshProjectSessions(
    projectId: string,
    rebuildPrompt: (session: TrackedBridgeSession) => Promise<string | null>,
  ): Promise<number> {
    let refreshed = 0;
    for (const session of [...this.activeSessions.values()]) {
      if (session.projectId !== projectId) continue;
      const prompt = await rebuildPrompt(session);
      if (prompt === null) continue;
      await this.writeSessionContext(session, prompt);
      refreshed += 1;
    }
    return refreshed;
  }

  async refreshAllSessions(
    rebuildPrompt: (session: TrackedBridgeSession) => Promise<string | null>,
  ): Promise<number> {
    let refreshed = 0;
    for (const session of [...this.activeSessions.values()]) {
      const prompt = await rebuildPrompt(session);
      if (prompt === null) continue;
      await this.writeSessionContext(session, prompt);
      refreshed += 1;
    }
    return refreshed;
  }

  async refreshSessionsFromAgents(
    paseo: PaseoApi,
    resolveUpdatedSession: (
      session: TrackedBridgeSession,
      metadata: Record<string, unknown>,
    ) => Promise<{ session: TrackedBridgeSession; prompt: string } | null>,
  ): Promise<number> {
    let refreshed = 0;
    for (const existing of [...this.activeSessions.values()]) {
      try {
        const snapshot = await paseo.agents.ref(existing.agentId).refresh();
        const metadata = snapshot?.agent?.metadata ?? {};
        const next = await resolveUpdatedSession(existing, metadata as Record<string, unknown>);
        if (!next) continue;
        await this.writeSessionContext(next.session, next.prompt);
        refreshed += 1;
      } catch {
        // Ignore transient agent lookup failures for closed/stale agents.
      }
    }
    return refreshed;
  }
}
