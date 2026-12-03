import {
  BotCreateInput,
  BotDocumentsPatch,
  BotExchange,
  BotId,
  BotListInput,
  BotMessageInput,
  BotRecord,
  BotSlug,
  BotStatus,
  BotUpdateInput,
  clampedPositiveInt,
  IsoDateTime,
  MessageId,
  OrchestrationThreadSearchSource,
  OrchestratorMcpFailure,
  ProviderInstanceId,
  ProviderOptionSelections,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { McpSchema, Tool, Toolkit } from "effect/ai";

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

// Proactive check-ins are the user's opt-in, so they stay out.
const botSettings = Struct.omit(BotUpdateInput.fields, ["botId", "slug", "proactive", "documents"]);

const BotSaved = Schema.Struct({
  botId: BotId,
  slug: BotSlug,
  name: BotRecord.fields.name,
  threadId: BotRecord.fields.threadId,
  link: Schema.String,
});

const BotListTool = Tool.make("bot_list", {
  ...shared,
  description:
    "List Bots: persistent agents with their own thread, folder, and memory. Message one with `bot_message`.",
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

const BotMessageTool = Tool.make("bot_message", {
  ...shared,
  description:
    "Message a peer Bot by slug, as this Bot. Only a Bot's thread can call it. Its reply arrives later as a new message here, so end your turn instead of waiting. `expectReply: false` skips that wake.",
  parameters: Schema.Struct(Struct.omit(BotMessageInput.fields, ["fromBotId"])),
  success: Schema.Struct({
    exchangeId: BotExchange.fields.id,
    targetBotId: BotExchange.fields.toBotId,
    targetSlug: BotSlug,
    targetThreadId: BotExchange.fields.watchedThreadId,
    link: Schema.String,
    runId: BotExchange.fields.targetRunId,
    depth: BotExchange.fields.depth,
  }),
})
  .annotate(Tool.Title, "Message a Bot")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(Tool.Meta, McpToolExposure.ALWAYS_LOAD);

const BotCreateTool = Tool.make("bot_create", {
  ...shared,
  description:
    "Propose a Bot (Bot threads only). The user creates it from a card, and you get a message. A user message withdraws waiting proposals, so propose again. Its thread starts idle until messaged. `modelSelection` parts you omit default to this Bot's own. `soul`, `now`, `memory` and `heartbeat` seed its SOUL.md, NOW.md, MEMORY.md and HEARTBEAT.md.",
  parameters: Schema.Struct({
    name: BotCreateInput.fields.name,
    slug: BotCreateInput.fields.slug,
    // Custom servers carry secrets, and a proposal's design is shown and stored in the thread.
    ...Struct.omit(botSettings, [
      "name",
      "muted",
      "archived",
      "customMcpServers",
      "modelSelection",
    ]),
    modelSelection: Schema.optionalKey(
      Schema.Struct({
        instanceId: Schema.optionalKey(ProviderInstanceId),
        model: Schema.optionalKey(TrimmedNonEmptyString),
        options: Schema.optionalKey(ProviderOptionSelections),
      }),
    ),
    ...BotDocumentsPatch.fields,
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
    "Change a Bot found by `botId` or `slug`. Omitted fields stay. `soul`, `now`, `memory` and `heartbeat` replace its SOUL.md, NOW.md, MEMORY.md and HEARTBEAT.md. `archived: true` hides it from the roster. `customMcpServers` replaces all its custom MCP servers and `{}` clears them. That, and adding `tools` or `mcpServerNames`, a broader `runtimeMode` or another agent mode in `modelSelection`, waits for the user's approval. A Bot can't move a Bot to another provider.",
  parameters: Schema.Struct({
    botId: Schema.optionalKey(BotId),
    slug: Schema.optionalKey(BotSlug),
    ...botSettings,
    ...BotDocumentsPatch.fields,
  }),
  success: BotSaved,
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

export const BotsToolkit = Toolkit.make(
  BotListTool,
  BotMessageTool,
  BotCreateTool,
  BotUpdateTool,
  BotSearchHistoryTool,
);
