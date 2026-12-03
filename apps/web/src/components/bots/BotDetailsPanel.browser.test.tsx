import "~/index.css";
import { BotId, BotTaskId, EnvironmentId, NodeId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  projection: null as unknown,
  codingThreads: [] as ReadonlyArray<unknown>,
  tasks: [] as ReadonlyArray<unknown>,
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
vi.mock(import("../../state/bots"), async (original) => ({
  ...(await original()),
  useBotsIndex: (() => ({
    bots: [],
    codingThreadsByBotKey: { get: () => state.codingThreads },
  })) as never,
  useBotTasks: (() => ({
    data: { tasks: state.tasks },
    error: null,
    isPending: false,
    refresh: () => {},
  })) as never,
  useResolvedBotIcon: (() => null) as never,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useQuietThreadShell: (() => null) as never,
  useQuietThreadProjection: ((ref: unknown) =>
    ref === null ? null : { projection: state.projection }) as never,
  useThreadRelationshipShells: (() => [(state.projection as { thread: unknown }).thread]) as never,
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
}));
vi.mock(import("../../lib/archivedThreadsState"), () => ({
  useArchivedThreadSnapshots: (() => ({ snapshots: [] })) as never,
}));

import { render } from "../../../test/render";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import { BotDetailsPanel } from "./BotDetailsPanel";

const setup = (projection: unknown) => {
  state.projection = projection;
  state.codingThreads = [];
  state.tasks = [];
};

const environmentId = EnvironmentId.make("local");
const botId = BotId.make("bot");

const renderPanel = (threadId: ThreadId) =>
  render(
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
    />,
  );

it("lists the Bot's subagents and pages the rest behind Show more", async () => {
  const projection = makeThreadProjectionFixture();
  const { updatedAt } = projection.thread;
  setup({
    ...projection,
    subagents: Array.from({ length: 7 }, (_, index) => ({
      id: NodeId.make(`agent-${index}`),
      threadId: projection.thread.id,
      runId: null,
      parentNodeId: NodeId.make("parent"),
      origin: "app_owned",
      createdBy: "agent",
      driver: "codex",
      providerInstanceId: projection.thread.providerInstanceId,
      providerThreadId: null,
      childThreadId: ThreadId.make(`child-${index}`),
      nativeTaskRef: null,
      prompt: `Task ${index}`,
      title: `Agent ${index}`,
      model: null,
      status: "completed",
      result: null,
      startedAt: null,
      completedAt: updatedAt,
      updatedAt,
    })),
  });
  await using screen = await renderPanel(projection.thread.id);

  await screen.getByRole("button", { name: /Previous agents/ }).click();
  await expect.element(screen.getByRole("button", { name: /Agent 5/ })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: /Agent 6/ })).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Show 1 more" }).click();
  await expect.element(screen.getByRole("button", { name: /Agent 6/ })).toBeVisible();
});

it("collapses coding threads and Bot tasks to counted rows that open on click", async () => {
  const projection = makeThreadProjectionFixture();
  const { updatedAt } = projection.thread;
  setup(projection);
  state.codingThreads = ["coding-1", "coding-2"].map((threadId) => ({
    environmentId,
    link: {
      botId,
      threadId: ThreadId.make(threadId),
      status: "open",
      createdAt: updatedAt,
      closedAt: null,
    },
  }));
  state.tasks = [
    {
      kind: "bot",
      id: BotTaskId.make("task-1"),
      requesterBotId: botId,
      targetBotId: BotId.make("peer"),
      parentTaskId: null,
      targetThreadId: ThreadId.make("peer-thread"),
      brief: "Fix the login bug\nThe session cookie expires early.",
      status: "done",
      result: "Shipped the fix\nPR is merged.",
      createdAt: updatedAt,
      closedAt: updatedAt,
    },
    {
      kind: "thread",
      id: BotTaskId.make("task-2"),
      requesterBotId: botId,
      targetThreadId: ThreadId.make("coding-1"),
      watchedEnvironmentId: null,
      brief: "Run the test suite",
      status: "open",
      result: null,
      createdAt: updatedAt,
      closedAt: null,
    },
  ];

  await using screen = await renderPanel(projection.thread.id);

  await expect.element(screen.getByText("Shipped the fix")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Thread not loaded").first()).not.toBeInTheDocument();
  await screen.getByRole("button", { name: /Coding threads\s*2/ }).click();
  await screen.getByRole("button", { name: /^Tasks\s*2/ }).click();
  await expect.element(screen.getByText("Thread not loaded").nth(1)).toBeVisible();
  await expect.element(screen.getByText("To another Bot")).toBeVisible();
  await expect.element(screen.getByText("Fix the login bug")).toBeVisible();
  await expect.element(screen.getByText("Shipped the fix")).toBeVisible();
  await expect.element(screen.getByText("PR is merged.")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Done", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Coding thread", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Run the test suite")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Refresh tasks" })).toBeVisible();
});
