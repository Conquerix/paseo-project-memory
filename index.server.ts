import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { DEFAULT_WIKI_SECTIONS, META_PERSONA_ID } from "./shared/constants.js";
import {
  allowlistSyncFindingRpc,
  approveInboxItemRpc,
  deletePersonaRpc,
  getProjectRpc,
  getTeamSyncStatusRpc,
  inboxCountsRpc,
  listCuratorHistoryRpc,
  listInboxRpc,
  listModelsRpc,
  listPersonasRpc,
  listProjectsRpc,
  listWikiRpc,
  memoryEventsSubscription,
  quickRememberRpc,
  readWikiPageRpc,
  rebuildHomeRpc,
  rebuildWikiIndexRpc,
  refreshActiveContextsRpc,
  rejectInboxItemRpc,
  runCuratorNowRpc,
  runTeamSyncNowRpc,
  saveInstructionsRpc,
  savePersonaRpc,
  saveWikiDirectRpc,
  searchWikiRpc,
  undoInboxItemRpc,
  updateProjectConfigRpc,
} from "./shared/rpc.js";
import type { WikiPageSummary } from "./shared/schemas.js";
import { type GeneralSettings, GeneralSettingsSchema, generalSettings } from "./shared/settings.js";
import { extractWikiLinks } from "./shared/wiki-links.js";
import { AcpBridgeManager, type TrackedBridgeSession } from "./server/acp-bridge.js";
import { MemoryCurator } from "./server/curator.js";
import { MemoryEventBus } from "./server/event-bus.js";
import { MemoryExtractor } from "./server/extractor.js";
import { checkPagesDrift } from "./server/git-drift.js";
import { HistoryIndexer } from "./server/history-indexer.js";
import { HistoryStore } from "./server/history-store.js";
import { registerMemoryHooks } from "./server/hooks.js";
import { listAvailableProviderModels } from "./server/llm-runner.js";
import { MutationEngine } from "./server/mutation-engine.js";
import { normalizeSlug, PluginPaths, validatePageKey } from "./server/paths.js";
import { PersonaStore } from "./server/persona-store.js";
import {
  buildProjectSystemPrompt,
  isCapturePausedMetadata,
  resolveChosenPersonaId,
} from "./server/prompt-builder.js";
import { ProjectResolver } from "./server/project-resolver.js";
import { CuratorScheduler } from "./server/scheduler.js";
import { SearchIndex } from "./server/search-index.js";
import { TeamSyncManager } from "./server/team-sync.js";
import { WikiStore } from "./server/wiki-store.js";

export default function contribute(server: PluginServerContext) {
  const paths = new PluginPaths();
  const events = new MemoryEventBus();
  const wikiStore = new WikiStore(paths);
  const searchIndex = new SearchIndex(paths);
  const historyStore = new HistoryStore(paths);
  const personaStore = new PersonaStore(paths);
  const acpBridge = new AcpBridgeManager(paths);
  void acpBridge.pruneStaleSessionFiles().catch(() => {});

  let currentSettings: GeneralSettings = GeneralSettingsSchema.parse({});
  const settingsHandle = server.registerSettings(generalSettings);

  void settingsHandle.read().then((state) => {
    if (state.status === "ready") {
      currentSettings = state.values;
    }
  });
  const unsubSettings = settingsHandle.subscribe((state) => {
    if (state.status === "ready") {
      currentSettings = state.values;
    }
  });

  const mutationEngine = new MutationEngine(
    wikiStore,
    searchIndex,
    events,
    server.notifications,
    () => currentSettings.defaultRiskMode,
  );
  const teamSync = new TeamSyncManager({
    wikiStore,
    searchIndex,
    mutationEngine,
    events,
    notifications: server.notifications,
  });
  teamSync.start();

  let cachedResolver: ProjectResolver | null = null;
  let cachedHistoryIndexer: HistoryIndexer | null = null;
  let cachedExtractor: MemoryExtractor | null = null;
  let cachedCurator: MemoryCurator | null = null;
  let cachedScheduler: CuratorScheduler | null = null;

  function ensureServices(paseo: PaseoApi) {
    if (!cachedResolver) {
      cachedResolver = new ProjectResolver(paseo);
    }
    if (!cachedHistoryIndexer) {
      cachedHistoryIndexer = new HistoryIndexer({
        paseo,
        historyStore,
        projectResolver: cachedResolver,
        wikiStore,
      });
    }
    if (!cachedExtractor) {
      cachedExtractor = new MemoryExtractor({
        paseo,
        wikiStore,
        searchIndex,
        historyStore,
        historyIndexer: cachedHistoryIndexer,
        mutationEngine,
        projectResolver: cachedResolver,
        getGlobalSettings: () => ({
          autoExtract: currentSettings.autoExtract,
          extractIdleDebounceSec: currentSettings.extractIdleDebounceSec,
          defaultModel: currentSettings.defaultModel,
        }),
      });
    }
    if (!cachedCurator) {
      cachedCurator = new MemoryCurator({
        paseo,
        wikiStore,
        mutationEngine,
        projectResolver: cachedResolver,
        events,
        getGlobalSettings: () => ({
          defaultModel: currentSettings.defaultModel,
          stalenessDays: currentSettings.stalenessDays,
        }),
      });
      cachedScheduler = new CuratorScheduler(wikiStore, cachedCurator);
      cachedScheduler.start(60_000);
    }
    return {
      resolver: cachedResolver,
      historyIndexer: cachedHistoryIndexer,
      extractor: cachedExtractor,
      curator: cachedCurator,
    };
  }

  void personaStore.ensureSeeded().catch((err) => {
    console.error("[project-memory] failed to seed personas", err);
  });

  const removeHooks = registerMemoryHooks({
    server,
    wikiStore,
    searchIndex,
    historyStore,
    personaStore,
    mutationEngine,
    acpBridge,
    ensureServices,
    getDefaultRiskMode: () => currentSettings.defaultRiskMode,
    getHomeMaxLines: () => currentSettings.homeMaxLines,
    getGlobalAutoExtract: () => currentSettings.autoExtract,
    getAcpContextBridge: () => currentSettings.acpContextBridge,
    getAcpExtraProviders: () => currentSettings.acpExtraProviders,
  });

  async function buildPromptForTrackedSession(session: TrackedBridgeSession): Promise<string> {
    const projectConfig = await wikiStore.ensureProjectInitialized(session.projectId, {
      displayName: session.projectName,
      rootPath: session.rootPath,
      riskMode: currentSettings.defaultRiskMode,
      homeMaxLines: currentSettings.homeMaxLines,
      autoExtract: currentSettings.autoExtract,
    });
    const chosenPersonaId = resolveChosenPersonaId(
      { [META_PERSONA_ID]: session.personaOverride },
      projectConfig.defaultPersonaId,
    );
    const [persona, instructions, homeRaw] = await Promise.all([
      chosenPersonaId ? personaStore.getPersona(chosenPersonaId) : Promise.resolve(null),
      wikiStore.readInstructions(session.projectId),
      wikiStore.readHome(session.projectId),
    ]);
    return buildProjectSystemPrompt({
      projectName: projectConfig.displayName || session.projectName,
      projectConfig,
      persona,
      instructions,
      homeRaw,
      capturePaused: session.capturePaused,
    });
  }

  const unsubBridgeEvents = events.subscribe((event) => {
    if (event.type === "wiki_changed" && event.projectId) {
      void acpBridge
        .refreshProjectSessions(event.projectId, buildPromptForTrackedSession)
        .catch((err) =>
          console.error("[project-memory] failed to refresh ACP project contexts", err),
        );
    } else if (event.type === "personas_changed") {
      void acpBridge
        .refreshAllSessions(buildPromptForTrackedSession)
        .catch((err) =>
          console.error("[project-memory] failed to refresh ACP persona contexts", err),
        );
    }
  });

  async function buildPageSummaries(
    projectId: string,
    rootPath: string | undefined,
    includeArchived = false,
  ): Promise<{ summaries: WikiPageSummary[]; driftedByPage: Map<string, string[]> }> {
    const pages = await wikiStore.listPages(projectId, { includeArchived });
    const driftMap = await checkPagesDrift(rootPath, pages);
    const backlinkCounts = searchIndex.getBacklinkCounts(projectId);
    const driftedByPage = new Map<string, string[]>();

    const summaries: WikiPageSummary[] = pages.map((p) => {
      const driftedRefs = driftMap.get(p.key)?.driftedRefs ?? [];
      if (driftedRefs.length > 0) driftedByPage.set(p.key, driftedRefs);
      return {
        key: p.key,
        slug: p.slug,
        frontmatter: p.frontmatter,
        backlinkCount: backlinkCounts.get(p.key) ?? 0,
        driftedRefs,
      };
    });

    return { summaries, driftedByPage };
  }

  server.handle(listProjectsRpc, async (_input, { paseo }) => {
    const { resolver } = ensureServices(paseo);
    const map = await resolver.refresh(true);
    const counts = await mutationEngine.getInboxCounts();
    const storedIds = await wikiStore.listStoredProjectIds();

    const allIds = new Set<string>([...map.keys(), ...storedIds]);
    const projects = [];

    for (const projectId of allIds) {
      const meta = map.get(projectId);
      const config = await wikiStore.ensureProjectInitialized(projectId, {
        displayName: meta?.displayName,
        rootPath: meta?.rootPath,
        riskMode: currentSettings.defaultRiskMode,
        homeMaxLines: currentSettings.homeMaxLines,
        autoExtract: currentSettings.autoExtract,
      });
      const pages = await wikiStore.listPages(projectId);
      const drift = await checkPagesDrift(meta?.rootPath ?? config.rootPath, pages);
      const instructionsRaw = await wikiStore.readInstructions(projectId);
      const instructionsTrimmed = instructionsRaw.trim();
      const syncState = await teamSync.getCachedState(projectId);

      projects.push({
        projectId,
        displayName: meta?.displayName ?? config.displayName ?? projectId,
        rootPath: meta?.rootPath ?? config.rootPath ?? "",
        kind: meta?.kind ?? "directory",
        pageCount: pages.length,
        pendingInboxCount: counts.byProject[projectId] ?? 0,
        driftedPageCount: drift.size,
        defaultPersonaId: config.defaultPersonaId,
        riskMode: config.riskMode,
        curatorEnabled: config.curator.enabled,
        lastCuratorRunAt: config.curator.lastRunAt,
        hasInstructions: instructionsTrimmed.length > 0,
        instructionsPreview: instructionsTrimmed.slice(0, 240),
        syncEnabled: config.sync.enabled,
        syncStatus: syncState.lastStatus,
        lastSyncedAt: syncState.lastSyncedAt,
      });
    }

    projects.sort((a, b) => a.displayName.localeCompare(b.displayName));
    return { projects };
  });

  server.handle(getProjectRpc, async ({ projectId }, { paseo }) => {
    const { resolver } = ensureServices(paseo);
    const meta = await resolver.resolveProjectById(projectId);
    const config = await wikiStore.ensureProjectInitialized(projectId, {
      displayName: meta?.displayName,
      rootPath: meta?.rootPath,
      riskMode: currentSettings.defaultRiskMode,
      homeMaxLines: currentSettings.homeMaxLines,
      autoExtract: currentSettings.autoExtract,
    });
    const instructions = await wikiStore.readInstructions(projectId);
    const sections = await wikiStore.listSections(projectId);
    return { config, instructions, sections };
  });

  server.handle(updateProjectConfigRpc, async ({ projectId, patch }, { paseo }) => {
    ensureServices(paseo);
    const config = await wikiStore.updateProjectConfig(projectId, patch);
    events.emit({ type: "wiki_changed", projectId });
    events.emit({ type: "curator_changed", projectId });
    events.emit({ type: "sync_changed", projectId });
    if (
      patch.sync &&
      config.sync.enabled &&
      config.sync.autoSync &&
      config.sync.remoteUrl.trim()
    ) {
      teamSync.scheduleDebouncedSync(projectId, 1_500);
    }
    return { config };
  });

  server.handle(getTeamSyncStatusRpc, async ({ projectId }, { paseo }) => {
    ensureServices(paseo);
    return teamSync.getStatus(projectId);
  });

  server.handle(runTeamSyncNowRpc, async ({ projectId }, { paseo }) => {
    ensureServices(paseo);
    const state = await teamSync.syncProject(projectId);
    return { state };
  });

  server.handle(allowlistSyncFindingRpc, async ({ projectId, fingerprint }, { paseo }) => {
    ensureServices(paseo);
    return teamSync.allowlistFinding(projectId, fingerprint);
  });

  server.handle(saveInstructionsRpc, async ({ projectId, instructions }, { paseo }) => {
    ensureServices(paseo);
    const saved = await wikiStore.writeInstructions(projectId, instructions);
    events.emit({ type: "wiki_changed", projectId });
    return { saved: true, instructions: saved };
  });

  server.handle(listWikiRpc, async ({ projectId, includeArchived }, { paseo }) => {
    const { resolver } = ensureServices(paseo);
    const meta = await resolver.resolveProjectById(projectId);
    const config = await wikiStore.ensureProjectInitialized(projectId, {
      displayName: meta?.displayName,
      rootPath: meta?.rootPath,
    });
    const sections = await wikiStore.listSections(projectId);
    const homeRaw = await wikiStore.readHome(projectId);
    const { summaries } = await buildPageSummaries(
      projectId,
      meta?.rootPath ?? config.rootPath,
      includeArchived ?? false,
    );
    return {
      sections: sections.length > 0 ? sections : [...DEFAULT_WIKI_SECTIONS],
      homeRaw,
      homeLineCount: homeRaw ? homeRaw.split("\n").length : 0,
      homeMaxLines: config.homeMaxLines,
      pages: summaries,
    };
  });

  server.handle(readWikiPageRpc, async ({ projectId, key }, { paseo }) => {
    const { resolver } = ensureServices(paseo);
    const meta = await resolver.resolveProjectById(projectId);
    const config = await wikiStore.ensureProjectInitialized(projectId, {
      displayName: meta?.displayName,
      rootPath: meta?.rootPath,
    });
    if (key.trim() === "HOME.md") {
      const homeRaw = await wikiStore.readHome(projectId);
      return { page: null, homeRaw };
    }

    const parsedKey = validatePageKey(key);
    const stored = await wikiStore.readPage(projectId, parsedKey.key);
    if (!stored) {
      return { page: null };
    }

    const { summaries, driftedByPage } = await buildPageSummaries(
      projectId,
      meta?.rootPath ?? config.rootPath,
      true,
    );
    const summaryMap = new Map(summaries.map((s) => [s.key, s]));
    const backlinkKeys = searchIndex.getBacklinkKeys(projectId, stored.key);
    const backlinks: WikiPageSummary[] = backlinkKeys
      .map((k) => summaryMap.get(k))
      .filter((s): s is WikiPageSummary => Boolean(s));

    return {
      page: {
        key: stored.key,
        slug: stored.slug,
        frontmatter: stored.frontmatter,
        backlinkCount: backlinks.length,
        driftedRefs: driftedByPage.get(stored.key) ?? [],
        body: stored.body,
        raw: stored.raw,
        links: extractWikiLinks(stored.body),
        backlinks,
      },
    };
  });

  server.handle(searchWikiRpc, async ({ projectId, query, section, kind, status, limit }, { paseo }) => {
    const { resolver } = ensureServices(paseo);
    const meta = await resolver.resolveProjectById(projectId);
    const config = await wikiStore.readProjectConfig(projectId);
    const pages = await wikiStore.listPages(projectId, { includeArchived: true });
    const driftMap = await checkPagesDrift(meta?.rootPath ?? config.rootPath, pages);
    const driftedByPage = new Map<string, string[]>();
    for (const [k, v] of driftMap.entries()) driftedByPage.set(k, v.driftedRefs);

    let hits = searchIndex.search(projectId, query, {
      section,
      kind,
      status,
      limit,
      driftedByPage,
    });
    if (hits.length === 0 && pages.length > 0) {
      searchIndex.rebuildIndex(projectId, pages);
      hits = searchIndex.search(projectId, query, {
        section,
        kind,
        status,
        limit,
        driftedByPage,
      });
    }
    return { hits };
  });

  server.handle(saveWikiDirectRpc, async (input, { paseo }) => {
    ensureServices(paseo);
    const res = await mutationEngine.saveDirectUserEdit(input.projectId, input);
    return { saved: true, key: res.key, frontmatter: res.frontmatter };
  });

  server.handle(rebuildWikiIndexRpc, async ({ projectId }, { paseo }) => {
    const { historyIndexer } = ensureServices(paseo);
    const pages = await wikiStore.listPages(projectId, { includeArchived: true });
    const indexedPages = searchIndex.rebuildIndex(projectId, pages);
    await wikiStore.withProjectLock(projectId, () =>
      wikiStore.syncHomeWikiMapUnlocked(projectId),
    );
    const hist = await historyIndexer.backfillProject(projectId).catch((err) => {
      console.error("[project-memory] failed to backfill chat history on rebuild", err);
      return null;
    });
    events.emit({ type: "wiki_changed", projectId });
    return {
      indexedPages,
      ...(hist ? { indexedSessions: hist.indexedSessions, indexedEntries: hist.indexedEntries } : {}),
    };
  });

  server.handle(listInboxRpc, async ({ projectId }, { paseo }) => {
    ensureServices(paseo);
    return mutationEngine.listInbox(projectId);
  });

  server.handle(inboxCountsRpc, async (_input, { paseo }) => {
    ensureServices(paseo);
    return mutationEngine.getInboxCounts();
  });

  server.handle(approveInboxItemRpc, async ({ projectId, itemId, editedRaw }, { paseo }) => {
    ensureServices(paseo);
    const item = await mutationEngine.approveItem(projectId, itemId, editedRaw);
    return { item };
  });

  server.handle(rejectInboxItemRpc, async ({ projectId, itemId }, { paseo }) => {
    ensureServices(paseo);
    const item = await mutationEngine.rejectItem(projectId, itemId);
    return { item };
  });

  server.handle(undoInboxItemRpc, async ({ projectId, itemId }, { paseo }) => {
    ensureServices(paseo);
    const item = await mutationEngine.undoItem(projectId, itemId);
    return { item };
  });

  server.handle(listPersonasRpc, async () => {
    const personas = await personaStore.listPersonas();
    return { personas };
  });

  server.handle(savePersonaRpc, async (input) => {
    const persona = await personaStore.savePersona(input);
    events.emit({ type: "personas_changed" });
    return { persona };
  });

  server.handle(deletePersonaRpc, async ({ id }) => {
    const deleted = await personaStore.deletePersona(id);
    events.emit({ type: "personas_changed" });
    return { deleted };
  });

  server.handle(runCuratorNowRpc, async ({ projectId, mode }, { paseo }) => {
    const { curator } = ensureServices(paseo);
    const report = await curator.runCurator(projectId, "manual", mode ?? "audit");
    return { report };
  });

  server.handle(rebuildHomeRpc, async ({ projectId }, { paseo }) => {
    const { curator } = ensureServices(paseo);
    const item = await curator.rebuildHome(projectId);
    return { item };
  });

  server.handle(listCuratorHistoryRpc, async ({ projectId }, { paseo }) => {
    const { curator } = ensureServices(paseo);
    const reports = await curator.listReports(projectId);
    return { reports };
  });

  server.handle(listModelsRpc, async (_input, { paseo }) => {
    ensureServices(paseo);
    const models = await listAvailableProviderModels(paseo);
    return { models };
  });

  server.handle(quickRememberRpc, async ({ projectId, text, agentId, workspaceId }, { paseo }) => {
    const { resolver } = ensureServices(paseo);
    const meta = await resolver.resolveProjectById(projectId);
    const now = new Date().toISOString();
    const slug = normalizeSlug(`${now.slice(0, 10)}-${text.slice(0, 40)}`);
    const item = await mutationEngine.submitProposal(
      projectId,
      {
        action: "create",
        targetPath: `workflows/${slug}`,
        section: "workflows",
        title: text.slice(0, 72),
        kind: "fact",
        summary: text.slice(0, 120),
        body: text,
        confidence: "high",
        rationale: "Saved directly by user via /remember slash command",
        source: {
          agentId,
          workspaceId,
          actor: "user",
          timestamp: now,
        },
      },
      meta ? { displayName: meta.displayName, rootPath: meta.rootPath } : undefined,
    );
    return {
      status: item.status === "applied" ? ("applied" as const) : ("pending" as const),
      item,
    };
  });

  server.handle(refreshActiveContextsRpc, async (_input, { paseo }) => {
    ensureServices(paseo);
    const refreshed = await acpBridge.refreshSessionsFromAgents(
      paseo,
      async (existing, metadata) => {
        const rawPersonaMeta = metadata[META_PERSONA_ID];
        const nextSession: TrackedBridgeSession = {
          ...existing,
          personaOverride: typeof rawPersonaMeta === "string" ? rawPersonaMeta : undefined,
          capturePaused: isCapturePausedMetadata(metadata),
        };
        const prompt = await buildPromptForTrackedSession(nextSession);
        return { session: nextSession, prompt };
      },
    );
    return { refreshed };
  });

  server.handle(memoryEventsSubscription, (_input, { push, signal }) => {
    if (signal.aborted) return;
    const unsubscribe = events.subscribe((event) => {
      if (!signal.aborted) {
        void push(event).catch(() => {});
      }
    });
    signal.addEventListener("abort", () => unsubscribe(), { once: true });
  });

  return () => {
    unsubBridgeEvents();
    unsubSettings();
    removeHooks();
    cachedExtractor?.dispose();
    cachedScheduler?.stop();
    teamSync.stop();
    searchIndex.closeAll();
    historyStore.closeAll();
  };
}
