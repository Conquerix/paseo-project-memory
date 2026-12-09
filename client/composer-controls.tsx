import { useComposer, useRpc } from "@getpaseo/plugin/client";
import { Select, Toggle } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { META_CAPTURE_PAUSED, META_PERSONA_ID } from "../shared/constants.js";
import { listPersonasRpc, refreshActiveContextsRpc } from "../shared/rpc.js";
import { memoryQueryKeys, useMemoryLiveSync } from "./state.js";

const VALUE_PROJECT_DEFAULT = "__project_default__";
const VALUE_NONE = "__none__";

export function PersonaComposerControl() {
  const composer = useComposer();
  const fetchPersonas = useRpc(listPersonasRpc);
  const refreshActiveContexts = useRpc(refreshActiveContextsRpc);
  useMemoryLiveSync();

  const personasQuery = useQuery({
    queryKey: memoryQueryKeys.personas(),
    queryFn: () => fetchPersonas({}),
  });

  const rawValue = composer.agent.metadata[META_PERSONA_ID];
  const currentValue =
    rawValue === "" ? VALUE_NONE : typeof rawValue === "string" && rawValue ? rawValue : VALUE_PROJECT_DEFAULT;

  const options = useMemo(() => {
    const list = [
      {
        value: VALUE_PROJECT_DEFAULT,
        label: "Project default persona",
        description: "Uses the persona configured in this project's Wiki settings.",
      },
      {
        value: VALUE_NONE,
        label: "No persona",
        description: "Use only Project Instructions + Wiki without a persona overlay.",
      },
    ];
    for (const p of personasQuery.data?.personas ?? []) {
      list.push({
        value: p.id,
        label: p.name,
        description: p.description,
      });
    }
    return list;
  }, [personasQuery.data?.personas]);

  const activeLabel = useMemo(() => {
    if (currentValue === VALUE_PROJECT_DEFAULT) return "Persona: Auto";
    if (currentValue === VALUE_NONE) return "Persona: None";
    const found = options.find((o) => o.value === currentValue);
    return found ? `Persona: ${found.label}` : `Persona: ${currentValue}`;
  }, [currentValue, options]);

  return (
    <Select
      title={activeLabel}
      icon="UserRound"
      value={currentValue}
      options={options}
      onValueChange={async ({ value }) => {
        if (value === VALUE_PROJECT_DEFAULT) {
          await composer.setMetadata({ [META_PERSONA_ID]: null });
        } else if (value === VALUE_NONE) {
          await composer.setMetadata({ [META_PERSONA_ID]: "" });
        } else {
          await composer.setMetadata({ [META_PERSONA_ID]: value });
        }
        if (composer.context === "agent") {
          void refreshActiveContexts({}).catch(() => {});
        }
      }}
    />
  );
}

export function MemoryCaptureComposerControl() {
  const composer = useComposer();
  const refreshActiveContexts = useRpc(refreshActiveContextsRpc);
  const paused = composer.agent.metadata[META_CAPTURE_PAUSED] === true;

  return (
    <Toggle
      title={paused ? "Memory paused" : "Memory active"}
      icon={paused ? "EyeOff" : "Brain"}
      value={!paused}
      onValueChange={async ({ value }) => {
        await composer.setMetadata({
          [META_CAPTURE_PAUSED]: value ? null : true,
        });
        if (composer.context === "agent") {
          void refreshActiveContexts({}).catch(() => {});
        }
      }}
    />
  );
}
