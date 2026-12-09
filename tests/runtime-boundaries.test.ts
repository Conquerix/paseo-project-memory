import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "..");

async function listTsFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listTsFiles(full)));
    } else if (entry.isFile() && (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx"))) {
      files.push(full);
    }
  }
  return files;
}

describe("Paseo runtime bundle isolation", () => {
  it("shared/ imports no Node, React, React Native, or runtime-specific Paseo modules", async () => {
    const files = await listTsFiles(path.join(ROOT, "shared"));
    for (const file of files) {
      const content = await readFile(file, "utf8");
      expect(content).not.toMatch(/from\s+["']node:/);
      expect(content).not.toMatch(/from\s+["']react["']/);
      expect(content).not.toMatch(/from\s+["']react-native["']/);
      expect(content).not.toMatch(/from\s+["']@getpaseo\/plugin\/(client|server)/);
    }
  });

  it("client/ and index.client.tsx import no Node or server modules", async () => {
    const files = [
      ...(await listTsFiles(path.join(ROOT, "client"))),
      path.join(ROOT, "index.client.tsx"),
    ];
    for (const file of files) {
      const content = await readFile(file, "utf8");
      expect(content).not.toMatch(/from\s+["']node:/);
      expect(content).not.toMatch(/from\s+["']@getpaseo\/plugin\/server/);
      expect(content).not.toMatch(/from\s+["']\.\.?\/server\//);
    }
  });

  it("server/ and index.server.ts import no React, React Native, or client modules", async () => {
    const files = [
      ...(await listTsFiles(path.join(ROOT, "server"))),
      path.join(ROOT, "index.server.ts"),
    ];
    for (const file of files) {
      const content = await readFile(file, "utf8");
      expect(content).not.toMatch(/from\s+["']react["']/);
      expect(content).not.toMatch(/from\s+["']react-native["']/);
      expect(content).not.toMatch(/from\s+["']@getpaseo\/plugin\/client/);
      expect(content).not.toMatch(/from\s+["']\.\.?\/client\//);
    }
  });

  it("RPC and subscription names match Paseo lowercase naming rules", async () => {
    const rpcSource = await readFile(path.join(ROOT, "shared", "rpc.ts"), "utf8");
    const names = [...rpcSource.matchAll(/name:\s*"([^"]+)"/g)].map((m) => m[1]);
    expect(names.length).toBeGreaterThan(10);
    for (const name of names) {
      expect(name).toMatch(/^[a-z][a-z0-9._-]*$/);
    }
  });
});
