import {
  IsoDateTime,
  MessageId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import {
  BotCreateInput,
  BotDocumentsPatch,
  BotDoneInput,
  BotOwnDocumentsPatch,
  BotId,
  BotListInput,
  BotMessageInput,
  BotRecord,
  BotSlug,
  BotStartHeldTaskInput,
  BotStatus,
  BotTask,
  BotTaskInput,
  BotUpdateInput,
  BotTaskStatus,
} from "@t3tools/contracts/bot";
import { ProviderOptionSelections } from "@t3tools/contracts/model";
import { clampedPositiveInt, OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { OrchestrationThreadSearchSource } from "@t3tools/contracts/threadSearch";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import { MAX_WAKE_DEPTH } from "../../../bots/BotHandoff.ts";
import * as BotFolders from "../../../bots/BotFolders.ts";
import * as BotService from "../../../bots/BotService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolExposure from "../../McpToolExposure.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";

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
    "Hand a peer Bot work, as this Bot. Wakes it with `brief` and opens a task that stays open until it calls `bot_done`. Its result arrives later as a message here, so end your turn. You tell the user, unless that message says they already have it. Pass `parentTaskId` when this serves a task you received. A task still unfinished after `staleAfterMinutes` wakes you both once. `hold: true` only records it in both Bots' Open tasks; start it later with `heldTaskId`, which takes no `to`.",
  // One flat struct, since some providers reject a tool whose input is a union.
  parameters: Schema.Struct({
    to: Schema.optionalKey(BotTaskInput.fields.to),
    brief: Schema.optionalKey(BotTaskInput.fields.brief).annotate({
      description: "Required with `to`. With `heldTaskId`, replaces the brief on record.",
    }),
    hold: Schema.optionalKey(Schema.Boolean),
    heldTaskId: Schema.optionalKey(BotStartHeldTaskInput.fields.heldTaskId),
    ...Struct.pick(BotTaskInput.fields, ["parentTaskId", "staleAfterMinutes"]),
  }),
  success: Schema.Struct({
    taskId: BotTask.members[0].fields.id,
    status: BotTaskStatus,
    targetSlug: BotSlug,
    targetThreadId: ThreadId,
    link: Schema.String,
    /** Absent for a held task, which starts no run. */
    runId: Schema.optionalKey(RunId),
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
    "Close a task you received, once: with its result, a question that blocks it, or why you stopped. The Bot that asked gets `result` (cut at 1,000 characters) and `link`. With `userFollowedHere: true` your reply gives the user the result; otherwise that Bot tells them. Also drops a task you put on hold, waking nobody.",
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
  dependencies: [
    ...shared.dependencies,
    ProviderRegistry.ProviderRegistry,
    OrchestratorMcpService.OrchestratorMcpService,
  ],
  description:
    "Change the Bot `botId` or `slug` names, else the calling Bot. Omitted fields stay. `soul`, `now`, `memory` and the shared `team` replace those documents. `archived: true` hides it from the roster. `resetConversation: true` moves it to a fresh thread and deletes its old thread, that thread's subagents, side chats and delegated threads, and their Claude and Antigravity sessions, for good; its folder, scheduled tasks and open Bot tasks stay. Not from the Bot's own thread, and only while it is idle. A new `soul` or `team`, a broader `runtimeMode`, or another provider or agent mode in `modelSelection`, opens its own approval card.",
  parameters: Schema.Struct({
    botId: Schema.optionalKey(BotId),
    slug: Schema.optionalKey(BotSlug),
    ...botSettings,
    ...BotDocumentsPatch.fields,
    resetConversation: Schema.optionalKey(Schema.Boolean),
  }),
  success: Schema.Struct({
    ...BotSaved.fields,
    note: Schema.optionalKey(Schema.String),
    reset: Schema.optionalKey(BotConversationReset),
  }),
})
  .annotate(Tool.Title, "Update a Bot")
  .annotate(Tool.Destructive, true);

const BotSkillTool = Tool.make("bot_skill", {
  ...shared,
  dependencies: [
    ...shared.dependencies,
    BotFolders.BotFolders,
    OrchestratorMcpService.OrchestratorMcpService,
  ],
  description:
    "Save a skill for this Bot or every Bot. Only when the user asks for a skill, and then instead of writing its file or following a skill-creation guide. `description` says when to use it, `text` is its Markdown without frontmatter. Creates `name` (lowercase-with-hyphens) or replaces it: read its SKILL.md first and send all of the new text. The user approves the exact text on a card. It loads from your next turn. This Bot's own skill wins over one for every Bot with the same name.",
  parameters: Schema.Struct({
    name: TrimmedNonEmptyString,
    // Codex drops a skill whose description is longer, and small models probe a tool with "x".
    description: TrimmedNonEmptyString.check(Schema.isMinLength(10), Schema.isMaxLength(1024)),
    // Within what the approval card shows uncut.
    text: TrimmedNonEmptyString.check(Schema.isMinLength(10), Schema.isMaxLength(50_000)),
    scope: Schema.Literals(["this_bot", "every_bot"]),
  }),
  success: Schema.Struct({ path: Schema.String, note: Schema.String }),
})
  .annotate(Tool.Title, "Save a skill")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenOutsideBots);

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

export const BotsToolkit = Toolkit.make(
  BotListTool,
  BotTaskTool,
  BotDoneTool,
  BotMessageTool,
  BotCreateTool,
  BotUpdateTool,
  BotSkillTool,
  BotSearchHistoryTool,
);
