import "~/index.css";
import { EnvironmentId, NodeId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { BotId, BotTaskId } from "@t3tools/contracts/bot";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  projection: null as unknown,
  codingThreads: [] as ReadonlyArray<unknown>,
  tasks: [] as ReadonlyArray<unknown>,
  shell: null as unknown,
}));

vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((atom: unknown) =>
    atom === null
      ? { data: null, error: null, isSuccess: false, isPending: false }
      : { data: null, error: null, isSuccess: true, isPending: false }) as never,
}));
vi.mock(import("@effect/atom-react"), async (original) => ({
  ...(await original()),
  useAtomValue: (() => false) as never,
}));
const codingThreadsByBotKey = vi.hoisted(() => ({
  get: () => state.codingThreads,
  values: () => [state.codingThreads],
}));
vi.mock(import("../../state/bots"), async (original) => ({
  ...(await original()),
  useBotsIndex: (() => ({
    bots: [{ environmentId: "local", bot: { id: "peer", name: "Sazed", threadId: "peer-thread" } }],
    codingThreadsByBotKey,
  })) as never,
  useBotTasks: (() => ({
    data: { tasks: state.tasks },
    error: null,
    isPending: false,
    refresh: () => {},
  })) as never,
  useResolvedBotIcon: (() => null) as never,
}));
vi.mock(import("../../state/botActivity"), async (original) => {
  const { runningCodingThreadKeys } = await import("@t3tools/client-runtime/state/bots");
  return {
    ...(await original()),
    useRunningCodingThreadKeys: (() =>
      runningCodingThreadKeys(
        { codingThreadsByBotKey } as never,
        () => state.shell as never,
      )) as never,
  };
});
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useQuietThreadShell: (() => null) as never,
  useQuietThreadProjection: ((ref: unknown) =>
    ref === null ? null : { projection: state.projection }) as never,
  useThreadRelationshipShells: (() => {
    const { thread } = state.projection as { thread: { lineage: object } };
    return [
      {
        ...thread,
        id: "child",
        pendingRequests: [],
        lineage: { ...thread.lineage, parentThreadId: "coding", relationshipToParent: "subagent" },
      },
    ];
  }) as never,
  useProjects: (() => []) as never,
  useHiddenThreadKeys: (() => new Set()) as never,
  useAnyEnvironmentHiding: (() => false) as never,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => []) as never,
  usePrimaryEnvironment: (() => null) as never,
  useEnvironment: (() => null) as never,
  useEnvironmentProviders: (() => new Map()) as never,
  useEnvironmentProvidersIgnoringCheckedAt: (() => new Map()) as never,
}));
vi.mock(import("../../lib/archivedThreadsState"), () => ({
  useArchivedThreadSnapshots: (() => ({ snapshots: [] })) as never,
}));

import { render } from "../../../test/render";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { BotDetailsPanel } from "./BotDetailsPanel";

const setup = (projection: unknown) => {
  state.projection = projection;
  state.codingThreads = [];
  state.tasks = [];
  state.shell = null;
};

const environmentId = EnvironmentId.make("local");
const botId = BotId.make("bot");
const peerId = BotId.make("peer");

const renderPanel = (threadId: ThreadId) =>
  render(
    <SharedTooltipProvider>
      <BotDetailsPanel
        entry={
          {
            environmentId,
            status: "idle",
            bot: {
              id: botId,
              threadId,
              name: "Rushu",
              role: "Engineer",
              icon: "bot",
              color: "blue",
              isPrimary: false,
              muted: false,
              archivedAt: null,
              folderPath: "/bots/rushu",
            },
          } as never
        }
        keybindings={[]}
        availableEditors={[]}
        showOpenInPicker={false}
        openInShortcutEnabled={false}
      />
    </SharedTooltipProvider>,
  );

it("lists the Bot's coding threads and peer tasks once each, leaving subagents to the thread", async () => {
  const projection = makeThreadProjectionFixture();
  const { updatedAt } = projection.thread;
  setup({
    ...projection,
    subagents: [
      {
        id: NodeId.make("agent"),
        threadId: projection.thread.id,
        runId: null,
        parentNodeId: NodeId.make("parent"),
        origin: "app_owned",
        createdBy: "agent",
        driver: "codex",
        providerInstanceId: projection.thread.providerInstanceId,
        providerThreadId: null,
        childThreadId: ThreadId.make("child"),
        nativeTaskRef: null,
        prompt: "Review the work list",
        title: "Review the work list",
        model: "gpt-6.1",
        status: "completed",
        result: null,
        startedAt: null,
        completedAt: updatedAt,
        updatedAt,
      },
    ],
  });
  const createdAt = "2026-12-08T10:00:00.000Z";
  state.codingThreads = [
    {
      environmentId,
      link: { botId, threadId: ThreadId.make("coding"), status: "open", createdAt, closedAt: null },
    },
  ];
  state.tasks = [
    ...["first", "second"].map((brief) => ({
      kind: "thread",
      id: BotTaskId.make(`watch-${brief}`),
      requesterBotId: botId,
      targetThreadId: ThreadId.make("coding"),
      watchedEnvironmentId: null,
      brief,
      status: "open",
      result: null,
      createdAt,
      closedAt: null,
    })),
    {
      kind: "bot",
      id: BotTaskId.make("peer-task"),
      requesterBotId: peerId,
      targetBotId: botId,
      parentTaskId: null,
      targetThreadId: ThreadId.make("peer-thread"),
      brief: "Fix the login bug\nThe session cookie expires early.",
      status: "done",
      result: "Shipped",
      createdAt,
      closedAt: createdAt,
    },
  ];

  await using screen = await renderPanel(projection.thread.id);

  const active = screen.getByRole("region", { name: "Active" });
  const finished = screen.getByRole("region", { name: "Finished" });
  await expect.element(active.getByRole("heading")).toHaveTextContent("Active · 1");
  await expect.element(active.getByRole("button", { name: /Thread not loaded/ })).toBeVisible();
  await expect
    .element(active.getByRole("button", { name: /Show its threads/ }))
    .not.toBeInTheDocument();
  const sazedTask = finished.getByRole("button", { name: /Sazed · Fix the login bug/ });
  await expect.element(sazedTask).not.toBeInTheDocument();
  await finished.getByRole("button", { name: "Finished · 1", expanded: false }).click();
  await expect.element(sazedTask).toBeVisible();
  await userEvent.hover(sazedTask);
  await expect
    .poll(() => document.querySelector('[data-slot="tooltip-popup"]')?.textContent)
    .toBe("Sazed · Fix the login bug");
  await expect
    .element(finished.getByRole("button", { name: /Review the work list/ }))
    .not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: /Previous agents/ }))
    .not.toBeInTheDocument();
});

it("lists a coding thread as active while it runs again after its task closed", async () => {
  const projection = makeThreadProjectionFixture();
  setup(projection);
  const closedAt = "2026-12-16T19:40:00.000Z";
  const threadId = ThreadId.make("coding");
  state.codingThreads = [
    {
      environmentId,
      link: { botId, threadId, status: "done", createdAt: "2026-12-16T19:37:00.000Z", closedAt },
    },
  ];
  state.shell = { runtime: { status: "running" }, pendingBackgroundTasks: [] };

  await using screen = await renderPanel(projection.thread.id);

  const active = screen.getByRole("region", { name: "Active" });
  await expect.element(active.getByRole("heading")).toHaveTextContent("Active · 1");
  await expect.element(active.getByRole("button", { name: /Thread not loaded/ })).toBeVisible();
  await expect.element(screen.getByRole("region", { name: "Finished" })).not.toBeInTheDocument();
});

it("lists a coding thread as active while a subagent it waits on runs after its turn", async () => {
  const projection = makeThreadProjectionFixture();
  setup(projection);
  const closedAt = "2026-12-16T21:10:00.000Z";
  state.codingThreads = [
    {
      environmentId,
      link: {
        botId,
        threadId: ThreadId.make("coding"),
        status: "done",
        createdAt: "2026-12-16T21:00:00.000Z",
        closedAt,
      },
    },
  ];
  state.shell = {
    runtime: { status: "idle" },
    pendingBackgroundTasks: [
      { taskId: "review", kind: "subagent", description: "Review phone shots" },
    ],
  };

  await using screen = await renderPanel(projection.thread.id);

  const active = screen.getByRole("region", { name: "Active" });
  await expect.element(active.getByRole("heading")).toHaveTextContent("Active · 1");
  await expect.element(screen.getByRole("region", { name: "Finished" })).not.toBeInTheDocument();
});
