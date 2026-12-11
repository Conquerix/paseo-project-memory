import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import {
  CuratorRunReportSchema,
  CuratorScheduleSchema,
  InboxItemSchema,
  MemoryEventSchema,
  PersonaSchema,
  ProjectConfigSchema,
  ProjectOverviewSchema,
  ProviderModelOptionSchema,
  RiskPolicyModeSchema,
  SearchHitSchema,
  TeamSyncConfigSchema,
  TeamSyncStateSchema,
  WikiFrontmatterSchema,
  WikiKindSchema,
  WikiPageDetailSchema,
  WikiPageSummarySchema,
  WikiStatusSchema,
} from "./schemas.js";

export const listProjectsRpc = defineRpc({
  name: "projects.list",
  input: z.object({}),
  output: z.object({
    projects: z.array(ProjectOverviewSchema),
  }),
});

export const getProjectRpc = defineRpc({
  name: "project.get",
  input: z.object({
    projectId: z.string().min(1),
  }),
  output: z.object({
    config: ProjectConfigSchema,
    instructions: z.string(),
    sections: z.array(z.string()),
  }),
});

export const updateProjectConfigRpc = defineRpc({
  name: "project.update_config",
  input: z.object({
    projectId: z.string().min(1),
    patch: z.object({
      displayName: z.string().optional(),
      rootPath: z.string().optional(),
      defaultPersonaId: z.string().nullable().optional(),
      riskMode: RiskPolicyModeSchema.optional(),
      autoExtract: z.boolean().optional(),
      extractionModel: z.string().nullable().optional(),
      curatorModel: z.string().nullable().optional(),
      customSections: z.array(z.string()).optional(),
      homeMaxLines: z.number().int().min(50).max(500).optional(),
      curator: CuratorScheduleSchema.partial().optional(),
      sync: TeamSyncConfigSchema.partial().optional(),
    }),
  }),
  output: z.object({
    config: ProjectConfigSchema,
  }),
});

export const saveInstructionsRpc = defineRpc({
  name: "project.save_instructions",
  input: z.object({
    projectId: z.string().min(1),
    instructions: z.string(),
  }),
  output: z.object({
    saved: z.boolean(),
    instructions: z.string(),
  }),
});

export const listWikiRpc = defineRpc({
  name: "wiki.list",
  input: z.object({
    projectId: z.string().min(1),
    includeArchived: z.boolean().optional(),
  }),
  output: z.object({
    sections: z.array(z.string()),
    homeRaw: z.string(),
    homeLineCount: z.number().int().nonnegative(),
    homeMaxLines: z.number().int().positive(),
    pages: z.array(WikiPageSummarySchema),
  }),
});

export const readWikiPageRpc = defineRpc({
  name: "wiki.read",
  input: z.object({
    projectId: z.string().min(1),
    key: z.string().min(1),
  }),
  output: z.object({
    page: WikiPageDetailSchema.nullable(),
    homeRaw: z.string().optional(),
  }),
});

export const searchWikiRpc = defineRpc({
  name: "wiki.search",
  input: z.object({
    projectId: z.string().min(1),
    query: z.string(),
    section: z.string().optional(),
    kind: WikiKindSchema.optional(),
    status: WikiStatusSchema.optional(),
    limit: z.number().int().min(1).max(50).optional(),
  }),
  output: z.object({
    hits: z.array(SearchHitSchema),
  }),
});

export const saveWikiDirectRpc = defineRpc({
  name: "wiki.save_direct",
  input: z.object({
    projectId: z.string().min(1),
    targetPath: z.string().min(1),
    raw: z.string().optional(),
    title: z.string().min(1).optional(),
    section: z.string().min(1).optional(),
    kind: WikiKindSchema.optional(),
    summary: z.string().optional(),
    tags: z.array(z.string()).optional(),
    refs: z.array(z.string()).optional(),
    body: z.string().optional(),
    pinned: z.boolean().optional(),
    status: WikiStatusSchema.optional(),
    rationale: z.string().optional(),
  }),
  output: z.object({
    saved: z.boolean(),
    key: z.string(),
    frontmatter: WikiFrontmatterSchema.optional(),
  }),
});

export const rebuildWikiIndexRpc = defineRpc({
  name: "wiki.rebuild_index",
  input: z.object({
    projectId: z.string().min(1),
  }),
  output: z.object({
    indexedPages: z.number().int().nonnegative(),
    indexedSessions: z.number().int().nonnegative().optional(),
    indexedEntries: z.number().int().nonnegative().optional(),
  }),
});

export const listInboxRpc = defineRpc({
  name: "inbox.list",
  input: z.object({
    projectId: z.string().optional(),
  }),
  output: z.object({
    pending: z.array(InboxItemSchema),
    history: z.array(InboxItemSchema),
  }),
});

export const inboxCountsRpc = defineRpc({
  name: "inbox.counts",
  input: z.object({}),
  output: z.object({
    totalPending: z.number().int().nonnegative(),
    byProject: z.record(z.string(), z.number().int().nonnegative()),
  }),
});

export const approveInboxItemRpc = defineRpc({
  name: "inbox.approve",
  input: z.object({
    projectId: z.string().min(1),
    itemId: z.string().min(1),
    editedRaw: z.string().optional(),
  }),
  output: z.object({
    item: InboxItemSchema,
  }),
});

export const rejectInboxItemRpc = defineRpc({
  name: "inbox.reject",
  input: z.object({
    projectId: z.string().min(1),
    itemId: z.string().min(1),
  }),
  output: z.object({
    item: InboxItemSchema,
  }),
});

export const undoInboxItemRpc = defineRpc({
  name: "inbox.undo",
  input: z.object({
    projectId: z.string().min(1),
    itemId: z.string().min(1),
  }),
  output: z.object({
    item: InboxItemSchema,
  }),
});

export const listPersonasRpc = defineRpc({
  name: "personas.list",
  input: z.object({}),
  output: z.object({
    personas: z.array(PersonaSchema),
  }),
});

export const savePersonaRpc = defineRpc({
  name: "personas.save",
  input: z.object({
    id: z.string().min(1),
    name: z.string().min(1),
    description: z.string().default(""),
    instructions: z.string().default(""),
  }),
  output: z.object({
    persona: PersonaSchema,
  }),
});

export const deletePersonaRpc = defineRpc({
  name: "personas.delete",
  input: z.object({
    id: z.string().min(1),
  }),
  output: z.object({
    deleted: z.boolean(),
  }),
});

export const runCuratorNowRpc = defineRpc({
  name: "curator.run_now",
  input: z.object({
    projectId: z.string().min(1),
    mode: z.enum(["audit", "restructure"]).optional(),
  }),
  output: z.object({
    report: CuratorRunReportSchema,
  }),
});

export const rebuildHomeRpc = defineRpc({
  name: "wiki.rebuild_home",
  input: z.object({
    projectId: z.string().min(1),
  }),
  output: z.object({
    item: InboxItemSchema,
  }),
});

export const listCuratorHistoryRpc = defineRpc({
  name: "curator.history",
  input: z.object({
    projectId: z.string().min(1),
  }),
  output: z.object({
    reports: z.array(CuratorRunReportSchema),
  }),
});

export const listModelsRpc = defineRpc({
  name: "models.list",
  input: z.object({}),
  output: z.object({
    models: z.array(ProviderModelOptionSchema),
  }),
});

export const quickRememberRpc = defineRpc({
  name: "memory.quick_remember",
  input: z.object({
    projectId: z.string().min(1),
    text: z.string().min(1),
    agentId: z.string().optional(),
    workspaceId: z.string().optional(),
  }),
  output: z.object({
    status: z.enum(["applied", "pending"]),
    item: InboxItemSchema,
  }),
});

export const refreshActiveContextsRpc = defineRpc({
  name: "memory.refresh_active_contexts",
  input: z.object({}),
  output: z.object({
    refreshed: z.number().int().nonnegative(),
  }),
});

export const getTeamSyncStatusRpc = defineRpc({
  name: "sync.status",
  input: z.object({
    projectId: z.string().min(1),
  }),
  output: z.object({
    config: TeamSyncConfigSchema,
    state: TeamSyncStateSchema,
  }),
});

export const runTeamSyncNowRpc = defineRpc({
  name: "sync.run_now",
  input: z.object({
    projectId: z.string().min(1),
  }),
  output: z.object({
    state: TeamSyncStateSchema,
  }),
});

export const allowlistSyncFindingRpc = defineRpc({
  name: "sync.allowlist_finding",
  input: z.object({
    projectId: z.string().min(1),
    fingerprint: z.string().min(1),
  }),
  output: z.object({
    config: TeamSyncConfigSchema,
    state: TeamSyncStateSchema,
  }),
});

export const memoryEventsSubscription = defineSubscription({
  name: "memory.events",
  input: z.object({}),
  event: MemoryEventSchema,
});
