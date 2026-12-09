import { useSubscription } from "@getpaseo/plugin/client";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { memoryEventsSubscription } from "../shared/rpc.js";
import type { MemoryEvent } from "../shared/schemas.js";

export const memoryQueryKeys = {
  all: ["project-memory"] as const,
  projects: () => ["project-memory", "projects"] as const,
  project: (projectId: string) => ["project-memory", "project", projectId] as const,
  wikiList: (projectId: string, includeArchived = false) =>
    ["project-memory", "wiki-list", projectId, includeArchived] as const,
  wikiPage: (projectId: string, key: string) =>
    ["project-memory", "wiki-page", projectId, key] as const,
  wikiSearch: (projectId: string, query: string) =>
    ["project-memory", "wiki-search", projectId, query] as const,
  inboxCounts: () => ["project-memory", "inbox-counts"] as const,
  inboxList: (projectId?: string) =>
    ["project-memory", "inbox-list", projectId ?? "all"] as const,
  personas: () => ["project-memory", "personas"] as const,
  curatorHistory: (projectId: string) =>
    ["project-memory", "curator-history", projectId] as const,
  teamSync: (projectId: string) =>
    ["project-memory", "team-sync", projectId] as const,
  models: () => ["project-memory", "models"] as const,
};

export function useMemoryLiveSync(projectId?: string) {
  const queryClient = useQueryClient();

  const onEvent = useCallback(
    (event: MemoryEvent) => {
      if (projectId && event.projectId && event.projectId !== projectId) {
        if (event.type === "inbox_changed") {
          void queryClient.invalidateQueries({ queryKey: memoryQueryKeys.inboxCounts() });
          void queryClient.invalidateQueries({ queryKey: memoryQueryKeys.projects() });
        }
        return;
      }

      if (event.type === "inbox_changed") {
        void queryClient.invalidateQueries({ queryKey: memoryQueryKeys.inboxCounts() });
        void queryClient.invalidateQueries({ queryKey: ["project-memory", "inbox-list"] });
        void queryClient.invalidateQueries({ queryKey: memoryQueryKeys.projects() });
      } else if (event.type === "wiki_changed") {
        void queryClient.invalidateQueries({ queryKey: ["project-memory", "wiki-list"] });
        void queryClient.invalidateQueries({ queryKey: ["project-memory", "wiki-page"] });
        void queryClient.invalidateQueries({ queryKey: ["project-memory", "wiki-search"] });
        void queryClient.invalidateQueries({ queryKey: ["project-memory", "project"] });
        void queryClient.invalidateQueries({ queryKey: memoryQueryKeys.projects() });
      } else if (event.type === "personas_changed") {
        void queryClient.invalidateQueries({ queryKey: memoryQueryKeys.personas() });
      } else if (event.type === "curator_changed") {
        void queryClient.invalidateQueries({ queryKey: ["project-memory", "curator-history"] });
        void queryClient.invalidateQueries({ queryKey: ["project-memory", "project"] });
        void queryClient.invalidateQueries({ queryKey: memoryQueryKeys.projects() });
      } else if (event.type === "sync_changed") {
        void queryClient.invalidateQueries({ queryKey: ["project-memory", "team-sync"] });
        void queryClient.invalidateQueries({ queryKey: ["project-memory", "project"] });
        void queryClient.invalidateQueries({ queryKey: memoryQueryKeys.projects() });
      }
    },
    [queryClient, projectId],
  );

  return useSubscription(memoryEventsSubscription, {}, onEvent);
}
