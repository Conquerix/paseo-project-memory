import type { PluginTheme } from "@getpaseo/plugin";
import {
  type PluginHostProps,
  type PluginWorkspacePanelProps,
  useRpc,
} from "@getpaseo/plugin/client";
import { Loading, Modal, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import {
  listWikiRpc,
  readWikiPageRpc,
  rebuildHomeRpc,
  rebuildWikiIndexRpc,
  saveWikiDirectRpc,
  searchWikiRpc,
} from "../shared/rpc.js";
import { DEFAULT_SYNC_EXCLUDED_SECTIONS } from "../shared/constants.js";
import type { WikiKind, WikiPageSummary } from "../shared/schemas.js";
import { stripWikiMapBlock } from "../shared/wiki-links.js";
import { memoryQueryKeys, useMemoryLiveSync } from "./state.js";
import { resolveWikiDisplayTitle, WikiMarkdown } from "./wiki-markdown.js";

const WIKI_KINDS: readonly WikiKind[] = [
  "fact",
  "decision",
  "constraint",
  "preference",
  "entity",
  "workflow",
  "open_question",
  "episode",
];

function slugifyTitle(title: string): string {
  return title
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 72);
}

export interface WikiBrowserProps {
  projectId: string;
  projectName: string;
  theme: PluginTheme;
  layout: PluginHostProps["layout"];
  navigation?: PluginWorkspacePanelProps["navigation"];
  selectedKey: string;
  onSelectKey: (key: string) => void;
  onOpenInstructions?: () => void;
}

export function WikiBrowser({
  projectId,
  projectName,
  theme,
  layout,
  navigation,
  selectedKey,
  onSelectKey,
  onOpenInstructions,
}: WikiBrowserProps) {
  const [searchQuery, setSearchQuery] = useState("");
  const [includeArchived, setIncludeArchived] = useState(false);
  const [editModal, setEditModal] = useState<{ mode: "edit"; targetPath: string; raw: string } | null>(
    null,
  );
  const [newModalOpen, setNewModalOpen] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newSection, setNewSection] = useState("concepts");
  const [newKind, setNewKind] = useState<WikiKind>("fact");
  const [newSummary, setNewSummary] = useState("");
  const [newRefs, setNewRefs] = useState("");
  const [newBody, setNewBody] = useState("");

  const listWiki = useRpc(listWikiRpc);
  const readPage = useRpc(readWikiPageRpc);
  const searchWiki = useRpc(searchWikiRpc);
  const saveDirect = useRpc(saveWikiDirectRpc);
  const rebuildIndex = useRpc(rebuildWikiIndexRpc);
  const rebuildHome = useRpc(rebuildHomeRpc);
  const toast = useToast();
  const queryClient = useQueryClient();
  useMemoryLiveSync(projectId);

  const wikiQuery = useQuery({
    queryKey: memoryQueryKeys.wikiList(projectId, includeArchived),
    queryFn: () => listWiki({ projectId, includeArchived }),
  });

  const pageQuery = useQuery({
    queryKey: memoryQueryKeys.wikiPage(projectId, selectedKey),
    queryFn: () => readPage({ projectId, key: selectedKey }),
  });

  const trimmedSearch = searchQuery.trim();
  const searchResultsQuery = useQuery({
    queryKey: memoryQueryKeys.wikiSearch(projectId, trimmedSearch),
    queryFn: () => searchWiki({ projectId, query: trimmedSearch, limit: 25 }),
    enabled: trimmedSearch.length > 0,
  });

  const invalidateWiki = () => {
    void queryClient.invalidateQueries({ queryKey: ["project-memory", "wiki-list"] });
    void queryClient.invalidateQueries({ queryKey: ["project-memory", "wiki-page"] });
    void queryClient.invalidateQueries({ queryKey: ["project-memory", "wiki-search"] });
    void queryClient.invalidateQueries({ queryKey: ["project-memory", "inbox-list"] });
  };

  const saveMutation = useMutation({
    mutationFn: saveDirect,
    onSuccess: (res) => {
      invalidateWiki();
      setEditModal(null);
      setNewModalOpen(false);
      setNewTitle("");
      setNewSummary("");
      setNewRefs("");
      setNewBody("");
      onSelectKey(res.key);
      toast.show(`Saved ${res.key}`, { variant: "success" });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const rebuildMutation = useMutation({
    mutationFn: rebuildIndex,
    onSuccess: (res) => {
      invalidateWiki();
      const histLabel =
        res.indexedSessions !== undefined ? ` & ${res.indexedSessions} chat sessions` : "";
      toast.show(`Reindexed ${res.indexedPages} wiki pages${histLabel}`, { variant: "success" });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const rebuildHomeMutation = useMutation({
    mutationFn: rebuildHome,
    onSuccess: (res) => {
      invalidateWiki();
      toast.show(
        res.item.status === "applied"
          ? "HOME.md rebuilt"
          : "Rebuilt HOME.md queued in Memory Inbox for approval",
        { variant: "success" },
      );
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const styles = useMemo(
    () => ({
      toolbar: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 8,
        alignItems: "center" as const,
      },
      searchInput: {
        flex: 1,
        minWidth: 160,
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 8,
        paddingHorizontal: 10,
        paddingVertical: 6,
        color: theme.colors.foreground,
        backgroundColor: theme.colors.surface0,
        fontSize: 13,
      },
      primaryBtn: {
        backgroundColor: theme.colors.accent,
        paddingHorizontal: 10,
        paddingVertical: 6,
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
        paddingVertical: 6,
        borderRadius: 8,
      },
      secondaryBtnText: {
        color: theme.colors.foreground,
        fontSize: 12,
      },
      splitRow: {
        flex: 1,
        flexDirection: (layout.compact ? "column" : "row") as "column" | "row",
        gap: 12,
        minHeight: 0,
      },
      sidebarPane: {
        width: layout.compact ? undefined : 230,
        maxHeight: layout.compact ? 220 : undefined,
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 10,
        backgroundColor: theme.colors.surface1,
        padding: 8,
      },
      detailPane: {
        flex: 1,
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 10,
        backgroundColor: theme.colors.surface1,
        padding: 14,
      },
      sectionTitle: {
        color: theme.colors.foregroundMuted,
        fontSize: 11,
        fontWeight: "700" as const,
        textTransform: "uppercase" as const,
        marginTop: 8,
        marginBottom: 4,
        paddingHorizontal: 6,
      },
      pageItem: {
        paddingHorizontal: 8,
        paddingVertical: 6,
        borderRadius: 6,
        gap: 2,
      },
      pageItemActive: {
        backgroundColor: theme.colors.surface2,
      },
      pageItemTitle: {
        color: theme.colors.foreground,
        fontSize: 13,
        fontWeight: "500" as const,
      },
      muted: {
        color: theme.colors.foregroundMuted,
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
        paddingVertical: 3,
      },
      chipText: {
        color: theme.colors.foreground,
        fontSize: 11,
      },
      driftBanner: {
        borderWidth: 1,
        borderColor: theme.colors.statusWarning,
        backgroundColor: `${theme.colors.statusWarning}1a`,
        borderRadius: 8,
        padding: 10,
        gap: 4,
      },
      driftText: {
        color: theme.colors.statusWarning,
        fontSize: 12,
        fontWeight: "600" as const,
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
      monoInput: {
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 8,
        padding: 10,
        minHeight: 240,
        fontFamily: "monospace",
        fontSize: 12,
        color: theme.colors.foreground,
        backgroundColor: theme.colors.surface0,
        textAlignVertical: "top" as const,
      },
      wikiMapContainer: {
        borderTopWidth: 1,
        borderTopColor: theme.colors.border,
        paddingTop: 12,
        gap: 10,
      },
      wikiMapRow: {
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        borderRadius: 8,
        paddingHorizontal: 10,
        paddingVertical: 8,
        gap: 4,
      },
      wikiMapTitle: {
        color: theme.colors.accent,
        fontSize: 13,
        fontWeight: "600" as const,
      },
    }),
    [theme, layout.compact],
  );

  const detail = pageQuery.data?.page ?? null;
  const homeRaw = pageQuery.data?.homeRaw ?? wikiQuery.data?.homeRaw ?? "";
  const homeProse = useMemo(() => stripWikiMapBlock(homeRaw), [homeRaw]);

  const pagesByKey = useMemo(() => {
    const map = new Map<string, WikiPageSummary>();
    for (const p of wikiQuery.data?.pages ?? []) {
      map.set(p.key, p);
    }
    if (detail) {
      for (const b of detail.backlinks) {
        if (!map.has(b.key)) {
          map.set(b.key, b);
        }
      }
    }
    return map;
  }, [wikiQuery.data?.pages, detail]);

  if (wikiQuery.isLoading) {
    return <Loading />;
  }

  const sections = wikiQuery.data?.sections ?? [];
  const pages = wikiQuery.data?.pages ?? [];

  const pagesBySection = new Map<string, WikiPageSummary[]>();
  for (const s of sections) pagesBySection.set(s, []);
  for (const p of pages) {
    const arr = pagesBySection.get(p.frontmatter.section) ?? [];
    arr.push(p);
    pagesBySection.set(p.frontmatter.section, arr);
  }

  const activeMapEntries = sections
    .filter((section) => section !== "episodes")
    .map((section) => {
      const activePages = (pagesBySection.get(section) ?? [])
        .filter((p) => p.frontmatter.status === "active")
        .sort((a, b) => {
          if (a.frontmatter.pinned !== b.frontmatter.pinned) {
            return a.frontmatter.pinned ? -1 : 1;
          }
          return a.frontmatter.title.localeCompare(b.frontmatter.title);
        });
      return { section, pages: activePages };
    })
    .filter((entry) => entry.pages.length > 0);
  const totalActiveMapPages = activeMapEntries.reduce((sum, entry) => sum + entry.pages.length, 0);

  return (
    <View style={{ flex: 1, gap: 10, minHeight: 0 }}>
      <View style={styles.toolbar}>
        <TextInput
          style={styles.searchInput}
          value={searchQuery}
          onChangeText={setSearchQuery}
          placeholder={`Search ${projectName} wiki (FTS5)...`}
          placeholderTextColor={theme.colors.foregroundMuted}
        />
        <Pressable
          accessibilityRole="button"
          style={styles.secondaryBtn}
          onPress={() => setIncludeArchived((v) => !v)}
        >
          <Text style={styles.secondaryBtnText}>
            {includeArchived ? "Hide archived" : "Show archived"}
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          style={styles.secondaryBtn}
          disabled={rebuildMutation.isPending}
          onPress={() => rebuildMutation.mutate({ projectId })}
        >
          <Text style={styles.secondaryBtnText}>Reindex</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          style={styles.primaryBtn}
          onPress={() => {
            if (sections.length > 0 && !sections.includes(newSection)) {
              setNewSection(sections[0]!);
            }
            setNewModalOpen(true);
          }}
        >
          <Text style={styles.primaryBtnText}>+ New Page</Text>
        </Pressable>
      </View>

      <View style={styles.splitRow}>
        <View style={styles.sidebarPane}>
          <ScrollView>
            {trimmedSearch.length > 0 ? (
              <View style={{ gap: 4 }}>
                <Text style={styles.sectionTitle}>
                  Search results ({searchResultsQuery.data?.hits.length ?? 0})
                </Text>
                {(searchResultsQuery.data?.hits ?? []).map((hit) => (
                  <Pressable
                    key={hit.key}
                    accessibilityRole="button"
                    style={[styles.pageItem, selectedKey === hit.key && styles.pageItemActive]}
                    onPress={() => onSelectKey(hit.key)}
                  >
                    <Text style={styles.pageItemTitle}>{hit.title}</Text>
                    <Text style={styles.muted}>
                      {hit.key}
                      {hit.driftedRefs.length > 0 ? " · drift" : ""}
                    </Text>
                  </Pressable>
                ))}
              </View>
            ) : (
              <View>
                <Pressable
                  accessibilityRole="button"
                  style={[styles.pageItem, selectedKey === "HOME.md" && styles.pageItemActive]}
                  onPress={() => onSelectKey("HOME.md")}
                >
                  <Text style={styles.pageItemTitle}>HOME.md (Core Brief)</Text>
                  <Text style={styles.muted}>
                    {wikiQuery.data?.homeLineCount ?? 0}/{wikiQuery.data?.homeMaxLines ?? 200} lines
                  </Text>
                </Pressable>

                {sections.map((section) => {
                  const sectionPages = pagesBySection.get(section) ?? [];
                  const isLocalOnly = (DEFAULT_SYNC_EXCLUDED_SECTIONS as readonly string[]).includes(
                    section,
                  );
                  return (
                    <View key={section}>
                      <Text style={styles.sectionTitle}>
                        {section} ({sectionPages.length}){isLocalOnly ? " · local" : ""}
                      </Text>
                      {sectionPages.map((p) => (
                        <Pressable
                          key={p.key}
                          accessibilityRole="button"
                          style={[styles.pageItem, selectedKey === p.key && styles.pageItemActive]}
                          onPress={() => onSelectKey(p.key)}
                        >
                          <Text style={styles.pageItemTitle}>
                            {p.frontmatter.pinned ? "[pin] " : ""}
                            {p.frontmatter.title}
                          </Text>
                          <Text style={styles.muted}>
                            {p.frontmatter.status !== "active" ? `${p.frontmatter.status} · ` : ""}
                            {p.frontmatter.kind}
                            {p.driftedRefs.length > 0 ? " · drift" : ""}
                          </Text>
                        </Pressable>
                      ))}
                    </View>
                  );
                })}
              </View>
            )}
          </ScrollView>
        </View>

        <View style={styles.detailPane}>
          <ScrollView contentContainerStyle={{ gap: 12 }}>
            {selectedKey === "HOME.md" ? (
              <>
                <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <View style={{ flex: 1 }}>
                    <Text style={{ color: theme.colors.foreground, fontSize: 17, fontWeight: "700" }}>
                      HOME.md · Always-Injected Core Brief
                    </Text>
                    <Text style={styles.muted}>
                      Wiki Map between WIKI-MAP markers updates automatically. Edits outside markers are preserved.
                    </Text>
                  </View>
                  <View style={{ flexDirection: "row", gap: 6, flexWrap: "wrap" }}>
                    {onOpenInstructions ? (
                      <Pressable
                        accessibilityRole="button"
                        style={styles.secondaryBtn}
                        onPress={onOpenInstructions}
                      >
                        <Text style={styles.secondaryBtnText}>Project Instructions</Text>
                      </Pressable>
                    ) : null}
                    <Pressable
                      accessibilityRole="button"
                      style={styles.secondaryBtn}
                      disabled={rebuildHomeMutation.isPending}
                      onPress={() => rebuildHomeMutation.mutate({ projectId })}
                    >
                      <Text style={styles.secondaryBtnText}>
                        {rebuildHomeMutation.isPending ? "Rebuilding..." : "Rebuild HOME.md"}
                      </Text>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      style={styles.secondaryBtn}
                      onPress={() =>
                        setEditModal({ mode: "edit", targetPath: "HOME.md", raw: homeRaw })
                      }
                    >
                      <Text style={styles.secondaryBtnText}>Edit HOME.md</Text>
                    </Pressable>
                  </View>
                </View>
                <WikiMarkdown
                  content={homeProse || "_HOME.md overview is empty._"}
                  pagesByKey={pagesByKey}
                  theme={theme}
                  onOpenPage={onSelectKey}
                />

                <View style={styles.wikiMapContainer}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                    <Text style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "700" }}>
                      Wiki Map
                    </Text>
                    <View style={styles.chip}>
                      <Text style={styles.chipText}>
                        {totalActiveMapPages} {totalActiveMapPages === 1 ? "page" : "pages"}
                      </Text>
                    </View>
                  </View>

                  {totalActiveMapPages === 0 ? (
                    <Text style={styles.muted}>No wiki pages yet.</Text>
                  ) : (
                    activeMapEntries.map(({ section, pages: secPages }) => (
                      <View key={section} style={{ gap: 6 }}>
                        <Text style={styles.sectionTitle}>
                          {section} ({secPages.length})
                        </Text>
                        {secPages.map((p) => (
                          <Pressable
                            key={p.key}
                            accessibilityRole="button"
                            style={styles.wikiMapRow}
                            onPress={() => onSelectKey(p.key)}
                          >
                            <View style={styles.chipRow}>
                              <Text style={styles.wikiMapTitle}>{p.frontmatter.title}</Text>
                              <View style={styles.chip}>
                                <Text style={styles.chipText}>{p.frontmatter.kind}</Text>
                              </View>
                              {p.frontmatter.pinned ? (
                                <View style={styles.chip}>
                                  <Text style={styles.chipText}>pinned</Text>
                                </View>
                              ) : null}
                              {p.driftedRefs.length > 0 ? (
                                <View
                                  style={[
                                    styles.chip,
                                    { borderColor: theme.colors.statusWarning },
                                  ]}
                                >
                                  <Text
                                    style={[
                                      styles.chipText,
                                      { color: theme.colors.statusWarning },
                                    ]}
                                  >
                                    drift
                                  </Text>
                                </View>
                              ) : null}
                            </View>
                            {p.frontmatter.summary ? (
                              <Text style={styles.muted}>{p.frontmatter.summary}</Text>
                            ) : null}
                          </Pressable>
                        ))}
                      </View>
                    ))
                  )}
                </View>
              </>
            ) : pageQuery.isLoading ? (
              <Loading />
            ) : detail ? (
              <>
                <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "flex-start", gap: 8, flexWrap: "wrap" }}>
                  <View style={{ flex: 1, gap: 4 }}>
                    <Text style={{ color: theme.colors.foreground, fontSize: 18, fontWeight: "700" }}>
                      {detail.frontmatter.title}
                    </Text>
                    <Text style={styles.muted}>{detail.key}</Text>
                  </View>
                  <View style={{ flexDirection: "row", gap: 6, flexWrap: "wrap" }}>
                    <Pressable
                      accessibilityRole="button"
                      style={styles.secondaryBtn}
                      onPress={() =>
                        saveMutation.mutate({
                          projectId,
                          targetPath: detail.key,
                          pinned: !detail.frontmatter.pinned,
                          rationale: detail.frontmatter.pinned ? "Unpinned via Wiki UI" : "Pinned via Wiki UI",
                        })
                      }
                    >
                      <Text style={styles.secondaryBtnText}>
                        {detail.frontmatter.pinned ? "Unpin" : "Pin"}
                      </Text>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      style={styles.secondaryBtn}
                      onPress={() =>
                        saveMutation.mutate({
                          projectId,
                          targetPath: detail.key,
                          status: detail.frontmatter.status === "archived" ? "active" : "archived",
                          rationale:
                            detail.frontmatter.status === "archived"
                              ? "Restored via Wiki UI"
                              : "Archived via Wiki UI",
                        })
                      }
                    >
                      <Text style={styles.secondaryBtnText}>
                        {detail.frontmatter.status === "archived" ? "Restore" : "Archive"}
                      </Text>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      style={styles.primaryBtn}
                      onPress={() =>
                        setEditModal({ mode: "edit", targetPath: detail.key, raw: detail.raw })
                      }
                    >
                      <Text style={styles.primaryBtnText}>Edit</Text>
                    </Pressable>
                  </View>
                </View>

                <View style={styles.chipRow}>
                  <View style={styles.chip}>
                    <Text style={styles.chipText}>{detail.frontmatter.kind}</Text>
                  </View>
                  <View style={styles.chip}>
                    <Text style={styles.chipText}>{detail.frontmatter.status}</Text>
                  </View>
                  <View style={styles.chip}>
                    <Text style={styles.chipText}>confidence: {detail.frontmatter.confidence}</Text>
                  </View>
                  {detail.frontmatter.pinned ? (
                    <View style={styles.chip}>
                      <Text style={styles.chipText}>pinned</Text>
                    </View>
                  ) : null}
                  {detail.frontmatter.tags.map((tag) => (
                    <View key={tag} style={styles.chip}>
                      <Text style={styles.chipText}>#{tag}</Text>
                    </View>
                  ))}
                </View>

                {detail.driftedRefs.length > 0 ? (
                  <View style={styles.driftBanner}>
                    <Text style={styles.driftText}>
                      Code drift detected since {new Date(detail.frontmatter.last_verified_at).toLocaleDateString()}
                    </Text>
                    <Text style={styles.muted}>
                      Referenced files modified in git: {detail.driftedRefs.join(", ")}
                    </Text>
                  </View>
                ) : null}

                {detail.frontmatter.superseded_by ? (
                  <Pressable
                    accessibilityRole="button"
                    style={styles.driftBanner}
                    onPress={() => onSelectKey(detail.frontmatter.superseded_by!)}
                  >
                    <Text style={styles.driftText}>
                      Superseded by {resolveWikiDisplayTitle(detail.frontmatter.superseded_by, pagesByKey)} (tap to open)
                    </Text>
                  </Pressable>
                ) : null}

                <WikiMarkdown
                  content={detail.body || "_Empty page._"}
                  pagesByKey={pagesByKey}
                  theme={theme}
                  onOpenPage={onSelectKey}
                />

                {detail.links.length > 0 ? (
                  <View style={{ gap: 4 }}>
                    <Text style={styles.muted}>Links</Text>
                    <View style={styles.chipRow}>
                      {detail.links.map((target) => (
                        <Pressable
                          key={target}
                          accessibilityRole="button"
                          style={styles.chip}
                          onPress={() => onSelectKey(target)}
                        >
                          <Text style={styles.chipText}>
                            {resolveWikiDisplayTitle(target, pagesByKey)}
                          </Text>
                        </Pressable>
                      ))}
                    </View>
                  </View>
                ) : null}

                {detail.backlinks.length > 0 ? (
                  <View style={{ gap: 4 }}>
                    <Text style={styles.muted}>Referenced by ({detail.backlinks.length})</Text>
                    <View style={styles.chipRow}>
                      {detail.backlinks.map((src) => (
                        <Pressable
                          key={src.key}
                          accessibilityRole="button"
                          style={styles.chip}
                          onPress={() => onSelectKey(src.key)}
                        >
                          <Text style={styles.chipText}>{src.frontmatter.title}</Text>
                        </Pressable>
                      ))}
                    </View>
                  </View>
                ) : null}

                {detail.frontmatter.refs.length > 0 ? (
                  <View style={{ gap: 2 }}>
                    <Text style={styles.muted}>
                      Cited files: {detail.frontmatter.refs.join(", ")}
                    </Text>
                  </View>
                ) : null}

                {detail.frontmatter.sources.length > 0 ? (
                  <View style={{ gap: 4 }}>
                    <Text style={styles.muted}>Sources</Text>
                    <View style={styles.chipRow}>
                      {detail.frontmatter.sources.slice(-5).map((src, idx) =>
                        src.agentId && navigation?.openAgent ? (
                          <Pressable
                            key={`${src.agentId}-${idx}`}
                            accessibilityRole="button"
                            style={styles.chip}
                            onPress={() =>
                              navigation.openAgent({
                                agentId: src.agentId!,
                                focusHost: navigation.supportsFocusHost ? true : undefined,
                              })
                            }
                          >
                            <Text style={styles.chipText}>
                              {src.actor} · {src.agentId.slice(0, 8)}
                              {src.fromSeq !== undefined
                                ? ` · seq ${src.fromSeq}${
                                    src.toSeq !== undefined && src.toSeq !== src.fromSeq
                                      ? `–${src.toSeq}`
                                      : ""
                                  }`
                                : ""}
                            </Text>
                          </Pressable>
                        ) : (
                          <View key={idx} style={styles.chip}>
                            <Text style={styles.chipText}>
                              {src.actor} · {new Date(src.timestamp).toLocaleDateString()}
                              {src.fromSeq !== undefined
                                ? ` · seq ${src.fromSeq}${
                                    src.toSeq !== undefined && src.toSeq !== src.fromSeq
                                      ? `–${src.toSeq}`
                                      : ""
                                  }`
                                : ""}
                            </Text>
                          </View>
                        ),
                      )}
                    </View>
                  </View>
                ) : null}
              </>
            ) : (
              <Text style={styles.muted}>Page not found: {selectedKey}</Text>
            )}
          </ScrollView>
        </View>
      </View>

      <Modal
        title={`Edit ${editModal?.targetPath ?? ""}`}
        open={editModal !== null}
        onOpenChange={(open) => {
          if (!open) setEditModal(null);
        }}
      >
        <Modal.Content>
          {editModal ? (
            <View style={{ gap: 12 }}>
              <TextInput
                style={styles.monoInput}
                multiline
                value={editModal.raw}
                onChangeText={(text) =>
                  setEditModal((prev) => (prev ? { ...prev, raw: text } : null))
                }
              />
              <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
                <Pressable
                  accessibilityRole="button"
                  style={styles.secondaryBtn}
                  onPress={() => setEditModal(null)}
                >
                  <Text style={styles.secondaryBtnText}>Cancel</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  style={styles.primaryBtn}
                  disabled={saveMutation.isPending}
                  onPress={() =>
                    saveMutation.mutate({
                      projectId,
                      targetPath: editModal.targetPath,
                      raw: editModal.raw,
                      rationale: `Direct user edit to ${editModal.targetPath}`,
                    })
                  }
                >
                  <Text style={styles.primaryBtnText}>
                    {saveMutation.isPending ? "Saving..." : "Save"}
                  </Text>
                </Pressable>
              </View>
            </View>
          ) : null}
        </Modal.Content>
      </Modal>

      <Modal
        title="New Wiki Page"
        open={newModalOpen}
        onOpenChange={setNewModalOpen}
      >
        <Modal.Content>
          <View style={{ gap: 10 }}>
            <Text style={styles.muted}>Title</Text>
            <TextInput
              style={styles.input}
              value={newTitle}
              onChangeText={setNewTitle}
              placeholder="e.g., Auth Session Architecture"
              placeholderTextColor={theme.colors.foregroundMuted}
            />
            <Text style={styles.muted}>Section</Text>
            <View style={styles.chipRow}>
              {sections.map((sec) => (
                <Pressable
                  key={sec}
                  accessibilityRole="button"
                  style={[
                    styles.chip,
                    newSection === sec && { borderColor: theme.colors.accent },
                  ]}
                  onPress={() => setNewSection(sec)}
                >
                  <Text style={styles.chipText}>{sec}</Text>
                </Pressable>
              ))}
            </View>
            <Text style={styles.muted}>Kind</Text>
            <View style={styles.chipRow}>
              {WIKI_KINDS.map((k) => (
                <Pressable
                  key={k}
                  accessibilityRole="button"
                  style={[styles.chip, newKind === k && { borderColor: theme.colors.accent }]}
                  onPress={() => setNewKind(k)}
                >
                  <Text style={styles.chipText}>{k}</Text>
                </Pressable>
              ))}
            </View>
            <Text style={styles.muted}>One-line summary (shown in HOME.md Wiki Map)</Text>
            <TextInput
              style={styles.input}
              value={newSummary}
              onChangeText={setNewSummary}
              placeholder="Concise summary of this page"
              placeholderTextColor={theme.colors.foregroundMuted}
            />
            <Text style={styles.muted}>Referenced file paths (comma-separated, optional)</Text>
            <TextInput
              style={styles.input}
              value={newRefs}
              onChangeText={setNewRefs}
              placeholder="e.g., api/src/auth.ts, web/login.tsx"
              placeholderTextColor={theme.colors.foregroundMuted}
            />
            <Text style={styles.muted}>Markdown content</Text>
            <TextInput
              style={[styles.monoInput, { minHeight: 140 }]}
              multiline
              value={newBody}
              onChangeText={setNewBody}
              placeholder="Write structured project knowledge here..."
              placeholderTextColor={theme.colors.foregroundMuted}
            />
            <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
              <Pressable
                accessibilityRole="button"
                style={styles.secondaryBtn}
                onPress={() => setNewModalOpen(false)}
              >
                <Text style={styles.secondaryBtnText}>Cancel</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                style={styles.primaryBtn}
                disabled={saveMutation.isPending}
                onPress={() => {
                  const slug = slugifyTitle(newTitle);
                  if (!newTitle.trim() || !slug) {
                    toast.error("Please enter a valid page title.");
                    return;
                  }
                  const refs = newRefs
                    .split(",")
                    .map((s) => s.trim())
                    .filter(Boolean);
                  saveMutation.mutate({
                    projectId,
                    targetPath: `${newSection}/${slug}`,
                    title: newTitle.trim(),
                    section: newSection,
                    kind: newKind,
                    summary: newSummary.trim(),
                    refs,
                    body: newBody,
                    rationale: `Created wiki page ${newSection}/${slug}`,
                  });
                }}
              >
                <Text style={styles.primaryBtnText}>Create Page</Text>
              </Pressable>
            </View>
          </View>
        </Modal.Content>
      </Modal>
    </View>
  );
}
