import { z } from "zod";
import {
  DEFAULT_HOME_MAX_LINES,
  DEFAULT_SYNC_BRANCH,
  DEFAULT_SYNC_EXCLUDED_SECTIONS,
  DEFAULT_SYNC_INTERVAL_MIN,
} from "./constants.js";

export const WikiKindSchema = z.enum([
  "fact",
  "decision",
  "constraint",
  "preference",
  "entity",
  "workflow",
  "open_question",
  "episode",
]);
export type WikiKind = z.infer<typeof WikiKindSchema>;

export const WikiStatusSchema = z.enum(["active", "superseded", "archived"]);
export type WikiStatus = z.infer<typeof WikiStatusSchema>;

export const ConfidenceLevelSchema = z.enum(["high", "medium", "low"]);
export type ConfidenceLevel = z.infer<typeof ConfidenceLevelSchema>;

export const RiskLevelSchema = z.enum(["low", "high"]);
export type RiskLevel = z.infer<typeof RiskLevelSchema>;

export const RiskPolicyModeSchema = z.enum(["strict", "balanced", "relaxed", "full_auto"]);
export type RiskPolicyMode = z.infer<typeof RiskPolicyModeSchema>;

export const RISK_POLICY_OPTIONS: ReadonlyArray<{
  value: RiskPolicyMode;
  label: string;
  selectLabel: string;
  hint: string;
}> = [
  {
    value: "balanced",
    label: "Balanced",
    selectLabel: "Balanced (Recommended)",
    hint: "Auto-applies low-risk notes with 1-click Undo; holds HOME.md, instructions, decisions, pinned pages, large rewrites, retirements, and secrets in Inbox.",
  },
  {
    value: "strict",
    label: "Strict",
    selectLabel: "Strict (Approve all writes)",
    hint: "Requires manual approval in Memory Inbox for every memory proposal.",
  },
  {
    value: "relaxed",
    label: "Relaxed",
    selectLabel: "Relaxed (Gate secrets, pinned, retirements & contradictions)",
    hint: "Auto-applies most updates including HOME.md and decisions; gates secrets, instructions, pinned pages, retirements, supersedes, merges, and contradictions.",
  },
  {
    value: "full_auto",
    label: "Full Auto",
    selectLabel: "Full Auto (Auto-apply all wiki writes; gate secrets & instructions only)",
    hint: "Auto-applies every wiki mutation immediately with 1-click Undo (including HOME.md rebuilds, decisions, merges, and retirements); still gates potential secrets and INSTRUCTIONS.md.",
  },
];

export const ActorTypeSchema = z.enum(["agent", "extractor", "curator", "user"]);
export type ActorType = z.infer<typeof ActorTypeSchema>;

export const SourceRefSchema = z.object({
  agentId: z.string().optional(),
  workspaceId: z.string().optional(),
  turnId: z.string().optional(),
  fromSeq: z.number().int().nonnegative().optional(),
  toSeq: z.number().int().nonnegative().optional(),
  actor: ActorTypeSchema,
  timestamp: z.string(),
});
export type SourceRef = z.infer<typeof SourceRefSchema>;

export const WikiFrontmatterSchema = z.object({
  title: z.string().min(1),
  section: z.string().min(1),
  kind: WikiKindSchema,
  status: WikiStatusSchema.default("active"),
  pinned: z.boolean().default(false),
  confidence: ConfidenceLevelSchema.default("medium"),
  summary: z.string().default(""),
  tags: z.array(z.string()).default([]),
  refs: z.array(z.string()).default([]),
  valid_from: z.string(),
  last_verified_at: z.string(),
  superseded_by: z.string().nullable().default(null),
  sources: z.array(SourceRefSchema).default([]),
});
export type WikiFrontmatter = z.infer<typeof WikiFrontmatterSchema>;

export const WikiPageSummarySchema = z.object({
  key: z.string(),
  slug: z.string(),
  frontmatter: WikiFrontmatterSchema,
  backlinkCount: z.number().int().nonnegative(),
  driftedRefs: z.array(z.string()),
});
export type WikiPageSummary = z.infer<typeof WikiPageSummarySchema>;

export const WikiPageDetailSchema = WikiPageSummarySchema.extend({
  body: z.string(),
  raw: z.string(),
  links: z.array(z.string()),
  backlinks: z.array(WikiPageSummarySchema),
});
export type WikiPageDetail = z.infer<typeof WikiPageDetailSchema>;

export const PersonaSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().default(""),
  instructions: z.string().default(""),
  builtIn: z.boolean().default(false),
  updatedAt: z.string(),
});
export type Persona = z.infer<typeof PersonaSchema>;

export const CuratorCadenceSchema = z.enum([
  "every_6h",
  "every_12h",
  "daily",
  "weekly",
  "custom_cron",
]);
export type CuratorCadence = z.infer<typeof CuratorCadenceSchema>;

export const CuratorScheduleSchema = z.object({
  enabled: z.boolean().default(false),
  cadence: CuratorCadenceSchema.default("daily"),
  hourUtc: z.number().int().min(0).max(23).default(3),
  weekdayUtc: z.number().int().min(0).max(6).default(1),
  cron: z.string().optional(),
  lastRunAt: z.string().nullable().default(null),
  lastStatus: z.enum(["ok", "error"]).optional(),
  lastSummary: z.string().optional(),
});
export type CuratorSchedule = z.infer<typeof CuratorScheduleSchema>;

export const TeamSyncFindingSchema = z.object({
  filePath: z.string(),
  ruleId: z.string(),
  label: z.string(),
  line: z.number().int().positive(),
  excerpt: z.string(),
  fingerprint: z.string(),
});
export type TeamSyncFinding = z.infer<typeof TeamSyncFindingSchema>;

export const TeamSyncBlockedFileSchema = z.object({
  filePath: z.string(),
  findings: z.array(TeamSyncFindingSchema),
});
export type TeamSyncBlockedFile = z.infer<typeof TeamSyncBlockedFileSchema>;

export const TeamSyncConflictSchema = z.object({
  filePath: z.string(),
  inboxItemId: z.string(),
  detectedAt: z.string(),
});
export type TeamSyncConflict = z.infer<typeof TeamSyncConflictSchema>;

export const TeamSyncStatusKindSchema = z.enum([
  "idle",
  "ok",
  "blocked",
  "conflict",
  "error",
]);
export type TeamSyncStatusKind = z.infer<typeof TeamSyncStatusKindSchema>;

export const TeamSyncConfigSchema = z.object({
  enabled: z.boolean().default(false),
  remoteUrl: z.string().default(""),
  branch: z.string().min(1).default(DEFAULT_SYNC_BRANCH),
  syncInstructions: z.boolean().default(true),
  excludedSections: z
    .array(z.string())
    .default(() => [...DEFAULT_SYNC_EXCLUDED_SECTIONS]),
  autoSync: z.boolean().default(true),
  intervalMin: z.number().int().min(1).max(1440).default(DEFAULT_SYNC_INTERVAL_MIN),
  allowlistedFingerprints: z.array(z.string()).default([]),
});
export type TeamSyncConfig = z.infer<typeof TeamSyncConfigSchema>;

export const TeamSyncStateSchema = z.object({
  lastSyncedAt: z.string().nullable().default(null),
  lastRemoteCommit: z.string().nullable().default(null),
  lastStatus: TeamSyncStatusKindSchema.default("idle"),
  lastSummary: z.string().default(""),
  lastError: z.string().nullable().default(null),
  pulledCount: z.number().int().nonnegative().default(0),
  pushedCount: z.number().int().nonnegative().default(0),
  blockedFiles: z.array(TeamSyncBlockedFileSchema).default([]),
  conflicts: z.array(TeamSyncConflictSchema).default([]),
  baseHashes: z.record(z.string(), z.string()).default({}),
  localSources: z.record(z.string(), z.array(SourceRefSchema)).default({}),
});
export type TeamSyncState = z.infer<typeof TeamSyncStateSchema>;

export const ProjectConfigSchema = z.object({
  projectId: z.string().min(1),
  displayName: z.string().optional(),
  rootPath: z.string().optional(),
  defaultPersonaId: z.string().nullable().default(null),
  riskMode: RiskPolicyModeSchema.default("balanced"),
  autoExtract: z.boolean().default(true),
  extractionModel: z.string().nullable().default(null),
  curatorModel: z.string().nullable().default(null),
  customSections: z.array(z.string()).default([]),
  homeMaxLines: z.number().int().min(50).max(500).default(DEFAULT_HOME_MAX_LINES),
  curator: CuratorScheduleSchema.default(() => ({
    enabled: false,
    cadence: "daily" as const,
    hourUtc: 3,
    weekdayUtc: 1,
    lastRunAt: null,
  })),
  sync: TeamSyncConfigSchema.default(() => ({
    enabled: false,
    remoteUrl: "",
    branch: DEFAULT_SYNC_BRANCH,
    syncInstructions: true,
    excludedSections: [...DEFAULT_SYNC_EXCLUDED_SECTIONS],
    autoSync: true,
    intervalMin: DEFAULT_SYNC_INTERVAL_MIN,
    allowlistedFingerprints: [],
  })),
});
export type ProjectConfig = z.infer<typeof ProjectConfigSchema>;

export const DiffLineSchema = z.object({
  type: z.enum(["context", "add", "remove"]),
  line: z.string(),
});
export type DiffLine = z.infer<typeof DiffLineSchema>;

export const MutationActionSchema = z.enum([
  "create",
  "update",
  "supersede",
  "retire",
  "update_home",
  "update_instructions",
  "merge",
]);
export type MutationAction = z.infer<typeof MutationActionSchema>;

export const ExtraTargetSchema = z.object({
  path: z.string(),
  beforeRaw: z.string().nullable(),
  afterRaw: z.string(),
});
export type ExtraTarget = z.infer<typeof ExtraTargetSchema>;

export const InboxItemStatusSchema = z.enum(["pending", "applied", "rejected", "undone"]);
export type InboxItemStatus = z.infer<typeof InboxItemStatusSchema>;

export const InboxItemSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  projectName: z.string(),
  createdAt: z.string(),
  resolvedAt: z.string().optional(),
  status: InboxItemStatusSchema,
  risk: RiskLevelSchema,
  riskReasons: z.array(z.string()),
  action: MutationActionSchema,
  targetPath: z.string(),
  title: z.string(),
  rationale: z.string(),
  source: SourceRefSchema,
  beforeRaw: z.string().nullable(),
  afterRaw: z.string(),
  diff: z.array(DiffLineSchema),
  extraTargets: z.array(ExtraTargetSchema).default([]),
});
export type InboxItem = z.infer<typeof InboxItemSchema>;

export const CuratorRunReportSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  trigger: z.enum(["manual", "scheduled"]),
  mode: z.enum(["audit", "restructure"]).default("audit"),
  startedAt: z.string(),
  finishedAt: z.string(),
  status: z.enum(["ok", "error"]),
  summary: z.string(),
  driftedPages: z.array(z.string()),
  stalePages: z.array(z.string()),
  brokenLinkCount: z.number().int().nonnegative().default(0),
  duplicateClusterCount: z.number().int().nonnegative().default(0),
  weakStructureCount: z.number().int().nonnegative().default(0),
  homeRebuilt: z.boolean().default(false),
  autoAppliedCount: z.number().int().nonnegative(),
  pendingApprovalCount: z.number().int().nonnegative(),
  error: z.string().optional(),
});
export type CuratorRunReport = z.infer<typeof CuratorRunReportSchema>;

export const SearchHitSchema = z.object({
  key: z.string(),
  title: z.string(),
  section: z.string(),
  kind: WikiKindSchema,
  status: WikiStatusSchema,
  pinned: z.boolean(),
  summary: z.string(),
  score: z.number(),
  snippet: z.string(),
  driftedRefs: z.array(z.string()),
});
export type SearchHit = z.infer<typeof SearchHitSchema>;

export const ProjectOverviewSchema = z.object({
  projectId: z.string(),
  displayName: z.string(),
  rootPath: z.string(),
  kind: z.string(),
  pageCount: z.number().int().nonnegative(),
  pendingInboxCount: z.number().int().nonnegative(),
  driftedPageCount: z.number().int().nonnegative(),
  defaultPersonaId: z.string().nullable(),
  riskMode: RiskPolicyModeSchema,
  curatorEnabled: z.boolean(),
  lastCuratorRunAt: z.string().nullable(),
  hasInstructions: z.boolean().default(false),
  instructionsPreview: z.string().default(""),
  syncEnabled: z.boolean().default(false),
  syncStatus: TeamSyncStatusKindSchema.default("idle"),
  lastSyncedAt: z.string().nullable().default(null),
});
export type ProjectOverview = z.infer<typeof ProjectOverviewSchema>;

export const ProviderModelOptionSchema = z.object({
  value: z.string(),
  label: z.string(),
  provider: z.string(),
  modelId: z.string(),
  isDefault: z.boolean().default(false),
});
export type ProviderModelOption = z.infer<typeof ProviderModelOptionSchema>;

export const MemoryEventSchema = z.object({
  type: z.enum([
    "inbox_changed",
    "wiki_changed",
    "personas_changed",
    "curator_changed",
    "sync_changed",
  ]),
  projectId: z.string().optional(),
});
export type MemoryEvent = z.infer<typeof MemoryEventSchema>;
