import { type PluginScreenProps, useRpc } from "@getpaseo/plugin/client";
import { Loading, Modal, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import {
  approveInboxItemRpc,
  listInboxRpc,
  listProjectsRpc,
  rejectInboxItemRpc,
  undoInboxItemRpc,
} from "../shared/rpc.js";
import type { InboxItem, ProjectOverview } from "../shared/schemas.js";
import { DiffView } from "./diff-view.js";
import { PersonasManager } from "./personas-manager.js";
import { ProjectInstructionsModal, ProjectPolicyModal } from "./project-modals.js";
import { memoryQueryKeys, useMemoryLiveSync } from "./state.js";

type TopTab = "pending" | "activity" | "personas" | "projects";

export function InboxScreen({ theme, layout, navigation, params }: PluginScreenProps) {
  const initialTab = (params.tab as TopTab | undefined) ?? "pending";
  const [activeTab, setActiveTab] = useState<TopTab>(initialTab);
  const [selectedProjectId, setSelectedProjectId] = useState<string>(params.projectId || "all");
  const [editingItem, setEditingItem] = useState<{ item: InboxItem; draft: string } | null>(null);
  const [editingInstructionsProject, setEditingInstructionsProject] = useState<{
    projectId: string;
    displayName: string;
  } | null>(null);
  const [editingPolicyProject, setEditingPolicyProject] = useState<{
    projectId: string;
    displayName: string;
  } | null>(null);
  const autoOpenedKeyRef = useRef<string | null>(null);

  const fetchInbox = useRpc(listInboxRpc);
  const fetchProjects = useRpc(listProjectsRpc);
  const approveItem = useRpc(approveInboxItemRpc);
  const rejectItem = useRpc(rejectInboxItemRpc);
  const undoItem = useRpc(undoInboxItemRpc);
  const toast = useToast();
  const queryClient = useQueryClient();

  useMemoryLiveSync();

  useEffect(() => {
    if (params.tab === "pending" || params.tab === "activity" || params.tab === "personas" || params.tab === "projects") {
      setActiveTab(params.tab);
    }
    if (params.projectId) {
      setSelectedProjectId(params.projectId);
    }
  }, [params.tab, params.projectId]);

  const inboxQuery = useQuery({
    queryKey: memoryQueryKeys.inboxList(
      selectedProjectId === "all" ? undefined : selectedProjectId,
    ),
    queryFn: () =>
      fetchInbox({
        projectId: selectedProjectId === "all" ? undefined : selectedProjectId,
      }),
  });

  const projectsQuery = useQuery({
    queryKey: memoryQueryKeys.projects(),
    queryFn: () => fetchProjects({}),
  });

  useEffect(() => {
    if (params.editInstructions !== "1" || !params.projectId) return;
    const key = `${params.projectId}:${params.editInstructions}`;
    if (autoOpenedKeyRef.current === key) return;
    const matched = projectsQuery.data?.projects.find((p) => p.projectId === params.projectId);
    if (matched || projectsQuery.isFetched) {
      autoOpenedKeyRef.current = key;
      setActiveTab("projects");
      setEditingInstructionsProject({
        projectId: params.projectId,
        displayName: matched?.displayName ?? params.projectId,
      });
    }
  }, [params.editInstructions, params.projectId, projectsQuery.data, projectsQuery.isFetched]);

  const invalidateAll = () => {
    void queryClient.invalidateQueries({ queryKey: ["project-memory"] });
  };

  const approveMutation = useMutation({
    mutationFn: approveItem,
    onSuccess: () => {
      invalidateAll();
      setEditingItem(null);
      toast.show("Change approved and written to wiki", { variant: "success" });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const rejectMutation = useMutation({
    mutationFn: rejectItem,
    onSuccess: () => {
      invalidateAll();
      toast.show("Proposal rejected", { variant: "info" });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const undoMutation = useMutation({
    mutationFn: undoItem,
    onSuccess: () => {
      invalidateAll();
      toast.show("Change reverted", { variant: "info" });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const styles = useMemo(
    () => ({
      screen: {
        flex: 1,
        backgroundColor: theme.colors.surface0,
      },
      container: {
        padding: layout.compact ? 14 : 22,
        gap: 16,
      },
      tabRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 8,
      },
      tabBtn: {
        paddingHorizontal: 12,
        paddingVertical: 7,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      },
      tabBtnActive: {
        backgroundColor: theme.colors.accent,
        borderColor: theme.colors.accent,
      },
      tabText: {
        color: theme.colors.foreground,
        fontSize: 13,
        fontWeight: "600" as const,
      },
      tabTextActive: {
        color: theme.colors.accentForeground,
      },
      chipRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 6,
      },
      chip: {
        paddingHorizontal: 10,
        paddingVertical: 4,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      },
      chipActive: {
        backgroundColor: theme.colors.surface2,
        borderColor: theme.colors.accent,
      },
      chipText: {
        color: theme.colors.foregroundMuted,
        fontSize: 12,
      },
      card: {
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 10,
        padding: 14,
        backgroundColor: theme.colors.surface1,
        gap: 10,
      },
      rowBetween: {
        flexDirection: "row" as const,
        justifyContent: "space-between" as const,
        alignItems: "center" as const,
        flexWrap: "wrap" as const,
        gap: 8,
      },
      title: {
        color: theme.colors.foreground,
        fontSize: 15,
        fontWeight: "600" as const,
      },
      muted: {
        color: theme.colors.foregroundMuted,
        fontSize: 12,
      },
      rationale: {
        color: theme.colors.foreground,
        fontSize: 13,
        lineHeight: 19,
      },
      badgeWarning: {
        backgroundColor: `${theme.colors.statusWarning}24`,
        borderWidth: 1,
        borderColor: theme.colors.statusWarning,
        borderRadius: 6,
        paddingHorizontal: 8,
        paddingVertical: 2,
      },
      badgeWarningText: {
        color: theme.colors.statusWarning,
        fontSize: 11,
        fontWeight: "600" as const,
      },
      badgeNeutral: {
        backgroundColor: theme.colors.surface2,
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 6,
        paddingHorizontal: 8,
        paddingVertical: 2,
      },
      badgeNeutralText: {
        color: theme.colors.foreground,
        fontSize: 11,
      },
      primaryBtn: {
        backgroundColor: theme.colors.accent,
        paddingHorizontal: 12,
        paddingVertical: 7,
        borderRadius: 8,
      },
      primaryBtnText: {
        color: theme.colors.accentForeground,
        fontSize: 12,
        fontWeight: "600" as const,
      },
      secondaryBtn: {
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
        paddingHorizontal: 10,
        paddingVertical: 7,
        borderRadius: 8,
      },
      secondaryBtnText: {
        color: theme.colors.foreground,
        fontSize: 12,
        fontWeight: "500" as const,
      },
      dangerText: {
        color: theme.colors.statusDanger,
        fontSize: 12,
        fontWeight: "600" as const,
      },
      editorInput: {
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 8,
        padding: 10,
        minHeight: 280,
        fontFamily: "monospace",
        fontSize: 12,
        color: theme.colors.foreground,
        backgroundColor: theme.colors.surface0,
        textAlignVertical: "top" as const,
      },
    }),
    [theme, layout.compact],
  );

  const pending = inboxQuery.data?.pending ?? [];
  const history = inboxQuery.data?.history ?? [];
  const projects: readonly ProjectOverview[] = projectsQuery.data?.projects ?? [];

  return (
    <View style={styles.screen}>
      <ScrollView contentContainerStyle={styles.container}>
        <View style={styles.tabRow}>
          {(
            [
              { id: "pending", label: `Pending Approval (${pending.length})` },
              { id: "activity", label: `Recent Activity (${history.length})` },
              { id: "personas", label: "Personas" },
              { id: "projects", label: `Projects (${projects.length})` },
            ] as const
          ).map((tab) => {
            const active = activeTab === tab.id;
            return (
              <Pressable
                key={tab.id}
                accessibilityRole="button"
                style={[styles.tabBtn, active && styles.tabBtnActive]}
                onPress={() => setActiveTab(tab.id)}
              >
                <Text style={[styles.tabText, active && styles.tabTextActive]}>
                  {tab.label}
                </Text>
              </Pressable>
            );
          })}
        </View>

        {(activeTab === "pending" || activeTab === "activity") && projects.length > 0 ? (
          <View style={styles.chipRow}>
            <Pressable
              accessibilityRole="button"
              style={[styles.chip, selectedProjectId === "all" && styles.chipActive]}
              onPress={() => setSelectedProjectId("all")}
            >
              <Text style={styles.chipText}>All projects</Text>
            </Pressable>
            {projects.map((p) => (
              <Pressable
                key={p.projectId}
                accessibilityRole="button"
                style={[
                  styles.chip,
                  selectedProjectId === p.projectId && styles.chipActive,
                ]}
                onPress={() => setSelectedProjectId(p.projectId)}
              >
                <Text style={styles.chipText}>
                  {p.displayName}
                  {p.pendingInboxCount > 0 ? ` (${p.pendingInboxCount})` : ""}
                </Text>
              </Pressable>
            ))}
          </View>
        ) : null}

        {activeTab === "pending" ? (
          inboxQuery.isLoading ? (
            <Loading />
          ) : pending.length === 0 ? (
            <View style={styles.card}>
              <Text style={styles.title}>Inbox clear</Text>
              <Text style={styles.muted}>
                No high-risk memory proposals are waiting for review. Low-risk notes are auto-applied and appear under Recent Activity with 1-click Undo.
              </Text>
            </View>
          ) : (
            pending.map((item) => (
              <View key={item.id} style={styles.card}>
                <View style={styles.rowBetween}>
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text style={styles.title}>
                      {item.title} · {item.targetPath}
                    </Text>
                    <Text style={styles.muted}>
                      {item.projectName} · {item.action} · by {item.source.actor} ·{" "}
                      {new Date(item.createdAt).toLocaleString()}
                    </Text>
                  </View>
                  {item.source.agentId && navigation?.openAgent ? (
                    <Pressable
                      accessibilityRole="button"
                      style={styles.secondaryBtn}
                      onPress={() =>
                        navigation.openAgent({
                          agentId: item.source.agentId!,
                          focusHost: navigation.supportsFocusHost ? true : undefined,
                        })
                      }
                    >
                      <Text style={styles.secondaryBtnText}>Open source chat</Text>
                    </Pressable>
                  ) : null}
                </View>

                <View style={styles.chipRow}>
                  {item.riskReasons.map((reason) => (
                    <View key={reason} style={styles.badgeWarning}>
                      <Text style={styles.badgeWarningText}>{reason}</Text>
                    </View>
                  ))}
                </View>

                {item.rationale ? <Text style={styles.rationale}>{item.rationale}</Text> : null}

                <DiffView lines={item.diff} theme={theme} />

                <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8, flexWrap: "wrap" }}>
                  <Pressable
                    accessibilityRole="button"
                    style={styles.secondaryBtn}
                    disabled={rejectMutation.isPending}
                    onPress={() =>
                      rejectMutation.mutate({ projectId: item.projectId, itemId: item.id })
                    }
                  >
                    <Text style={styles.dangerText}>Reject</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    style={styles.secondaryBtn}
                    onPress={() => setEditingItem({ item, draft: item.afterRaw })}
                  >
                    <Text style={styles.secondaryBtnText}>Edit & Approve</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    style={styles.primaryBtn}
                    disabled={approveMutation.isPending}
                    onPress={() =>
                      approveMutation.mutate({ projectId: item.projectId, itemId: item.id })
                    }
                  >
                    <Text style={styles.primaryBtnText}>Approve</Text>
                  </Pressable>
                </View>
              </View>
            ))
          )
        ) : null}

        {activeTab === "activity" ? (
          inboxQuery.isLoading ? (
            <Loading />
          ) : history.length === 0 ? (
            <View style={styles.card}>
              <Text style={styles.muted}>No recorded memory activity yet.</Text>
            </View>
          ) : (
            history.map((item) => (
              <View key={item.id} style={styles.card}>
                <View style={styles.rowBetween}>
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text style={styles.title}>
                      {item.title} · {item.targetPath}
                    </Text>
                    <Text style={styles.muted}>
                      {item.projectName} · {item.action} · {item.risk} risk · by{" "}
                      {item.source.actor} · {new Date(item.createdAt).toLocaleString()}
                    </Text>
                  </View>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                    <View style={styles.badgeNeutral}>
                      <Text style={styles.badgeNeutralText}>{item.status}</Text>
                    </View>
                    {item.status === "applied" ? (
                      <Pressable
                        accessibilityRole="button"
                        style={styles.secondaryBtn}
                        disabled={undoMutation.isPending}
                        onPress={() =>
                          undoMutation.mutate({ projectId: item.projectId, itemId: item.id })
                        }
                      >
                        <Text style={styles.secondaryBtnText}>Undo</Text>
                      </Pressable>
                    ) : null}
                  </View>
                </View>
                {item.rationale ? <Text style={styles.rationale}>{item.rationale}</Text> : null}
                <DiffView lines={item.diff} theme={theme} maxLines={50} />
              </View>
            ))
          )
        ) : null}

        {activeTab === "personas" ? <PersonasManager theme={theme} /> : null}

        {activeTab === "projects" ? (
          projectsQuery.isLoading ? (
            <Loading />
          ) : projects.length === 0 ? (
            <View style={styles.card}>
              <Text style={styles.muted}>
                No Paseo projects found yet. Create or open a project in Paseo&apos;s sidebar to start building its wiki.
              </Text>
            </View>
          ) : (
            projects.map((p) => (
              <View key={p.projectId} style={styles.card}>
                <View style={styles.rowBetween}>
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text style={styles.title}>{p.displayName}</Text>
                    <Text style={styles.muted}>{p.rootPath}</Text>
                  </View>
                  <View style={styles.badgeNeutral}>
                    <Text style={styles.badgeNeutralText}>
                      {p.pageCount} pages · {p.riskMode === "full_auto" ? "full auto" : p.riskMode}
                    </Text>
                  </View>
                </View>

                <View
                  style={{
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    borderRadius: 8,
                    padding: 10,
                    backgroundColor: theme.colors.surface0,
                    gap: 4,
                  }}
                >
                  <Text style={styles.muted}>Project Instructions (INSTRUCTIONS.md)</Text>
                  <Text style={p.hasInstructions ? styles.rationale : styles.muted}>
                    {p.hasInstructions
                      ? p.instructionsPreview + (p.instructionsPreview.length >= 240 ? "…" : "")
                      : "No project instructions set yet."}
                  </Text>
                </View>

                <View style={styles.rowBetween}>
                  <View style={styles.chipRow}>
                    <View style={styles.badgeNeutral}>
                      <Text style={styles.badgeNeutralText}>
                        Pending: {p.pendingInboxCount}
                      </Text>
                    </View>
                    <View style={styles.badgeNeutral}>
                      <Text style={styles.badgeNeutralText}>
                        Drifted: {p.driftedPageCount}
                      </Text>
                    </View>
                    <View style={styles.badgeNeutral}>
                      <Text style={styles.badgeNeutralText}>
                        Curator: {p.curatorEnabled ? "Scheduled" : "Manual"}
                      </Text>
                    </View>
                    {p.syncEnabled ? (
                      <View style={styles.badgeNeutral}>
                        <Text style={styles.badgeNeutralText}>Sync: {p.syncStatus}</Text>
                      </View>
                    ) : null}
                  </View>

                  <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
                    <Pressable
                      accessibilityRole="button"
                      style={styles.secondaryBtn}
                      onPress={() =>
                        setEditingPolicyProject({
                          projectId: p.projectId,
                          displayName: p.displayName,
                        })
                      }
                    >
                      <Text style={styles.secondaryBtnText}>Policy &amp; Sync</Text>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      style={styles.primaryBtn}
                      onPress={() =>
                        setEditingInstructionsProject({
                          projectId: p.projectId,
                          displayName: p.displayName,
                        })
                      }
                    >
                      <Text style={styles.primaryBtnText}>Edit Instructions</Text>
                    </Pressable>
                  </View>
                </View>
              </View>
            ))
          )
        ) : null}
      </ScrollView>

      <Modal
        title={`Edit & Approve · ${editingItem?.item.targetPath ?? ""}`}
        open={editingItem !== null}
        onOpenChange={(open) => {
          if (!open) setEditingItem(null);
        }}
      >
        <Modal.Content>
          {editingItem ? (
            <View style={{ gap: 12 }}>
              <Text style={styles.muted}>{editingItem.item.rationale}</Text>
              <TextInput
                style={styles.editorInput}
                multiline
                value={editingItem.draft}
                onChangeText={(text) =>
                  setEditingItem((prev) => (prev ? { ...prev, draft: text } : null))
                }
              />
              <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
                <Pressable
                  accessibilityRole="button"
                  style={styles.secondaryBtn}
                  onPress={() => setEditingItem(null)}
                >
                  <Text style={styles.secondaryBtnText}>Cancel</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  style={styles.primaryBtn}
                  disabled={approveMutation.isPending}
                  onPress={() =>
                    approveMutation.mutate({
                      projectId: editingItem.item.projectId,
                      itemId: editingItem.item.id,
                      editedRaw: editingItem.draft,
                    })
                  }
                >
                  <Text style={styles.primaryBtnText}>
                    {approveMutation.isPending ? "Applying..." : "Save & Approve"}
                  </Text>
                </Pressable>
              </View>
            </View>
          ) : null}
        </Modal.Content>
      </Modal>

      <ProjectInstructionsModal
        project={editingInstructionsProject}
        theme={theme}
        onClose={() => setEditingInstructionsProject(null)}
      />

      <ProjectPolicyModal
        project={editingPolicyProject}
        theme={theme}
        onClose={() => setEditingPolicyProject(null)}
      />
    </View>
  );
}
