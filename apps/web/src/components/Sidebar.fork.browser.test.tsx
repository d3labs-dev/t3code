import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { indexBotsAcrossEnvironments } from "@t3tools/client-runtime/state/bots";
import {
  BotId,
  BotSlug,
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { makeThreadFixture } from "../test-fixtures";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { __setClientSettingsForTests, getClientSettings } from "../hooks/useSettings";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import { useProjects, useQuietThreadShells } from "../state/entities";
import { useBotsIndex } from "../state/bots";
import type { Project } from "../types";
import Sidebar from "./Sidebar";
import { SidebarProvider } from "./ui/sidebar";

vi.mock(import("../state/olderSettledShelf"), async (original) => {
  const actual = await original();
  return { ...actual, useOlderSettledShelf: vi.fn(actual.useOlderSettledShelf) };
});
vi.mock("../state/entities", { spy: true });
vi.mock("../state/environments", { spy: true });
vi.mock("../hooks/useHandleNewThread", { spy: true });
vi.mock("../hooks/useNowMinute", { spy: true });
vi.mock("../hooks/useThreadRouteTarget", { spy: true });
vi.mock("./sidebar/SidebarThreadRow", { spy: true });
vi.mock("../state/session", { spy: true });
vi.mock("../state/use-orchestration-command", { spy: true });
vi.mock("../localApi", { spy: true });
vi.mock("../state/terminalSessions", { spy: true });
vi.mock("../state/bots", { spy: true });
vi.mock(import("../state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  // The desktop defaults: holding Mod alone already matches a thread jump.
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "mod+1", command: "thread.jump.1" },
    { key: "mod+2", command: "thread.jump.2" },
    { key: "mod+shift+[", command: "thread.previous" },
  ]);
  return { ...(await original()), primaryServerKeybindingsAtom: Atom.make(keybindings) };
});
vi.mock("../commandPaletteBus", () => ({
  openCommandPalette: vi.fn(),
  isCommandPaletteOpen: () => false,
}));
vi.mock("./sidebar/SidebarChrome", () => ({
  SidebarChromeHeader: () => null,
  SidebarChromeFooter: () => null,
}));

function project(id: string): Project {
  return {
    id: ProjectId.make(id),
    environmentId: EnvironmentId.make("local"),
    title: id,
    workspaceRoot: `/projects/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
}

describe("sidebar Bots shelf", () => {
  it("lists a thread a Bot started in the Bots shelf, not in the main list", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    const web = project("web");
    const own = makeThreadFixture({
      environmentId: web.environmentId,
      id: ThreadId.make("own-thread"),
      projectId: web.id,
      title: "My own work",
    });
    const botStarted = makeThreadFixture({
      environmentId: web.environmentId,
      id: ThreadId.make("bot-started-thread"),
      projectId: web.id,
      title: "Work a Bot started",
    });
    vi.mocked(useProjects).mockReturnValue([web]);
    vi.mocked(useQuietThreadShells).mockReturnValue([own, botStarted]);
    const threadRef = scopeThreadRef(own.environmentId, own.id);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: null,
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn(),
      routeDraftId: null,
      routeThreadRef: threadRef,
    });
    const manet = {
      id: BotId.make("bot-manet"),
      slug: BotSlug.make("manet"),
      name: "Manet",
      role: "",
      groupName: null,
      icon: "bot",
      color: "#6366f1",
      isPrimary: false,
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "full-access" as const,
      tools: [],
      mcpServerNames: [],
      customMcpServers: {},
      skills: [],
      systemPromptMode: "custom" as const,
      muted: false,
      threadId: ThreadId.make("manet-chat"),
      folderPath: "/bots/manet",
      archivedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    vi.mocked(useBotsIndex).mockReturnValue(
      indexBotsAcrossEnvironments([
        [
          web.environmentId,
          {
            bots: [{ bot: manet, status: "idle", since: 0 }],
            availableMcpServers: [],
            backingProjectId: null,
            codingThreads: [
              {
                botId: manet.id,
                threadId: botStarted.id,
                environmentId: null,
                status: "open",
                createdAt: "2026-01-01T00:00:00.000Z",
                closedAt: null,
              },
            ],
          },
        ],
      ]),
    );
    stack.defer(() => vi.mocked(useBotsIndex).mockReset());

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    await expect.element(screen.getByText("My own work").first()).toBeVisible();
    await expect.element(screen.getByText("Work a Bot started")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /^Bots/ }));
    await expect.element(screen.getByText("Manet")).toBeVisible();
    await expect.element(screen.getByText("Work a Bot started")).toBeVisible();
  });
});
