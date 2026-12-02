import {
  BOT_DEFAULT_COLOR,
  BOT_DEFAULT_TOOLS,
  BotCreateInput,
  type BotDesignApproval,
  type BotError,
  type BotId,
  type BotMcpServerConfig,
  type BotRecord,
  type BotSlug,
  type ModelSelection,
  type ProviderOptionDescriptor,
  BotUpdateInput,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { Tool } from "effect/ai";

import * as BotService from "../../../bots/BotService.ts";
import { callerBot, refuseBotProviderChange } from "../../botCaller.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import {
  isAgentModePick,
  providerOptionDescriptors,
  resolveRuntimeMode,
  runtimeModeRank,
} from "../../delegatedTaskModes.ts";
import * as McpClientInput from "../../McpClientInput.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { type Caller, readCaller } from "../../threadAccess.ts";
import { BotsToolkit } from "./tools.ts";

const toMcpFailure = (error: BotError) =>
  new OrchestratorMcpFailure({
    code: error.code === "operation_failed" ? "orchestration_error" : "invalid_request",
    message: error.message,
  });

const invalidRequest = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const documentsPatch = (documents: {
  readonly soul?: string | undefined;
  readonly now?: string | undefined;
  readonly memory?: string | undefined;
  readonly heartbeat?: string | undefined;
}) => ({
  ...(documents.soul === undefined ? {} : { soul: documents.soul }),
  ...(documents.now === undefined ? {} : { now: documents.now }),
  ...(documents.memory === undefined ? {} : { memory: documents.memory }),
  ...(documents.heartbeat === undefined ? {} : { heartbeat: documents.heartbeat }),
});

const savedBot = (scope: McpInvocationContext.McpInvocationScope, bot: BotRecord) => ({
  botId: bot.id,
  slug: bot.slug,
  name: bot.name,
  threadId: bot.threadId,
  link: McpInvocationContext.threadLinkFor(scope, bot.threadId, bot.name),
});

const findBotId = Effect.fn("mcp.findBotId")(function* (
  botId: BotId | undefined,
  slug: BotSlug | undefined,
) {
  if (botId !== undefined) return botId;
  if (slug === undefined) return yield* invalidRequest("Pass botId or slug.");
  const bots = yield* BotService.BotService;
  const bot = yield* bots.getBySlug(slug).pipe(Effect.mapError(toMcpFailure));
  if (Option.isNone(bot)) return yield* invalidRequest(`No Bot has the slug "${slug}".`);
  return bot.value.id;
});

const callingBot = Effect.fn("mcp.callingBot")(function* (tool: string) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const bots = yield* BotService.BotService;
  const bot =
    scope.thread === undefined
      ? Option.none<BotRecord>()
      : yield* bots.getByThreadId(scope.thread.threadId).pipe(Effect.mapError(toMcpFailure));
  if (Option.isNone(bot)) {
    return yield* invalidRequest(`Only a Bot's own thread can call ${tool}.`);
  }
  return { scope, bot: bot.value };
});

// The approval step follows rohit3a/t3code@5012a601 (MIT, same notice as this repo's LICENSE),
// apps/server/src/mcp/toolkits/bots/factory.ts and bots/BotFactoryPolicy.ts.
type BotCreateParams = Tool.Parameters<(typeof BotsToolkit.tools)["bot_create"]>;

const BOT_CREATE_APPROVAL = "bot-create";
const BOT_GRANTS_APPROVAL = "bot-grants";
const SOUL_SUMMARY_LENGTH = 280;

const capabilityDenied = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message });

/**
 * A Bot may hand a new Bot only names it holds itself. An omitted list takes its default within
 * those names; a thread outside a Bot has no list, so it can grant any.
 */
const withinCallerGrants = (
  kind: "Tools" | "MCP servers",
  requested: ReadonlyArray<string> | undefined,
  fallback: ReadonlyArray<string>,
  granted: ReadonlyArray<string> | undefined,
) => {
  if (granted === undefined) return Effect.succeed(requested ?? fallback);
  if (requested === undefined)
    return Effect.succeed(fallback.filter((name) => granted.includes(name)));
  const outside = requested.filter((name) => !granted.includes(name));
  return outside.length === 0
    ? Effect.succeed(requested)
    : Effect.fail(
        capabilityDenied(
          `${kind} ${outside.join(", ")} are outside the calling Bot's own grants (${granted.join(", ") || "none"}). Ask for no more than it has.`,
        ),
      );
};

/** The Bot exactly as it would be made: modes and grants capped at the caller's own. */
const designBot = Effect.fn("mcp.designBot")(function* (
  { soul, now, memory, heartbeat, ...input }: BotCreateParams,
  { caller, limits }: Caller,
) {
  const bots = yield* BotService.BotService;
  const callingBot =
    caller === undefined
      ? undefined
      : Option.getOrUndefined(
          yield* bots.getByThreadId(caller.id).pipe(Effect.mapError(toMcpFailure)),
        );
  const modelSelection =
    input.modelSelection ?? callingBot?.modelSelection ?? caller?.modelSelection;
  if (modelSelection === undefined) {
    return yield* invalidRequest("Pass modelSelection when calling outside a thread.");
  }
  if (callingBot !== undefined) {
    yield* refuseBotProviderChange(callingBot.modelSelection.instanceId, modelSelection.instanceId);
  }
  return {
    ...input,
    modelSelection,
    runtimeMode: yield* resolveRuntimeMode(limits.runtimeMode, input.runtimeMode),
    tools: yield* withinCallerGrants("Tools", input.tools, BOT_DEFAULT_TOOLS, callingBot?.tools),
    mcpServerNames: yield* withinCallerGrants(
      "MCP servers",
      input.mcpServerNames,
      [],
      callingBot?.mcpServerNames,
    ),
    documents: documentsPatch({ soul, now, memory, heartbeat }),
  };
});

type BotDesign = Effect.Success<ReturnType<typeof designBot>>;

/**
 * The request's state fingerprints the exact change, so an answer covers only that change. It is
 * a hash because a sessionless client gets the state back, and the change can carry secrets.
 */
const approvalState = Effect.fn("mcp.approvalState")(
  function* <E extends { readonly message: string }>(encoded: Effect.Effect<string, E>) {
    const digest = yield* Digest.Digest;
    const bytes = yield* digest.digest(Digest.sha256, new TextEncoder().encode(yield* encoded));
    return Hex.encode(bytes);
  },
  Effect.provide(Digest.layerWebCrypto),
  Effect.mapError(
    (error) => new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
  ),
);
const encodeDesign = Schema.encodeEffect(Schema.fromJsonString(BotCreateInput));
const encodeUpdate = Schema.encodeEffect(Schema.fromJsonString(BotUpdateInput));

const excerpt = (text: string) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= SOUL_SUMMARY_LENGTH
    ? flat
    : `${flat.slice(0, SOUL_SUMMARY_LENGTH - 1).trimEnd()}…`;
};

const listed = (names: ReadonlyArray<string>) => (names.length === 0 ? "none" : names.join(", "));

const MASKED = "••••";

/** Each entry as it would run, with header and env values masked: those are its secrets. */
const customMcpServerLines = (servers: Readonly<Record<string, BotMcpServerConfig>>) =>
  Object.entries(servers).flatMap(([name, config]) => {
    const [target, secretsLabel, secrets] =
      config.type === "stdio"
        ? [[config.command, ...(config.args ?? [])].join(" "), "env", config.env]
        : [config.url, "headers", config.headers];
    const keys = Object.keys(secrets ?? {});
    return [
      `- ${name} (${config.type}): ${target}`,
      ...(keys.length === 0
        ? []
        : [`  ${secretsLabel}: ${keys.map((key) => `${key}=${MASKED}`).join(", ")}`]),
    ];
  });

const approvalCard = (design: BotDesign): BotDesignApproval => ({
  name: design.name,
  role: design.role?.trim() ?? "",
  color: design.color ?? BOT_DEFAULT_COLOR,
  model: design.modelSelection.model,
  runtimeMode: design.runtimeMode,
  tools: design.tools,
  mcpServers: [...design.mcpServerNames, ...Object.keys(design.customMcpServers ?? {})],
  ...(design.documents.soul === undefined ? {} : { soul: design.documents.soul }),
  ...(design.isPrimary === true ? { isPrimary: true } : {}),
});

const approvalQuestion = (design: BotDesign) =>
  [
    `Create the Bot "${design.name}"${design.slug === undefined ? "" : ` (@${design.slug})`}?`,
    `Role: ${design.role?.trim() || "none"}`,
    `Model: ${design.modelSelection.model} (${design.modelSelection.instanceId})`,
    `Runtime mode: ${design.runtimeMode}`,
    `Tools: ${listed(design.tools)}`,
    `MCP servers: ${listed(design.mcpServerNames)}`,
    ...(design.customMcpServers === undefined || Object.keys(design.customMcpServers).length === 0
      ? []
      : ["Custom MCP servers:", ...customMcpServerLines(design.customMcpServers)]),
    ...(design.isPrimary === true ? ["Primary Bot: yes, replacing the current one"] : []),
    `SOUL: ${design.documents.soul === undefined ? "default, written from the name and role" : excerpt(design.documents.soul)}`,
  ].join("\n");

type GrantChange = Pick<
  BotUpdateInput,
  "tools" | "mcpServerNames" | "runtimeMode" | "customMcpServers" | "modelSelection"
>;

const modelLabel = (selection: ModelSelection) => `${selection.model} (${selection.instanceId})`;

const namesChange = (
  label: string,
  held: ReadonlyArray<string>,
  next: ReadonlyArray<string> | undefined,
) => {
  if (next === undefined) return undefined;
  const added = next.filter((name) => !held.includes(name));
  const removed = held.filter((name) => !next.includes(name));
  if (added.length === 0 && removed.length === 0) return undefined;
  const delta = [
    ...(added.length === 0 ? [] : [`adds ${added.join(", ")}`]),
    ...(removed.length === 0 ? [] : [`removes ${removed.join(", ")}`]),
  ];
  return {
    widens: added.length > 0,
    lines: [`${label}: ${listed(held)} → ${listed(next)} (${delta.join("; ")})`],
  };
};

const agentModes = (
  selection: ModelSelection | undefined,
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
) =>
  (selection?.options ?? [])
    .filter((option) => isAgentModePick(option, descriptors))
    .map((option) => `${option.value}`)
    .join(", ") || "agent default";

/** T3 cannot rank an agent's own modes, and one may skip every approval, so any change asks. */
const agentModeChange = (
  held: ModelSelection,
  next: ModelSelection | undefined,
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
) => {
  if (next === undefined) return undefined;
  const from = agentModes(held.instanceId === next.instanceId ? held : undefined, descriptors);
  const to = agentModes(next, descriptors);
  return from === to ? undefined : { widens: true, lines: [`Agent mode: ${from} → ${to}`] };
};

/**
 * The card for a change that widens what a Bot can use, listing every grant it changes; none when
 * it only narrows. A custom MCP server is new capability that no grant names, so it always asks.
 * Another provider instance may not enforce the Bot's tools (only the Claude adapter does), so a
 * Bot may not move one there at all.
 */
const grantChangeQuestion = (
  bot: BotRecord,
  change: GrantChange,
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
) => {
  const changes = [
    namesChange("Tools", bot.tools, change.tools),
    namesChange("MCP servers", bot.mcpServerNames, change.mcpServerNames),
    change.runtimeMode === undefined || change.runtimeMode === bot.runtimeMode
      ? undefined
      : {
          widens: runtimeModeRank(change.runtimeMode) > runtimeModeRank(bot.runtimeMode),
          lines: [`Runtime mode: ${bot.runtimeMode} → ${change.runtimeMode}`],
        },
    change.modelSelection === undefined ||
    change.modelSelection.instanceId === bot.modelSelection.instanceId
      ? undefined
      : {
          widens: true,
          lines: [
            `Provider: ${modelLabel(bot.modelSelection)} → ${modelLabel(change.modelSelection)}`,
          ],
        },
    agentModeChange(bot.modelSelection, change.modelSelection, descriptors),
    change.customMcpServers === undefined
      ? undefined
      : {
          widens: true,
          lines:
            Object.keys(change.customMcpServers).length === 0
              ? ["Custom MCP servers: none. This removes all of them."]
              : ["Custom MCP servers:", ...customMcpServerLines(change.customMcpServers)],
        },
  ].filter((entry) => entry !== undefined);
  return changes.some((entry) => entry.widens)
    ? [
        `Change what the Bot "${bot.name}" (@${bot.slug}) can use?`,
        ...changes.flatMap((entry) => entry.lines),
      ].join("\n")
    : undefined;
};

/** The user's answer to `message`: one this call brings back for the same `state`, else a new ask. */
const approval = Effect.fn("mcp.approval")(function* (
  key: string,
  state: string,
  message: string,
  botDesign?: BotDesignApproval,
) {
  const reply = yield* McpClientInput.answered(key);
  return reply !== undefined && reply.state === state
    ? reply.answer
    : yield* McpClientInput.askApproval({
        key,
        state,
        message,
        ...(botDesign === undefined ? {} : { botDesign }),
      });
});

const approvalRefused = (
  answer: Exclude<McpClientInput.Approval, "accepted">,
  change: { readonly asking: string; readonly fallback: string; readonly unchanged: string },
) =>
  capabilityDenied(
    answer === "unavailable"
      ? `${change.asking} needs the user's approval, and this client cannot ask for it. ${change.fallback}`
      : answer === "declined"
        ? `The user declined, or the request expired. ${change.unchanged} Ask what to change.`
        : answer === "unconfirmed"
          ? `The user's approval could not be confirmed. ${change.unchanged} Ask again.`
          : "Waiting for the user's approval.",
  );

const BOT_CREATE_REFUSAL = {
  asking: "Creating a Bot",
  fallback: "Share the design so the user can create the Bot from the Bots screen.",
  unchanged: "No Bot was created.",
};
const BOT_GRANTS_REFUSAL = {
  asking: "Widening what a Bot can use",
  fallback: "Share the change so the user can make it from a client that shows approvals.",
  unchanged: "Nothing about the Bot changed.",
};

const MESSAGE_DELIVERY_NOTE = {
  now: (slug: string) => `Delivered; ${slug}'s turn starts now.`,
  quiet: (slug: string) => `Stored for ${slug}'s next turn; nothing woke it.`,
  too_deep: (slug: string) =>
    `Held for ${slug}'s next turn: this back-and-forth went too deep to wake it again.`,
};

export const layer = McpToolAccess.toLayer(BotsToolkit, {
  bot_list: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const { scope } = yield* readCaller();
      const bots = yield* BotService.BotService;
      const roster = yield* bots.list(input).pipe(Effect.mapError(toMcpFailure));
      return {
        bots: roster.bots.map(({ bot, status }) => ({
          id: bot.id,
          slug: bot.slug,
          name: bot.name,
          role: bot.role,
          groupName: bot.groupName,
          isPrimary: bot.isPrimary,
          threadId: bot.threadId,
          status,
          link: McpInvocationContext.threadLinkFor(scope, bot.threadId, bot.name),
        })),
      };
    }),
  ),
  bot_task: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const { scope, bot: requester } = yield* callingBot("bot_task");
      const bots = yield* BotService.BotService;
      const { task, delivery } = yield* bots
        .createTask({ ...input, fromBotId: requester.id })
        .pipe(Effect.mapError(toMcpFailure));
      return {
        taskId: task.id,
        targetSlug: input.to,
        targetThreadId: delivery.threadId,
        link: McpInvocationContext.threadLinkFor(scope, delivery.threadId),
        runId: delivery.runId,
      };
    }),
  ),
  bot_done: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const { bot } = yield* callingBot("bot_done");
      const bots = yield* BotService.BotService;
      const { task } = yield* bots
        .done({ ...input, fromBotId: bot.id })
        .pipe(Effect.mapError(toMcpFailure));
      return { taskId: task.id, status: task.status };
    }),
  ),
  bot_message: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const { scope, bot: sender } = yield* callingBot("bot_message");
      const bots = yield* BotService.BotService;
      const { threadId, delivery } = yield* bots
        .sendMessage({ ...input, fromBotId: sender.id })
        .pipe(Effect.mapError(toMcpFailure));
      return {
        targetSlug: input.to,
        targetThreadId: threadId,
        link: McpInvocationContext.threadLinkFor(scope, threadId),
        delivered: delivery.when,
        note: MESSAGE_DELIVERY_NOTE[delivery.when === "now" ? "now" : delivery.reason](input.to),
      };
    }),
  ),
  bot_search_history: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const { scope, bot } = yield* callingBot("bot_search_history");
      const bots = yield* BotService.BotService;
      const { matches } = yield* bots
        .searchHistory({ ...input, botId: bot.id })
        .pipe(Effect.mapError(toMcpFailure));
      return {
        matches: matches.map((match) => ({
          ...match,
          link: McpInvocationContext.threadLinkFor(scope, match.threadId),
        })),
      };
    }),
  ),
  bot_create: McpToolAccess.writesEnvironment((input, check) =>
    Effect.gen(function* () {
      const asked = yield* check;
      const bots = yield* BotService.BotService;
      const design = yield* designBot(input, asked);
      if (asked.caller !== undefined) {
        yield* bots.assertCanCreateFrom(asked.caller.id).pipe(Effect.mapError(toMcpFailure));
      }
      // Whatever the caller's runtime mode, a new Bot is the user's call.
      const answer = yield* approval(
        BOT_CREATE_APPROVAL,
        yield* approvalState(encodeDesign(design)),
        approvalQuestion(design),
        approvalCard(design),
      );
      if (answer !== "accepted") return yield* approvalRefused(answer, BOT_CREATE_REFUSAL);

      const approved = yield* check;
      const { bot } = yield* bots
        .create(design, approved.caller?.id)
        .pipe(Effect.mapError(toMcpFailure));
      return savedBot(approved.scope, bot);
    }),
  ),
  bot_update: McpToolAccess.writesEnvironment(
    ({ botId, slug, soul, now, memory, heartbeat, ...input }, check) =>
      Effect.gen(function* () {
        yield* check;
        const bots = yield* BotService.BotService;
        const change = {
          ...input,
          botId: yield* findBotId(botId, slug),
          documents: documentsPatch({ soul, now, memory, heartbeat }),
        };
        // The user's approval is the only gate on widening, even when a Bot changes its own.
        const { bot: held } = yield* bots
          .get({ botId: change.botId })
          .pipe(Effect.mapError(toMcpFailure));
        if (change.modelSelection !== undefined && Option.isSome(yield* callerBot)) {
          yield* refuseBotProviderChange(
            held.modelSelection.instanceId,
            change.modelSelection.instanceId,
          );
        }
        const providers =
          change.modelSelection === undefined
            ? []
            : yield* (yield* ProviderRegistry.ProviderRegistry).getProviders;
        const question = grantChangeQuestion(
          held,
          change,
          providerOptionDescriptors(
            providers.find((provider) => provider.instanceId === change.modelSelection?.instanceId),
          ),
        );
        if (question !== undefined) {
          const answer = yield* approval(
            BOT_GRANTS_APPROVAL,
            yield* approvalState(encodeUpdate(change)),
            question,
          );
          if (answer !== "accepted") return yield* approvalRefused(answer, BOT_GRANTS_REFUSAL);
        }
        const { scope } = yield* check;
        const { bot } = yield* bots.update(change).pipe(Effect.mapError(toMcpFailure));
        return savedBot(scope, bot);
      }),
  ),
});
