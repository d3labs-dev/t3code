import {
  BOT_DEFAULT_TOOLS,
  BotCreateInput,
  type BotError,
  type BotId,
  type BotMcpServerConfig,
  type BotRecord,
  type BotSlug,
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
import { resolveRuntimeMode } from "../../delegatedTaskModes.ts";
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
const CUSTOM_MCP_SERVERS_APPROVAL = "bot-custom-mcp-servers";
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
  const modelSelection = input.modelSelection ?? caller?.modelSelection;
  if (modelSelection === undefined) {
    return yield* invalidRequest("Pass modelSelection when calling outside a thread.");
  }
  const bots = yield* BotService.BotService;
  const callingBot =
    caller === undefined
      ? undefined
      : Option.getOrUndefined(
          yield* bots.getByThreadId(caller.id).pipe(Effect.mapError(toMcpFailure)),
        );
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

const customMcpServersQuestion = (
  bot: BotRecord,
  servers: Readonly<Record<string, BotMcpServerConfig>>,
) =>
  [
    `Replace the custom MCP servers of the Bot "${bot.name}" (@${bot.slug})?`,
    ...(Object.keys(servers).length === 0
      ? ["Custom MCP servers: none. This removes all of them."]
      : ["Custom MCP servers:", ...customMcpServerLines(servers)]),
  ].join("\n");

/** The user's answer to `message`: one this call brings back for the same `state`, else a new ask. */
const approval = Effect.fn("mcp.approval")(function* (key: string, state: string, message: string) {
  const reply = yield* McpClientInput.answered(key);
  return reply !== undefined && reply.state === state
    ? reply.answer
    : yield* McpClientInput.askApproval({ key, state, message });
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
const CUSTOM_MCP_SERVERS_REFUSAL = {
  asking: "Changing a Bot's custom MCP servers",
  fallback: "Share the change so the user can make it from a client that shows approvals.",
  unchanged: "Nothing about the Bot changed.",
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
  bot_message: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const { scope, bot: sender } = yield* callingBot("bot_message");
      const bots = yield* BotService.BotService;
      const { exchange } = yield* bots
        .sendMessage({ ...input, fromBotId: sender.id })
        .pipe(Effect.mapError(toMcpFailure));
      return {
        exchangeId: exchange.id,
        targetBotId: exchange.toBotId,
        targetSlug: input.to,
        targetThreadId: exchange.watchedThreadId,
        link: McpInvocationContext.threadLinkFor(scope, exchange.watchedThreadId),
        runId: exchange.targetRunId,
        hopCount: exchange.hopCount,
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
        // A custom MCP server is new capability that no grant names, so the user's approval is
        // its only gate, even when a Bot changes its own.
        if (change.customMcpServers !== undefined) {
          const { bot } = yield* bots
            .get({ botId: change.botId })
            .pipe(Effect.mapError(toMcpFailure));
          const answer = yield* approval(
            CUSTOM_MCP_SERVERS_APPROVAL,
            yield* approvalState(encodeUpdate(change)),
            customMcpServersQuestion(bot, change.customMcpServers),
          );
          if (answer !== "accepted") {
            return yield* approvalRefused(answer, CUSTOM_MCP_SERVERS_REFUSAL);
          }
        }
        const { scope } = yield* check;
        const { bot } = yield* bots.update(change).pipe(Effect.mapError(toMcpFailure));
        return savedBot(scope, bot);
      }),
  ),
});
