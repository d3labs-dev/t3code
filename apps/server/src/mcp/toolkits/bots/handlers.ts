import {
  type BotDocuments,
  type BotDocumentsPatch,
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
import { structuredPatch } from "diff";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as BotService from "../../../bots/BotService.ts";
import { callerBot, refuseBotProviderChange } from "../../botCaller.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import {
  isAgentModePick,
  providerOptionDescriptors,
  runtimeModeRank,
} from "../../delegatedTaskModes.ts";
import * as McpClientInput from "../../McpClientInput.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { readCaller } from "../../threadAccess.ts";
import { BotsToolkit } from "./tools.ts";

const toMcpFailure = (error: BotError) =>
  new OrchestratorMcpFailure({
    code:
      error.code === "operation_failed"
        ? "orchestration_error"
        : error.code === "capability_denied"
          ? "capability_denied"
          : "invalid_request",
    message: error.message,
  });

const invalidRequest = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const documentsPatch = (documents: {
  readonly [Name in keyof BotDocuments]?: string | undefined;
}): typeof BotDocumentsPatch.Type =>
  Object.fromEntries(
    Object.entries(documents).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );

const savedBot = (scope: McpInvocationContext.McpInvocationScope, bot: BotRecord) => ({
  botId: bot.id,
  slug: bot.slug,
  name: bot.name,
  threadId: bot.threadId,
  link: McpInvocationContext.threadLinkFor(scope, bot.threadId, bot.name),
});

/** The Bot `botId` or `slug` names, else the calling Bot. */
const findBotId = Effect.fn("mcp.findBotId")(function* (
  botId: BotId | undefined,
  slug: BotSlug | undefined,
) {
  if (botId !== undefined) return botId;
  if (slug === undefined) {
    const caller = yield* callerBot;
    if (Option.isSome(caller)) return caller.value.id;
    return yield* invalidRequest("Pass botId or slug.");
  }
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
const BOT_UPDATE_APPROVAL = "bot-update";

const capabilityDenied = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message });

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
const encodeUpdate = Schema.encodeEffect(Schema.fromJsonString(BotUpdateInput));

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

/**
 * The unified diff hunks that turn `saved` into `next`, which clients draw as a diff. A missing
 * line break at the end is marked only when that is part of the change.
 */
const documentDiff = (saved: string, next: string) => {
  const endingChanges = saved.endsWith("\n") !== next.endsWith("\n");
  return structuredPatch("", "", saved, next, "", "", { context: 1 })
    .hunks.flatMap((hunk) => [
      `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`,
      ...hunk.lines.filter((line) => endingChanges || !line.startsWith("\\")),
    ])
    .join("\n");
};

/** A SOUL shapes who a Bot is and TEAM binds every Bot, so the user approves each change. */
const documentChangeQuestion = (
  bot: BotRecord,
  saved: BotDocuments,
  change: typeof BotDocumentsPatch.Type,
) => {
  const parts = [
    change.soul === undefined || change.soul === saved.soul
      ? undefined
      : `Change the SOUL of the Bot "${bot.name}" (@${bot.slug}):\n\n${documentDiff(saved.soul, change.soul)}`,
    change.team === undefined || change.team === saved.team
      ? undefined
      : `Change the TEAM rules every Bot follows:\n\n${documentDiff(saved.team, change.team)}`,
  ].filter((part) => part !== undefined);
  return parts.length === 0 ? undefined : parts.join("\n\n");
};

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

const BOT_UPDATE_REFUSAL = {
  asking: "This Bot change",
  fallback: "Share the change so the user can make it from a client that shows approvals.",
  unchanged: "Nothing changed.",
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
  // Whatever the caller's runtime mode, a new Bot is the user's call, made from the card.
  bot_create: McpToolAccess.writesEnvironment(({ soul, now, memory, ...input }, check) =>
    Effect.gen(function* () {
      yield* check;
      const { bot: proposer } = yield* callingBot("bot_create");
      const bots = yield* BotService.BotService;
      const { design } = yield* bots
        .propose({
          proposer,
          design: { ...input, documents: documentsPatch({ soul, now, memory }) },
        })
        .pipe(Effect.mapError(toMcpFailure));
      return { status: "proposed" as const, name: design.name, slug: design.slug ?? null };
    }),
  ),
  bot_update: McpToolAccess.writesEnvironment(
    ({ botId, slug, soul, now, memory, team, resetConversation, ...input }, check) =>
      Effect.gen(function* () {
        yield* check;
        const bots = yield* BotService.BotService;
        const change = {
          ...input,
          botId: yield* findBotId(botId, slug),
          documents: documentsPatch({ soul, now, memory, team }),
        };
        // The user's approval is the only gate on widening, even when a Bot changes its own.
        const { bot: held, documents: saved } = yield* bots
          .get({ botId: change.botId })
          .pipe(Effect.mapError(toMcpFailure));
        yield* BotService.checkDocumentBudgets(saved, change.documents).pipe(
          Effect.mapError(toMcpFailure),
        );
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
        const questions = [
          grantChangeQuestion(
            held,
            change,
            providerOptionDescriptors(
              providers.find(
                (provider) => provider.instanceId === change.modelSelection?.instanceId,
              ),
            ),
          ),
          documentChangeQuestion(held, saved, change.documents),
        ].filter((question) => question !== undefined);
        if (questions.length > 0) {
          const answer = yield* approval(
            BOT_UPDATE_APPROVAL,
            // The question shows documents as diffs from the saved ones, so it covers only those.
            yield* approvalState(
              encodeUpdate(change).pipe(
                Effect.map((encoded) => JSON.stringify([encoded, saved.soul, saved.team])),
              ),
            ),
            questions.join("\n\n"),
          );
          if (answer !== "accepted") return yield* approvalRefused(answer, BOT_UPDATE_REFUSAL);
        }
        const { scope } = yield* check;
        const { bot } = yield* bots.update(change).pipe(Effect.mapError(toMcpFailure));
        if (resetConversation !== true) return savedBot(scope, bot);
        const { detail, ...reset } = yield* bots
          .resetConversation({ botId: bot.id, callerThreadId: scope.thread?.threadId })
          .pipe(Effect.mapError(toMcpFailure));
        return { ...savedBot(scope, detail.bot), reset };
      }),
  ),
});
