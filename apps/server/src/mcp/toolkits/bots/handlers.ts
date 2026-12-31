import {
  type BotDocuments,
  type BotDocumentsPatch,
  type BotError,
  type BotId,
  type BotRecord,
  type BotSlug,
  type BotTask,
  type ProviderApprovalBotChange,
  BotUpdateInput,
} from "@t3tools/contracts/bot";
import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ServerProvider } from "@t3tools/contracts/server";
import { structuredPatch } from "diff";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as BotFolders from "../../../bots/BotFolders.ts";
import * as BotService from "../../../bots/BotService.ts";
import { BotSkillDraft, type BotSkillRefusedError } from "../../../bots/BotSkills.ts";
import { callerBot } from "../../botCaller.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import {
  isAgentModePick,
  providerOptionDescriptors,
  runtimeModeRank,
} from "../../delegatedTaskModes.ts";
import * as McpClientInput from "../../McpClientInput.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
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

const toSkillFailure = (error: BotSkillRefusedError | BotFolders.BotFolderError) =>
  error._tag === "BotSkillRefusedError"
    ? invalidRequest(error.message)
    : new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });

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
const BOT_SKILL_APPROVAL = "bot-skill";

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
const encodeSkillDraft = Schema.encodeEffect(Schema.fromJsonString(BotSkillDraft));

type GrantChange = Pick<BotUpdateInput, "runtimeMode" | "modelSelection">;

const modelLabel = (selection: ModelSelection) => `${selection.model} (${selection.instanceId})`;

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
  return from === to ? undefined : { widens: true, label: "Agent mode", value: `${from} → ${to}` };
};

/** The picked provider, once it can run the picked model. */
const checkModelSelection = Effect.fn("mcp.checkModelSelection")(function* (
  providers: ReadonlyArray<ServerProvider>,
  { instanceId, model, options }: ModelSelection,
) {
  const provider = providers.find((candidate) => candidate.instanceId === instanceId);
  if (provider === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "provider_unavailable",
      message: `Provider instance ${instanceId} is not registered.`,
    });
  }
  const constraints = OrchestratorMcpService.providerConstraints(provider, true);
  if (constraints.length > 0) {
    return yield* new OrchestratorMcpFailure({
      code: "provider_unavailable",
      message: `Provider ${instanceId} cannot run a Bot: ${constraints.join(" ")}`,
    });
  }
  const catalogModel = OrchestratorMcpService.modelCatalogSwitchedByOptions(
    provider,
    model,
    options,
  );
  if (catalogModel === undefined) {
    yield* OrchestratorMcpService.requireAdvertisedModel(provider, model);
  }
  yield* OrchestratorMcpService.validateModelOptions(provider, model, options, catalogModel);
});

/** Every grant the change moves. `target` is the provider of the change's model. */
const grantChanges = (bot: BotRecord, change: GrantChange, target: ServerProvider | undefined) => {
  const movesProvider =
    change.modelSelection !== undefined &&
    change.modelSelection.instanceId !== bot.modelSelection.instanceId;
  return [
    change.runtimeMode === undefined || change.runtimeMode === bot.runtimeMode
      ? undefined
      : {
          widens: runtimeModeRank(change.runtimeMode) > runtimeModeRank(bot.runtimeMode),
          label: "Runtime mode",
          value: `${bot.runtimeMode} → ${change.runtimeMode}`,
        },
    movesProvider
      ? {
          widens: true,
          label: "Provider",
          value: `${modelLabel(bot.modelSelection)} → ${modelLabel(change.modelSelection)}`,
        }
      : undefined,
    agentModeChange(bot.modelSelection, change.modelSelection, providerOptionDescriptors(target)),
  ].filter((entry) => entry !== undefined);
};

const DIFF_LINE_TYPES = { " ": "kept", "+": "added", "-": "removed" } as const;

/** The hunks that turn `saved` into `next`; none when the text stays the same. */
const documentDiff = (saved: string, next: string | undefined) =>
  next === undefined || next === saved
    ? undefined
    : structuredPatch("", "", saved, next, "", "", { context: 1 }).hunks.map((hunk) =>
        hunk.lines.flatMap((line) => {
          const type = DIFF_LINE_TYPES[line.charAt(0) as keyof typeof DIFF_LINE_TYPES];
          return type === undefined ? [] : [{ type, text: line.slice(1) }];
        }),
      );

const cardBot = ({ id, name, slug, role, icon, color }: BotRecord) => ({
  id,
  name,
  slug,
  role,
  icon,
  color,
});

/**
 * What the user approves for a `bot_update`, if anything: a change that widens what the Bot can
 * use, or a new SOUL or TEAM, which shape who a Bot is and bind every Bot.
 */
const botChangeToApprove = (
  bot: BotRecord,
  saved: BotDocuments,
  change: GrantChange & { readonly documents: typeof BotDocumentsPatch.Type },
  target: ServerProvider | undefined,
): ProviderApprovalBotChange | undefined => {
  const grants = grantChanges(bot, change, target);
  const soul = documentDiff(saved.soul, change.documents.soul);
  const team = documentDiff(saved.team, change.documents.team);
  if (!grants.some((grant) => grant.widens) && soul === undefined && team === undefined) {
    return undefined;
  }
  return {
    bot: cardBot(bot),
    grants: grants.map(({ label, value }) => ({ label, value })),
    ...(soul === undefined ? {} : { soul }),
    ...(team === undefined ? {} : { team }),
  };
};

const DIFF_LINE_MARKS = { kept: " ", added: "+", removed: "-" } as const;

const diffText = (hunks: NonNullable<ProviderApprovalBotChange["soul"]>) =>
  hunks
    .flatMap((hunk) => ["@@", ...hunk.map((line) => `${DIFF_LINE_MARKS[line.type]}${line.text}`)])
    .join("\n");

type BotChangePart = { readonly type: "sentences" | "diff"; readonly text: string };

const botChangeParts = ({
  bot,
  grants,
  soul,
  team,
  skill,
}: ProviderApprovalBotChange): ReadonlyArray<BotChangePart> => {
  const documentParts = (
    title: string,
    hunks: ProviderApprovalBotChange["soul"],
  ): ReadonlyArray<BotChangePart> =>
    hunks === undefined
      ? []
      : [
          { type: "sentences", text: title },
          { type: "diff", text: diffText(hunks) },
        ];
  const grantLines = [
    skill === undefined
      ? `Change what the Bot "${bot.name}" (@${bot.slug}) can use?`
      : `Save a skill from the Bot "${bot.name}" (@${bot.slug})?`,
    ...grants.map(({ label, value }) => `${label}:${value.includes("\n") ? "\n" : " "}${value}`),
  ];
  return [
    ...(grants.length === 0
      ? []
      : [{ type: "sentences", text: grantLines.join("\n") } satisfies BotChangePart]),
    ...documentParts(`Change the SOUL of the Bot "${bot.name}" (@${bot.slug}):`, soul),
    ...documentParts("Change the TEAM rules every Bot follows:", team),
    ...documentParts("SKILL.md:", skill),
  ];
};

/** The change as text, for MCP clients that show T3 Code's request as they get it. */
const botChangeText = (change: ProviderApprovalBotChange) =>
  botChangeParts(change)
    .map(({ text }) => text)
    .join("\n\n");

/**
 * Markdown that reads as `text` does, line for line. Bare `[` stays: T3 Code reads `\[` as math.
 * A `_` or `&` inside a word stays too, so a web address keeps working.
 */
const literalMarkdown = (text: string) =>
  text
    .replace(/[\\`*~!\]<|$]|(?<![A-Za-z0-9])_|_(?![A-Za-z0-9])|&(?=#?\w+;)/g, "\\$&")
    .replace(/^[ \t]+/gm, "")
    .replace(/^(\d*)([-+=#>.)])/gm, "$1\\$2")
    .replace(/\r\n?|\n/g, "  \n");

/** Longer than any run of backticks in the text, so the text can't close its own code block. */
const fenced = (text: string) => {
  const fence = "`".repeat(
    Math.max(3, ...Array.from(text.matchAll(/`+/g), ([run]) => run.length + 1)),
  );
  return `${fence}diff\n${text}\n${fence}`;
};

const botChangeCardBody = (change: ProviderApprovalBotChange) =>
  botChangeParts(change)
    .map(({ type, text }) => (type === "diff" ? fenced(text) : literalMarkdown(text)))
    .join("\n\n");

/**
 * Asks on a card T3 Code posts itself, for a provider that never shows an approval: Antigravity
 * cancels each one unseen. Agents can't answer a card; `t3_pending_request` reaches questions only.
 */
const askOnCard = Effect.fn("mcp.askOnCard")(function* (
  topic: string,
  botChange: ProviderApprovalBotChange,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const orchestrator = yield* OrchestratorMcpService.OrchestratorMcpService;
  const outcome = yield* orchestrator.askUser(scope, {
    title: `Approve this change from ${botChange.bot.name}?`,
    body: botChangeCardBody(botChange),
    topic,
    // A card takes an answer it can't read as its first button.
    actions: [
      { id: "decline", label: "Decline" },
      { id: "approve", label: "Approve" },
    ],
  });
  if (outcome.status === "pending") return "unconfirmed" as const;
  if (outcome.status === "answered" && "reply" in outcome) {
    return yield* capabilityDenied(`Not approved. The user replied: "${outcome.reply}"`);
  }
  return outcome.status === "answered" && "actionId" in outcome && outcome.actionId === "approve"
    ? ("accepted" as const)
    : ("declined" as const);
});

const providerShowsApprovals = Effect.gen(function* () {
  const { thread } = yield* McpInvocationContext.McpInvocationContext;
  const input = Option.getOrUndefined(yield* Effect.serviceOption(McpClientInput.McpClientInput));
  return (
    thread === undefined ||
    input?.sessions === undefined ||
    (yield* input.sessions.areApprovalRequestsShown(thread.providerInstanceId))
  );
});

/** The user's answer to `botChange`: one this call brings back for the same `state`, else a new ask. */
const approval = Effect.fn("mcp.approval")(function* (
  key: string,
  state: string,
  botChange: ProviderApprovalBotChange,
) {
  if (!(yield* providerShowsApprovals)) return yield* askOnCard(key, botChange);
  const reply = yield* McpClientInput.answered(key);
  return reply !== undefined && reply.state === state
    ? reply.answer
    : yield* McpClientInput.askApproval({
        key,
        state,
        message: botChangeText(botChange),
        botChange,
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

const BOT_UPDATE_REFUSAL = {
  asking: "This Bot change",
  fallback: "Share the change so the user can make it from a client that shows approvals.",
  unchanged: "Nothing changed.",
};

const BOT_SKILL_REFUSAL = {
  asking: "Saving a skill",
  fallback: "Share its text so the user can save it from a client that shows approvals.",
  unchanged: "Nothing was saved.",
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
  bot_task: McpToolAccess.writesEnvironment(
    ({ to, brief, hold, heldTaskId, parentTaskId, staleAfterMinutes }) =>
      Effect.gen(function* () {
        const { scope, bot: requester } = yield* callingBot("bot_task");
        const bots = yield* BotService.BotService;
        const fromBotId = requester.id;
        const stale = staleAfterMinutes === undefined ? {} : { staleAfterMinutes };
        const describe = (task: BotTask, targetSlug: BotSlug) => ({
          taskId: task.id,
          status: task.status,
          targetSlug,
          targetThreadId: task.targetThreadId,
          link: McpInvocationContext.threadLinkFor(scope, task.targetThreadId),
        });
        if (heldTaskId !== undefined) {
          if (to !== undefined || hold !== undefined || parentTaskId !== undefined) {
            return yield* invalidRequest(
              "With `heldTaskId`, pass only `brief` and `staleAfterMinutes`.",
            );
          }
          const { task, delivery } = yield* bots
            .startHeldTask({
              fromBotId,
              heldTaskId,
              ...(brief === undefined ? {} : { brief }),
              ...stale,
            })
            .pipe(Effect.mapError(toMcpFailure));
          const target = yield* bots
            .get({ botId: delivery.botId })
            .pipe(Effect.mapError(toMcpFailure));
          return { ...describe(task, target.bot.slug), runId: delivery.runId };
        }
        if (to === undefined || brief === undefined) {
          return yield* invalidRequest("Pass `to` and `brief`, or a `heldTaskId` to start.");
        }
        const work = {
          fromBotId,
          to,
          brief,
          ...(parentTaskId === undefined ? {} : { parentTaskId }),
        };
        if (hold === true) {
          if (staleAfterMinutes !== undefined) {
            return yield* invalidRequest(
              "A held task can't go stale. Pass `staleAfterMinutes` when you start it.",
            );
          }
          return describe(yield* bots.holdTask(work).pipe(Effect.mapError(toMcpFailure)), to);
        }
        const { task, delivery } = yield* bots
          .createTask({ ...work, ...stale })
          .pipe(Effect.mapError(toMcpFailure));
        return { ...describe(task, to), runId: delivery.runId };
      }),
  ),
  bot_done: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const { bot } = yield* callingBot("bot_done");
      const bots = yield* BotService.BotService;
      const { task, requesterGone } = yield* bots
        .done({ ...input, fromBotId: bot.id })
        .pipe(Effect.mapError(toMcpFailure));
      const dropped = task.requesterBotId === bot.id;
      return {
        taskId: task.id,
        status: dropped ? "cancelled" : "done",
        ...(requesterGone && !input.userFollowedHere
          ? {
              note: "The Bot that asked was stopped or archived. Tell the user the result yourself.",
            }
          : {}),
      };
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
        const { modelSelection } = change;
        const providers =
          modelSelection === undefined
            ? []
            : yield* (yield* ProviderRegistry.ProviderRegistry).getProviders;
        if (
          modelSelection !== undefined &&
          (modelSelection.instanceId !== held.modelSelection.instanceId ||
            modelSelection.model !== held.modelSelection.model)
        ) {
          yield* checkModelSelection(providers, modelSelection);
        }
        const botChange = botChangeToApprove(
          held,
          saved,
          change,
          providers.find((provider) => provider.instanceId === modelSelection?.instanceId),
        );
        if (botChange !== undefined) {
          const answer = yield* approval(
            BOT_UPDATE_APPROVAL,
            yield* approvalState(encodeUpdate(change)),
            botChange,
          );
          if (answer !== "accepted") return yield* approvalRefused(answer, BOT_UPDATE_REFUSAL);
        }
        const { scope } = yield* check;
        const { bot } = yield* bots
          .update(change, { moveAfterTurn: true })
          .pipe(Effect.mapError(toMcpFailure));
        const waits =
          modelSelection !== undefined &&
          modelSelection.instanceId !== bot.modelSelection.instanceId;
        if (resetConversation !== true) {
          return {
            ...savedBot(scope, bot),
            ...(waits
              ? { note: `${bot.name} moves to ${modelLabel(modelSelection)} when its turn ends.` }
              : {}),
          };
        }
        const { detail, ...reset } = yield* bots
          .resetConversation({ botId: bot.id, callerThreadId: scope.thread?.threadId })
          .pipe(Effect.mapError(toMcpFailure));
        return { ...savedBot(scope, detail.bot), reset };
      }),
  ),
  bot_skill: McpToolAccess.writesEnvironment(({ scope, ...skill }, check) =>
    Effect.gen(function* () {
      yield* check;
      const { bot } = yield* callingBot("bot_skill");
      const folders = yield* BotFolders.BotFolders;
      const draft = yield* folders
        .draftSkill({ ...skill, scope, folderPath: bot.folderPath })
        .pipe(Effect.mapError(toSkillFailure));
      const diff = documentDiff(draft.saved ?? "", draft.contents);
      if (diff === undefined) {
        return { path: draft.filePath, note: "The skill already says this. Nothing changed." };
      }
      // The draft holds the file's text too, so an answer never covers an edit made since.
      const answer = yield* approval(
        BOT_SKILL_APPROVAL,
        yield* approvalState(encodeSkillDraft(draft)),
        {
          bot: cardBot(bot),
          grants: [
            { label: draft.saved === null ? "New skill" : "Changed skill", value: skill.name },
            { label: "Used when", value: skill.description },
            { label: "For", value: scope === "every_bot" ? "Every Bot" : `Only ${bot.name}` },
          ],
          skill: diff,
        },
      );
      if (answer !== "accepted") return yield* approvalRefused(answer, BOT_SKILL_REFUSAL);
      yield* check;
      yield* folders.saveSkill(draft).pipe(Effect.mapError(toSkillFailure));
      return { path: draft.filePath, note: "Saved. It loads from your next turn." };
    }),
  ),
});
