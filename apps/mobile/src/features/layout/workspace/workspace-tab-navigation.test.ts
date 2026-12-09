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
const pullRequest = {
  key: "pr",
  name: "PullRequest",
  params: { environmentId: "env", projectId: "project", repository: "o/r", number: 7 },
};
const settings = { key: "settings", name: "Settings" };
const available = { thread: () => true, pullRequest: () => true, issue: () => true };
const noBotChats = () => false;
const names = (state: { routes: readonly { name: string }[] }) =>
  state.routes.map((route) => route.name);

describe("workspace tab selections", () => {
  it("remembers the chat, pull request and Settings page each tab showed", () => {
    const afterThread = workspaceSelectionsIn([home, thread], {}, noBotChats);
    const afterPullRequest = workspaceSelectionsIn([home, pullRequest], afterThread, noBotChats);
    expect(afterPullRequest).toMatchObject({
      threads: thread.params,
      pullRequests: pullRequest.params,
    });
    const afterSettings = workspaceSelectionsIn(
      [home, settings, { key: "appearance", name: "SettingsAppearance" }],
      afterPullRequest,
      noBotChats,
    );
    expect(afterSettings.settings).toBe("SettingsAppearance");
    expect(workspaceSelectionsIn([home, thread], afterSettings, noBotChats)).toBe(afterSettings);
  });
});

describe("opening a workspace tab", () => {
  const columns = { columns: true, check: available };

  it("opens the remembered page beside the list with columns, and the list without", () => {
    const state = { routes: [home, thread] };
    const selections = { threads: thread.params, pullRequests: pullRequest.params };
    expect(names(workspaceTabNavigationState(state, "pullRequests", selections, columns))).toEqual([
      "Home",
      "PullRequest",
    ]);
    expect(
      names(
        workspaceTabNavigationState(state, "pullRequests", selections, {
          columns: false,
          check: available,
        }),
      ),
    ).toEqual(["Home"]);
    expect(names(workspaceTabNavigationState(state, "settings", {}, columns))).toEqual([
      "Home",
      "Settings",
      "SettingsEnvironments",
    ]);
    expect(
      names(
        workspaceTabNavigationState(state, "settings", { settings: "SettingsMicrophone" }, columns),
      ),
    ).toEqual(["Home", "Settings", "SettingsVoice"]);
    // A hidden tab renders its page under the key that opening the tab later uses.
    for (const tab of ["pullRequests", "settings"] as const) {
      expect(workspaceTabNavigationState(state, tab, selections, columns).routes.at(-1)?.key).toBe(
        workspaceTabPage(state, tab, selections, columns)?.key,
      );
    }
  });

  it("reopens a tab's page under the key it had, so its kept screen is reused", () => {
    const columnsAvailable = { columns: true, check: available };
    let selections = workspaceSelectionsIn([home, thread], {}, noBotChats);
    const away = workspaceTabNavigationState(
      { routes: [home, thread] },
      "pullRequests",
      selections,
      {
        columns: false,
        check: available,
      },
    );
    selections = workspaceSelectionsIn(away.routes, selections, noBotChats);
    const back = workspaceTabNavigationState(away, "threads", selections, columnsAvailable);
    expect(back.routes.at(-1)).toMatchObject({ key: "thread", params: thread.params });
  });

  it("returns Chats to the chat this launch showed when a phone opens it from another tab", () => {
    const phone = { columns: false, fromAnotherTab: true, check: available };
    const list = { routes: [home] };
    const shown = workspaceSelectionsIn([home, thread], {}, noBotChats);
    const back = workspaceTabNavigationState(list, "threads", shown, phone);
    expect(back.routes.at(-1)).toMatchObject({ key: "thread", params: thread.params });
    // Chats pressed while it is selected, and a chat no longer there, open the list.
    const reselected = { ...phone, fromAnotherTab: false };
    expect(names(workspaceTabNavigationState(list, "threads", shown, reselected))).toEqual([
      "Home",
    ]);
    const gone = { ...phone, check: { ...available, thread: () => false } };
    expect(names(workspaceTabNavigationState(list, "threads", shown, gone))).toEqual(["Home"]);
    // A chat an earlier launch saved has no route key, and backing out of a draft discards it.
    expect(
      names(workspaceTabNavigationState(list, "threads", { threads: thread.params }, phone)),
    ).toEqual(["Home"]);
    const draft = { key: "draft", name: "Thread", params: { draft: { requestId: "r" } } };
    const afterDraft = workspaceSelectionsIn([home, draft], shown, noBotChats);
    expect(names(workspaceTabNavigationState(list, "threads", afterDraft, phone))).toEqual([
      "Home",
    ]);
  });

  it("reopens a draft the tab showed after its last chat, until another chat opens", () => {
    const columns = { columns: true, check: available };
    const draft = { key: "draft", name: "Thread", params: { draft: { requestId: "r" } } };
    const withDraft = workspaceSelectionsIn(
      [home, draft],
      workspaceSelectionsIn([home, thread], {}, noBotChats),
      noBotChats,
    );
    const back = workspaceTabNavigationState(
      { routes: [home, settings] },
      "threads",
      withDraft,
      columns,
    );
    expect(back.routes.at(-1)).toEqual(draft);
    const afterChat = workspaceSelectionsIn([home, thread], withDraft, noBotChats);
    const again = workspaceTabNavigationState(
      { routes: [home, settings] },
      "threads",
      afterChat,
      columns,
    );
    expect(again.routes.at(-1)).toMatchObject({ key: "thread", params: thread.params });
  });

  it("falls back to the list for a chat that no longer exists, or an unknown Settings page", () => {
    const missing = { thread: () => false, pullRequest: () => true, issue: () => true };
    expect(
      names(
        workspaceTabNavigationState(
          { routes: [home] },
          "threads",
          { threads: thread.params },
          {
            columns: true,
            check: missing,
          },
        ),
      ),
    ).toEqual(["Home"]);
    expect(
      names(
        workspaceTabNavigationState(
          { routes: [home] },
          "settings",
          { settings: "SettingsGone" },
          columns,
        ),
      ),
    ).toEqual(["Home", "Settings", "SettingsEnvironments"]);
  });

  // Fork-only tests stay below so upstream syncs merge cleanly.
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
