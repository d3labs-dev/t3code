import { describe, expect, it } from "vite-plus/test";
import {
  workspaceSelectionsIn,
  workspaceTabNavigationState,
  workspaceTabPage,
} from "./workspace-tab-navigation";

const home = { key: "home", name: "Home" };
const thread = {
  key: "thread",
  name: "Thread",
  params: { environmentId: "env", threadId: "thread-a" },
};
const available = { thread: () => true, pullRequest: () => true, issue: () => true };

describe("opening a workspace tab", () => {
  const columns = { columns: true, check: available };

  it("reopens the last Bot chat in Bots and the last coding chat in Threads", () => {
    const botChat = {
      key: "bot",
      name: "Thread",
      params: { environmentId: "env", threadId: "bot-chat" },
    };
    const isBotChat = (chat: { readonly threadId: string }) => chat.threadId === "bot-chat";
    const selections = workspaceSelectionsIn(
      [home, botChat],
      workspaceSelectionsIn([home, thread], {}, isBotChat),
      isBotChat,
    );

    const inThreads = workspaceTabNavigationState(
      { routes: [home, botChat] },
      "threads",
      selections,
      columns,
    );
    expect(inThreads.routes.at(-1)).toMatchObject({ key: "thread", params: thread.params });
    const inBots = workspaceTabNavigationState(
      inThreads,
      "bots",
      workspaceSelectionsIn(inThreads.routes, selections, isBotChat),
      columns,
    );
    expect(inBots.routes.at(-1)).toMatchObject({ key: "bot", params: botChat.params });

    // A relaunch drops route keys, so each tab's hidden page needs a key of its own.
    const relaunched = { threads: thread.params, bots: botChat.params };
    const hiddenPage = (tab: "bots" | "threads") =>
      workspaceTabPage({ routes: [home] }, tab, relaunched, columns);
    expect(hiddenPage("bots")).toMatchObject({ name: "Thread", params: botChat.params });
    expect(hiddenPage("threads")).toMatchObject({ name: "Thread", params: thread.params });
    expect(hiddenPage("bots")?.key).not.toBe(hiddenPage("threads")?.key);
  });
});
