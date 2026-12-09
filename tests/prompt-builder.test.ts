import { describe, expect, it } from "vitest";
import {
  buildProjectSystemPrompt,
  isCapturePausedMetadata,
  resolveChosenPersonaId,
  truncateHomeBrief,
} from "../server/prompt-builder.js";
import { META_CAPTURE_PAUSED, META_PERSONA_ID } from "../shared/constants.js";
import type { Persona, ProjectConfig } from "../shared/schemas.js";

function makeConfig(overrides: Partial<ProjectConfig> = {}): ProjectConfig {
  return {
    projectId: "prj_test",
    displayName: "Novel Project",
    rootPath: "/tmp/novel",
    defaultPersonaId: null,
    riskMode: "balanced",
    autoExtract: true,
    extractionModel: null,
    curatorModel: null,
    customSections: [],
    homeMaxLines: 200,
    curator: {
      enabled: false,
      cadence: "daily",
      hourUtc: 3,
      weekdayUtc: 1,
      lastRunAt: null,
    },
    sync: {
      enabled: false,
      remoteUrl: "",
      branch: "main",
      syncInstructions: true,
      excludedSections: ["episodes", "personal"],
      autoSync: true,
      intervalMin: 10,
      allowlistedFingerprints: [],
    },
    ...overrides,
  };
}

describe("prompt-builder", () => {
  it("keeps persona, project instructions, and HOME.md cleanly separated", () => {
    const persona: Persona = {
      id: "editor",
      name: "Editor",
      description: "Prose editor",
      instructions: "Focus on clarity and continuity.",
      builtIn: true,
      updatedAt: "2026-12-09T00:00:00.000Z",
    };

    const prompt = buildProjectSystemPrompt({
      projectName: "Novel Project",
      projectConfig: makeConfig(),
      persona,
      instructions: "Keep historical facts accurate to 1920s Paris.",
      homeRaw: "# Novel Project\n\nProtagonist is Claire.",
      capturePaused: false,
    });

    const personaIdx = prompt.indexOf("## Active Persona: Editor");
    const instructionsIdx = prompt.indexOf("## Project Instructions");
    const homeIdx = prompt.indexOf("## Project Wiki Brief (HOME.md)");
    const rulesIdx = prompt.indexOf("## Wiki Memory Guidelines");

    expect(personaIdx).toBeGreaterThan(-1);
    expect(instructionsIdx).toBeGreaterThan(personaIdx);
    expect(homeIdx).toBeGreaterThan(instructionsIdx);
    expect(rulesIdx).toBeGreaterThan(homeIdx);
    expect(prompt).toContain("Focus on clarity and continuity.");
    expect(prompt).toContain("1920s Paris");
    expect(prompt).toContain("Protagonist is Claire.");
    expect(prompt).toContain("wiki_get_context");
  });

  it("instructs agent not to write when capturePaused is true", () => {
    const prompt = buildProjectSystemPrompt({
      projectName: "Repo Project",
      projectConfig: makeConfig(),
      persona: null,
      instructions: "",
      homeRaw: "# Repo Project",
      capturePaused: true,
    });

    expect(prompt).toContain("Off-the-record");
    expect(prompt).toContain("do NOT propose or write wiki changes");
    expect(prompt).not.toContain("## Active Persona");
    expect(prompt).not.toContain("## Project Instructions");
  });

  it("enforces HOME.md line and char budget", () => {
    const lines = Array.from({ length: 260 }, (_, idx) => `Line ${idx + 1}`);
    const { text, truncated } = truncateHomeBrief(lines.join("\n"), 200, 16000);
    expect(truncated).toBe(true);
    expect(text.split("\n").length).toBe(200);
  });

  it("resolves persona overrides and capture paused flags consistently", () => {
    expect(resolveChosenPersonaId({}, "architect")).toBe("architect");
    expect(resolveChosenPersonaId({ [META_PERSONA_ID]: "editor" }, "architect")).toBe("editor");
    expect(resolveChosenPersonaId({ [META_PERSONA_ID]: "" }, "architect")).toBeNull();
    expect(isCapturePausedMetadata({})).toBe(false);
    expect(isCapturePausedMetadata({ [META_CAPTURE_PAUSED]: true })).toBe(true);
  });
});
