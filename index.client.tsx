import type { PluginClientContext } from "@getpaseo/plugin/client";
import { MemoryCaptureComposerControl, PersonaComposerControl } from "./client/composer-controls";
import { attachWorkspaceHeaderButtons } from "./client/header-button";
import { InboxScreen } from "./client/inbox-screen";
import { MemorySettingsScreen } from "./client/settings-screen";
import { SidebarInboxItem } from "./client/sidebar-inbox-item";
import { ProjectWikiPanel } from "./client/workspace-panel";
import { quickRememberRpc, runCuratorNowRpc } from "./shared/rpc";

export default function contribute(client: PluginClientContext) {
  const cleanups: Array<() => void | Promise<void>> = [];

  cleanups.push(
    client.addScreen({
      id: "inbox",
      title: "Project Memory",
      Component: InboxScreen,
    }),
  );

  cleanups.push(
    client.addSidebarHeaderItem({
      id: "inbox",
      title: "Memory Inbox",
      Component: SidebarInboxItem,
    }),
  );

  cleanups.push(
    client.addWorkspacePanel({
      id: "project-wiki",
      title: "Project Wiki",
      icon: "BookOpen",
      locations: ["workspace", "explorer"],
      Component: ProjectWikiPanel,
    }),
  );

  cleanups.push(
    client.addComposerItem({
      id: "persona",
      Component: PersonaComposerControl,
    }),
  );

  cleanups.push(
    client.addComposerItem({
      id: "memory-capture",
      Component: MemoryCaptureComposerControl,
    }),
  );

  cleanups.push(
    client.addSettingsScreen({
      id: "general",
      title: "Project Memory",
      icon: "Brain",
      Component: MemorySettingsScreen,
    }),
  );

  cleanups.push(attachWorkspaceHeaderButtons(client));

  cleanups.push(
    client.addSlashCommand({
      name: "remember",
      description: "Propose a note for this project's wiki memory",
      argumentHint: "<fact, decision, or preference>",
      context: "agent",
      async onSubmit({ args, agent, workspace, rpc, openScreen, workspaceLayout }) {
        const text = args.trim();
        if (!text) {
          throw new Error("Usage: /remember <fact, decision, or preference>");
        }
        const res = await rpc(quickRememberRpc, {
          projectId: workspace.projectId,
          text,
          agentId: agent.id,
          workspaceId: workspace.id,
        });
        if (res.status === "pending") {
          openScreen({ screenId: "inbox", params: { projectId: workspace.projectId } });
        } else {
          workspaceLayout.open({ panelId: "project-wiki" });
        }
      },
    }),
  );

  cleanups.push(
    client.addSlashCommand({
      name: "wiki",
      description: "Open this project's structured memory wiki",
      argumentHint: "[open]",
      context: "agent",
      onSubmit({ workspaceLayout }) {
        workspaceLayout.open({ panelId: "project-wiki" });
      },
    }),
  );

  cleanups.push(
    client.addSlashCommand({
      name: "curate",
      description: "Run the project memory curator pass now",
      argumentHint: "",
      context: "agent",
      async onSubmit({ workspace, rpc, workspaceLayout }) {
        await rpc(runCuratorNowRpc, { projectId: workspace.projectId });
        workspaceLayout.open({ panelId: "project-wiki" });
      },
    }),
  );

  cleanups.push(
    client.addSlashCommand({
      name: "inbox",
      description: "Open the Project Memory approval inbox",
      argumentHint: "",
      context: "agent",
      onSubmit({ workspace, openScreen }) {
        openScreen({ screenId: "inbox", params: { projectId: workspace.projectId } });
      },
    }),
  );

  cleanups.push(
    client.addSlashCommand({
      name: "instructions",
      description: "Edit standing Project Instructions for this project",
      argumentHint: "",
      context: "agent",
      onSubmit({ workspace, openScreen }) {
        openScreen({
          screenId: "inbox",
          params: {
            tab: "projects",
            projectId: workspace.projectId,
            editInstructions: "1",
          },
        });
      },
    }),
  );

  return async () => {
    for (const cleanup of cleanups.reverse()) {
      try {
        await cleanup();
      } catch {
        // Ignore cleanup errors during unload
      }
    }
  };
}
