import { botKey, indexBotsAcrossEnvironments } from "@t3tools/client-runtime/state/bots";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { BotId, BotSlug, EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { makeThreadShellFixture } from "../../test-fixtures";
import { buildThreadListV2Items, buildThreadListV2ListItems } from "./threadListV2";

const environmentId = EnvironmentId.make("environment-1");

function makeThread(
  input: Partial<EnvironmentThreadShell> & Pick<EnvironmentThreadShell, "id" | "title">,
): EnvironmentThreadShell {
  return makeThreadShellFixture({
    environmentId,
    ...input,
  });
}

const NOW = "2026-06-02T00:00:00.000Z";

describe("Bots shelf", () => {
  it("folds a collapsed Bot's block to its header and keeps the other Bots' threads", () => {
    const bot = (name: string) => ({
      id: BotId.make(`bot-${name}`),
      slug: BotSlug.make(name.toLowerCase()),
      name,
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
      threadId: ThreadId.make(`${name}-chat`),
      folderPath: `/bots/${name}`,
      archivedAt: null,
      createdAt: NOW,
      updatedAt: NOW,
    });
    const manet = bot("Manet");
    const navani = bot("Navani");
    const threads = [
      makeThread({ id: ThreadId.make("manet-1"), title: "Manet first" }),
      makeThread({ id: ThreadId.make("manet-2"), title: "Manet second" }),
      makeThread({ id: ThreadId.make("navani-1"), title: "Navani first" }),
    ];
    const link = (owner: typeof manet, threadId: string) => ({
      botId: owner.id,
      threadId: ThreadId.make(threadId),
      environmentId: null,
      status: "open" as const,
      createdAt: NOW,
      closedAt: null,
    });
    const index = indexBotsAcrossEnvironments([
      [
        environmentId,
        {
          bots: [
            { bot: manet, status: "idle", since: 0 },
            { bot: navani, status: "idle", since: 0 },
          ],
          availableMcpServers: [],
          backingProjectId: null,
          codingThreads: [link(manet, "manet-1"), link(manet, "manet-2"), link(navani, "navani-1")],
        },
      ],
    ]);

    const layout = buildThreadListV2Items({
      supervisorByCodingThreadKey: index.supervisorByCodingThreadKey,
      threads,
      environmentId: null,
      searchQuery: "",
      now: NOW,
      botsShelfExpanded: true,
      collapsedBotKeys: new Set([botKey(environmentId, manet.id)]),
    });
    const listed = buildThreadListV2ListItems({
      items: layout.items,
      pendingTasks: [],
      botsCount: layout.botsCount,
      botsShelfExpanded: true,
      botsShelfHeaderIndex: layout.botsShelfHeaderIndex,
      botGroupStarts: layout.botGroupStarts,
    }).flatMap((item) =>
      item.type === "v2-thread"
        ? [item.item.thread.title]
        : item.type === "v2-bot-group"
          ? [`Bot ${item.botEntry.bot.name}`]
          : [],
    );

    expect(listed).toContain("Bot Manet");
    expect(listed).not.toContain("Manet first");
    expect(listed).not.toContain("Manet second");
    expect(listed).toContain("Navani first");
  });
});
