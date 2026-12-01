import "~/index.css";
import { BotId, EnvironmentId, NodeId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({ projection: null as unknown }));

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
  useBotsIndex: (() => ({ bots: [], codingThreadsByBotKey: new Map() })) as never,
  useBotExchanges: (() => ({ data: null, error: null, isPending: false })) as never,
  useBotIconState: (() => null) as never,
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

it("lists the Bot's subagents and pages the rest behind Show more", async () => {
  const projection = makeThreadProjectionFixture();
  const { updatedAt } = projection.thread;
  state.projection = {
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
  };
  const entry = {
    environmentId: EnvironmentId.make("local"),
    status: "idle",
    bot: {
      id: BotId.make("bot"),
      threadId: projection.thread.id,
      name: "Rushu",
      role: "Engineer",
      icon: "bot",
      color: "blue",
      isPrimary: false,
      muted: false,
      archivedAt: null,
      folderPath: "/bots/rushu",
    },
  } as never;

  await using screen = await render(
    <BotDetailsPanel
      entry={entry}
      keybindings={[]}
      availableEditors={[]}
      showOpenInPicker={false}
      openInShortcutEnabled={false}
    />,
  );

  await screen.getByRole("button", { name: /Previous agents/ }).click();
  await expect.element(screen.getByRole("button", { name: /Agent 5/ })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: /Agent 6/ })).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Show 1 more" }).click();
  await expect.element(screen.getByRole("button", { name: /Agent 6/ })).toBeVisible();
});
