import {
  BotCreateInput,
  BotDocumentsPatch,
  BotDoneInput,
  BotOwnDocumentsPatch,
  BotId,
  BotListInput,
  BotMessageInput,
  BotRecord,
  BotSharedPage,
  BotSlug,
  BotStatus,
  BotTask,
  BotTaskInput,
  BotUpdateInput,
  clampedPositiveInt,
  IsoDateTime,
  MessageId,
  OrchestrationThreadSearchSource,
  OrchestratorMcpFailure,
  ProviderInstanceId,
  ProviderOptionSelections,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TrimmedNonEmptyString,
  BotTaskStatus,
} from "@t3tools/contracts";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import { SHARE_PAGE_TOOL_NAME } from "@t3tools/shared/toolOutput";

import { MAX_WAKE_DEPTH } from "../../../bots/BotHandoff.ts";
import * as BotService from "../../../bots/BotService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolExposure from "../../McpToolExposure.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BotService.BotService,
  ],
};

const botSettings = Struct.omit(BotUpdateInput.fields, ["botId", "slug", "documents"]);

const BotSaved = Schema.Struct({
  botId: BotId,
  slug: BotSlug,
  name: BotRecord.fields.name,
  threadId: BotRecord.fields.threadId,
  link: Schema.String,
});

const BotConversationReset = Schema.Struct({
  previousThreadId: ThreadId,
  deletedThreadIds: Schema.Array(ThreadId),
  reboundScheduledTaskIds: Schema.Array(ScheduledTaskId),
  removedTranscripts: Schema.Array(Schema.String),
});

const BotListTool = Tool.make("bot_list", {
  ...shared,
  description:
    "List Bots: persistent agents with their own thread, folder, and memory. From a Bot, hand one work with `bot_task`.",
  parameters: BotListInput,
  success: Schema.Struct({
    bots: Schema.Array(
      Schema.Struct({
        ...Struct.pick(BotRecord.fields, [
          "id",
          "slug",
          "name",
          "role",
          "groupName",
          "isPrimary",
          "threadId",
        ]),
        status: BotStatus,
        link: Schema.String,
      }),
    ),
  }),
})
  .annotate(Tool.Title, "List Bots")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const BotTaskTool = Tool.make("bot_task", {
  ...shared,
  description:
    "Hand a peer Bot work, as this Bot. Wakes it with `brief` and opens a task that stays open until it calls `bot_done`. With `mode: help` (default) its result arrives later as a message here and you tell the user, so end your turn. With `mode: handover` the peer owns the goal and tells the user itself. When the user says they'll continue with the peer directly, pass the open help task's `taskId` with `mode: handover` to hand it over. Pass `parentTaskId` when this serves a task you received. A task still unfinished after `staleAfterMinutes` wakes you both once.",
  parameters: Schema.Struct(Struct.omit(BotTaskInput.fields, ["fromBotId"])),
  success: Schema.Struct({
    taskId: BotTask.members[0].fields.id,
    targetSlug: BotSlug,
    targetThreadId: ThreadId,
    link: Schema.String,
    runId: RunId,
  }),
})
  .annotate(Tool.Title, "Hand a Bot a task")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(Tool.Meta, McpToolExposure.ALWAYS_LOAD)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenOutsideBots);

const BotDoneTool = Tool.make("bot_done", {
  ...shared,
  description:
    "Close a task you received, once: with its result, a question that blocks it, or why you stopped. A help task wakes the Bot that asked with `result` (cut at 1,000 characters) and `link`, and that Bot tells the user. A handover wakes nobody; tell the user yourself.",
  parameters: Schema.Struct(Struct.omit(BotDoneInput.fields, ["fromBotId"])),
  success: Schema.Struct({ taskId: BotDoneInput.fields.taskId, status: BotTaskStatus }),
})
  .annotate(Tool.Title, "Close a Bot task")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(Tool.Meta, McpToolExposure.ALWAYS_LOAD)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenOutsideBots);

const BotMessageTool = Tool.make("bot_message", {
  ...shared,
  description: `Message a peer Bot by slug, as this Bot. Plain talk: it opens and closes no task. Without \`wake: true\` it waits for the peer's next turn. Past ${MAX_WAKE_DEPTH} wakes in a row, a wake waits too.`,
  parameters: Schema.Struct(Struct.omit(BotMessageInput.fields, ["fromBotId"])),
  success: Schema.Struct({
    targetSlug: BotSlug,
    targetThreadId: ThreadId,
    link: Schema.String,
    delivered: Schema.Literals(["now", "next_turn"]),
    note: Schema.String,
  }),
})
  .annotate(Tool.Title, "Message a Bot")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(Tool.Meta, McpToolExposure.ALWAYS_LOAD);

const BotCreateTool = Tool.make("bot_create", {
  ...shared,
  description:
    "Propose a Bot (Bot threads only). The user creates it from a card, and you get a message. A user message withdraws waiting proposals, so propose again. Its thread starts idle until messaged. `modelSelection` parts you omit default to this Bot's own. `soul`, `now` and `memory` seed its SOUL, NOW and MEMORY.",
  parameters: Schema.Struct({
    name: BotCreateInput.fields.name,
    slug: BotCreateInput.fields.slug,
    // Icons can be uploads, and a proposal's design is shown and stored in the thread.
    ...Struct.omit(botSettings, ["name", "muted", "archived", "modelSelection", "iconRules"]),
    modelSelection: Schema.optionalKey(
      Schema.Struct({
        instanceId: Schema.optionalKey(ProviderInstanceId),
        model: Schema.optionalKey(TrimmedNonEmptyString),
        options: Schema.optionalKey(ProviderOptionSelections),
      }),
    ),
    ...BotOwnDocumentsPatch.fields,
  }),
  success: Schema.Struct({
    status: Schema.Literal("proposed"),
    name: BotRecord.fields.name,
    slug: Schema.NullOr(BotSlug),
  }),
})
  .annotate(Tool.Title, "Propose a Bot")
  .annotate(Tool.Destructive, false);

const BotUpdateTool = Tool.make("bot_update", {
  ...shared,
  dependencies: [...shared.dependencies, ProviderRegistry.ProviderRegistry],
  description:
    "Change the Bot `botId` or `slug` names, else the calling Bot. Omitted fields stay. `soul`, `now`, `memory` and the shared `team` replace those documents. `archived: true` hides it from the roster. `resetConversation: true` moves it to a fresh thread and deletes its old thread, that thread's subagents, side chats and delegated threads, and their Claude and Antigravity sessions, for good; its folder, scheduled tasks and open Bot tasks stay. Not from the Bot's own thread, and only while it is idle. A new `soul` or `team`, adding `tools`, a broader `runtimeMode` or another agent mode in `modelSelection`, waits for the user's approval. A Bot can't move a Bot to another provider.",
  parameters: Schema.Struct({
    botId: Schema.optionalKey(BotId),
    slug: Schema.optionalKey(BotSlug),
    ...botSettings,
    ...BotDocumentsPatch.fields,
    resetConversation: Schema.optionalKey(Schema.Boolean),
  }),
  success: Schema.Struct({
    ...BotSaved.fields,
    reset: Schema.optionalKey(BotConversationReset),
  }),
})
  .annotate(Tool.Title, "Update a Bot")
  .annotate(Tool.Destructive, true);

const BotSearchHistoryTool = Tool.make("bot_search_history", {
  ...shared,
  description: "Search this Bot's thread and the coding threads it messaged.",
  parameters: Schema.Struct({
    query: TrimmedNonEmptyString,
    limit: Schema.optionalKey(clampedPositiveInt(50)),
    includeCodingThreads: Schema.optionalKey(Schema.Boolean),
  }),
  success: Schema.Struct({
    matches: Schema.Array(
      Schema.Struct({
        messageId: MessageId,
        threadId: ThreadId,
        isBotThread: Schema.Boolean,
        source: OrchestrationThreadSearchSource,
        createdBy: Schema.Literals(["user", "agent"]),
        snippet: Schema.String,
        messageCreatedAt: Schema.NullOr(IsoDateTime),
        link: Schema.String,
      }),
    ),
  }),
})
  .annotate(Tool.Title, "Search Bot history")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const SharePageTool = Tool.make(SHARE_PAGE_TOOL_NAME, {
  ...shared,
  dependencies: [...shared.dependencies, FileSystem.FileSystem, Path.Path],
  description:
    "Send the user a page from your `pages/` folder as a card that opens it beside the chat. Share a report, research result or plan this way.",
  parameters: BotSharedPage,
  success: Schema.Struct({ shared: Schema.Literal(true) }),
})
  .annotate(Tool.Title, "Share a page")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Meta, McpToolExposure.ALWAYS_LOAD)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenOutsideBots);

export const BotsToolkit = Toolkit.make(
  BotListTool,
  BotTaskTool,
  BotDoneTool,
  BotMessageTool,
  BotCreateTool,
  BotUpdateTool,
  BotSearchHistoryTool,
  SharePageTool,
);
