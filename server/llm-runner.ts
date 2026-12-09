import type { PaseoApi } from "@getpaseo/client";
import { stat } from "node:fs/promises";
import os from "node:os";
import type { z } from "zod";
import { INTERNAL_AGENT_LABEL } from "../shared/constants.js";
import type { ProviderModelOption } from "../shared/schemas.js";

async function resolveExistingDirectory(candidate: string): Promise<string> {
  if (candidate && candidate.trim()) {
    try {
      const info = await stat(candidate);
      if (info.isDirectory()) return candidate;
    } catch {
      // fall through
    }
  }
  return os.homedir();
}

export async function listAvailableProviderModels(
  paseo: PaseoApi,
): Promise<ProviderModelOption[]> {
  const available = await paseo.providers.listAvailable();
  const enabledProviders = available.providers.filter((p) => p.available);

  const options: ProviderModelOption[] = [];

  for (const entry of enabledProviders) {
    try {
      const modelsResult = await paseo.providers.listModels(entry.provider);
      const models = modelsResult.models ?? [];
      if (models.length === 0) {
        options.push({
          value: entry.provider,
          label: entry.provider,
          provider: entry.provider,
          modelId: "",
          isDefault: false,
        });
        continue;
      }
      for (const model of models) {
        if (model.isSelectable === false) continue;
        const value = `${entry.provider}/${model.id}`;
        options.push({
          value,
          label: `${entry.provider}: ${model.label || model.id}`,
          provider: entry.provider,
          modelId: model.id,
          isDefault: Boolean(model.isDefault),
        });
      }
    } catch (error) {
      console.error(`[project-memory] listModels failed for ${entry.provider}`, error);
    }
  }

  return options;
}

export async function resolveBackgroundModel(
  paseo: PaseoApi,
  preferredModel: string | null | undefined,
): Promise<string | null> {
  if (preferredModel && preferredModel.trim()) {
    return preferredModel.trim();
  }

  const options = await listAvailableProviderModels(paseo);
  if (options.length === 0) {
    return null;
  }

  const preferred =
    options.find((m) => m.modelId.includes("flash") && m.isDefault) ??
    options.find((m) => m.modelId.includes("flash")) ??
    options.find((m) => m.isDefault) ??
    options[0];

  return preferred?.value ?? null;
}

export function extractJsonPayload<T>(rawText: string, schema: z.ZodType<T>): T {
  const trimmed = rawText.trim();
  const candidates: string[] = [trimmed];

  const fenceMatch = /```(?:json)?\s*\n([\s\S]*?)\n```/i.exec(trimmed);
  if (fenceMatch?.[1]) {
    candidates.unshift(fenceMatch[1].trim());
  }

  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }

  let lastError: unknown = null;
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      return schema.parse(parsed);
    } catch (error) {
      lastError = error;
    }
  }

  throw new Error(
    `Failed to parse structured JSON from background agent output: ${
      lastError instanceof Error ? lastError.message : String(lastError)
    }`,
  );
}

export const BACKGROUND_SYSTEM_DIRECTIVE =
  "You are a background memory helper. Do NOT call any tools, shell commands, or file edits. Return ONLY valid JSON matching the requested schema.";

export async function runBackgroundJsonPrompt<T>(params: {
  paseo: PaseoApi;
  cwd: string;
  title: string;
  model: string;
  prompt: string;
  schema: z.ZodType<T>;
  timeoutMs?: number;
}): Promise<T> {
  const { paseo, cwd, title, model, prompt, schema, timeoutMs = 180_000 } = params;
  const safeCwd = await resolveExistingDirectory(cwd);

  const workspace = await paseo.workspaces.create({
    source: { kind: "directory", path: safeCwd },
    background: true,
    title,
  });

  let agentId: string | null = null;
  try {
    // ACP providers do not receive config.systemPrompt, so embed the directive
    // at the top of the prompt as well as in config.systemPrompt.
    const fullPrompt = `${BACKGROUND_SYSTEM_DIRECTIVE}\n\n${prompt}`;
    const agent = await workspace.agents.create({
      config: {
        provider: model,
        systemPrompt: BACKGROUND_SYSTEM_DIRECTIVE,
      },
      title,
      labels: {
        [INTERNAL_AGENT_LABEL]: "true",
      },
      prompt: fullPrompt,
    });
    agentId = agent.id;

    const result = await agent.waitForFinish(timeoutMs);
    if (result.status !== "idle") {
      throw new Error(
        `Background memory agent ended with status=${result.status}: ${result.error ?? "unknown error"}`,
      );
    }
    if (!result.lastMessage) {
      throw new Error("Background memory agent produced an empty response.");
    }

    return extractJsonPayload(result.lastMessage, schema);
  } finally {
    if (agentId) {
      await paseo.agents.ref(agentId).archive().catch(() => {});
    }
    await workspace.archive().catch(() => {});
  }
}
