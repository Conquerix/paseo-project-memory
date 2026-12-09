import {
  type PluginSurfaceProps,
  useRpc,
  useSettings,
} from "@getpaseo/plugin/client";
import {
  Loading,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import { listModelsRpc } from "../shared/rpc.js";
import type { RiskPolicyMode } from "../shared/schemas.js";
import { generalSettings, type GeneralSettings } from "../shared/settings.js";
import { memoryQueryKeys } from "./state.js";

const AUTO_MODEL_VALUE = "__auto__";

export function MemorySettingsScreen({ theme }: PluginSurfaceProps) {
  const settings = useSettings(generalSettings);
  const fetchModels = useRpc(listModelsRpc);
  const toast = useToast();

  const modelsQuery = useQuery({
    queryKey: memoryQueryKeys.models(),
    queryFn: () => fetchModels({}),
  });

  const [debounceDraft, setDebounceDraft] = useState<string>("");
  const [homeMaxLinesDraft, setHomeMaxLinesDraft] = useState<string>("");
  const [stalenessDraft, setStalenessDraft] = useState<string>("");
  const [extraAcpDraft, setExtraAcpDraft] = useState<string>("");
  const initializedRef = useRef(false);

  useEffect(() => {
    if (settings.status === "ready" && !initializedRef.current) {
      initializedRef.current = true;
      setDebounceDraft(String(settings.values.extractIdleDebounceSec));
      setHomeMaxLinesDraft(String(settings.values.homeMaxLines));
      setStalenessDraft(String(settings.values.stalenessDays));
      setExtraAcpDraft(settings.values.acpExtraProviders);
    }
  }, [settings]);

  const modelOptions = useMemo(() => {
    const base = [{ label: "Auto (first available Paseo model)", value: AUTO_MODEL_VALUE }];
    const discovered = (modelsQuery.data?.models ?? []).map((m) => ({
      label: m.isDefault ? `${m.label} (default)` : m.label,
      value: m.value,
    }));
    const currentVal = settings.status === "ready" ? settings.values.defaultModel : null;
    if (currentVal && !discovered.some((o) => o.value === currentVal)) {
      base.push({ label: currentVal, value: currentVal });
    }
    return [...base, ...discovered];
  }, [modelsQuery.data?.models, settings]);

  if (settings.status === "loading") {
    return <Loading />;
  }

  if (settings.status === "error") {
    return (
      <View style={{ padding: 16 }}>
        <Text style={{ color: theme.colors.statusDanger }}>
          Failed to load settings: {settings.error}
        </Text>
      </View>
    );
  }

  if (settings.status === "invalid") {
    return (
      <SettingsSection title="Invalid Settings">
        <SettingsCard>
          <SettingsRow label="Stored settings are invalid" error={settings.error} />
          <SettingsAction
            label="Reset to defaults"
            actionLabel="Reset"
            onPress={() => void settings.reset()}
          />
        </SettingsCard>
      </SettingsSection>
    );
  }

  const values = settings.values;
  const revision = settings.revision;

  async function savePatch(patch: Partial<GeneralSettings>): Promise<boolean> {
    const ok = await settings.save({ ...values, ...patch }, revision);
    if (!ok) {
      toast.error(settings.saveError ?? "Failed to save settings");
    }
    return ok;
  }

  async function saveNumericFields() {
    const debounce = Number.parseInt(debounceDraft.trim(), 10);
    const maxLines = Number.parseInt(homeMaxLinesDraft.trim(), 10);
    const staleness = Number.parseInt(stalenessDraft.trim(), 10);

    if (!Number.isFinite(debounce) || debounce < 5 || debounce > 300) {
      toast.error("Idle debounce must be between 5 and 300 seconds.");
      return;
    }
    if (!Number.isFinite(maxLines) || maxLines < 50 || maxLines > 500) {
      toast.error("HOME.md max lines must be between 50 and 500.");
      return;
    }
    if (!Number.isFinite(staleness) || staleness < 7 || staleness > 365) {
      toast.error("Staleness threshold must be between 7 and 365 days.");
      return;
    }

    const ok = await settings.save(
      {
        ...values,
        extractIdleDebounceSec: debounce,
        homeMaxLines: maxLines,
        stalenessDays: staleness,
      },
      revision,
    );
    if (ok) {
      toast.show("Saved Project Memory settings", { variant: "success" });
    } else {
      toast.error(settings.saveError ?? "Failed to save settings");
    }
  }

  return (
    <View style={{ gap: 20 }}>
      <SettingsSection
        title="Background Extraction & Curator Model"
        info={
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
            Background memory extraction and scheduled wiki curation run using Paseo&apos;s own configured providers.
          </Text>
        }
      >
        <SettingsCard>
          <SettingsSelect<string>
            label="Default background model"
            hint="Used by the post-chat extractor and periodic curator unless overridden per project."
            value={values.defaultModel ?? AUTO_MODEL_VALUE}
            options={modelOptions}
            disabled={settings.saving}
            onValueChange={(next) => {
              void savePatch({ defaultModel: next === AUTO_MODEL_VALUE ? null : next });
            }}
          />
          <SettingsSwitch
            label="Automatic end-of-turn / end-of-chat extraction"
            hint="Automatically inspect finished turns and submit wiki updates through the risk gate."
            value={values.autoExtract}
            disabled={settings.saving}
            onValueChange={(next) => {
              void savePatch({ autoExtract: next });
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Risk & Wiki Budgets">
        <SettingsCard>
          <SettingsSelect<RiskPolicyMode>
            label="Default risk policy"
            hint="Balanced auto-applies low-risk notes (with Undo) and holds HOME.md, decisions, pinned pages, and contradictions in Inbox."
            value={values.defaultRiskMode}
            options={[
              { label: "Balanced (Recommended)", value: "balanced" },
              { label: "Strict (Approve all writes)", value: "strict" },
              { label: "Relaxed (Gate secrets, pinned, retirements & contradictions)", value: "relaxed" },
            ]}
            disabled={settings.saving}
            onValueChange={(next) => {
              void savePatch({ defaultRiskMode: next });
            }}
          />
          <SettingsInput
            label="Idle extraction delay (seconds)"
            hint="Wait after a turn completes before extracting (5–300s)."
            initialValue={String(values.extractIdleDebounceSec)}
            onChangeText={setDebounceDraft}
            placeholder="25"
          />
          <SettingsInput
            label="HOME.md core brief max lines"
            hint="Always-injected wiki brief budget (50–500 lines)."
            initialValue={String(values.homeMaxLines)}
            onChangeText={setHomeMaxLinesDraft}
            placeholder="200"
          />
          <SettingsInput
            label="Curator staleness threshold (days)"
            hint="Flag pages not verified within this many days (7–365)."
            initialValue={String(values.stalenessDays)}
            onChangeText={setStalenessDraft}
            placeholder="45"
          />
          <SettingsAction
            label="Apply numeric limits"
            actionLabel="Save"
            disabled={settings.saving}
            onPress={() => void saveNumericFields()}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="Context Delivery (ACP Bridge)"
        info={
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
            Providers using the ACP adapter (such as Mistral Vibe, Copilot, or custom extends=&quot;acp&quot; providers) ignore system prompts natively. The bridge injects Persona, Project Instructions, and HOME.md on the first prompt turn cleanly.
          </Text>
        }
      >
        <SettingsCard>
          <SettingsSwitch
            label="ACP context bridge"
            hint="Automatically inject active Persona, Project Instructions, and HOME.md for ACP providers."
            value={values.acpContextBridge}
            disabled={settings.saving}
            onValueChange={(next) => {
              void savePatch({ acpContextBridge: next });
            }}
          />
          <SettingsInput
            label="Additional ACP provider IDs"
            hint="Optional comma-separated provider IDs to bridge in addition to built-in copilot and extends='acp' custom providers."
            initialValue={values.acpExtraProviders}
            onChangeText={setExtraAcpDraft}
            placeholder="custom-acp-1, custom-acp-2"
          />
          <SettingsAction
            label="Apply extra ACP provider IDs"
            actionLabel="Save"
            disabled={settings.saving}
            onPress={() => {
              void savePatch({ acpExtraProviders: extraAcpDraft.trim() }).then((ok) => {
                if (ok) {
                  toast.show("Saved ACP provider list", { variant: "success" });
                }
              });
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Storage">
        <SettingsCard>
          <SettingsRow
            label="Wiki & Inbox location"
            hint="Stored as plain Markdown + YAML frontmatter + disposable FTS5 index under $PASEO_HOME/plugin-data/paseo-project-memory/."
          />
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}
