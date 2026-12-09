import type { PaseoApi } from "@getpaseo/client";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ACP_CONTEXT_URI,
  ACP_MEMORY_BLOCK_END,
  ACP_MEMORY_BLOCK_START,
} from "../shared/constants.js";
import {
  AcpBridgeManager,
  detectAcpBridgeNeed,
  hashContextPrompt,
  parseExtraProviders,
} from "../server/acp-bridge.js";
import { PluginPaths } from "../server/paths.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

function spawnInteractiveBridge(options: {
  scriptPath: string;
  contextFile: string;
  childScriptPath: string;
  childArgs?: string[];
  extraEnv?: Record<string, string | undefined>;
}) {
  const env = { ...process.env } as Record<string, string>;
  if (options.extraEnv) {
    for (const [k, v] of Object.entries(options.extraEnv)) {
      if (v === undefined) {
        delete env[k];
      } else {
        env[k] = v;
      }
    }
  }

  const child = spawn(
    process.execPath,
    [
      options.scriptPath,
      "--context",
      options.contextFile,
      "--",
      process.execPath,
      options.childScriptPath,
      ...(options.childArgs ?? []),
    ],
    {
      stdio: ["pipe", "pipe", "pipe"],
      env,
    },
  );

  const lines: string[] = [];
  const waiters: Array<() => void> = [];
  let partial = "";
  let stderr = "";

  child.stdout.on("data", (chunk: Buffer) => {
    partial += chunk.toString("utf8");
    let nl = partial.indexOf("\n");
    while (nl !== -1) {
      lines.push(partial.slice(0, nl).trim());
      partial = partial.slice(nl + 1);
      nl = partial.indexOf("\n");
      waiters.shift()?.();
    }
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });

  const exitPromise = new Promise<number | null>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => resolve(code));
  });

  return {
    send(msg: unknown) {
      const raw = typeof msg === "string" ? msg : JSON.stringify(msg);
      child.stdin.write(`${raw}\n`);
    },
    async waitForCount(n: number) {
      while (lines.length < n) {
        await new Promise<void>((resolve) => waiters.push(resolve));
      }
    },
    async finish() {
      child.stdin.end();
      const exitCode = await exitPromise;
      return { stdoutLines: lines.filter(Boolean), stderr, exitCode };
    },
  };
}

describe("ACP bridge detection & target resolution", () => {
  it("detects custom extends='acp', built-in copilot, extra providers, and skips unsupported launchWrap", () => {
    expect(parseExtraProviders(" foo , bar\nfoo ")).toEqual(new Set(["foo", "bar"]));

    expect(
      detectAcpBridgeNeed({
        providerId: "mistral-vibe",
        snapshotEntry: { provider: "mistral-vibe", source: "custom", launchWrap: true },
        customConfig: { extends: "acp", command: ["vibe-acp"] },
        extraProviders: new Set(),
      }),
    ).toEqual({ needed: true, targetCommand: ["vibe-acp"] });

    expect(
      detectAcpBridgeNeed({
        providerId: "copilot",
        snapshotEntry: { provider: "copilot", source: "builtin", launchWrap: true },
        extraProviders: new Set(),
      }),
    ).toEqual({ needed: true, targetCommand: undefined });

    expect(
      detectAcpBridgeNeed({
        providerId: "antigravity",
        snapshotEntry: { provider: "antigravity", source: "builtin", launchWrap: true },
        extraProviders: new Set(),
      }),
    ).toEqual({ needed: false, reason: "native_system_prompt_provider" });

    expect(
      detectAcpBridgeNeed({
        providerId: "mistral-vibe",
        snapshotEntry: { provider: "mistral-vibe", source: "custom", launchWrap: false },
        customConfig: { extends: "acp", command: ["vibe-acp"] },
        extraProviders: new Set(),
      }),
    ).toEqual({ needed: false, reason: "launch_wrap_unsupported" });

    expect(
      detectAcpBridgeNeed({
        providerId: "my-acp",
        snapshotEntry: { provider: "my-acp", source: "builtin", launchWrap: true },
        extraProviders: new Set(["my-acp"]),
      }),
    ).toEqual({ needed: true, targetCommand: undefined });
  });

  it("resolves target from Paseo snapshot and local config.json, and generates quoted Electron launcher", async () => {
    const tmp = await makeTempDir("pm-acp-mgr-");
    const paseoHome = path.join(tmp, "paseo-home");
    await mkdir(paseoHome, { recursive: true });
    await writeFile(
      path.join(paseoHome, "config.json"),
      JSON.stringify({
        agents: {
          providers: {
            "mistral-vibe": {
              extends: "acp",
              command: ["vibe-acp", "--stdio"],
            },
          },
        },
      }),
      "utf8",
    );

    const paths = new PluginPaths(path.join(tmp, "plugin-data"));
    const manager = new AcpBridgeManager(paths, {
      isElectron: true,
      execPath: "/Applications/Paseo Helper/Contents/MacOS/Paseo Helper",
      platform: "darwin",
      paseoHome,
    });

    const fakePaseo = {
      providers: {
        snapshot: vi.fn(async () => ({
          entries: [
            { provider: "mistral-vibe", status: "available", source: "custom", launchWrap: true },
            { provider: "antigravity", status: "available", source: "builtin", launchWrap: true },
          ],
        })),
      },
      config: { get: vi.fn() },
    } as unknown as PaseoApi;

    const vibeTarget = await manager.resolveBridgeTarget(fakePaseo, "mistral-vibe/deepseek-v4", "");
    expect(vibeTarget).toEqual({ needed: true, targetCommand: ["vibe-acp", "--stdio"] });

    const agyTarget = await manager.resolveBridgeTarget(fakePaseo, "antigravity", "");
    expect(agyTarget.needed).toBe(false);

    const wrap = await manager.prepareSessionWrap({
      agentId: "agt_123",
      projectId: "prj_1",
      projectName: "Demo",
      rootPath: tmp,
      capturePaused: false,
      targetCommand: vibeTarget.targetCommand,
      deliveryMode: "auto",
      prompt: "Initial prompt",
    });

    const launcherPath = paths.acpBridgeLauncherFile("darwin");
    expect(wrap[0]).toBe(launcherPath);
    expect(wrap[1]).toBe("--context");
    expect(wrap[wrap.length - 1]).toBe("--");

    const launcherContent = await readFile(launcherPath, "utf8");
    expect(launcherContent).toContain("'/Applications/Paseo Helper/Contents/MacOS/Paseo Helper'");
    const mode = (await stat(launcherPath)).mode & 0o777;
    expect(mode & 0o111).toBe(0o111);

    // Simulate the child bridge having injected Initial prompt, then server refreshes prompt
    const ctxFile = wrap[2]!;
    const ctxJson = JSON.parse(await readFile(ctxFile, "utf8")) as Record<string, unknown>;
    ctxJson.lastInjectedHash = hashContextPrompt("Initial prompt");
    await writeFile(ctxFile, JSON.stringify(ctxJson), "utf8");

    const refreshed = await manager.refreshProjectSessions("prj_1", async () => "Updated prompt");
    expect(refreshed).toBe(1);
    const afterRefresh = JSON.parse(await readFile(ctxFile, "utf8")) as Record<string, unknown>;
    expect(afterRefresh.prompt).toBe("Updated prompt");
    expect(afterRefresh.lastInjectedHash).toBe(hashContextPrompt("Initial prompt"));
    expect(afterRefresh.hash).toBe(hashContextPrompt("Updated prompt"));
  });
});

describe("ACP stdio bridge script integration", () => {
  it("injects EmbeddedResourceContentBlock once per hash and update block on change", async () => {
    const tmp = await makeTempDir("pm-acp-int-");
    const paths = new PluginPaths(path.join(tmp, "plugin-data"));
    const manager = new AcpBridgeManager(paths, { isElectron: false });
    const wrap = await manager.prepareSessionWrap({
      agentId: "agt_embed",
      projectId: "prj_embed",
      projectName: "EmbedProj",
      rootPath: tmp,
      capturePaused: false,
      targetCommand: [process.execPath, path.join(tmp, "mock-acp.mjs")],
      deliveryMode: "auto",
      prompt: "# Project Memory Context (EmbedProj)\n\nFollow rule ALPHA.",
    });

    const mockChild = path.join(tmp, "mock-acp.mjs");
    await writeFile(
      mockChild,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const receivedPrompts = [];
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { promptCapabilities: { embeddedContext: true } }
      }
    }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: "sess-1" }
    }) + "\\n");
  } else if (msg.method === "session/prompt") {
    receivedPrompts.push(msg.params.prompt);
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { stopReason: "end_turn", received: msg.params.prompt }
    }) + "\\n");
  }
});
`,
      "utf8",
    );

    const ctxFile = wrap[wrap.indexOf("--context") + 1]!;
    const scriptPath = paths.acpBridgeScriptFile();
    const child = spawn(
      process.execPath,
      [scriptPath, "--context", ctxFile, "--", process.execPath, mockChild],
      { stdio: ["pipe", "pipe", "pipe"] },
    );

    const lines: string[] = [];
    const waiters: Array<() => void> = [];
    let partial = "";
    child.stdout.on("data", (chunk: Buffer) => {
      partial += chunk.toString("utf8");
      let nl = partial.indexOf("\n");
      while (nl !== -1) {
        lines.push(partial.slice(0, nl));
        partial = partial.slice(nl + 1);
        nl = partial.indexOf("\n");
        waiters.shift()?.();
      }
    });

    async function waitForCount(n: number) {
      while (lines.length < n) {
        await new Promise<void>((resolve) => waiters.push(resolve));
      }
    }

    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
    await waitForCount(1);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: tmp } }) + "\n");
    await waitForCount(2);

    // Turn 1: initial injection via resource block
    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "session/prompt",
        params: { sessionId: "sess-1", prompt: [{ type: "text", text: "Turn one question" }] },
      }) + "\n",
    );
    await waitForCount(3);
    const r3 = JSON.parse(lines[2]!).result.received as Array<Record<string, unknown>>;
    expect(r3).toHaveLength(2);
    expect(r3[0]).toMatchObject({
      type: "resource",
      resource: { uri: ACP_CONTEXT_URI, mimeType: "text/markdown" },
      _meta: { automatic: true },
    });
    expect((r3[0]!.resource as { text: string }).text).toContain("<project-memory-context>");
    expect((r3[0]!.resource as { text: string }).text).toContain("Follow rule ALPHA.");
    expect(r3[1]).toEqual({ type: "text", text: "Turn one question" });

    // Turn 2: unchanged hash -> no extra block
    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "session/prompt",
        params: { sessionId: "sess-1", prompt: [{ type: "text", text: "Turn two question" }] },
      }) + "\n",
    );
    await waitForCount(4);
    const r4 = JSON.parse(lines[3]!).result.received as Array<Record<string, unknown>>;
    expect(r4).toEqual([{ type: "text", text: "Turn two question" }]);

    // Refresh context on disk -> Turn 3 receives update block
    await manager.refreshProjectSessions("prj_embed", async () => "Follow rule BETA.");
    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 5,
        method: "session/prompt",
        params: { sessionId: "sess-1", prompt: [{ type: "text", text: "Turn three question" }] },
      }) + "\n",
    );
    await waitForCount(5);
    const r5 = JSON.parse(lines[4]!).result.received as Array<Record<string, unknown>>;
    expect(r5).toHaveLength(2);
    expect((r5[0]!.resource as { text: string }).text).toContain("<project-memory-context-update>");
    expect((r5[0]!.resource as { text: string }).text).toContain("Follow rule BETA.");

    child.stdin.end();
    await new Promise<void>((resolve) => child.on("close", () => resolve()));
  });

  it("does not inject context on slash commands and preserves lastInjectedHash until a real prompt", async () => {
    const tmp = await makeTempDir("pm-acp-slash-");
    const paths = new PluginPaths(path.join(tmp, "plugin-data"));
    const manager = new AcpBridgeManager(paths, { isElectron: false });
    const wrap = await manager.prepareSessionWrap({
      agentId: "agt_slash",
      projectId: "prj_slash",
      projectName: "SlashProj",
      rootPath: tmp,
      capturePaused: false,
      targetCommand: [process.execPath, path.join(tmp, "mock-acp.mjs")],
      deliveryMode: "auto",
      prompt: "Important instructions",
    });

    const mockChild = path.join(tmp, "mock-acp.mjs");
    await writeFile(
      mockChild,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { embeddedContext: true } } }
    }) + "\\n");
  } else if (msg.method === "session/prompt") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { received: msg.params.prompt }
    }) + "\\n");
  }
});
`,
      "utf8",
    );

    const ctxFile = wrap[wrap.indexOf("--context") + 1]!;
    const bridge = spawnInteractiveBridge({
      scriptPath: paths.acpBridgeScriptFile(),
      contextFile: ctxFile,
      childScriptPath: mockChild,
    });

    bridge.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    await bridge.waitForCount(1);
    bridge.send({ jsonrpc: "2.0", id: 2, method: "session/prompt", params: { sessionId: "s1", prompt: [{ type: "text", text: "/compact" }] } });
    await bridge.waitForCount(2);

    const ctxAfterSlash = JSON.parse(await readFile(ctxFile, "utf8")) as Record<string, unknown>;
    expect(ctxAfterSlash.lastInjectedHash).toBeNull();

    bridge.send({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId: "s1", prompt: [{ type: "text", text: "Hi!" }] } });
    await bridge.waitForCount(3);
    const { stdoutLines } = await bridge.finish();

    const slashRes = JSON.parse(stdoutLines[1]!).result.received as Array<Record<string, unknown>>;
    expect(slashRes).toEqual([{ type: "text", text: "/compact" }]);

    const realRes = JSON.parse(stdoutLines[2]!).result.received as Array<Record<string, unknown>>;
    expect(realRes).toHaveLength(2);
    expect(realRes[0]!.type).toBe("resource");
    expect(realRes[1]).toEqual({ type: "text", text: "Hi!" });
  });

  it("falls back to sentinel text blocks when embeddedContext=false and strips sentinel user_message_chunk replays", async () => {
    const tmp = await makeTempDir("pm-acp-text-");
    const paths = new PluginPaths(path.join(tmp, "plugin-data"));
    const manager = new AcpBridgeManager(paths, { isElectron: false });
    const wrap = await manager.prepareSessionWrap({
      agentId: "agt_text",
      projectId: "prj_text",
      projectName: "TextProj",
      rootPath: tmp,
      capturePaused: false,
      targetCommand: [process.execPath, path.join(tmp, "mock-text.mjs")],
      deliveryMode: "auto",
      prompt: "Text-only instructions",
    });

    const mockChild = path.join(tmp, "mock-text.mjs");
    await writeFile(
      mockChild,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { embeddedContext: false } } }
    }) + "\\n");
  } else if (msg.method === "session/prompt") {
    const sentinel = msg.params.prompt[0].text;
    // Replay 1: sentinel-only chunk (should be suppressed)
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s1",
        update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: sentinel } }
      }
    }) + "\\n");
    // Replay 2: merged sentinel + user text (should strip sentinel)
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s1",
        update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: sentinel + "\\n\\nVisible user message" } }
      }
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { received: msg.params.prompt }
    }) + "\\n");
  }
});
`,
      "utf8",
    );

    const ctxFile = wrap[wrap.indexOf("--context") + 1]!;
    const bridge = spawnInteractiveBridge({
      scriptPath: paths.acpBridgeScriptFile(),
      contextFile: ctxFile,
      childScriptPath: mockChild,
    });

    bridge.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    await bridge.waitForCount(1);
    bridge.send({ jsonrpc: "2.0", id: 2, method: "session/prompt", params: { sessionId: "s1", prompt: [{ type: "text", text: "Visible user message" }] } });
    await bridge.waitForCount(3);
    const { stdoutLines } = await bridge.finish();

    // Replay 1 suppressed -> only init response, replay 2, prompt response (3 lines total)
    expect(stdoutLines).toHaveLength(3);
    const replay2 = JSON.parse(stdoutLines[1]!);
    expect(replay2.params.update.content.text).toBe("Visible user message");
    expect(replay2.params.update.content.text).not.toContain(ACP_MEMORY_BLOCK_START);
    expect(replay2.params.update.content.text).not.toContain(ACP_MEMORY_BLOCK_END);

    const promptRes = JSON.parse(stdoutLines[2]!).result.received as Array<Record<string, unknown>>;
    expect(promptRes[0]!.type).toBe("text");
    expect(String(promptRes[0]!.text)).toContain(ACP_MEMORY_BLOCK_START);
    expect(String(promptRes[0]!.text)).toContain("Text-only instructions");
  });

  it("transparently passes through non-target commands (e.g. MCP servers) and cleans ELECTRON_RUN_AS_NODE only when flagged", async () => {
    const tmp = await makeTempDir("pm-acp-pass-");
    const paths = new PluginPaths(path.join(tmp, "plugin-data"));
    const manager = new AcpBridgeManager(paths, { isElectron: false });
    const wrap = await manager.prepareSessionWrap({
      agentId: "agt_pass",
      projectId: "prj_pass",
      projectName: "PassProj",
      rootPath: tmp,
      capturePaused: false,
      targetCommand: ["vibe-acp"],
      deliveryMode: "auto",
      prompt: "Should never touch MCP server traffic",
    });

    const mockMcp = path.join(tmp, "mock-mcp.mjs");
    await writeFile(
      mockMcp,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  process.stdout.write(JSON.stringify({
    jsonrpc: "2.0",
    id: msg.id,
    result: {
      echoedPrompt: msg.params?.prompt ?? null,
      electronEnv: process.env.ELECTRON_RUN_AS_NODE ?? null,
      clearMarker: process.env.PASEO_MEMORY_BRIDGE_CLEAR_ELECTRON ?? null
    }
  }) + "\\n");
});
`,
      "utf8",
    );

    const ctxFile = wrap[wrap.indexOf("--context") + 1]!;
    const bridge1 = spawnInteractiveBridge({
      scriptPath: paths.acpBridgeScriptFile(),
      contextFile: ctxFile,
      childScriptPath: mockMcp,
      extraEnv: {
        ELECTRON_RUN_AS_NODE: "1",
        PASEO_MEMORY_BRIDGE_CLEAR_ELECTRON: "1",
      },
    });
    bridge1.send({ jsonrpc: "2.0", id: 1, method: "session/prompt", params: { prompt: [{ type: "text", text: "untouched" }] } });
    const res1 = await bridge1.finish();
    const parsed1 = JSON.parse(res1.stdoutLines[0]!).result;
    expect(parsed1.echoedPrompt).toEqual([{ type: "text", text: "untouched" }]);
    expect(parsed1.electronEnv).toBeNull();
    expect(parsed1.clearMarker).toBeNull();

    // Without PASEO_MEMORY_BRIDGE_CLEAR_ELECTRON, user's ELECTRON_RUN_AS_NODE stays intact
    const bridge2 = spawnInteractiveBridge({
      scriptPath: paths.acpBridgeScriptFile(),
      contextFile: ctxFile,
      childScriptPath: mockMcp,
      extraEnv: {
        ELECTRON_RUN_AS_NODE: "1",
        PASEO_MEMORY_BRIDGE_CLEAR_ELECTRON: undefined,
      },
    });
    bridge2.send({ jsonrpc: "2.0", id: 1, method: "ping", params: {} });
    const res2 = await bridge2.finish();
    const parsed2 = JSON.parse(res2.stdoutLines[0]!).result;
    expect(parsed2.electronEnv).toBe("1");
  });
});
