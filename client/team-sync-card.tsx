import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Loading, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import { DEFAULT_SYNC_BRANCH } from "../shared/constants.js";
import {
  allowlistSyncFindingRpc,
  getTeamSyncStatusRpc,
  runTeamSyncNowRpc,
  updateProjectConfigRpc,
} from "../shared/rpc.js";
import type { TeamSyncStatusKind } from "../shared/schemas.js";
import { memoryQueryKeys } from "./state.js";

const SYNC_INTERVAL_OPTIONS = [5, 10, 30, 60] as const;

function statusBadgeLabel(status: TeamSyncStatusKind): string {
  switch (status) {
    case "ok":
      return "Synced";
    case "blocked":
      return "Secrets Blocked";
    case "conflict":
      return "Conflict in Inbox";
    case "error":
      return "Error";
    case "idle":
    default:
      return "Idle";
  }
}

export interface TeamSyncCardProps {
  projectId: string;
  theme: PluginTheme;
}

export function TeamSyncCard({ projectId, theme }: TeamSyncCardProps) {
  const getSyncStatus = useRpc(getTeamSyncStatusRpc);
  const updateConfig = useRpc(updateProjectConfigRpc);
  const runSyncNow = useRpc(runTeamSyncNowRpc);
  const allowlistFinding = useRpc(allowlistSyncFindingRpc);
  const toast = useToast();
  const queryClient = useQueryClient();

  const syncQuery = useQuery({
    queryKey: memoryQueryKeys.teamSync(projectId),
    queryFn: () => getSyncStatus({ projectId }),
    enabled: projectId.length > 0,
  });

  const [remoteUrlDraft, setRemoteUrlDraft] = useState("");
  const [branchDraft, setBranchDraft] = useState(DEFAULT_SYNC_BRANCH);
  const [draftDirty, setDraftDirty] = useState(false);

  useEffect(() => {
    setDraftDirty(false);
  }, [projectId]);

  useEffect(() => {
    if (syncQuery.data && !draftDirty) {
      setRemoteUrlDraft(syncQuery.data.config.remoteUrl);
      setBranchDraft(syncQuery.data.config.branch || DEFAULT_SYNC_BRANCH);
    }
  }, [syncQuery.data, draftDirty]);

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["project-memory"] });
  };

  const patchMutation = useMutation({
    mutationFn: updateConfig,
    onSuccess: (_res, vars) => {
      if (vars.patch.sync?.remoteUrl !== undefined || vars.patch.sync?.branch !== undefined) {
        setDraftDirty(false);
      }
      invalidate();
      toast.show("Team sync settings updated", { variant: "success" });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const syncNowMutation = useMutation({
    mutationFn: runSyncNow,
    onSuccess: (res) => {
      invalidate();
      const variant =
        res.state.lastStatus === "ok"
          ? "success"
          : res.state.lastStatus === "error"
            ? "error"
            : "info";
      toast.show(res.state.lastSummary || "Team sync finished", { variant });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const allowlistMutation = useMutation({
    mutationFn: allowlistFinding,
    onSuccess: (res) => {
      invalidate();
      toast.show(
        res.state.lastStatus === "ok"
          ? "Allowlisted and synced"
          : res.state.lastSummary || "Allowlisted finding",
        { variant: res.state.lastStatus === "ok" ? "success" : "info" },
      );
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const styles = useMemo(
    () => ({
      card: {
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 10,
        padding: 12,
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
        fontSize: 14,
        fontWeight: "600" as const,
      },
      muted: {
        color: theme.colors.foregroundMuted,
        fontSize: 12,
      },
      input: {
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 8,
        paddingHorizontal: 10,
        paddingVertical: 7,
        color: theme.colors.foreground,
        backgroundColor: theme.colors.surface0,
        fontSize: 12,
      },
      chipRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 6,
        alignItems: "center" as const,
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
      alertBox: {
        borderWidth: 1,
        borderColor: theme.colors.statusWarning,
        backgroundColor: `${theme.colors.statusWarning}16`,
        borderRadius: 8,
        padding: 10,
        gap: 6,
      },
      errorBox: {
        borderWidth: 1,
        borderColor: theme.colors.statusDanger,
        backgroundColor: `${theme.colors.statusDanger}16`,
        borderRadius: 8,
        padding: 10,
        gap: 4,
      },
    }),
    [theme],
  );

  if (syncQuery.isLoading && !syncQuery.data) {
    return (
      <View style={styles.card}>
        <Loading />
      </View>
    );
  }

  const config = syncQuery.data?.config;
  const state = syncQuery.data?.state;
  if (!config || !state) return null;

  const statusColor =
    state.lastStatus === "ok"
      ? theme.colors.statusSuccess
      : state.lastStatus === "error"
        ? theme.colors.statusDanger
        : state.lastStatus === "blocked" || state.lastStatus === "conflict"
          ? theme.colors.statusWarning
          : theme.colors.foregroundMuted;

  return (
    <View style={styles.card}>
      <View style={styles.rowBetween}>
        <View style={{ flex: 1, gap: 2 }}>
          <Text style={styles.title}>Team Wiki Git Sync</Text>
          <Text style={styles.muted}>
            Synced: HOME.md, INSTRUCTIONS.md (optional), and curated sections. Local-only (never synced): episodes, personal, chat history, inbox.
          </Text>
        </View>
        <View style={styles.chipRow}>
          <View
            style={{
              borderWidth: 1,
              borderColor: statusColor,
              backgroundColor: `${statusColor}18`,
              borderRadius: 6,
              paddingHorizontal: 8,
              paddingVertical: 3,
            }}
          >
            <Text style={{ color: statusColor, fontSize: 11, fontWeight: "600" }}>
              {statusBadgeLabel(state.lastStatus)}
            </Text>
          </View>
          <Pressable
            accessibilityRole="button"
            style={[styles.chip, config.enabled && styles.chipActive]}
            disabled={patchMutation.isPending}
            onPress={() =>
              patchMutation.mutate({
                projectId,
                patch: { sync: { enabled: !config.enabled } },
              })
            }
          >
            <Text style={styles.chipText}>{config.enabled ? "Enabled" : "Disabled"}</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            style={styles.primaryBtn}
            disabled={syncNowMutation.isPending || !config.enabled || !config.remoteUrl.trim()}
            onPress={() => syncNowMutation.mutate({ projectId })}
          >
            <Text style={styles.primaryBtnText}>
              {syncNowMutation.isPending ? "Syncing..." : "Sync Now"}
            </Text>
          </Pressable>
        </View>
      </View>

      <View style={{ gap: 6 }}>
        <Text style={styles.muted}>Dedicated Wiki Git Remote URL</Text>
        <TextInput
          style={styles.input}
          value={remoteUrlDraft}
          onChangeText={(text) => {
            setDraftDirty(true);
            setRemoteUrlDraft(text);
          }}
          placeholder="git@github.com:org/project-wiki.git"
          placeholderTextColor={theme.colors.foregroundMuted}
          autoCapitalize="none"
          autoCorrect={false}
        />
        <View style={{ flexDirection: "row", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <Text style={styles.muted}>Branch:</Text>
          <TextInput
            style={[styles.input, { minWidth: 120, flex: 1 }]}
            value={branchDraft}
            onChangeText={(text) => {
              setDraftDirty(true);
              setBranchDraft(text);
            }}
            placeholder={DEFAULT_SYNC_BRANCH}
            placeholderTextColor={theme.colors.foregroundMuted}
            autoCapitalize="none"
            autoCorrect={false}
          />
          <Pressable
            accessibilityRole="button"
            style={styles.secondaryBtn}
            disabled={patchMutation.isPending}
            onPress={() =>
              patchMutation.mutate({
                projectId,
                patch: {
                  sync: {
                    remoteUrl: remoteUrlDraft.trim(),
                    branch: branchDraft.trim() || DEFAULT_SYNC_BRANCH,
                  },
                },
              })
            }
          >
            <Text style={styles.secondaryBtnText}>Save Remote</Text>
          </Pressable>
        </View>
      </View>

      <View style={styles.chipRow}>
        <Pressable
          accessibilityRole="button"
          style={[styles.chip, config.syncInstructions && styles.chipActive]}
          onPress={() =>
            patchMutation.mutate({
              projectId,
              patch: { sync: { syncInstructions: !config.syncInstructions } },
            })
          }
        >
          <Text style={styles.chipText}>
            Sync INSTRUCTIONS.md: {config.syncInstructions ? "On" : "Off"}
          </Text>
        </Pressable>

        <Pressable
          accessibilityRole="button"
          style={[styles.chip, config.autoSync && styles.chipActive]}
          onPress={() =>
            patchMutation.mutate({
              projectId,
              patch: { sync: { autoSync: !config.autoSync } },
            })
          }
        >
          <Text style={styles.chipText}>Auto-sync: {config.autoSync ? "On" : "Off"}</Text>
        </Pressable>

        {SYNC_INTERVAL_OPTIONS.map((mins) => (
          <Pressable
            key={mins}
            accessibilityRole="button"
            style={[styles.chip, config.intervalMin === mins && styles.chipActive]}
            onPress={() =>
              patchMutation.mutate({
                projectId,
                patch: { sync: { intervalMin: mins } },
              })
            }
          >
            <Text style={styles.chipText}>{mins}m</Text>
          </Pressable>
        ))}
      </View>

      {state.lastSyncedAt || state.lastSummary ? (
        <Text style={styles.muted}>
          {state.lastSummary ? `${state.lastSummary}` : ""}
          {state.lastSyncedAt
            ? `${state.lastSummary ? " · " : ""}Last synced ${new Date(state.lastSyncedAt).toLocaleString()}`
            : ""}
          {state.lastRemoteCommit ? ` (${state.lastRemoteCommit.slice(0, 7)})` : ""}
        </Text>
      ) : null}

      {state.lastError ? (
        <View style={styles.errorBox}>
          <Text style={{ color: theme.colors.statusDanger, fontSize: 12, fontWeight: "600" }}>
            Sync error
          </Text>
          <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{state.lastError}</Text>
        </View>
      ) : null}

      {state.blockedFiles.length > 0 ? (
        <View style={styles.alertBox}>
          <Text style={{ color: theme.colors.statusWarning, fontSize: 12, fontWeight: "600" }}>
            Blocked from push by Secrets Gate ({state.blockedFiles.length})
          </Text>
          {state.blockedFiles.map((blocked) =>
            blocked.findings.map((finding) => (
              <View
                key={`${blocked.filePath}:${finding.line}:${finding.fingerprint}`}
                style={{
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                  borderRadius: 6,
                  padding: 8,
                  gap: 4,
                }}
              >
                <View style={styles.rowBetween}>
                  <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
                    {blocked.filePath}:{finding.line} · {finding.label}
                  </Text>
                  <Pressable
                    accessibilityRole="button"
                    style={styles.secondaryBtn}
                    disabled={allowlistMutation.isPending}
                    onPress={() =>
                      allowlistMutation.mutate({
                        projectId,
                        fingerprint: finding.fingerprint,
                      })
                    }
                  >
                    <Text style={styles.secondaryBtnText}>Allowlist &amp; Retry</Text>
                  </Pressable>
                </View>
                <Text style={{ color: theme.colors.foregroundMuted, fontFamily: "monospace", fontSize: 11 }}>
                  {finding.excerpt}
                </Text>
              </View>
            )),
          )}
        </View>
      ) : null}
    </View>
  );
}
