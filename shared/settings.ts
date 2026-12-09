import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import {
  DEFAULT_EXTRACT_DEBOUNCE_SEC,
  DEFAULT_HOME_MAX_LINES,
  DEFAULT_STALENESS_DAYS,
} from "./constants.js";
import { RiskPolicyModeSchema } from "./schemas.js";

export const GeneralSettingsSchema = z.object({
  defaultModel: z.string().nullable().default(null),
  autoExtract: z.boolean().default(true),
  extractIdleDebounceSec: z.number().int().min(5).max(300).default(DEFAULT_EXTRACT_DEBOUNCE_SEC),
  defaultRiskMode: RiskPolicyModeSchema.default("balanced"),
  homeMaxLines: z.number().int().min(50).max(500).default(DEFAULT_HOME_MAX_LINES),
  stalenessDays: z.number().int().min(7).max(365).default(DEFAULT_STALENESS_DAYS),
  acpContextBridge: z.boolean().default(true),
  acpExtraProviders: z.string().default(""),
});

export type GeneralSettings = z.infer<typeof GeneralSettingsSchema>;

export const generalSettings = defineSettings({
  id: "general",
  scope: "host",
  version: 1,
  schema: GeneralSettingsSchema,
});
