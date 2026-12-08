import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({ Alert: { alert: vi.fn() } }));
vi.mock("../../state/queries", () => ({
  useComposerPathSearch: () => ({ entries: [], isPending: false }),
  useComposerPullRequestSearch: () => ({ entries: [], isPending: false, error: null }),
  useThreadSearch: () => undefined,
}));
vi.mock("../../state/use-composer-drafts", () => ({
  getComposerDraftSnapshot: vi.fn(),
  setComposerDraftContext: vi.fn(),
  useComposerDraftSelection: () => null,
}));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "context-id" }));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    providersValueAtom: vi.fn(),
    refreshProviders: Symbol("refreshProviders"),
  },
}));

import { type BotRecord, BotId, BotSlug, EnvironmentId, ThreadId } from "@t3tools/contracts";

import { getComposerDraftSnapshot } from "../../state/use-composer-drafts";
import { useComposerCommandMenu } from "./use-composer-command-menu";

it("@ offers a matching Bot and mentions it as a chip", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.mocked(getComposerDraftSnapshot).mockReturnValue({ context: undefined } as never);
  const environmentId = EnvironmentId.make("env-1");
  const reviewer = {
    id: BotId.make("bot-reviewer"),
    slug: BotSlug.make("reviewer"),
    name: "Reviewer",
    role: "Reviews PRs",
    threadId: ThreadId.make("thread-reviewer"),
    archivedAt: null,
  } as BotRecord;
  const onChangeDraftMessage = vi.fn();
  let menu: ReturnType<typeof useComposerCommandMenu> | undefined;
  function Probe() {
    menu = useComposerCommandMenu({
      draftMessage: "ask @rev",
      ownerKey: "draft",
      environmentId,
      bots: [{ environmentId, bot: reviewer, status: "idle" }],
      projectCwd: null,
      selectedProviderStatus: null,
      hasThread: true,
      hasCompactableConversation: false,
      onChangeDraftMessage,
      onOpenModelPicker: vi.fn(),
    });
    return null;
  }

  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe />));
  const botItems = menu?.items.filter((item) => item.type === "bot") ?? [];
  expect(botItems.map((item) => item.id)).toEqual([`bot:${reviewer.id}`]);
  await act(async () => menu?.onSelect(botItems[0]!));

  expect(onChangeDraftMessage).toHaveBeenCalledWith(
    "ask [Reviewer](t3-context://v1/bot/bot_bot-reviewer) ",
  );
  act(() => root.unmount());
});
