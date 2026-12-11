import {
  type PluginWorkspacePanelProps,
  useRpc,
  useTabState,
  useWorkspace,
} from "@getpaseo/plugin/client";
import { Loading, Modal, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import { z } from "zod";
import {
  approveInboxItemRpc,
  getProjectRpc,
  listCuratorHistoryRpc,
  listInboxRpc,
  listModelsRpc,
  listPersonasRpc,
  rejectInboxItemRpc,
  runCuratorNowRpc,
  saveInstructionsRpc,
  undoInboxItemRpc,
  updateProjectConfigRpc,
} from "../shared/rpc.js";
import {
  type CuratorCadence,
  type InboxItem,
  RISK_POLICY_OPTIONS,
  type RiskPolicyMode,
} from "../shared/schemas.js";
import { DiffView } from "./diff-view.js";
import { memoryQueryKeys, useMemoryLiveSync } from "./state.js";
import { TeamSyncCard } from "./team-sync-card.js";
import { WikiBrowser } from "./wiki-browser.js";

const TabStateSchema = z.object({
  subTab: z.enum(["wiki", "instructions", "inbox", "curator"]).default("wiki"),
  selectedKey: z.string().default("HOME.md"),
});

export function ProjectWikiPanel({
  theme,
  layout,
  workspaceId,
  navigation,
  tab,
}: PluginWorkspacePanelProps) {
  const workspace = useWorkspace(workspaceId, (w) => ({
    projectId: w.projectId,
    projectDisplayName: w.projectDisplayName,
    projectRootPath: w.projectRootPath,
  }));

  const [tabState, setTabState] = useTabState(tab, TabStateSchema, {
    subTab: "wiki",
    selectedKey: "HOME.md",
  });

  const projectId = workspace?.projectId ?? "";
  const projectName = workspace?.projectDisplayName ?? "Project";

  useMemoryLiveSync(projectId || undefined);

  const getProject = useRpc(getProjectRpc);
  const saveInstructions = useRpc(saveInstructionsRpc);
  const updateConfig = useRpc(updateProjectConfigRpc);
  const listInbox = useRpc(listInboxRpc);
  const approveItem = useRpc(approveInboxItemRpc);
  const rejectItem = useRpc(rejectInboxItemRpc);
  const undoItem = useRpc(undoInboxItemRpc);
  const listPersonas = useRpc(listPersonasRpc);
  const listModels = useRpc(listModelsRpc);
  const runCuratorNow = useRpc(runCuratorNowRpc);
  const listCuratorHistory = useRpc(listCuratorHistoryRpc);

  const toast = useToast();
  const queryClient = useQueryClient();

  const [instructionsDraft, setInstructionsDraft] = useState("");
  const [instructionsDirty, setInstructionsDirty] = useState(false);
  const [editingInbox, setEditingInbox] = useState<{ item: InboxItem; draft: string } | null>(null);

  const projectQuery = useQuery({
    queryKey: memoryQueryKeys.project(projectId),
    queryFn: () => getProject({ projectId }),
    enabled: projectId.length > 0,
  });

  const inboxQuery = useQuery({
    queryKey: memoryQueryKeys.inboxList(projectId),
    queryFn: () => listInbox({ projectId }),
    enabled: projectId.length > 0,
  });

  const personasQuery = useQuery({
    queryKey: memoryQueryKeys.personas(),
    queryFn: () => listPersonas({}),
  });

  const modelsQuery = useQuery({
    queryKey: memoryQueryKeys.models(),
    queryFn: () => listModels({}),
  });

  const curatorHistoryQuery = useQuery({
    queryKey: memoryQueryKeys.curatorHistory(projectId),
    queryFn: () => listCuratorHistory({ projectId }),
    enabled: projectId.length > 0,
  });

  useEffect(() => {
    if (projectQuery.data && !instructionsDirty) {
      setInstructionsDraft(projectQuery.data.instructions);
    }
  }, [projectQuery.data, instructionsDirty]);

  const invalidateProject = () => {
    void queryClient.invalidateQueries({ queryKey: ["project-memory"] });
  };

  const instructionsMutation = useMutation({
    mutationFn: saveInstructions,
    onSuccess: () => {
      setInstructionsDirty(false);
      invalidateProject();
      toast.show("Project Instructions saved", { variant: "success" });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const configMutation = useMutation({
    mutationFn: updateConfig,
    onSuccess: () => {
      invalidateProject();
      toast.show("Project settings updated", { variant: "success" });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const curatorMutation = useMutation({
    mutationFn: runCuratorNow,
    onSuccess: (res) => {
      invalidateProject();
      toast.show(
        `Curator finished: ${res.report.autoAppliedCount} applied, ${res.report.pendingApprovalCount} queued`,
        { variant: res.report.status === "ok" ? "success" : "error" },
      );
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const approveMutation = useMutation({
    mutationFn: approveItem,
    onSuccess: () => {
      setEditingInbox(null);
      invalidateProject();
      toast.show("Approved", { variant: "success" });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const rejectMutation = useMutation({
    mutationFn: rejectItem,
    onSuccess: () => {
      invalidateProject();
      toast.show("Rejected", { variant: "info" });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const undoMutation = useMutation({
    mutationFn: undoItem,
    onSuccess: () => {
      invalidateProject();
      toast.show("Reverted", { variant: "info" });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const styles = useMemo(
    () => ({
      root: {
        flex: 1,
        backgroundColor: theme.colors.surface0,
        padding: layout.compact ? 10 : 14,
        gap: 10,
        minHeight: 0,
      },
      tabRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 6,
      },
      tabBtn: {
        paddingHorizontal: 10,
        paddingVertical: 6,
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
        fontSize: 12,
        fontWeight: "600" as const,
      },
      tabTextActive: {
        color: theme.colors.accentForeground,
      },
      card: {
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 10,
        padding: 12,
        backgroundColor: theme.colors.surface1,
        gap: 8,
      },
      title: {
        color: theme.colors.foreground,
        fontSize: 14,
        fontWeight: "600" as const,
      },
      muted: {
        color: theme.colors.foregroundMuted,
        fontSize: 12,
      },
      chipRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 6,
      },
      chip: {
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
        borderRadius: 6,
        paddingHorizontal: 8,
        paddingVertical: 4,
      },
      chipActive: {
        borderColor: theme.colors.accent,
        backgroundColor: `${theme.colors.accent}22`,
      },
      chipText: {
        color: theme.colors.foreground,
        fontSize: 12,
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
      },
      input: {
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 8,
        padding: 10,
        color: theme.colors.foreground,
        backgroundColor: theme.colors.surface0,
        fontSize: 13,
      },
    }),
    [theme, layout.compact],
  );

  if (!workspace || !projectId) {
    return (
      <View style={styles.root}>
        <Text style={styles.muted}>Workspace unavailable.</Text>
      </View>
    );
  }

  const pending = inboxQuery.data?.pending ?? [];
  const history = inboxQuery.data?.history ?? [];
  const config = projectQuery.data?.config;

  return (
    <View style={styles.root}>
      <View style={styles.tabRow}>
        {(
          [
            { id: "wiki", label: "Wiki" },
            { id: "instructions", label: "Instructions" },
            { id: "inbox", label: `Inbox (${pending.length})` },
            { id: "curator", label: "Policy & Sync" },
          ] as const
        ).map((item) => {
          const active = tabState.subTab === item.id;
          return (
            <Pressable
              key={item.id}
              accessibilityRole="button"
              style={[styles.tabBtn, active && styles.tabBtnActive]}
              onPress={() => setTabState({ ...tabState, subTab: item.id })}
            >
              <Text style={[styles.tabText, active && styles.tabTextActive]}>
                {item.label}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {tabState.subTab === "wiki" ? (
        <WikiBrowser
          projectId={projectId}
          projectName={projectName}
          theme={theme}
          layout={layout}
          navigation={navigation}
          selectedKey={tabState.selectedKey}
          onSelectKey={(key) => setTabState({ ...tabState, selectedKey: key })}
          onOpenInstructions={() => setTabState({ ...tabState, subTab: "instructions" })}
        />
      ) : null}

      {tabState.subTab === "instructions" ? (
        <ScrollView contentContainerStyle={{ gap: 10 }}>
          <View style={styles.card}>
            <Text style={styles.title}>Project Instructions (INSTRUCTIONS.md)</Text>
            <Text style={styles.muted}>
              Injected into every chat in {projectName}. Use this for project rules, goals, conventions, and constraints — separate from per-chat Personas.
            </Text>
            <TextInput
              style={[styles.input, { minHeight: 260, textAlignVertical: "top" }]}
              multiline
              value={instructionsDraft}
              onChangeText={(text) => {
                setInstructionsDirty(true);
                setInstructionsDraft(text);
              }}
              placeholder="Write standing instructions for all chats in this project..."
              placeholderTextColor={theme.colors.foregroundMuted}
            />
            <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
              <Pressable
                accessibilityRole="button"
                style={styles.primaryBtn}
                disabled={instructionsMutation.isPending}
                onPress={() =>
                  instructionsMutation.mutate({ projectId, instructions: instructionsDraft })
                }
              >
                <Text style={styles.primaryBtnText}>
                  {instructionsMutation.isPending ? "Saving..." : "Save Instructions"}
                </Text>
              </Pressable>
            </View>
          </View>
        </ScrollView>
      ) : null}

      {tabState.subTab === "inbox" ? (
        <ScrollView contentContainerStyle={{ gap: 12 }}>
          <Text style={styles.title}>Pending Approval ({pending.length})</Text>
          {pending.length === 0 ? (
            <View style={styles.card}>
              <Text style={styles.muted}>No high-risk memory proposals pending for {projectName}.</Text>
            </View>
          ) : (
            pending.map((item) => (
              <View key={item.id} style={styles.card}>
                <Text style={styles.title}>
                  {item.title} · {item.targetPath}
                </Text>
                <Text style={styles.muted}>
                  {item.riskReasons.join(" · ")}
                </Text>
                {item.rationale ? <Text style={styles.muted}>{item.rationale}</Text> : null}
                <DiffView lines={item.diff} theme={theme} />
                <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8, flexWrap: "wrap" }}>
                  <Pressable
                    accessibilityRole="button"
                    style={styles.secondaryBtn}
                    onPress={() => rejectMutation.mutate({ projectId, itemId: item.id })}
                  >
                    <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>Reject</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    style={styles.secondaryBtn}
                    onPress={() => setEditingInbox({ item, draft: item.afterRaw })}
                  >
                    <Text style={styles.secondaryBtnText}>Edit & Approve</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    style={styles.primaryBtn}
                    onPress={() => approveMutation.mutate({ projectId, itemId: item.id })}
                  >
                    <Text style={styles.primaryBtnText}>Approve</Text>
                  </Pressable>
                </View>
              </View>
            ))
          )}

          <Text style={styles.title}>Recent Activity ({history.length})</Text>
          {history.slice(0, 20).map((item) => (
            <View key={item.id} style={styles.card}>
              <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                <Text style={styles.title}>
                  {item.title} ({item.status})
                </Text>
                {item.status === "applied" ? (
                  <Pressable
                    accessibilityRole="button"
                    style={styles.secondaryBtn}
                    onPress={() => undoMutation.mutate({ projectId, itemId: item.id })}
                  >
                    <Text style={styles.secondaryBtnText}>Undo</Text>
                  </Pressable>
                ) : null}
              </View>
              <Text style={styles.muted}>
                {item.targetPath} · {item.action} · {new Date(item.createdAt).toLocaleString()}
              </Text>
            </View>
          ))}
        </ScrollView>
      ) : null}

      {tabState.subTab === "curator" ? (
        !config ? (
          <Loading />
        ) : (
          <ScrollView contentContainerStyle={{ gap: 12 }}>
            <View style={styles.card}>
              <Text style={styles.title}>Project Policy & Default Persona</Text>
              <Text style={styles.muted}>Risk mode</Text>
              <View style={styles.chipRow}>
                {RISK_POLICY_OPTIONS.map((opt) => (
                  <Pressable
                    key={opt.value}
                    accessibilityRole="button"
                    style={[styles.chip, config.riskMode === opt.value && styles.chipActive]}
                    onPress={() =>
                      configMutation.mutate({ projectId, patch: { riskMode: opt.value } })
                    }
                  >
                    <Text style={styles.chipText}>{opt.label}</Text>
                  </Pressable>
                ))}
              </View>
              <Text style={styles.muted}>
                {RISK_POLICY_OPTIONS.find((opt) => opt.value === config.riskMode)?.hint ?? ""}
              </Text>

              <Text style={styles.muted}>Default persona for new chats</Text>
              <View style={styles.chipRow}>
                <Pressable
                  accessibilityRole="button"
                  style={[styles.chip, config.defaultPersonaId === null && styles.chipActive]}
                  onPress={() =>
                    configMutation.mutate({ projectId, patch: { defaultPersonaId: null } })
                  }
                >
                  <Text style={styles.chipText}>None</Text>
                </Pressable>
                {(personasQuery.data?.personas ?? []).map((p) => (
                  <Pressable
                    key={p.id}
                    accessibilityRole="button"
                    style={[styles.chip, config.defaultPersonaId === p.id && styles.chipActive]}
                    onPress={() =>
                      configMutation.mutate({ projectId, patch: { defaultPersonaId: p.id } })
                    }
                  >
                    <Text style={styles.chipText}>{p.name}</Text>
                  </Pressable>
                ))}
              </View>

              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
                <Text style={styles.chipText}>Auto-extract memory after turns/chats</Text>
                <Pressable
                  accessibilityRole="button"
                  style={[styles.chip, config.autoExtract && styles.chipActive]}
                  onPress={() =>
                    configMutation.mutate({
                      projectId,
                      patch: { autoExtract: !config.autoExtract },
                    })
                  }
                >
                  <Text style={styles.chipText}>{config.autoExtract ? "On" : "Off"}</Text>
                </Pressable>
              </View>

              <Text style={styles.muted}>Curator / Extraction model override</Text>
              <View style={styles.chipRow}>
                <Pressable
                  accessibilityRole="button"
                  style={[styles.chip, config.curatorModel === null && styles.chipActive]}
                  onPress={() =>
                    configMutation.mutate({
                      projectId,
                      patch: { curatorModel: null, extractionModel: null },
                    })
                  }
                >
                  <Text style={styles.chipText}>Global default</Text>
                </Pressable>
                {(modelsQuery.data?.models ?? []).map((m) => (
                  <Pressable
                    key={m.value}
                    accessibilityRole="button"
                    style={[styles.chip, config.curatorModel === m.value && styles.chipActive]}
                    onPress={() =>
                      configMutation.mutate({
                        projectId,
                        patch: { curatorModel: m.value, extractionModel: m.value },
                      })
                    }
                  >
                    <Text style={styles.chipText}>{m.label}</Text>
                  </Pressable>
                ))}
              </View>
            </View>

            <TeamSyncCard projectId={projectId} theme={theme} />

            <View style={styles.card}>
              <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.title}>Periodic Memory Curator</Text>
                  <Text style={styles.muted}>
                    Audits structure, broken links, duplicates, git file drift, stale pages, and rebuilds HOME.md as current-state prose.
                  </Text>
                </View>
                <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
                  <Pressable
                    accessibilityRole="button"
                    style={styles.secondaryBtn}
                    disabled={curatorMutation.isPending}
                    onPress={() => curatorMutation.mutate({ projectId, mode: "restructure" })}
                  >
                    <Text style={styles.secondaryBtnText}>
                      {curatorMutation.isPending ? "Running..." : "Restructure & Audit Wiki"}
                    </Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    style={styles.primaryBtn}
                    disabled={curatorMutation.isPending}
                    onPress={() => curatorMutation.mutate({ projectId, mode: "audit" })}
                  >
                    <Text style={styles.primaryBtnText}>
                      {curatorMutation.isPending ? "Running..." : "Run Curator Now"}
                    </Text>
                  </Pressable>
                </View>
              </View>

              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
                <Text style={styles.chipText}>Scheduled curation</Text>
                <Pressable
                  accessibilityRole="button"
                  style={[styles.chip, config.curator.enabled && styles.chipActive]}
                  onPress={() =>
                    configMutation.mutate({
                      projectId,
                      patch: { curator: { enabled: !config.curator.enabled } },
                    })
                  }
                >
                  <Text style={styles.chipText}>
                    {config.curator.enabled ? "Enabled" : "Disabled"}
                  </Text>
                </Pressable>
              </View>

              <Text style={styles.muted}>Schedule cadence</Text>
              <View style={styles.chipRow}>
                {(["every_6h", "every_12h", "daily", "weekly"] as readonly CuratorCadence[]).map(
                  (cadence) => (
                    <Pressable
                      key={cadence}
                      accessibilityRole="button"
                      style={[
                        styles.chip,
                        config.curator.cadence === cadence && styles.chipActive,
                      ]}
                      onPress={() =>
                        configMutation.mutate({
                          projectId,
                          patch: { curator: { cadence } },
                        })
                      }
                    >
                      <Text style={styles.chipText}>{cadence}</Text>
                    </Pressable>
                  ),
                )}
              </View>
            </View>

            <Text style={styles.title}>Recent Curator Runs</Text>
            {(curatorHistoryQuery.data?.reports ?? []).map((rep) => (
              <View key={rep.id} style={styles.card}>
                <Text style={styles.title}>
                  {rep.trigger} ({rep.mode}) · {rep.status} · {new Date(rep.finishedAt).toLocaleString()}
                </Text>
                <Text style={styles.muted}>{rep.summary}</Text>
                <Text style={styles.muted}>
                  Drifted: {rep.driftedPages.length} · Stale: {rep.stalePages.length} · Broken links:{" "}
                  {rep.brokenLinkCount} · Duplicates: {rep.duplicateClusterCount} · Weak structure:{" "}
                  {rep.weakStructureCount} · HOME rebuilt: {rep.homeRebuilt ? "yes" : "no"} · Applied:{" "}
                  {rep.autoAppliedCount} · Queued: {rep.pendingApprovalCount}
                </Text>
                {rep.error ? (
                  <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>
                    {rep.error}
                  </Text>
                ) : null}
              </View>
            ))}
          </ScrollView>
        )
      ) : null}

      <Modal
        title={`Edit & Approve · ${editingInbox?.item.targetPath ?? ""}`}
        open={editingInbox !== null}
        onOpenChange={(open) => {
          if (!open) setEditingInbox(null);
        }}
      >
        <Modal.Content>
          {editingInbox ? (
            <View style={{ gap: 10 }}>
              <TextInput
                style={[styles.input, { minHeight: 240, fontFamily: "monospace", fontSize: 12, textAlignVertical: "top" }]}
                multiline
                value={editingInbox.draft}
                onChangeText={(text) =>
                  setEditingInbox((prev) => (prev ? { ...prev, draft: text } : null))
                }
              />
              <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
                <Pressable
                  accessibilityRole="button"
                  style={styles.secondaryBtn}
                  onPress={() => setEditingInbox(null)}
                >
                  <Text style={styles.secondaryBtnText}>Cancel</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  style={styles.primaryBtn}
                  onPress={() =>
                    approveMutation.mutate({
                      projectId,
                      itemId: editingInbox.item.id,
                      editedRaw: editingInbox.draft,
                    })
                  }
                >
                  <Text style={styles.primaryBtnText}>Save & Approve</Text>
                </Pressable>
              </View>
            </View>
          ) : null}
        </Modal.Content>
      </Modal>
    </View>
  );
}
