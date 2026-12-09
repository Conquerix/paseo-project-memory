import type { PluginButtonRegistration, PluginClientContext } from "@getpaseo/plugin/client";
import { inboxCountsRpc, memoryEventsSubscription } from "../shared/rpc.js";

export function attachWorkspaceHeaderButtons(client: PluginClientContext): () => void {
  const registrations = new Map<
    string,
    { projectId: string; button: PluginButtonRegistration }
  >();
  let countsByProject: Record<string, number> = {};
  let disposed = false;
  let workspaceSubCleanup: (() => void) | null = null;
  let workspaceOwnedSub: { release(): Promise<void> } | null = null;
  let eventSub: { release(): Promise<void> } | null = null;

  function formatLabel(projectId: string): string {
    const count = countsByProject[projectId] ?? 0;
    return count > 0 ? `Wiki · ${count}` : "Wiki";
  }

  function updateAllLabels() {
    for (const entry of registrations.values()) {
      try {
        entry.button.update({ label: formatLabel(entry.projectId) });
      } catch {
        // Ignore stale registration during teardown
      }
    }
  }

  async function refreshCounts() {
    if (disposed) return;
    try {
      const res = await client.rpc(inboxCountsRpc, {});
      if (disposed) return;
      countsByProject = res.byProject;
      updateAllLabels();
    } catch {
      // Ignore transient host errors
    }
  }

  function syncWorkspace(ws: { id: string; projectId: string; background?: boolean }) {
    if (disposed || ws.background) return;
    const existing = registrations.get(ws.id);
    if (existing) {
      if (existing.projectId !== ws.projectId) {
        existing.projectId = ws.projectId;
        existing.button.update({ label: formatLabel(ws.projectId) });
      }
      return;
    }

    const button = client.addHeaderButton({
      id: "project-wiki",
      workspaceId: ws.id,
      button: {
        title: "Open Project Wiki",
        icon: "BookOpen",
        label: formatLabel(ws.projectId),
        behavior: {
          kind: "action",
          onPress() {
            client.workspaceLayout(ws.id).open({ panelId: "project-wiki" });
          },
        },
      },
    });
    registrations.set(ws.id, { projectId: ws.projectId, button });
  }

  function removeWorkspace(workspaceId: string) {
    const existing = registrations.get(workspaceId);
    if (existing) {
      registrations.delete(workspaceId);
      existing.button.remove();
    }
  }

  void (async () => {
    try {
      const list = await client.paseo.workspaces.list({ subscribe: {} });
      if (disposed) {
        await list.subscription.release().catch(() => {});
        return;
      }
      workspaceOwnedSub = list.subscription;

      for (const ws of list.entries) {
        syncWorkspace(ws);
      }

      workspaceSubCleanup = list.subscription.subscribe({
        snapshot(snap) {
          if (disposed) return;
          const seen = new Set<string>();
          for (const ws of snap.entries) {
            seen.add(ws.id);
            syncWorkspace(ws);
          }
          for (const id of [...registrations.keys()]) {
            if (!seen.has(id)) removeWorkspace(id);
          }
        },
        update(msg) {
          if (disposed || msg.type !== "workspace_update") return;
          if (msg.payload.kind === "upsert") {
            syncWorkspace(msg.payload.workspace);
          } else if (msg.payload.kind === "remove") {
            removeWorkspace(msg.payload.id);
          }
        },
      });
    } catch {
      // Fallback: ignore if host doesn't support workspace observation yet
    }
  })();

  void refreshCounts();

  try {
    const sub = client.subscribe(memoryEventsSubscription, {}, (evt) => {
      if (evt.type === "inbox_changed") {
        void refreshCounts();
      }
    });
    eventSub = sub;
  } catch {
    // Ignore if subscriptions unsupported
  }

  return () => {
    disposed = true;
    workspaceSubCleanup?.();
    void workspaceOwnedSub?.release().catch(() => {});
    void eventSub?.release().catch(() => {});
    for (const entry of registrations.values()) {
      entry.button.remove();
    }
    registrations.clear();
  };
}
