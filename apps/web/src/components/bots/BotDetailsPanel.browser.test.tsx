import "~/index.css";
import { BotExchangeId, BotId, EnvironmentId, NodeId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  projection: null as unknown,
  codingThreads: [] as ReadonlyArray<unknown>,
  exchanges: [] as ReadonlyArray<unknown>,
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
  useBotExchanges: (() => ({
    data: { exchanges: state.exchanges },
    error: null,
    isPending: false,
    refresh: () => {},
  })) as never,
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
  state.exchanges = [];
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

it("collapses coding threads and Bot exchanges to counted rows that open on click", async () => {
  const projection = makeThreadProjectionFixture();
  const { updatedAt } = projection.thread;
  setup(projection);
  state.codingThreads = ["coding-1", "coding-2"].map((threadId) => ({
    environmentId,
    link: {
      botId,
      threadId: ThreadId.make(threadId),
      status: "pending",
      createdAt: updatedAt,
      resolvedAt: null,
    },
  }));
  state.exchanges = [
    {
      id: BotExchangeId.make("exchange-1"),
      kind: "bot_message",
      fromBotId: botId,
      toBotId: null,
      watchedThreadId: projection.thread.id,
      watchedEnvironmentId: null,
      sourceThreadId: null,
      targetRunId: null,
      depth: 0,
      expectReply: false,
      status: "replied",
      summary: "Shipped the fix",
      createdAt: updatedAt,
      resolvedAt: null,
    },
    {
      id: BotExchangeId.make("exchange-quiet"),
      kind: "bot_message",
      fromBotId: botId,
      toBotId: null,
      watchedThreadId: projection.thread.id,
      watchedEnvironmentId: null,
      sourceThreadId: null,
      targetRunId: null,
      depth: 0,
      expectReply: true,
      status: "woken",
      summary: "NO_REPLY",
      createdAt: updatedAt,
      resolvedAt: updatedAt,
    },
  ];

  await using screen = await renderPanel(projection.thread.id);

  await expect.element(screen.getByText("Shipped the fix")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Thread not loaded").first()).not.toBeInTheDocument();
  await screen.getByRole("button", { name: /Coding threads\s*2/ }).click();
  await screen.getByRole("button", { name: /Bot exchanges\s*1/ }).click();
  await expect.element(screen.getByText("Thread not loaded").nth(1)).toBeVisible();
  await expect.element(screen.getByText("Shipped the fix")).toBeVisible();
  await expect.element(screen.getByText("NO_REPLY")).not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "Refresh exchanges" })).toBeVisible();
});
