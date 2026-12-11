import type { PluginNotifications } from "@getpaseo/plugin/server";
import { randomUUID } from "node:crypto";
import { MAX_HISTORY_ENTRIES } from "../shared/constants.js";
import { computeLineDiff } from "../shared/diff.js";
import {
  looksLikeHomeDelta,
  normalizeHomeProse,
  normalizeWikiPageBody,
} from "../shared/wiki-templates.js";
import {
  type ConfidenceLevel,
  type ExtraTarget,
  type InboxItem,
  InboxItemSchema,
  type MutationAction,
  type RiskPolicyMode,
  type SourceRef,
  type WikiFrontmatter,
} from "../shared/schemas.js";
import { z } from "zod";
import type { MemoryEventBus } from "./event-bus.js";
import { parseWikiPage, serializeWikiPage } from "./frontmatter.js";
import { validatePageKey } from "./paths.js";
import { evaluateMutationRisk } from "./risk-evaluator.js";
import type { SearchIndex } from "./search-index.js";
import { applyWikiMapToHome, readFileIfExists, WikiStore, writeFileAtomic } from "./wiki-store.js";

const InboxListSchema = z.array(InboxItemSchema);

export interface ProposalInput {
  action: MutationAction;
  targetPath: string;
  title: string;
  rationale: string;
  source: SourceRef;
  section?: string;
  kind?: WikiFrontmatter["kind"];
  summary?: string;
  tags?: string[];
  refs?: string[];
  pinned?: boolean;
  confidence?: ConfidenceLevel;
  body?: string;
  raw?: string;
  contradictionDetected?: boolean;
  supersedeTarget?: string;
  mergeSources?: string[];
}

export class MutationEngine {
  constructor(
    private readonly wikiStore: WikiStore,
    private readonly searchIndex: SearchIndex,
    private readonly events: MemoryEventBus,
    private readonly notifications: PluginNotifications | null = null,
    private readonly getDefaultRiskMode: () => RiskPolicyMode = () => "balanced",
  ) {}

  private async readQueueUnlocked(projectId: string): Promise<InboxItem[]> {
    const raw = await readFileIfExists(this.wikiStore.paths.inboxQueueFile(projectId));
    if (!raw) return [];
    try {
      return InboxListSchema.parse(JSON.parse(raw));
    } catch {
      return [];
    }
  }

  private async writeQueueUnlocked(projectId: string, queue: readonly InboxItem[]): Promise<void> {
    await writeFileAtomic(
      this.wikiStore.paths.inboxQueueFile(projectId),
      JSON.stringify(queue, null, 2) + "\n",
    );
  }

  private async readHistoryUnlocked(projectId: string): Promise<InboxItem[]> {
    const raw = await readFileIfExists(this.wikiStore.paths.inboxHistoryFile(projectId));
    if (!raw) return [];
    try {
      return InboxListSchema.parse(JSON.parse(raw));
    } catch {
      return [];
    }
  }

  private async writeHistoryUnlocked(
    projectId: string,
    history: readonly InboxItem[],
  ): Promise<void> {
    const trimmed = history.slice(0, MAX_HISTORY_ENTRIES);
    await writeFileAtomic(
      this.wikiStore.paths.inboxHistoryFile(projectId),
      JSON.stringify(trimmed, null, 2) + "\n",
    );
  }

  private async applyTargetRawUnlocked(
    projectId: string,
    targetPath: string,
    rawContent: string | null,
  ): Promise<void> {
    if (targetPath === "HOME.md") {
      await this.wikiStore.writeHomeUnlocked(projectId, rawContent ?? "");
      return;
    }
    if (targetPath === "INSTRUCTIONS.md") {
      await writeFileAtomic(this.wikiStore.paths.instructionsFile(projectId), rawContent ?? "");
      return;
    }
    const parsedKey = validatePageKey(targetPath);
    if (rawContent === null) {
      await this.wikiStore.deletePageUnlocked(projectId, parsedKey.key);
      this.searchIndex.removePage(projectId, parsedKey.key);
    } else {
      const stored = await this.wikiStore.writePageRawUnlocked(projectId, parsedKey.key, rawContent);
      this.searchIndex.upsertPage(projectId, stored);
    }
  }

  async submitProposal(
    projectId: string,
    proposal: ProposalInput,
    projectMeta?: { displayName?: string; rootPath?: string },
  ): Promise<InboxItem> {
    const item = await this.wikiStore.withProjectLock(projectId, async () => {
      const config = await this.wikiStore.ensureProjectInitializedUnlocked(projectId, {
        displayName: projectMeta?.displayName,
        rootPath: projectMeta?.rootPath,
        riskMode: this.getDefaultRiskMode(),
      });
      const projectName = config.displayName ?? projectMeta?.displayName ?? projectId;
      const now = proposal.source.timestamp || new Date().toISOString();

      let targetPath = proposal.targetPath.trim();
      let beforeRaw: string | null = null;
      let afterRaw: string;
      let existingFrontmatter: WikiFrontmatter | null = null;
      const extraTargets: ExtraTarget[] = [];

      if (targetPath === "HOME.md" || proposal.action === "update_home") {
        targetPath = "HOME.md";
        beforeRaw =
          (await readFileIfExists(this.wikiStore.paths.homeFile(projectId))) ?? "";
        const rawBody = proposal.raw ?? proposal.body ?? "";
        if (looksLikeHomeDelta(rawBody)) {
          throw new Error(
            "Rejected HOME.md update: content looks like a delta instruction rather than a full current-state HOME.md document.",
          );
        }
        const normalizedProse = normalizeHomeProse(rawBody, projectName);
        const pages = await this.wikiStore.listPagesUnlocked(projectId);
        afterRaw = applyWikiMapToHome(normalizedProse, pages);
      } else if (
        targetPath === "INSTRUCTIONS.md" ||
        proposal.action === "update_instructions"
      ) {
        targetPath = "INSTRUCTIONS.md";
        beforeRaw =
          (await readFileIfExists(this.wikiStore.paths.instructionsFile(projectId))) ?? "";
        afterRaw = proposal.raw ?? proposal.body ?? "";
      } else {
        const parsedKey = validatePageKey(targetPath);
        targetPath = parsedKey.key;
        beforeRaw = await readFileIfExists(this.wikiStore.paths.pageFile(projectId, targetPath));
        const existingParsed =
          beforeRaw !== null
            ? parseWikiPage(beforeRaw, {
                section: parsedKey.section,
                slug: parsedKey.slug,
                now,
              })
            : null;
        existingFrontmatter = existingParsed?.frontmatter ?? null;

        if (proposal.raw !== undefined) {
          const nextParsed = parseWikiPage(proposal.raw, {
            section: parsedKey.section,
            slug: parsedKey.slug,
            now,
          });
          afterRaw = serializeWikiPage(
            {
              ...nextParsed.frontmatter,
              section: parsedKey.section,
              last_verified_at: now,
              sources: [...(existingFrontmatter?.sources ?? nextParsed.frontmatter.sources), proposal.source].slice(-25),
            },
            nextParsed.body,
          );
        } else if (proposal.action === "retire") {
          if (!existingParsed) {
            throw new Error(`Cannot retire missing wiki page: ${targetPath}`);
          }
          const retiredFm: WikiFrontmatter = {
            ...existingParsed.frontmatter,
            status: "archived",
            last_verified_at: now,
            sources: [...existingParsed.frontmatter.sources, proposal.source].slice(-25),
          };
          const retiredBody = proposal.body?.trim()
            ? `${existingParsed.body.trim()}\n\n> Archived (${now}): ${proposal.body.trim()}`
            : existingParsed.body;
          afterRaw = serializeWikiPage(retiredFm, retiredBody);
        } else {
          const nextFrontmatter: WikiFrontmatter = {
            title: proposal.title.trim() || existingFrontmatter?.title || parsedKey.slug,
            section: parsedKey.section,
            kind: proposal.kind ?? existingFrontmatter?.kind ?? "fact",
            status: "active",
            pinned: proposal.pinned ?? existingFrontmatter?.pinned ?? false,
            confidence: proposal.confidence ?? existingFrontmatter?.confidence ?? "medium",
            summary: proposal.summary?.trim() ?? existingFrontmatter?.summary ?? "",
            tags: proposal.tags ?? existingFrontmatter?.tags ?? [],
            refs: proposal.refs ?? existingFrontmatter?.refs ?? [],
            valid_from: existingFrontmatter?.valid_from ?? now,
            last_verified_at: now,
            superseded_by: null,
            sources: [...(existingFrontmatter?.sources ?? []), proposal.source].slice(-25),
          };
          const rawNextBody = proposal.body ?? existingParsed?.body ?? "";
          const nextBody =
            proposal.body !== undefined
              ? normalizeWikiPageBody(rawNextBody, nextFrontmatter.title)
              : rawNextBody;
          afterRaw = serializeWikiPage(nextFrontmatter, nextBody);
        }

        const keysToSupersede = new Set<string>();
        if (proposal.action === "supersede" && proposal.supersedeTarget) {
          keysToSupersede.add(validatePageKey(proposal.supersedeTarget).key);
        }
        if (proposal.action === "merge" && proposal.mergeSources) {
          for (const src of proposal.mergeSources) {
            const k = validatePageKey(src).key;
            if (k !== targetPath) keysToSupersede.add(k);
          }
        }

        for (const oldKey of keysToSupersede) {
          const oldBefore = await readFileIfExists(this.wikiStore.paths.pageFile(projectId, oldKey));
          if (oldBefore === null) continue;
          const oldParts = validatePageKey(oldKey);
          const oldParsed = parseWikiPage(oldBefore, {
            section: oldParts.section,
            slug: oldParts.slug,
            now,
          });
          const oldAfter = serializeWikiPage(
            {
              ...oldParsed.frontmatter,
              status: "superseded",
              superseded_by: targetPath,
              last_verified_at: now,
              sources: [...oldParsed.frontmatter.sources, proposal.source].slice(-25),
            },
            oldParsed.body,
          );
          extraTargets.push({
            path: oldKey,
            beforeRaw: oldBefore,
            afterRaw: oldAfter,
          });
        }
      }

      const riskResult = evaluateMutationRisk({
        riskMode: config.riskMode,
        action: proposal.action,
        targetPath,
        beforeRaw,
        afterRaw,
        existingFrontmatter,
        proposedKind: proposal.kind,
        confidence: proposal.confidence,
        contradictionDetected: proposal.contradictionDetected,
        mergeSourceCount: proposal.mergeSources?.length ?? 0,
      });

      const diff = computeLineDiff(beforeRaw ?? "", afterRaw);
      const id = `mem_${randomUUID()}`;

      if (riskResult.risk === "low") {
        await this.applyTargetRawUnlocked(projectId, targetPath, afterRaw);
        for (const extra of extraTargets) {
          await this.applyTargetRawUnlocked(projectId, extra.path, extra.afterRaw);
        }
        if (targetPath !== "HOME.md" && targetPath !== "INSTRUCTIONS.md") {
          await this.wikiStore.syncHomeWikiMapUnlocked(projectId);
        }

        const appliedItem = InboxItemSchema.parse({
          id,
          projectId,
          projectName,
          createdAt: now,
          resolvedAt: now,
          status: "applied",
          risk: "low",
          riskReasons: riskResult.reasons,
          action: proposal.action,
          targetPath,
          title: proposal.title,
          rationale: proposal.rationale,
          source: proposal.source,
          beforeRaw,
          afterRaw,
          diff,
          extraTargets,
        });

        const history = await this.readHistoryUnlocked(projectId);
        await this.writeHistoryUnlocked(projectId, [appliedItem, ...history]);
        return appliedItem;
      }

      const pendingItem = InboxItemSchema.parse({
        id,
        projectId,
        projectName,
        createdAt: now,
        status: "pending",
        risk: "high",
        riskReasons: riskResult.reasons,
        action: proposal.action,
        targetPath,
        title: proposal.title,
        rationale: proposal.rationale,
        source: proposal.source,
        beforeRaw,
        afterRaw,
        diff,
        extraTargets,
      });

      const queue = await this.readQueueUnlocked(projectId);
      await this.writeQueueUnlocked(projectId, [pendingItem, ...queue]);
      return pendingItem;
    });

    if (item.status === "applied") {
      this.events.emit({ type: "wiki_changed", projectId });
      this.events.emit({ type: "inbox_changed", projectId });
    } else {
      this.events.emit({ type: "inbox_changed", projectId });
      if (this.notifications) {
        void this.notifications
          .send({
            title: `Memory approval needed (${item.projectName})`,
            body: `${item.title}: ${item.riskReasons[0] ?? "High-risk wiki change"}`,
            key: `inbox-${projectId}`,
            open: {
              type: "screen",
              screenId: "inbox",
              params: { projectId },
            },
          })
          .catch(() => {});
      }
    }

    return item;
  }

  async saveDirectUserEdit(
    projectId: string,
    input: {
      targetPath: string;
      raw?: string;
      title?: string;
      section?: string;
      kind?: WikiFrontmatter["kind"];
      summary?: string;
      tags?: string[];
      refs?: string[];
      body?: string;
      pinned?: boolean;
      status?: WikiFrontmatter["status"];
      rationale?: string;
    },
  ): Promise<{ key: string; frontmatter?: WikiFrontmatter }> {
    const now = new Date().toISOString();
    const userSource: SourceRef = { actor: "user", timestamp: now };

    const result = await this.wikiStore.withProjectLock(projectId, async () => {
      const config = await this.wikiStore.ensureProjectInitializedUnlocked(projectId);
      const projectName = config.displayName ?? projectId;
      const targetPath = input.targetPath.trim();

      let beforeRaw: string | null = null;
      let afterRaw: string;
      let frontmatter: WikiFrontmatter | undefined;
      let key = targetPath;

      if (targetPath === "HOME.md") {
        beforeRaw = (await readFileIfExists(this.wikiStore.paths.homeFile(projectId))) ?? "";
        afterRaw = await this.wikiStore.writeHomeUnlocked(
          projectId,
          input.raw ?? input.body ?? beforeRaw,
        );
      } else if (targetPath === "INSTRUCTIONS.md") {
        beforeRaw =
          (await readFileIfExists(this.wikiStore.paths.instructionsFile(projectId))) ?? "";
        afterRaw = input.raw ?? input.body ?? beforeRaw;
        await writeFileAtomic(this.wikiStore.paths.instructionsFile(projectId), afterRaw);
      } else {
        const parsedKey = validatePageKey(targetPath);
        key = parsedKey.key;
        beforeRaw = await readFileIfExists(this.wikiStore.paths.pageFile(projectId, key));
        const existing =
          beforeRaw !== null
            ? parseWikiPage(beforeRaw, { section: parsedKey.section, slug: parsedKey.slug, now })
            : null;

        if (input.raw !== undefined) {
          const parsed = parseWikiPage(input.raw, {
            section: parsedKey.section,
            slug: parsedKey.slug,
            now,
          });
          const stored = await this.wikiStore.writePageRawUnlocked(
            projectId,
            key,
            serializeWikiPage(
              {
                ...parsed.frontmatter,
                section: parsedKey.section,
                last_verified_at: now,
                sources: [...parsed.frontmatter.sources, userSource].slice(-25),
              },
              parsed.body,
            ),
          );
          afterRaw = stored.raw;
          frontmatter = stored.frontmatter;
          this.searchIndex.upsertPage(projectId, stored);
        } else {
          const nextFm: WikiFrontmatter = {
            title: input.title?.trim() ?? existing?.frontmatter.title ?? parsedKey.slug,
            section: parsedKey.section,
            kind: input.kind ?? existing?.frontmatter.kind ?? "fact",
            status: input.status ?? existing?.frontmatter.status ?? "active",
            pinned: input.pinned ?? existing?.frontmatter.pinned ?? false,
            confidence: existing?.frontmatter.confidence ?? "high",
            summary: input.summary ?? existing?.frontmatter.summary ?? "",
            tags: input.tags ?? existing?.frontmatter.tags ?? [],
            refs: input.refs ?? existing?.frontmatter.refs ?? [],
            valid_from: existing?.frontmatter.valid_from ?? now,
            last_verified_at: now,
            superseded_by: existing?.frontmatter.superseded_by ?? null,
            sources: [...(existing?.frontmatter.sources ?? []), userSource].slice(-25),
          };
          const body = input.body ?? existing?.body ?? "";
          const stored = await this.wikiStore.writePageRawUnlocked(
            projectId,
            key,
            serializeWikiPage(nextFm, body),
          );
          afterRaw = stored.raw;
          frontmatter = stored.frontmatter;
          this.searchIndex.upsertPage(projectId, stored);
        }

        await this.wikiStore.syncHomeWikiMapUnlocked(projectId);
      }

      const historyItem = InboxItemSchema.parse({
        id: `mem_${randomUUID()}`,
        projectId,
        projectName,
        createdAt: now,
        resolvedAt: now,
        status: "applied",
        risk: "low",
        riskReasons: [],
        action: beforeRaw === null ? "create" : "update",
        targetPath: key,
        title: frontmatter?.title ?? key,
        rationale: input.rationale ?? "Direct user edit",
        source: userSource,
        beforeRaw,
        afterRaw,
        diff: computeLineDiff(beforeRaw ?? "", afterRaw),
        extraTargets: [],
      });

      const history = await this.readHistoryUnlocked(projectId);
      await this.writeHistoryUnlocked(projectId, [historyItem, ...history]);

      return { key, frontmatter };
    });

    this.events.emit({ type: "wiki_changed", projectId });
    this.events.emit({ type: "inbox_changed", projectId });
    return result;
  }

  async approveItem(projectId: string, itemId: string, editedRaw?: string): Promise<InboxItem> {
    const resolved = await this.wikiStore.withProjectLock(projectId, async () => {
      const queue = await this.readQueueUnlocked(projectId);
      const idx = queue.findIndex((item) => item.id === itemId);
      if (idx === -1) {
        throw new Error(`Pending inbox item not found: ${itemId}`);
      }
      const item = queue[idx]!;
      const now = new Date().toISOString();
      const finalAfterRaw = editedRaw !== undefined ? editedRaw : item.afterRaw;

      // Refresh current beforeRaw in case file changed while pending
      let currentBeforeRaw: string | null = item.beforeRaw;
      if (item.targetPath === "HOME.md") {
        currentBeforeRaw =
          (await readFileIfExists(this.wikiStore.paths.homeFile(projectId))) ?? "";
      } else if (item.targetPath === "INSTRUCTIONS.md") {
        currentBeforeRaw =
          (await readFileIfExists(this.wikiStore.paths.instructionsFile(projectId))) ?? "";
      } else {
        const parsedKey = validatePageKey(item.targetPath);
        currentBeforeRaw = await readFileIfExists(
          this.wikiStore.paths.pageFile(projectId, parsedKey.key),
        );
      }

      await this.applyTargetRawUnlocked(projectId, item.targetPath, finalAfterRaw);
      for (const extra of item.extraTargets) {
        await this.applyTargetRawUnlocked(projectId, extra.path, extra.afterRaw);
      }
      if (item.targetPath !== "HOME.md" && item.targetPath !== "INSTRUCTIONS.md") {
        await this.wikiStore.syncHomeWikiMapUnlocked(projectId);
      }

      const appliedItem = InboxItemSchema.parse({
        ...item,
        status: "applied",
        resolvedAt: now,
        beforeRaw: currentBeforeRaw,
        afterRaw: finalAfterRaw,
        diff: computeLineDiff(currentBeforeRaw ?? "", finalAfterRaw),
      });

      const nextQueue = [...queue.slice(0, idx), ...queue.slice(idx + 1)];
      await this.writeQueueUnlocked(projectId, nextQueue);
      const history = await this.readHistoryUnlocked(projectId);
      await this.writeHistoryUnlocked(projectId, [appliedItem, ...history]);
      return appliedItem;
    });

    this.events.emit({ type: "wiki_changed", projectId });
    this.events.emit({ type: "inbox_changed", projectId });
    return resolved;
  }

  async rejectItem(projectId: string, itemId: string): Promise<InboxItem> {
    const resolved = await this.wikiStore.withProjectLock(projectId, async () => {
      const queue = await this.readQueueUnlocked(projectId);
      const idx = queue.findIndex((item) => item.id === itemId);
      if (idx === -1) {
        throw new Error(`Pending inbox item not found: ${itemId}`);
      }
      const item = queue[idx]!;
      const rejectedItem = InboxItemSchema.parse({
        ...item,
        status: "rejected",
        resolvedAt: new Date().toISOString(),
      });
      const nextQueue = [...queue.slice(0, idx), ...queue.slice(idx + 1)];
      await this.writeQueueUnlocked(projectId, nextQueue);
      const history = await this.readHistoryUnlocked(projectId);
      await this.writeHistoryUnlocked(projectId, [rejectedItem, ...history]);
      return rejectedItem;
    });

    this.events.emit({ type: "inbox_changed", projectId });
    return resolved;
  }

  async undoItem(projectId: string, itemId: string): Promise<InboxItem> {
    const undone = await this.wikiStore.withProjectLock(projectId, async () => {
      const history = await this.readHistoryUnlocked(projectId);
      const idx = history.findIndex((item) => item.id === itemId);
      if (idx === -1) {
        throw new Error(`History item not found: ${itemId}`);
      }
      const item = history[idx]!;
      if (item.status !== "applied") {
        throw new Error(`Only applied items can be undone (status=${item.status})`);
      }

      await this.applyTargetRawUnlocked(projectId, item.targetPath, item.beforeRaw);
      for (const extra of item.extraTargets) {
        await this.applyTargetRawUnlocked(projectId, extra.path, extra.beforeRaw);
      }
      if (item.targetPath !== "HOME.md" && item.targetPath !== "INSTRUCTIONS.md") {
        await this.wikiStore.syncHomeWikiMapUnlocked(projectId);
      }

      const undoneItem = InboxItemSchema.parse({
        ...item,
        status: "undone",
        resolvedAt: new Date().toISOString(),
      });
      const nextHistory = [...history];
      nextHistory[idx] = undoneItem;
      await this.writeHistoryUnlocked(projectId, nextHistory);
      return undoneItem;
    });

    this.events.emit({ type: "wiki_changed", projectId });
    this.events.emit({ type: "inbox_changed", projectId });
    return undone;
  }

  async listInbox(projectId?: string): Promise<{ pending: InboxItem[]; history: InboxItem[] }> {
    const projectIds = projectId
      ? [projectId]
      : await this.wikiStore.listStoredProjectIds();

    const pending: InboxItem[] = [];
    const history: InboxItem[] = [];

    for (const pid of projectIds) {
      const q = await this.readQueueUnlocked(pid);
      const h = await this.readHistoryUnlocked(pid);
      pending.push(...q);
      history.push(...h);
    }

    pending.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    history.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    return { pending, history: history.slice(0, MAX_HISTORY_ENTRIES) };
  }

  async getInboxCounts(): Promise<{ totalPending: number; byProject: Record<string, number> }> {
    const projectIds = await this.wikiStore.listStoredProjectIds();
    const byProject: Record<string, number> = {};
    let totalPending = 0;

    for (const pid of projectIds) {
      const q = await this.readQueueUnlocked(pid);
      if (q.length > 0) {
        byProject[pid] = q.length;
        totalPending += q.length;
      }
    }

    return { totalPending, byProject };
  }

  async getPendingIdsUnlocked(projectId: string): Promise<Set<string>> {
    const queue = await this.readQueueUnlocked(projectId);
    return new Set(queue.map((item) => item.id));
  }

  async queueSyncConflictItemUnlocked(
    projectId: string,
    input: {
      projectName: string;
      targetPath: string;
      remoteRaw: string;
      localRaw: string;
    },
  ): Promise<InboxItem> {
    const now = new Date().toISOString();
    const action: MutationAction =
      input.targetPath === "HOME.md"
        ? "update_home"
        : input.targetPath === "INSTRUCTIONS.md"
          ? "update_instructions"
          : "update";
    const diff = computeLineDiff(input.remoteRaw, input.localRaw);
    const conflictPrefix = "Team wiki sync conflict";

    const queue = await this.readQueueUnlocked(projectId);
    const existingIdx = queue.findIndex(
      (item) =>
        item.targetPath === input.targetPath &&
        (item.rationale.startsWith(conflictPrefix) ||
          item.riskReasons.some((r) => r.startsWith(conflictPrefix))),
    );

    const existingId = existingIdx !== -1 ? queue[existingIdx]!.id : undefined;
    const item = InboxItemSchema.parse({
      id: existingId ?? `mem_${randomUUID()}`,
      projectId,
      projectName: input.projectName,
      createdAt: now,
      status: "pending",
      risk: "high",
      riskReasons: [
        `Team wiki sync conflict on ${input.targetPath}: remote version is active locally; approve to keep your local version instead`,
      ],
      action,
      targetPath: input.targetPath,
      title: `Sync conflict: ${input.targetPath}`,
      rationale: `${conflictPrefix}: both local and remote changed overlapping lines in ${input.targetPath}. Remote was kept on disk to keep Git clean — Approve to overwrite with your local version, Edit & Approve to combine, or Reject to keep remote.`,
      source: { actor: "user", timestamp: now },
      beforeRaw: input.remoteRaw,
      afterRaw: input.localRaw,
      diff,
      extraTargets: [],
    });

    const nextQueue =
      existingIdx !== -1
        ? queue.map((q, idx) => (idx === existingIdx ? item : q))
        : [item, ...queue];
    await this.writeQueueUnlocked(projectId, nextQueue);
    return item;
  }
}
