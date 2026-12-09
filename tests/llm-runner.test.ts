import type { PaseoApi } from "@getpaseo/client";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  BACKGROUND_SYSTEM_DIRECTIVE,
  extractJsonPayload,
  runBackgroundJsonPrompt,
} from "../server/llm-runner.js";

describe("llm-runner", () => {
  const SampleSchema = z.object({
    summary: z.string(),
    items: z.array(z.string()),
  });

  it("parses raw, fenced, and prose-wrapped JSON payloads", () => {
    expect(
      extractJsonPayload('{"summary":"raw","items":["a"]}', SampleSchema),
    ).toEqual({ summary: "raw", items: ["a"] });

    expect(
      extractJsonPayload('```json\n{"summary":"fenced","items":["b"]}\n```', SampleSchema),
    ).toEqual({ summary: "fenced", items: ["b"] });

    expect(
      extractJsonPayload('Here is the result:\n{"summary":"wrapped","items":[]}\nDone.', SampleSchema),
    ).toEqual({ summary: "wrapped", items: [] });

    expect(() => extractJsonPayload("not valid json at all", SampleSchema)).toThrow(
      /Failed to parse structured JSON/,
    );
  });

  it("omits toolPolicy when creating background helper agents so providers like mistral-vibe succeed", async () => {
    const createAgentCalls: unknown[] = [];
    const archiveAgent = vi.fn(async () => ({ archivedAt: "2026-12-09T00:00:00Z" }));
    const archiveWorkspace = vi.fn(async () => ({
      requestId: "r1",
      workspaceId: "wks_bg",
      archivedAt: "2026-12-09T00:00:00Z",
      error: null,
    }));

    const fakePaseo = {
      workspaces: {
        create: vi.fn(async () => ({
          id: "wks_bg",
          agents: {
            create: vi.fn(async (opts: unknown) => {
              createAgentCalls.push(opts);
              return {
                id: "agt_bg",
                waitForFinish: async () => ({
                  status: "idle" as const,
                  final: null,
                  error: null,
                  lastMessage: '```json\n{"summary":"ok","items":["x"]}\n```',
                }),
              };
            }),
          },
          archive: archiveWorkspace,
        })),
      },
      agents: {
        ref: vi.fn(() => ({ archive: archiveAgent })),
      },
    } as unknown as PaseoApi;

    const result = await runBackgroundJsonPrompt({
      paseo: fakePaseo,
      cwd: process.cwd(),
      title: "[Project Memory] Test",
      model: "mistral-vibe/deepseek-v4-1-flash-1017",
      prompt: "Extract JSON",
      schema: SampleSchema,
    });

    expect(result).toEqual({ summary: "ok", items: ["x"] });
    expect(createAgentCalls).toHaveLength(1);
    const call = createAgentCalls[0] as { config: Record<string, unknown>; prompt: string };
    expect(call.config.provider).toBe("mistral-vibe/deepseek-v4-1-flash-1017");
    expect(call.config.systemPrompt).toBe(BACKGROUND_SYSTEM_DIRECTIVE);
    expect(call.prompt).toContain(BACKGROUND_SYSTEM_DIRECTIVE);
    expect(call.prompt).toContain("Extract JSON");
    expect(call.config).not.toHaveProperty("toolPolicy");
    expect(archiveAgent).toHaveBeenCalledTimes(1);
    expect(archiveWorkspace).toHaveBeenCalledTimes(1);
  });
});
