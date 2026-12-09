import type { PaseoApi } from "@getpaseo/client";
import type { PluginHookAgent } from "@getpaseo/plugin/server";
import { createHash } from "node:crypto";
import path from "node:path";

export interface ResolvedProject {
  projectId: string;
  displayName: string;
  rootPath: string;
  kind: string;
}

export class ProjectResolver {
  private readonly workspaceToProject = new Map<string, string>();
  private readonly projectById = new Map<string, ResolvedProject>();
  private lastRefreshMs = 0;

  constructor(private readonly paseo: PaseoApi) {}

  async refresh(force = false): Promise<Map<string, ResolvedProject>> {
    const now = Date.now();
    if (!force && now - this.lastRefreshMs < 5000 && this.projectById.size > 0) {
      return this.projectById;
    }

    try {
      const [projectsRes, workspacesRes] = await Promise.all([
        this.paseo.projects.list(),
        this.paseo.workspaces.list({ includeBackground: true }),
      ]);

      this.projectById.clear();
      this.workspaceToProject.clear();

      for (const project of projectsRes.projects) {
        this.projectById.set(project.projectId, {
          projectId: project.projectId,
          displayName: project.projectCustomName?.trim() || project.projectDisplayName,
          rootPath: project.projectRootPath,
          kind: project.projectKind,
        });
      }

      for (const ws of workspacesRes.entries) {
        if (ws.projectId) {
          this.workspaceToProject.set(ws.id, ws.projectId);
          if (!this.projectById.has(ws.projectId)) {
            this.projectById.set(ws.projectId, {
              projectId: ws.projectId,
              displayName: ws.projectDisplayName,
              rootPath: ws.projectRootPath,
              kind: ws.projectKind,
            });
          }
        }
      }

      this.lastRefreshMs = now;
    } catch (error) {
      console.error("[project-memory] failed to refresh Paseo project catalog", error);
    }

    return this.projectById;
  }

  async resolveProjectById(projectId: string): Promise<ResolvedProject | null> {
    await this.refresh();
    const direct = this.projectById.get(projectId);
    if (direct) return direct;
    await this.refresh(true);
    return this.projectById.get(projectId) ?? null;
  }

  async resolveForAgent(
    agent: Pick<PluginHookAgent, "workspaceId" | "cwd">,
  ): Promise<ResolvedProject | null> {
    await this.refresh();

    if (agent.workspaceId) {
      let projectId = this.workspaceToProject.get(agent.workspaceId);
      if (!projectId) {
        await this.refresh(true);
        projectId = this.workspaceToProject.get(agent.workspaceId);
      }
      if (projectId) {
        const known = this.projectById.get(projectId);
        if (known) return known;
      }
    }

    if (agent.cwd) {
      const normalizedCwd = path.resolve(agent.cwd);
      let bestMatch: ResolvedProject | null = null;
      for (const project of this.projectById.values()) {
        const root = path.resolve(project.rootPath);
        if (
          normalizedCwd === root ||
          normalizedCwd.startsWith(`${root}${path.sep}`)
        ) {
          if (!bestMatch || root.length > bestMatch.rootPath.length) {
            bestMatch = project;
          }
        }
      }
      if (bestMatch) return bestMatch;

      const hash = createHash("sha256").update(normalizedCwd).digest("hex").slice(0, 16);
      return {
        projectId: `dir_${hash}`,
        displayName: path.basename(normalizedCwd) || normalizedCwd,
        rootPath: normalizedCwd,
        kind: "directory",
      };
    }

    return null;
  }
}
