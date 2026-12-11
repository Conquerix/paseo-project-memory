import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Loading, Modal, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import {
  getProjectRpc,
  listModelsRpc,
  listPersonasRpc,
  runCuratorNowRpc,
  saveInstructionsRpc,
  updateProjectConfigRpc,
} from "../shared/rpc.js";
import {
  type CuratorCadence,
  RISK_POLICY_OPTIONS,
} from "../shared/schemas.js";
import { memoryQueryKeys } from "./state.js";
import { TeamSyncCard } from "./team-sync-card.js";

export interface ProjectInstructionsModalProps {
  project: { projectId: string; displayName: string } | null;
  theme: PluginTheme;
  onClose: () => void;
}

export function ProjectInstructionsModal({
  project,
  theme,
  onClose,
}: ProjectInstructionsModalProps) {
  const getProject = useRpc(getProjectRpc);
  const saveInstructions = useRpc(saveInstructionsRpc);
  const toast = useToast();
  const queryClient = useQueryClient();

  const [draft, setDraft] = useState("");
  const [seededForProjectId, setSeededForProjectId] = useState<string | null>(null);

  const projectId = project?.projectId ?? "";
  const projectQuery = useQuery({
    queryKey: memoryQueryKeys.project(projectId),
    queryFn: () => getProject({ projectId }),
    enabled: projectId.length > 0,
  });

  useEffect(() => {
    if (!project) {
      setSeededForProjectId(null);
      setDraft("");
      return;
    }
    if (projectQuery.data && seededForProjectId !== project.projectId) {
      setSeededForProjectId(project.projectId);
      setDraft(projectQuery.data.instructions);
    }
  }, [project, projectQuery.data, seededForProjectId]);

  const saveMutation = useMutation({
    mutationFn: saveInstructions,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["project-memory"] });
      toast.show("Project Instructions saved", { variant: "success" });
      onClose();
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const styles = useMemo(
    () => ({
      muted: { color: theme.colors.foregroundMuted, fontSize: 12 },
      input: {
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 8,
        padding: 10,
        minHeight: 240,
        color: theme.colors.foreground,
        backgroundColor: theme.colors.surface0,
        fontSize: 13,
        textAlignVertical: "top" as const,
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
    }),
    [theme],
  );

  return (
    <Modal
      title={`Project Instructions · ${project?.displayName ?? ""}`}
      open={project !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Modal.Content>
        {project ? (
          projectQuery.isLoading ? (
            <Loading />
          ) : (
            <View style={{ gap: 12 }}>
              <Text style={styles.muted}>
                Stored in INSTRUCTIONS.md and injected into every chat in {project.displayName}, separate from per-chat Personas.
              </Text>
              <TextInput
                style={styles.input}
                multiline
                value={draft}
                onChangeText={setDraft}
                placeholder="Write rules, goals, domain conventions, and project-wide constraints..."
                placeholderTextColor={theme.colors.foregroundMuted}
              />
              <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
                <Pressable
                  accessibilityRole="button"
                  style={styles.secondaryBtn}
                  onPress={onClose}
                >
                  <Text style={styles.secondaryBtnText}>Cancel</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  style={styles.primaryBtn}
                  disabled={saveMutation.isPending}
                  onPress={() =>
                    saveMutation.mutate({
                      projectId: project.projectId,
                      instructions: draft,
                    })
                  }
                >
                  <Text style={styles.primaryBtnText}>
                    {saveMutation.isPending ? "Saving..." : "Save Instructions"}
                  </Text>
                </Pressable>
              </View>
            </View>
          )
        ) : null}
      </Modal.Content>
    </Modal>
  );
}

export interface ProjectPolicyModalProps {
  project: { projectId: string; displayName: string } | null;
  theme: PluginTheme;
  onClose: () => void;
}

export function ProjectPolicyModal({
  project,
  theme,
  onClose,
}: ProjectPolicyModalProps) {
  const getProject = useRpc(getProjectRpc);
  const updateConfig = useRpc(updateProjectConfigRpc);
  const listPersonas = useRpc(listPersonasRpc);
  const listModels = useRpc(listModelsRpc);
  const runCuratorNow = useRpc(runCuratorNowRpc);
  const toast = useToast();
  const queryClient = useQueryClient();

  const projectId = project?.projectId ?? "";

  const projectQuery = useQuery({
    queryKey: memoryQueryKeys.project(projectId),
    queryFn: () => getProject({ projectId }),
    enabled: projectId.length > 0,
  });

  const personasQuery = useQuery({
    queryKey: memoryQueryKeys.personas(),
    queryFn: () => listPersonas({}),
    enabled: projectId.length > 0,
  });

  const modelsQuery = useQuery({
    queryKey: memoryQueryKeys.models(),
    queryFn: () => listModels({}),
    enabled: projectId.length > 0,
  });

  const updateMutation = useMutation({
    mutationFn: updateConfig,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["project-memory"] });
      toast.show("Project policy updated", { variant: "success" });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const curatorMutation = useMutation({
    mutationFn: runCuratorNow,
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: ["project-memory"] });
      toast.show(
        `Curator finished: ${res.report.autoAppliedCount} applied, ${res.report.pendingApprovalCount} queued`,
        { variant: res.report.status === "ok" ? "success" : "error" },
      );
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const styles = useMemo(
    () => ({
      sectionTitle: {
        color: theme.colors.foreground,
        fontSize: 13,
        fontWeight: "600" as const,
      },
      muted: { color: theme.colors.foregroundMuted, fontSize: 12 },
      chipRow: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 6 },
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
      chipText: { color: theme.colors.foreground, fontSize: 12 },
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
      secondaryBtnText: { color: theme.colors.foreground, fontSize: 12 },
    }),
    [theme],
  );

  const config = projectQuery.data?.config;

  return (
    <Modal
      title={`Policy & Sync · ${project?.displayName ?? ""}`}
      open={project !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Modal.Content>
        {project ? (
          !config ? (
            <Loading />
          ) : (
            <ScrollView style={{ maxHeight: 540 }} contentContainerStyle={{ gap: 14 }}>
              <View style={{ gap: 6 }}>
                <Text style={styles.sectionTitle}>Risk policy</Text>
                <View style={styles.chipRow}>
                  {RISK_POLICY_OPTIONS.map((opt) => (
                    <Pressable
                      key={opt.value}
                      accessibilityRole="button"
                      style={[styles.chip, config.riskMode === opt.value && styles.chipActive]}
                      onPress={() =>
                        updateMutation.mutate({ projectId, patch: { riskMode: opt.value } })
                      }
                    >
                      <Text style={styles.chipText}>{opt.label}</Text>
                    </Pressable>
                  ))}
                </View>
                <Text style={styles.muted}>
                  {RISK_POLICY_OPTIONS.find((opt) => opt.value === config.riskMode)?.hint ?? ""}
                </Text>
              </View>

              <View style={{ gap: 6 }}>
                <Text style={styles.sectionTitle}>Default Persona</Text>
                <View style={styles.chipRow}>
                  <Pressable
                    accessibilityRole="button"
                    style={[styles.chip, config.defaultPersonaId === null && styles.chipActive]}
                    onPress={() =>
                      updateMutation.mutate({ projectId, patch: { defaultPersonaId: null } })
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
                        updateMutation.mutate({ projectId, patch: { defaultPersonaId: p.id } })
                      }
                    >
                      <Text style={styles.chipText}>{p.name}</Text>
                    </Pressable>
                  ))}
                </View>
              </View>

              <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                <Text style={styles.sectionTitle}>Auto-extract after turns/chats</Text>
                <Pressable
                  accessibilityRole="button"
                  style={[styles.chip, config.autoExtract && styles.chipActive]}
                  onPress={() =>
                    updateMutation.mutate({
                      projectId,
                      patch: { autoExtract: !config.autoExtract },
                    })
                  }
                >
                  <Text style={styles.chipText}>{config.autoExtract ? "On" : "Off"}</Text>
                </Pressable>
              </View>

              <View style={{ gap: 6 }}>
                <Text style={styles.sectionTitle}>Extraction & Curator model</Text>
                <View style={styles.chipRow}>
                  <Pressable
                    accessibilityRole="button"
                    style={[styles.chip, config.curatorModel === null && styles.chipActive]}
                    onPress={() =>
                      updateMutation.mutate({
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
                        updateMutation.mutate({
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

              <View style={{ gap: 6 }}>
                <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                  <Text style={styles.sectionTitle}>Scheduled Curator</Text>
                  <Pressable
                    accessibilityRole="button"
                    style={[styles.chip, config.curator.enabled && styles.chipActive]}
                    onPress={() =>
                      updateMutation.mutate({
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
                          updateMutation.mutate({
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

              <TeamSyncCard projectId={projectId} theme={theme} />

              <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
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
                <Pressable
                  accessibilityRole="button"
                  style={styles.secondaryBtn}
                  onPress={onClose}
                >
                  <Text style={styles.secondaryBtnText}>Done</Text>
                </Pressable>
              </View>
            </ScrollView>
          )
        ) : null}
      </Modal.Content>
    </Modal>
  );
}
