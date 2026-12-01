import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { indexBotsAcrossEnvironments } from "@t3tools/client-runtime/state/bots";
import {
  BotId,
  type BotRecord,
  BotSlug,
  DEFAULT_BOT_ICON_RULES,
  DEFAULT_BOT_PROACTIVE_CONFIG,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { switchSidebarMode } from "./sidebarMode.logic";

const environmentId = EnvironmentId.make("local");
const chat = (threadId: string) => scopeThreadRef(environmentId, ThreadId.make(threadId));
const threadPage = (threadId: string) => ({ href: `/local/${threadId}`, botChat: null });
const botPage = (threadId: string) => ({ href: `/local/${threadId}`, botChat: chat(threadId) });

const bot = (slug: string, isPrimary = false): BotRecord => ({
  id: BotId.make(`bot-${slug}`),
  slug: BotSlug.make(slug),
  name: slug,
  role: "",
  groupName: null,
  icon: "bot",
  color: "#6366f1",
  isPrimary,
  modelSelection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-haiku" },
  runtimeMode: "full-access",
  tools: [],
  mcpServerNames: [],
  customMcpServers: {},
  skills: [],
  systemPromptMode: "custom",
  proactive: DEFAULT_BOT_PROACTIVE_CONFIG,
  iconRules: DEFAULT_BOT_ICON_RULES,
  muted: false,
  threadId: ThreadId.make(`chat-${slug}`),
  folderPath: `/bots/${slug}`,
  archivedAt: null,
  createdAt: "2026-11-26T00:00:00.000Z",
  updatedAt: "2026-11-26T00:00:00.000Z",
});

const roster = (...bots: ReadonlyArray<BotRecord>) =>
  indexBotsAcrossEnvironments([
    [
      environmentId,
      {
        bots: bots.map((record) => ({
          bot: record,
          status: "idle" as const,
          workingSince: null,
          deliveredAt: null,
          erroredAt: null,
        })),
        availableMcpServers: [],
        backingProjectId: null,
        codingThreads: [],
      },
    ],
  ]);

const bots = roster(bot("ada", true), bot("bea"));
const fresh = { lastBotChat: null, lastThreadsHref: null };

describe("switchSidebarMode", () => {
  it("reopens the page each view last showed", () => {
    let step = switchSidebarMode(
      { sidebarMode: "threads", ...fresh },
      threadPage("coding"),
      "bots",
      bots,
    );
    expect(step.destination).toEqual(chat("chat-ada"));

    step = switchSidebarMode(step.state, botPage("chat-bea"), "threads", bots);
    expect(step.destination).toBe("/local/coding");

    step = switchSidebarMode(step.state, threadPage("coding"), "bots", bots);
    expect(step.destination).toEqual(chat("chat-bea"));
    expect(step.state.sidebarMode).toBe("bots");
  });

  it.each([
    {
      name: "keeps a Bot chat already on screen",
      from: "threads",
      remembered: fresh,
      shown: botPage("chat-bea"),
      roster: bots,
      destination: chat("chat-bea"),
    },
    {
      name: "keeps a thread already on screen",
      from: "bots",
      remembered: { lastBotChat: null, lastThreadsHref: "/local/older" },
      shown: threadPage("coding"),
      roster: bots,
      destination: "/local/coding",
    },
    {
      name: "opens the primary Bot when the last Bot chat's Bot is gone",
      from: "threads",
      remembered: { lastBotChat: chat("chat-deleted"), lastThreadsHref: null },
      shown: threadPage("coding"),
      roster: bots,
      destination: chat("chat-ada"),
    },
    {
      name: "opens the first listed Bot without a primary",
      from: "threads",
      remembered: fresh,
      shown: threadPage("coding"),
      roster: roster(bot("bea")),
      destination: chat("chat-bea"),
    },
    {
      name: "stays put without any Bot",
      from: "threads",
      remembered: fresh,
      shown: threadPage("coding"),
      roster: roster(),
      destination: null,
    },
    {
      name: "opens home when Threads has nothing to reopen",
      from: "bots",
      remembered: fresh,
      shown: botPage("chat-ada"),
      roster: bots,
      destination: "/",
    },
  ] as const)("$name", ({ from, remembered, shown, roster: index, destination }) => {
    const to = from === "bots" ? "threads" : "bots";
    const step = switchSidebarMode({ sidebarMode: from, ...remembered }, shown, to, index);
    expect(step.destination).toEqual(destination);
    expect(step.state.sidebarMode).toBe(to);
  });
});
