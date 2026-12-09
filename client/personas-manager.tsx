import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Loading, Modal, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import { deletePersonaRpc, listPersonasRpc, savePersonaRpc } from "../shared/rpc.js";
import type { Persona } from "../shared/schemas.js";
import { memoryQueryKeys, useMemoryLiveSync } from "./state.js";

function slugifyId(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 64);
}

export function PersonasManager({ theme }: { theme: PluginTheme }) {
  const fetchPersonas = useRpc(listPersonasRpc);
  const savePersona = useRpc(savePersonaRpc);
  const deletePersona = useRpc(deletePersonaRpc);
  const toast = useToast();
  const queryClient = useQueryClient();
  useMemoryLiveSync();

  const personasQuery = useQuery({
    queryKey: memoryQueryKeys.personas(),
    queryFn: () => fetchPersonas({}),
  });

  const [editing, setEditing] = useState<{
    isNew: boolean;
    id: string;
    name: string;
    description: string;
    instructions: string;
  } | null>(null);

  const saveMutation = useMutation({
    mutationFn: savePersona,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: memoryQueryKeys.personas() });
      setEditing(null);
      toast.show("Persona saved", { variant: "success" });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const deleteMutation = useMutation({
    mutationFn: deletePersona,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: memoryQueryKeys.personas() });
      toast.show("Persona deleted", { variant: "info" });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const styles = useMemo(
    () => ({
      card: {
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 10,
        padding: 14,
        backgroundColor: theme.colors.surface1,
        gap: 8,
      },
      row: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
      },
      title: {
        color: theme.colors.foreground,
        fontSize: 15,
        fontWeight: "600" as const,
      },
      subtitle: {
        color: theme.colors.foregroundMuted,
        fontSize: 13,
      },
      body: {
        color: theme.colors.foreground,
        fontSize: 13,
        lineHeight: 19,
      },
      primaryBtn: {
        backgroundColor: theme.colors.accent,
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderRadius: 8,
      },
      primaryBtnText: {
        color: theme.colors.accentForeground,
        fontSize: 13,
        fontWeight: "600" as const,
      },
      secondaryBtn: {
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 8,
      },
      secondaryBtnText: {
        color: theme.colors.foreground,
        fontSize: 12,
        fontWeight: "500" as const,
      },
      dangerBtnText: {
        color: theme.colors.statusDanger,
        fontSize: 12,
        fontWeight: "500" as const,
      },
      input: {
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 8,
        paddingHorizontal: 10,
        paddingVertical: 8,
        color: theme.colors.foreground,
        backgroundColor: theme.colors.surface0,
        fontSize: 13,
      },
      label: {
        color: theme.colors.foregroundMuted,
        fontSize: 12,
        fontWeight: "600" as const,
      },
      badge: {
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 6,
        paddingHorizontal: 6,
        paddingVertical: 2,
      },
      badgeText: {
        color: theme.colors.foregroundMuted,
        fontSize: 11,
      },
    }),
    [theme],
  );

  if (personasQuery.isLoading) {
    return <Loading />;
  }

  const personas: readonly Persona[] = personasQuery.data?.personas ?? [];

  return (
    <View style={{ gap: 14 }}>
      <View style={styles.row}>
        <View style={{ flex: 1, gap: 2 }}>
          <Text style={styles.title}>Global Personas</Text>
          <Text style={styles.subtitle}>
            Personas control thinking style and voice per chat, separate from Project Instructions.
          </Text>
        </View>
        <Pressable
          accessibilityRole="button"
          style={styles.primaryBtn}
          onPress={() =>
            setEditing({
              isNew: true,
              id: "",
              name: "",
              description: "",
              instructions: "",
            })
          }
        >
          <Text style={styles.primaryBtnText}>New Persona</Text>
        </Pressable>
      </View>

      {personas.map((persona) => (
        <View key={persona.id} style={styles.card}>
          <View style={styles.row}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1 }}>
              <Text style={styles.title}>{persona.name}</Text>
              <View style={styles.badge}>
                <Text style={styles.badgeText}>{persona.id}</Text>
              </View>
              {persona.builtIn ? (
                <View style={styles.badge}>
                  <Text style={styles.badgeText}>Starter</Text>
                </View>
              ) : null}
            </View>
            <View style={{ flexDirection: "row", gap: 8 }}>
              <Pressable
                accessibilityRole="button"
                style={styles.secondaryBtn}
                onPress={() =>
                  setEditing({
                    isNew: false,
                    id: persona.id,
                    name: persona.name,
                    description: persona.description,
                    instructions: persona.instructions,
                  })
                }
              >
                <Text style={styles.secondaryBtnText}>Edit</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                style={styles.secondaryBtn}
                onPress={() => deleteMutation.mutate({ id: persona.id })}
              >
                <Text style={styles.dangerBtnText}>Delete</Text>
              </Pressable>
            </View>
          </View>
          {persona.description ? <Text style={styles.subtitle}>{persona.description}</Text> : null}
          <Text style={styles.body}>{persona.instructions}</Text>
        </View>
      ))}

      <Modal
        title={editing?.isNew ? "New Persona" : `Edit ${editing?.name ?? "Persona"}`}
        open={editing !== null}
        onOpenChange={(open) => {
          if (!open) setEditing(null);
        }}
      >
        <Modal.Content>
          {editing ? (
            <View style={{ gap: 12 }}>
              <View style={{ gap: 4 }}>
                <Text style={styles.label}>Name</Text>
                <TextInput
                  style={styles.input}
                  value={editing.name}
                  placeholder="e.g., Systems Architect"
                  placeholderTextColor={theme.colors.foregroundMuted}
                  onChangeText={(text) =>
                    setEditing((prev) =>
                      prev
                        ? {
                            ...prev,
                            name: text,
                            id: prev.isNew ? slugifyId(text) : prev.id,
                          }
                        : null,
                    )
                  }
                />
              </View>

              <View style={{ gap: 4 }}>
                <Text style={styles.label}>ID (slug)</Text>
                <TextInput
                  style={styles.input}
                  editable={editing.isNew}
                  value={editing.id}
                  placeholder="systems-architect"
                  placeholderTextColor={theme.colors.foregroundMuted}
                  onChangeText={(text) =>
                    setEditing((prev) => (prev ? { ...prev, id: slugifyId(text) } : null))
                  }
                />
              </View>

              <View style={{ gap: 4 }}>
                <Text style={styles.label}>Short description</Text>
                <TextInput
                  style={styles.input}
                  value={editing.description}
                  placeholder="One-line summary shown in the composer picker"
                  placeholderTextColor={theme.colors.foregroundMuted}
                  onChangeText={(text) =>
                    setEditing((prev) => (prev ? { ...prev, description: text } : null))
                  }
                />
              </View>

              <View style={{ gap: 4 }}>
                <Text style={styles.label}>Persona instructions</Text>
                <TextInput
                  style={[styles.input, { minHeight: 140, textAlignVertical: "top" }]}
                  multiline
                  value={editing.instructions}
                  placeholder="How should an agent using this persona think, challenge, and communicate?"
                  placeholderTextColor={theme.colors.foregroundMuted}
                  onChangeText={(text) =>
                    setEditing((prev) => (prev ? { ...prev, instructions: text } : null))
                  }
                />
              </View>

              <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 10 }}>
                <Pressable
                  accessibilityRole="button"
                  style={styles.secondaryBtn}
                  onPress={() => setEditing(null)}
                >
                  <Text style={styles.secondaryBtnText}>Cancel</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  style={styles.primaryBtn}
                  disabled={saveMutation.isPending}
                  onPress={() => {
                    const id = editing.id || slugifyId(editing.name);
                    if (!id || !editing.name.trim()) {
                      toast.error("Name and ID are required.");
                      return;
                    }
                    saveMutation.mutate({
                      id,
                      name: editing.name.trim(),
                      description: editing.description.trim(),
                      instructions: editing.instructions.trim(),
                    });
                  }}
                >
                  <Text style={styles.primaryBtnText}>
                    {saveMutation.isPending ? "Saving..." : "Save Persona"}
                  </Text>
                </Pressable>
              </View>
            </View>
          ) : null}
        </Modal.Content>
      </Modal>
    </View>
  );
}
