import {
  CommandId,
  MessageId,
  ProjectId,
  type RunId,
  RuntimeRequestId,
  type ScheduledTaskId,
  type ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  BOT_DOCUMENTS,
  BOT_DEFAULT_COLOR,
  BOT_DEFAULT_ICON,
  BOT_ICON_STEPS_MAX,
  type BotAvatarReference,
  BotAvatarImageType,
  BotAvatarState,
  type BotIconRules,
  type BotIconRulesResult,
  BotError,
  type BotCreateInput,
  type BotDesign,
  type BotDeleteInput,
  type BotDeleteResult,
  type BotDetailResult,
  type BotDoneInput,
  type BotDocuments,
  type BotDocumentsPatch,
  type BotDoneResult,
  type BotGetInput,
  type BotHoldTaskInput,
  BotId,
  type BotListInput,
  type BotListResult,
  type BotArrangeInput,
  type BotMessageInput,
  type BotMessageResult,
  type BotRecord,
  type BotRosterEntry,
  BotSlug,
  type BotStartHeldTaskInput,
  type BotStatus,
  type BotTask,
  BotTaskId,
  type BotTaskInput,
  type BotTaskResult,
  type BotListTasksInput,
  type BotListTasksResult,
  type BotUndoNoteReviewInput,
  type BotUpdateInput,
  isBotAvatarReference,
  isBotAvatarState,
  botDocumentChars,
  botDocumentFits,
  slugifyBotName,
} from "@t3tools/contracts/bot";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  latestResultCompletedAt,
  type OrchestrationV2BotDesignField,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  RUN_STOPPED_BY_USER_REASON,
} from "@t3tools/contracts/orchestrationV2";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import { isHumanInput } from "@t3tools/shared/botPrompts";
import {
  collectComposerContextReferences,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { readImageDimensions } from "@t3tools/shared/imageDimensions";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Base64 from "effect/encoding/Base64";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { parseBase64DataUrl } from "../imageMime.ts";
import { runtimeModeRank } from "../mcp/delegatedTaskModes.ts";
import type * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ServerConfig from "../config.ts";
import { forkParked } from "../serverActivation.ts";
import * as BotFolders from "./BotFolders.ts";
import { checkTaskChain, MAX_HANDOFF_DEPTH, MAX_WAKE_DEPTH } from "./BotHandoff.ts";
import * as BotStore from "./BotStore.ts";
import { deleteProviderTranscripts, providerSessionsOf } from "./BotTranscripts.ts";

export type BotHistoryMatch = Omit<ThreadSearch.ThreadMessageHit, "quality"> & {
  readonly isBotThread: boolean;
};

export class BotService extends Context.Service<
  BotService,
  {
    readonly list: (input: BotListInput) => Effect.Effect<BotListResult, BotError>;
    readonly subscribeList: (input?: BotListInput) => Stream.Stream<BotListResult, BotError>;
    readonly get: (input: BotGetInput) => Effect.Effect<BotDetailResult, BotError>;
    readonly getBySlug: (slug: BotSlug) => Effect.Effect<Option.Option<BotRecord>, BotError>;
    readonly getByThreadId: (
      threadId: ThreadId,
    ) => Effect.Effect<Option.Option<BotRecord>, BotError>;
    /**
     * Starts the bot's thread idle: no turn runs until someone messages it. A `createdByThreadId`
     * counts against that thread's `BOT_CREATIONS_PER_THREAD`.
     */
    readonly create: (
      input: BotCreateInput,
      createdByThreadId?: ThreadId,
    ) => Effect.Effect<BotDetailResult, BotError>;
    /**
     * Posts a card in the proposing Bot's thread with the design as it would be made, for the user
     * to create. It replaces the thread's card for the same slug, and `changedFields` names what
     * differs from that card.
     */
    readonly propose: (input: {
      readonly proposer: BotRecord;
      readonly design: BotProposal;
    }) => Effect.Effect<
      { readonly requestId: RuntimeRequestId; readonly design: BotCreateInput },
      BotError
    >;
    /**
     * Creates the Bot a card proposed, from the design stored with it and every check run again.
     * A failure is recorded on the card, which keeps waiting for a retry. A card a message withdrew
     * while the user clicked still creates.
     */
    readonly createProposed: (input: {
      readonly threadId: ThreadId;
      readonly requestId: RuntimeRequestId;
      readonly commandId: CommandId;
    }) => Effect.Effect<Orchestrator.OrchestratorV2DispatchResult, BotError>;
    /** Fails once the thread has made `BOT_CREATIONS_PER_THREAD` Bots. */
    readonly assertCanCreateFrom: (threadId: ThreadId) => Effect.Effect<void, BotError>;
    /**
     * A running turn refuses a move to another provider. With `moveAfterTurn` the move waits for
     * that turn to end, and the result still shows the model the turn runs on.
     */
    readonly update: (
      input: BotUpdateInput,
      options?: { readonly moveAfterTurn: boolean },
    ) => Effect.Effect<BotDetailResult, BotError>;
    readonly arrange: (input: BotArrangeInput) => Effect.Effect<void, BotError>;
    readonly listIconRules: (input: BotListInput) => Effect.Effect<BotIconRulesResult, BotError>;
    /**
     * The file holding an image the Bot's icon or icon rules name, or null once none names it or
     * it is gone.
     */
    readonly avatarPath: (input: {
      readonly botId: BotId;
      readonly avatar: BotAvatarReference;
    }) => Effect.Effect<string | null, BotError>;
    /**
     * Moves the bot to a fresh thread like its old one, with the scheduled tasks and unfinished
     * Bot tasks bound there, then deletes the old thread, its subagents and side chats, and their
     * Claude and Antigravity session files. The folder stays as it is.
     */
    readonly resetConversation: (input: {
      readonly botId: BotId;
      /** Refused from the bot's own thread or its children, which the reset deletes. */
      readonly callerThreadId: ThreadId | undefined;
    }) => Effect.Effect<BotConversationReset, BotError>;
    /** Deletes the bot's threads and keeps its folder on disk. */
    readonly delete: (input: BotDeleteInput) => Effect.Effect<BotDeleteResult, BotError>;
    /** Opens a task for a peer Bot and wakes it with the brief. */
    readonly createTask: (input: BotTaskInput) => Effect.Effect<BotTaskResult, BotError>;
    /** Records a task for a peer Bot on hold: both Bots see it, and neither is woken. */
    readonly holdTask: (input: BotHoldTaskInput) => Effect.Effect<BotTask, BotError>;
    /** Opens a task the calling Bot put on hold and wakes its target; it stays held if that fails. */
    readonly startHeldTask: (
      input: BotStartHeldTaskInput,
    ) => Effect.Effect<BotTaskResult, BotError>;
    /**
     * Closes a task the calling Bot received; only its target may close it, once. A retry with the
     * same result gets the closed task. The Bot that put a task on hold may also drop it, which
     * wakes nobody. `requesterGone` says that nobody else will tell the user the result.
     */
    readonly done: (
      input: BotDoneInput,
    ) => Effect.Effect<BotDoneResult & { readonly requesterGone: boolean }, BotError>;
    /** Plain talk: opens and closes nothing. */
    readonly sendMessage: (input: BotMessageInput) => Effect.Effect<BotMessageResult, BotError>;
    /** Puts NOW and MEMORY back as they were before a notes check. */
    readonly undoNoteReview: (input: BotUndoNoteReviewInput) => Effect.Effect<void, BotError>;
    readonly listTasks: (input: BotListTasksInput) => Effect.Effect<BotListTasksResult, BotError>;
    /** Searches the Bot's own thread and, unless excluded, the threads it runs. */
    readonly searchHistory: (input: {
      readonly botId: BotId;
      readonly query: string;
      readonly limit?: number | undefined;
      readonly includeCodingThreads?: boolean | undefined;
    }) => Effect.Effect<{ readonly matches: ReadonlyArray<BotHistoryMatch> }, BotError>;
    /**
     * Makes every Bot's thread a captain and rewrites its AGENTS.md to the current template, then
     * starts the reactor: it notifies Bots a person mentions, and blocks tasks whose runs stop
     * short, including runs that ended while it was stopped.
     */
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/bots/BotService") {}

const WORKING_RUN_STATUSES: ReadonlySet<OrchestrationV2ThreadShell["status"]> = new Set([
  "preparing",
  "queued",
  "starting",
  "running",
]);
const WAKING_RUN_STATUSES: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "completed",
  "failed",
  "interrupted",
  "cancelled",
]);
const MAX_WAKE_TEXT_LENGTH = 4000;
const RUN_STOPPED: Partial<Record<OrchestrationV2Run["status"], string>> = {
  failed: "failed",
  interrupted: "was interrupted",
  cancelled: "was cancelled",
};
/**
 * How many Bots one thread may make. Each needs the user's approval, so this only stops an agent
 * that loops from burying the user in approval cards. More come from the Bots screen.
 */
export const BOT_CREATIONS_PER_THREAD = 3;

const statusOf = (shell: OrchestrationV2ThreadShell | null): BotStatus => {
  if (shell === null) return "idle";
  if (shell.status === "waiting" || shell.pendingRequests.length > 0) return "waiting";
  if (WORKING_RUN_STATUSES.has(shell.status)) return "working";
  return shell.status === "failed" ? "error" : "idle";
};

const epochSeconds = (ms: number) => Math.floor(ms / 1000);

/** A Bot's working clock runs on across runs while each break between them is shorter than this. */
const WORK_STREAK_BREAK_MS = 15 * 60_000;

/** The working clock of a Bot thread's latest run. */
interface WorkStreak {
  readonly runId: RunId;
  readonly runRequestedMs: number;
  readonly startedMs: number;
  readonly endedMs: number | null;
}

const nextWorkStreak = (
  streak: WorkStreak | undefined,
  run: OrchestrationV2Run,
  occurredAt: DateTime.Utc,
): WorkStreak => {
  const runRequestedMs = DateTime.toEpochMillis(run.requestedAt);
  if (streak !== undefined && runRequestedMs < streak.runRequestedMs) return streak;
  const continues =
    streak !== undefined &&
    (streak.endedMs === null || runRequestedMs - streak.endedMs < WORK_STREAK_BREAK_MS);
  const current =
    streak?.runId === run.id
      ? streak
      : {
          runId: run.id,
          runRequestedMs,
          startedMs: continues ? streak.startedMs : runRequestedMs,
          endedMs: null,
        };
  return WAKING_RUN_STATUSES.has(run.status)
    ? { ...current, endedMs: DateTime.toEpochMillis(run.completedAt ?? occurredAt) }
    : current;
};

const earliestMs = (...times: ReadonlyArray<DateTime.Utc | null | undefined>) => {
  const millis = times.flatMap((time) => (time == null ? [] : [DateTime.toEpochMillis(time)]));
  return millis.length === 0 ? null : Math.min(...millis);
};

const activityOf = (
  shell: OrchestrationV2ThreadShell | null,
  bot: BotRecord,
  streak: WorkStreak | undefined,
): Pick<BotRosterEntry, "status" | "since" | "unread"> => {
  const status = statusOf(shell);
  const createdMs = DateTime.toEpochMillis(DateTime.makeUnsafe(bot.createdAt));
  if (shell === null) return { status, since: epochSeconds(createdMs) };
  // A queued run has no activity start, and a run starts after it was requested, so the earlier
  // of the two stays put from queued to running.
  const runMs = earliestMs(shell.activityRunStartedAt, shell.latestRunRequestedAt);
  const workingMs =
    streak !== undefined && streak.runId === shell.latestRunId && runMs !== null
      ? Math.min(streak.startedMs, runMs)
      : runMs;
  const completedMs = earliestMs(shell.latestRunCompletedAt);
  const sinceMs =
    status === "working"
      ? workingMs
      : status === "waiting"
        ? (earliestMs(...shell.pendingRequests.map(({ createdAt }) => createdAt)) ?? workingMs)
        : completedMs;
  const visitedMs = earliestMs(shell.lastVisitedAt);
  const shownMs = earliestMs(latestResultCompletedAt(shell));
  // Mark unread rewinds the visit to 1ms before the latest run ended.
  const markedUnread = completedMs !== null && visitedMs === completedMs - 1;
  const unread =
    status === "idle" &&
    visitedMs !== null &&
    (markedUnread || (shownMs !== null && shownMs > visitedMs));
  const since = epochSeconds(sinceMs ?? createdMs);
  return unread ? { status, since, unread } : { status, since };
};

const AWAITED_TASK_DESCRIPTION_LENGTH = 120;

const awaitedTaskDescription = (task: BotTask) => {
  const firstLine = task.brief.trim().split("\n", 1)[0]!.trim();
  return firstLine.length <= AWAITED_TASK_DESCRIPTION_LENGTH
    ? firstLine
    : `${firstLine.slice(0, AWAITED_TASK_DESCRIPTION_LENGTH).trimEnd()}…`;
};

const iconsOf = (rules: BotIconRules) =>
  Object.values(rules).flatMap((steps) => steps.map((step) => step.icon));

const truncate = (text: string) =>
  text.length <= MAX_WAKE_TEXT_LENGTH
    ? text
    : `${text.slice(0, MAX_WAKE_TEXT_LENGTH).trimEnd()}\n\n[Truncated. Read the rest with t3_thread_read.]`;

/**
 * A Stop without a reason is the user's; agents and sends that cut a turn short give one. Marking
 * the stop unresponsive later updates the same request, which must not act twice.
 */
const isUserStopRequest = (item: OrchestrationV2TurnItem) =>
  item.type === "run_interrupt_request" &&
  item.message === RUN_STOPPED_BY_USER_REASON &&
  item.unresponsiveAt === undefined;

const SERVED_TASK_PREFIX = "bot-help:";
// A delivered brief keeps this id, so the run that carries it can be found after a steer moves it.
const briefMessageId = (task: Pick<BotTask, "id">) =>
  MessageId.make(`${SERVED_TASK_PREFIX}${task.id}`);
/** The task a brief, or a wake about work done for a task, serves. */
const servedTaskId = (messageId: string) =>
  messageId.startsWith(SERVED_TASK_PREFIX)
    ? BotTaskId.make(messageId.slice(SERVED_TASK_PREFIX.length).split(":", 1)[0]!)
    : undefined;
const HELP_RESULT_LIMIT = 1_000;

/** A task that is over may still name a parent, but only an unfinished parent is still served. */
const awaitsResult = (task: Pick<BotTask, "status">) =>
  task.status === "blocked" || task.status === "open";

// A woken peer message's id carries its wake depth, so the turn it starts can read how deep it is.
const wokenMessageId = (depth: number, id: string) => MessageId.make(`bot-msg:${depth}:${id}`);
const WOKEN_MESSAGE_DEPTH = /^bot-msg:(\d+):/;

const botLabel = (bot: Pick<BotRecord, "name" | "slug">) => `${bot.name} (${bot.slug})`;

const helpUpdate = (
  helper: Pick<BotRecord, "name" | "slug">,
  taskId: BotTaskId,
  status: string,
  ask: string,
  body: string,
) => `[Help from Bot: ${botLabel(helper)}, task ${taskId}, ${status}. ${ask}]\n\n${body}`;

const cutResult = ({ result }: Pick<BotTask, "result">) =>
  result !== null && result.length > HELP_RESULT_LIMIT
    ? `${result.slice(0, HELP_RESULT_LIMIT).trimEnd()} [cut]`
    : (result ?? "");

/** Nobody is left to report for: the user stopped the Bot that asked, or archived it. */
const isRequesterGone = (task: BotTask, requester: Option.Option<BotRecord>) =>
  task.status === "cancelled" || Option.getOrUndefined(requester)?.archivedAt !== null;

const nextFreeSlug = (base: BotSlug, taken: ReadonlySet<string>): BotSlug => {
  if (!taken.has(base)) return base;
  for (let attempt = 2; ; attempt++) {
    const suffix = `-${attempt}`;
    const candidate = `${base.slice(0, 40 - suffix.length).replace(/-+$/, "")}${suffix}`;
    if (!taken.has(candidate)) return BotSlug.make(candidate);
  }
};

const defaultSoul = (bot: Pick<BotRecord, "name" | "role">) =>
  [
    `# ${bot.name}`,
    "",
    bot.role.trim() === ""
      ? "Describe who this Bot is, how it works, and what it cares about."
      : bot.role.trim(),
    "",
  ].join("\n");

const DEFAULT_MEMORY = "# Memory\n\n";

type BotDesignRequestItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "bot_design_request" }
>;

const PROPOSABLE_RUN_STATUSES = ["preparing", "starting", "running", "waiting"] as const;

const designFields = (design: BotCreateInput) =>
  Object.keys(design) as Array<OrchestrationV2BotDesignField>;

const changedDesignFields = (before: BotCreateInput, after: BotCreateInput) =>
  [...new Set([...designFields(before), ...designFields(after)])].filter(
    (field) => !Equal.equals(before[field], after[field]),
  );

/** A design as its proposing Bot wrote it: parts of `modelSelection` it omits take its own. */
export type BotProposal = Omit<BotCreateInput, "modelSelection"> & {
  readonly modelSelection?: Partial<ModelSelection> | undefined;
};

const capabilityDenied = (message: string) => new BotError({ code: "capability_denied", message });

/**
 * The Bot as `proposer` may hand it on: a mode it holds itself, on its own provider, with
 * omitted parts taking its own. A capped design caps to itself, so Create runs it again.
 */
const capToProposer = Effect.fn("BotService.capToProposer")(function* (
  proposer: BotRecord,
  { modelSelection: picked, ...input }: BotProposal,
) {
  const own = proposer.modelSelection;
  const options = picked?.options ?? (picked?.model === undefined ? own.options : undefined);
  const modelSelection: ModelSelection = {
    instanceId: picked?.instanceId ?? own.instanceId,
    model: picked?.model ?? own.model,
    ...(options === undefined ? {} : { options }),
  };
  if (modelSelection.instanceId !== own.instanceId) {
    return yield* capabilityDenied(
      `A Bot can't move from ${own.instanceId} to ${modelSelection.instanceId} here. Provider changes are made by the user in the UI.`,
    );
  }
  const runtimeMode = input.runtimeMode ?? proposer.runtimeMode;
  if (runtimeModeRank(runtimeMode) > runtimeModeRank(proposer.runtimeMode)) {
    return yield* capabilityDenied(
      `Runtime mode ${runtimeMode} is broader than the calling Bot's own (${proposer.runtimeMode}).`,
    );
  }
  return {
    ...input,
    modelSelection,
    runtimeMode,
  } satisfies BotCreateInput;
});

const latestMessage = (messages: ReadonlyArray<OrchestrationV2ConversationMessage>) =>
  messages.reduce<OrchestrationV2ConversationMessage | undefined>(
    (latest, message) =>
      latest === undefined ||
      DateTime.toEpochMillis(message.createdAt) >= DateTime.toEpochMillis(latest.createdAt)
        ? message
        : latest,
    undefined,
  );

const failed = (message: string) => (cause: unknown) =>
  new BotError({ code: "operation_failed", message, cause });

const BOT_AVATAR_MAX_BYTES = 512 * 1024;
const isBotAvatarImageType = Schema.is(BotAvatarImageType);
const invalidRequest = (message: string) => new BotError({ code: "invalid_request", message });

/** Refuses a write that leaves a document past its budget, with what the writer needs to compact it. */
export const checkDocumentBudgets = (
  saved: Partial<BotDocuments>,
  patch: typeof BotDocumentsPatch.Type,
): Effect.Effect<void, BotError> => {
  const refusals = Object.entries(patch).flatMap(([key, next]) => {
    const name = key as keyof BotDocuments;
    const { heading, charBudget } = BOT_DOCUMENTS[name];
    const current = saved[name] ?? "";
    if (charBudget === null || botDocumentFits(name, current, next)) {
      return [];
    }
    const count = (chars: number) => chars.toLocaleString("en-US");
    return [
      `${heading} would be ${count(botDocumentChars(next))} characters, over its ${count(charBudget)}-character limit. Current ${heading} (${count(botDocumentChars(current))} characters):\n\n${current.trim() === "" ? "(empty)" : current}`,
    ];
  });
  return refusals.length === 0
    ? Effect.void
    : Effect.fail(
        invalidRequest(
          [...refusals, "Nothing was saved. Compact it in place and send it again."].join("\n\n"),
        ),
      );
};

export interface BotConversationReset {
  readonly detail: BotDetailResult;
  readonly previousThreadId: ThreadId;
  readonly deletedThreadIds: ReadonlyArray<ThreadId>;
  readonly reboundScheduledTaskIds: ReadonlyArray<ScheduledTaskId>;
  readonly removedTranscripts: ReadonlyArray<string>;
}

const make = Effect.gen(function* () {
  const store = yield* BotStore.BotStore;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folders = yield* BotFolders.BotFolders;
  const projects = yield* ProjectService.ProjectService;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const threadSearch = yield* ThreadSearch.ThreadSearch;
  const scheduler = yield* Scheduler.Scheduler;
  // Sliding: a slow subscriber only needs to know the roster changed since its last read.
  const changes = yield* PubSub.sliding<void>(1);
  const notifyChanged = PubSub.publish(changes, undefined).pipe(Effect.asVoid);
  // Serializes slug allocation and the first-bot-is-primary rule.
  const rosterLock = yield* Semaphore.make(1);
  // Bot threads the last roster showed unread: only a visit to one of these changes the roster.
  const unreadBotThreads = new Set<ThreadId>();
  // Lost on restart, which only restarts the clock of a streak in progress.
  const workStreaks = new Map<ThreadId, WorkStreak>();

  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  const makeCaptain = (threadId: ThreadId) =>
    threads
      .dispatch({
        type: "thread.bot-captain.ensure",
        commandId: CommandId.make(`bot-captain:${threadId}`),
        threadId,
      })
      .pipe(Effect.mapError(failed("Couldn't make the Bot's thread a captain.")));

  // Each sync sends the whole list it read, so one that read earlier must not land later.
  const awaitedTasksLock = yield* Semaphore.make(1);

  /**
   * Copies the tasks the Bot still owes the user onto its thread, which holds the thread's finished
   * turn while any is listed. A close wakes the Bot before this runs: cleared first, the turn that
   * announced the work would show as done for a moment and be pushed.
   */
  const syncAwaitedTasks = Effect.fn("BotService.syncAwaitedTasks")(
    function* (botId: BotId) {
      const bot = Option.getOrUndefined(yield* store.get(botId));
      if (bot === undefined) return;
      const tasks = yield* store.listAwaitedTasks(bot.id);
      yield* threads.dispatch({
        type: "thread.awaited-bot-tasks.set",
        commandId: CommandId.make(`bot-awaited-tasks:${bot.id}:${yield* randomUuidV4}`),
        threadId: bot.threadId,
        awaitedBotTasks: tasks.map((task) => ({
          taskId: task.id,
          description: awaitedTaskDescription(task),
        })),
      });
    },
    awaitedTasksLock.withPermits(1),
    (effect, botId) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Couldn't update the tasks a Bot waits on.", { botId, cause }),
        ),
      ),
  );

  const syncAllAwaitedTasks = store.list({ includeArchived: true }).pipe(
    Effect.flatMap((bots) =>
      Effect.forEach(bots, (bot) => syncAwaitedTasks(bot.id), { discard: true }),
    ),
    Effect.catch((cause) =>
      Effect.logWarning("Couldn't update the tasks the Bots wait on.", { cause }),
    ),
  );

  // Clients upload an avatar as a data URL; the record keeps only the stored file's reference.
  const storeIcon = Effect.fn("BotService.storeIcon")(function* (folderPath: string, icon: string) {
    if (isBotAvatarReference(icon)) {
      if ((yield* folders.findAvatar(folderPath, icon)) === null) {
        return yield* invalidRequest("This Bot has no stored avatar with that reference.");
      }
      return icon;
    }
    if (!icon.startsWith("data:")) return icon;
    const parsed = parseBase64DataUrl(icon);
    const type = parsed?.mimeType.replace(/^image\//, "");
    const bytes = parsed ? Result.getOrUndefined(Base64.decode(parsed.base64)) : undefined;
    if (type === undefined || !isBotAvatarImageType(type) || bytes === undefined) {
      return yield* invalidRequest("A Bot avatar must be a PNG, JPEG, WebP or GIF image.");
    }
    if (bytes.byteLength > BOT_AVATAR_MAX_BYTES) {
      return yield* invalidRequest("A Bot avatar must be at most 512 KB.");
    }
    if (readImageDimensions(bytes) === null) {
      return yield* invalidRequest("The Bot avatar is not a readable image.");
    }
    return yield* folders
      .writeAvatar(folderPath, { bytes, type })
      .pipe(Effect.mapError(failed("Couldn't save the Bot's avatar.")));
  });

  /** Sorted by `after`, with empty states dropped and uploads stored like the icon. */
  const storeIconRules = Effect.fn("BotService.storeIconRules")(function* (
    folderPath: string,
    rules: BotIconRules,
  ) {
    const unknown = Object.keys(rules).filter((state) => !isBotAvatarState(state));
    if (unknown.length > 0) {
      return yield* invalidRequest(
        `Icon rules name unknown states (${unknown.join(", ")}). Use ${BotAvatarState.literals.join(", ")}.`,
      );
    }
    if (Object.values(rules).flat().length > BOT_ICON_STEPS_MAX) {
      return yield* invalidRequest(`A Bot has at most ${BOT_ICON_STEPS_MAX} icon steps.`);
    }
    const stored: Record<string, BotIconRules[string]> = {};
    for (const [state, steps] of Object.entries(rules)) {
      if (steps.length === 0) continue;
      if (new Set(steps.map((step) => step.after)).size < steps.length) {
        return yield* invalidRequest(`Two ${state} icon steps start after the same minute.`);
      }
      const storedSteps = yield* Effect.forEach(steps, (step) =>
        storeIcon(folderPath, step.icon).pipe(Effect.map((icon) => ({ after: step.after, icon }))),
      );
      stored[state] = storedSteps.toSorted((left, right) => left.after - right.after);
    }
    return stored;
  });

  const requireBot = (botId: BotId) =>
    store.get(botId).pipe(
      Effect.mapError(failed("Couldn't read the Bot.")),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(
              new BotError({ code: "bot_not_found", message: `Bot ${botId} was not found.` }),
            ),
          onSome: Effect.succeed,
        }),
      ),
    );

  // The Bot's chat sets its thread's model and runtime mode too, and every turn runs on those.
  const rosterEntry = Effect.fn("BotService.rosterEntry")(
    function* (bot: BotRecord) {
      const shell = yield* threads.getThreadShell(bot.threadId);
      const activity = activityOf(shell, bot, workStreaks.get(bot.threadId));
      if (activity.unread) unreadBotThreads.add(bot.threadId);
      else unreadBotThreads.delete(bot.threadId);
      return {
        bot:
          shell === null
            ? bot
            : { ...bot, modelSelection: shell.modelSelection, runtimeMode: shell.runtimeMode },
        ...activity,
      } satisfies BotRosterEntry;
    },
    Effect.mapError(failed("Couldn't read the Bot's thread.")),
  );

  const readDocuments = (botId: BotId) =>
    store.readDocuments(botId).pipe(Effect.mapError(failed("Couldn't read the Bot's documents.")));

  const detail = (bot: BotRecord): Effect.Effect<BotDetailResult, BotError> =>
    Effect.all(
      [
        rosterEntry(bot),
        readDocuments(bot.id),
        store
          .listNoteReviews(bot.id)
          .pipe(Effect.mapError(failed("Couldn't read the Bot's notes checks."))),
      ],
      { concurrency: 3 },
    ).pipe(
      Effect.map(([entry, documents, noteReviews]) => ({
        ...entry,
        documents,
        noteReviews: noteReviews.map(({ before, after, ...review }) => ({
          ...review,
          canUndo: BotStore.canUndoNoteReview({ before, after, ...review }, documents),
        })),
      })),
    );

  const backingProjectId = projects.getByWorkspaceRoot(folders.root).pipe(
    Effect.map(Option.match({ onNone: () => null, onSome: (project) => project.id })),
    Effect.catch((cause) =>
      Effect.logWarning("Couldn't look up the Bots project.", { cause }).pipe(Effect.as(null)),
    ),
  );

  const ensureBackingProject = Effect.fn("BotService.ensureBackingProject")(function* () {
    const id = yield* randomUuidV4;
    const bootstrapped = yield* projects
      .bootstrap({
        commandId: CommandId.make(`bots-project:${id}`),
        projectId: ProjectId.make(id),
        title: "Bots",
        workspaceRoot: folders.root,
      })
      .pipe(
        // bootstrap reads before locking; racing creates return the winner in a conflict.
        Effect.catchTags({
          ProjectConflictError: (conflict) =>
            Effect.succeed({ project: { id: conflict.conflictingProjectId } }),
        }),
        Effect.mapError(failed("Couldn't create the Bots project.")),
      );
    return bootstrapped.project.id;
  });

  const list: BotService["Service"]["list"] = Effect.fn("BotService.list")(function* (input) {
    const includeArchived = input.includeArchived === true;
    const [entries, projectId, groups] = yield* Effect.all(
      [
        store.list({ includeArchived }).pipe(
          Effect.mapError(failed("Couldn't list Bots.")),
          Effect.flatMap((bots) => Effect.forEach(bots, rosterEntry, { concurrency: 4 })),
        ),
        backingProjectId,
        store.listGroups().pipe(Effect.mapError(failed("Couldn't list the Bots' groups."))),
      ],
      { concurrency: "unbounded" },
    );
    return { bots: entries, backingProjectId: projectId, groups };
  });

  const arrange: BotService["Service"]["arrange"] = Effect.fn("BotService.arrange")(
    function* (input) {
      yield* store
        .arrange(input, yield* nowIso)
        .pipe(Effect.mapError(failed("Couldn't arrange the Bots.")));
      yield* notifyChanged;
    },
  );

  const subscribeList: BotService["Service"]["subscribeList"] = (input = {}) =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Subscribe before reading to buffer concurrent changes.
        const subscription = yield* PubSub.subscribe(changes);
        return Stream.concat(
          Stream.fromEffect(list(input)),
          Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => list(input))),
        ).pipe(Stream.changes);
      }),
    );

  const get: BotService["Service"]["get"] = Effect.fn("BotService.get")(function* (input) {
    return yield* detail(yield* requireBot(input.botId));
  });

  const getBySlug: BotService["Service"]["getBySlug"] = (slug) =>
    store.findBySlug(slug).pipe(Effect.mapError(failed("Couldn't read the Bot.")));

  const getByThreadId: BotService["Service"]["getByThreadId"] = (threadId) =>
    store.findByThreadId(threadId).pipe(Effect.mapError(failed("Couldn't read the Bot.")));

  const assertCanCreateFrom: BotService["Service"]["assertCanCreateFrom"] = Effect.fn(
    "BotService.assertCanCreateFrom",
  )(function* (threadId) {
    const created = (yield* store
      .listCreatedBy(threadId)
      .pipe(Effect.mapError(failed("Couldn't count this thread's Bots.")))).length;
    if (created >= BOT_CREATIONS_PER_THREAD) {
      return yield* invalidRequest(
        `This thread already made ${created} Bots, the most one thread may make. The user can create more from the Bots screen or another thread.`,
      );
    }
  });

  const create: BotService["Service"]["create"] = Effect.fn("BotService.create")(function* (
    input,
    createdByThreadId,
  ) {
    if (createdByThreadId !== undefined) yield* assertCanCreateFrom(createdByThreadId);
    yield* checkDocumentBudgets({}, input.documents ?? {});
    const existing = yield* store
      .list({ includeArchived: true })
      .pipe(Effect.mapError(failed("Couldn't list Bots.")));
    const taken = new Set<string>(existing.map((bot) => bot.slug));
    if (input.slug !== undefined && taken.has(input.slug)) {
      return yield* new BotError({
        code: "slug_conflict",
        message: `A Bot with the slug "${input.slug}" already exists.`,
      });
    }
    const slug = input.slug ?? nextFreeSlug(slugifyBotName(input.name), taken);
    const role = input.role ?? "";
    const botId = BotId.make(yield* randomUuidV4);
    const now = yield* nowIso;

    const folderPath = yield* folders
      .ensure(folders.folderFor(botId))
      .pipe(Effect.mapError(failed("Couldn't create the Bot's folder.")));
    const icon = yield* storeIcon(folderPath, input.icon ?? BOT_DEFAULT_ICON);
    const iconRules =
      input.iconRules === undefined
        ? undefined
        : yield* storeIconRules(folderPath, input.iconRules);
    yield* folders
      .writeAgentsFile({ folderPath })
      .pipe(Effect.mapError(failed("Couldn't write the Bot's AGENTS.md.")));

    const projectId = yield* ensureBackingProject();
    const runtimeMode = input.runtimeMode ?? "full-access";
    const launched = yield* threadLaunch
      .launch({
        commandId: CommandId.make(`bot-create:${botId}`),
        projectId,
        title: input.name,
        modelSelection: input.modelSelection,
        runtimeMode,
        interactionMode: "default",
        workspaceStrategy: { type: "existing_worktree", worktreePath: folderPath },
        createdBy: "user",
        creationSource: "server",
      })
      .pipe(Effect.mapError(failed("Couldn't start the Bot's thread.")));
    yield* makeCaptain(launched.threadId);

    const bot: BotRecord = {
      id: botId,
      slug,
      name: input.name,
      role,
      groupName: input.groupName ?? null,
      icon,
      color: input.color ?? BOT_DEFAULT_COLOR,
      isPrimary: input.isPrimary ?? existing.length === 0,
      modelSelection: input.modelSelection,
      runtimeMode,
      systemPromptMode: input.systemPromptMode ?? "custom",
      muted: false,
      threadId: launched.threadId,
      folderPath,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    yield* store
      .insert(iconRules === undefined ? bot : { ...bot, iconRules }, createdByThreadId, {
        soul: input.documents?.soul ?? defaultSoul({ name: input.name, role }),
        now: input.documents?.now ?? "",
        memory: input.documents?.memory ?? DEFAULT_MEMORY,
      })
      .pipe(Effect.mapError(failed("Couldn't save the Bot.")));
    yield* notifyChanged;
    return yield* detail(bot);
  }, rosterLock.withPermits(1));

  const dispatchFailed = failed("Couldn't record the Bot proposal.");

  const propose: BotService["Service"]["propose"] = Effect.fn("BotService.propose")(function* ({
    proposer,
    design: proposal,
  }) {
    yield* assertCanCreateFrom(proposer.threadId);
    yield* checkDocumentBudgets({}, proposal.documents ?? {});
    const capped = yield* capToProposer(proposer, proposal);
    const { runs, turnItems, runtimeRequests } = yield* threads
      .getThreadRecords(proposer.threadId, ["runs", "turnItems", "runtimeRequests"], {
        runStatuses: PROPOSABLE_RUN_STATUSES,
        turnItemTypes: ["bot_design_request"],
        runtimeRequestStatuses: ["pending", "cancelled"],
        messageRoles: [],
      })
      .pipe(Effect.mapError(failed("Couldn't read the Bot's thread.")));
    const run = ThreadManagementService.latestActiveRun({ runs });
    if (run === undefined || run.rootNodeId === null) {
      return yield* invalidRequest("Only a running turn can propose a Bot.");
    }
    const taken = new Set<string>(
      (yield* store
        .list({ includeArchived: true })
        .pipe(Effect.mapError(failed("Couldn't list Bots.")))).map((bot) => bot.slug),
    );
    if (capped.slug !== undefined && taken.has(capped.slug)) {
      return yield* new BotError({
        code: "slug_conflict",
        message: `A Bot with the slug "${capped.slug}" already exists.`,
      });
    }
    const role = capped.role ?? "";
    const design: BotDesign = {
      ...capped,
      slug: capped.slug ?? nextFreeSlug(slugifyBotName(capped.name), taken),
      role,
      documents: {
        ...capped.documents,
        soul: capped.documents?.soul ?? defaultSoul({ ...capped, role }),
      },
    };
    const open = new Set(
      runtimeRequests
        .filter(
          (request) => request.status === "pending" || request.botDesign?.type === "superseded",
        )
        .map((request) => request.id),
    );
    const replaced = turnItems
      .filter(
        (item): item is BotDesignRequestItem =>
          item.type === "bot_design_request" &&
          open.has(item.requestId) &&
          item.design.slug === design.slug,
      )
      .toSorted((left, right) => right.ordinal - left.ordinal)[0];
    const changedFields =
      replaced === undefined ? undefined : changedDesignFields(replaced.design, design);
    const id = yield* randomUuidV4;
    const turnItemId = TurnItemId.make(`turn-item:bot-design:${id}`);
    yield* threads
      .dispatch({
        type: "bot_design_request.record",
        commandId: CommandId.make(`bot-design:${id}`),
        threadId: proposer.threadId,
        runId: run.id,
        nodeId: run.rootNodeId,
        turnItemId,
        proposerBotId: proposer.id,
        design,
        ...(changedFields === undefined ? {} : { changedFields }),
      })
      .pipe(Effect.mapError(dispatchFailed));
    return { requestId: RuntimeRequestId.make(turnItemId), design };
  });

  const createFromProposal = Effect.fn("BotService.createFromProposal")(function* (
    item: BotDesignRequestItem,
  ) {
    const proposer = yield* store
      .get(item.proposerBotId)
      .pipe(Effect.mapError(failed("Couldn't read the proposing Bot.")));
    if (Option.isNone(proposer) || proposer.value.archivedAt !== null) {
      return yield* invalidRequest("The Bot that proposed this one is gone.");
    }
    // A crash between making the Bot and recording it leaves the card waiting; a retry finds it.
    const made = yield* store
      .listCreatedBy(proposer.value.threadId)
      .pipe(Effect.mapError(failed("Couldn't list this thread's Bots.")));
    const existing =
      item.design.slug === undefined ? Option.none() : yield* getBySlug(item.design.slug);
    if (Option.isSome(existing) && made.includes(existing.value.id)) return existing.value;
    const design = yield* capToProposer(proposer.value, item.design);
    return (yield* create(design, proposer.value.threadId)).bot;
  });

  const createProposed: BotService["Service"]["createProposed"] = Effect.fn(
    "BotService.createProposed",
  )(function* ({ threadId, requestId, commandId }) {
    const { turnItems, runtimeRequests } = yield* threads
      .getThreadRecords(threadId, ["turnItems", "runtimeRequests"], {
        turnItemTypes: ["bot_design_request"],
        messageRoles: [],
      })
      .pipe(Effect.mapError(failed("Couldn't read the proposal.")));
    const request = runtimeRequests.find((candidate) => candidate.id === requestId);
    const item = turnItems.find(
      (candidate): candidate is BotDesignRequestItem =>
        candidate.type === "bot_design_request" && candidate.requestId === requestId,
    );
    if (request?.kind !== "bot_design" || item === undefined || item.runId === null) {
      return yield* invalidRequest("This is not a Bot proposal.");
    }
    if (request.status !== "pending" && request.botDesign?.type !== "superseded") {
      return yield* invalidRequest(`This proposal is already ${request.status}.`);
    }
    const botDesign = yield* createFromProposal(item).pipe(
      Effect.map((bot) => ({ type: "created" as const, botId: bot.id, slug: bot.slug })),
      Effect.catch((error) => Effect.succeed({ type: "failed" as const, error: error.message })),
    );
    return yield* threads
      .dispatch({
        type: "bot_design_request.record",
        commandId: CommandId.make(`bot-design-create:${commandId}`),
        threadId,
        runId: item.runId,
        nodeId: request.nodeId,
        turnItemId: item.id,
        proposerBotId: item.proposerBotId,
        design: item.design,
        botDesign,
      })
      .pipe(Effect.mapError(dispatchFailed));
  });

  /** Moves Bots whose turn ended to the model that waited for it. Another turn keeps it waiting. */
  const applyNextModels = Effect.fn("BotService.applyNextModels")(function* (threadId?: ThreadId) {
    const waiting = yield* store.listNextModels();
    for (const next of waiting) {
      if (threadId !== undefined && next.threadId !== threadId) continue;
      yield* threads
        .dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make(`bot-next-model:${yield* randomUuidV4}`),
          ...next,
        })
        .pipe(
          Effect.catchTags({ OrchestratorProviderSelectionBusyError: () => Effect.void }),
          Effect.catch((cause) =>
            Effect.logWarning("Couldn't move a Bot to its next model.", {
              threadId: next.threadId,
              cause,
            }),
          ),
        );
    }
  });

  const update: BotService["Service"]["update"] = Effect.fn("BotService.update")(function* (
    input,
    options,
  ) {
    const {
      botId,
      slug: requestedSlug,
      muted,
      archived,
      documents,
      iconRules: requestedIconRules,
      ...editable
    } = input;
    const bot = yield* requireBot(botId);
    if (documents !== undefined) {
      yield* checkDocumentBudgets(yield* readDocuments(bot.id), documents);
    }
    const now = yield* nowIso;

    let nextSlug = bot.slug;
    if (
      requestedSlug !== undefined ||
      (editable.name !== undefined && editable.name !== bot.name)
    ) {
      const existing = yield* store
        .list({ includeArchived: true })
        .pipe(Effect.mapError(failed("Couldn't list Bots.")));
      const taken = new Set<string>(
        existing.filter((other) => other.id !== bot.id).map((other) => other.slug),
      );
      if (requestedSlug !== undefined) {
        if (taken.has(requestedSlug)) {
          return yield* new BotError({
            code: "slug_conflict",
            message: `A Bot with the slug "${requestedSlug}" already exists.`,
          });
        }
        nextSlug = requestedSlug;
      } else if (editable.name !== undefined && editable.name !== bot.name) {
        nextSlug = nextFreeSlug(slugifyBotName(editable.name), taken);
      }
    }

    const next: BotRecord = {
      ...bot,
      ...editable,
      icon:
        editable.icon === undefined ? bot.icon : yield* storeIcon(bot.folderPath, editable.icon),
      slug: nextSlug,
      ...(muted === undefined ? {} : { muted }),
      archivedAt:
        archived === undefined ? bot.archivedAt : archived ? (bot.archivedAt ?? now) : null,
      updatedAt: now,
    };
    const iconRules =
      requestedIconRules === undefined
        ? undefined
        : yield* storeIconRules(bot.folderPath, requestedIconRules);

    if (documents !== undefined) {
      yield* store
        .writeDocuments(bot.id, documents)
        .pipe(Effect.mapError(failed("Couldn't save the Bot's documents.")));
    }

    const commandPrefix = `bot-update:${yield* randomUuidV4}`;
    const threadCommands = [
      ...(next.name === bot.name
        ? []
        : [
            {
              type: "thread.metadata.update" as const,
              commandId: CommandId.make(`${commandPrefix}:title`),
              threadId: bot.threadId,
              title: next.name,
            },
          ]),
      ...(editable.modelSelection === undefined
        ? []
        : [
            {
              type: "thread.model-selection.set" as const,
              commandId: CommandId.make(`${commandPrefix}:model`),
              threadId: bot.threadId,
              modelSelection: editable.modelSelection,
            },
          ]),
      ...(editable.runtimeMode === undefined
        ? []
        : [
            {
              type: "thread.runtime-mode.set" as const,
              commandId: CommandId.make(`${commandPrefix}:runtime-mode`),
              threadId: bot.threadId,
              runtimeMode: next.runtimeMode,
            },
          ]),
    ];
    let movesAfterTurn = false;
    for (const command of threadCommands) {
      yield* threads.dispatch(command).pipe(
        Effect.catchIf(
          (error) =>
            options?.moveAfterTurn === true &&
            error._tag === "OrchestratorProviderSelectionBusyError",
          () =>
            Effect.sync(() => {
              movesAfterTurn = true;
            }),
        ),
        Effect.mapError(failed("Couldn't update the Bot's thread.")),
      );
    }

    yield* store
      .update(iconRules === undefined ? next : { ...next, iconRules })
      .pipe(Effect.mapError(failed("Couldn't save the Bot.")));
    if (movesAfterTurn) {
      yield* store.setNextModel(bot.id, next.modelSelection).pipe(
        // The turn may have ended since it refused the move.
        Effect.andThen(applyNextModels(bot.threadId)),
        Effect.mapError(failed("Couldn't save the Bot's next model.")),
      );
    }
    if (next.icon !== bot.icon || iconRules !== undefined) {
      yield* Effect.gen(function* () {
        const keptRules = iconRules ?? (yield* store.getIconRules(bot.id));
        yield* folders.removeAvatarsExcept(
          bot.folderPath,
          new Set([next.icon, ...iconsOf(keptRules)]),
        );
      }).pipe(Effect.ignore({ log: true }));
    }
    yield* notifyChanged;
    return yield* detail(next);
  }, rosterLock.withPermits(1));

  const avatarPath: BotService["Service"]["avatarPath"] = Effect.fn("BotService.avatarPath")(
    function* (input) {
      const bot = yield* store
        .get(input.botId)
        .pipe(Effect.mapError(failed("Couldn't read the Bot.")));
      if (Option.isNone(bot)) return null;
      const named =
        bot.value.icon === input.avatar ||
        iconsOf(
          yield* store
            .getIconRules(bot.value.id)
            .pipe(Effect.mapError(failed("Couldn't read the Bot's icon rules."))),
        ).includes(input.avatar);
      return named ? yield* folders.findAvatar(bot.value.folderPath, input.avatar) : null;
    },
  );

  const listIconRules: BotService["Service"]["listIconRules"] = Effect.fn(
    "BotService.listIconRules",
  )(function* (input) {
    const stored = yield* store
      .listIconRules({ includeArchived: input.includeArchived === true })
      .pipe(Effect.mapError(failed("Couldn't list the Bots' icon rules.")));
    // A state this server no longer knows stays out, so the next save drops it instead of failing.
    return Object.fromEntries(
      Object.entries(stored).flatMap(([botId, rules]) => {
        const known = Object.entries(rules).filter(([state]) => isBotAvatarState(state));
        return known.length === 0 ? [] : [[botId, Object.fromEntries(known)]];
      }),
    );
  });

  const deleteBot: BotService["Service"]["delete"] = Effect.fn("BotService.delete")(
    function* (input) {
      const bot = yield* requireBot(input.botId);
      yield* store
        .delete(bot.id, yield* nowIso)
        .pipe(Effect.mapError(failed("Couldn't delete the Bot.")));
      workStreaks.delete(bot.threadId);
      yield* threads
        .dispatch({
          type: "thread.delete",
          commandId: CommandId.make(`bot-delete:${bot.id}`),
          threadId: bot.threadId,
        })
        .pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Deleted a Bot without deleting its thread.", {
              threadId: bot.threadId,
              cause,
            }),
          ),
        );
      yield* syncAllAwaitedTasks;
      yield* notifyChanged;
      return { botId: bot.id };
    },
  );

  /** A thread with its live subagents and side chats, which deleting it also deletes. */
  const familyOf = (threadId: ThreadId) =>
    projections
      .listLiveNestedThreads(threadId)
      .pipe(Effect.map((nested) => [threadId, ...nested.map((child) => child.threadId)]));

  const anyRunning = (threadIds: ReadonlyArray<ThreadId>) =>
    Effect.forEach(threadIds, (threadId) => threads.getThreadShell(threadId)).pipe(
      Effect.map((shells) => shells.some((shell) => shell?.activeRunId != null)),
    );

  const resetConversation: BotService["Service"]["resetConversation"] = Effect.fn(
    "BotService.resetConversation",
  )(function* (input) {
    const bot = yield* requireBot(input.botId);
    const previous = yield* threads
      .getThreadShell(bot.threadId)
      .pipe(Effect.mapError(failed("Couldn't read the Bot's thread.")));
    if (previous === null) {
      return yield* invalidRequest(`The Bot's thread ${bot.threadId} no longer exists.`);
    }
    const family = yield* familyOf(bot.threadId).pipe(
      Effect.mapError(failed("Couldn't list the Bot's subagents.")),
    );
    if (input.callerThreadId !== undefined && family.includes(input.callerThreadId)) {
      return yield* invalidRequest(
        "A Bot can't reset its own conversation, which deletes this thread. Ask the user or another Bot.",
      );
    }
    if (
      yield* anyRunning(family).pipe(Effect.mapError(failed("Couldn't read the Bot's threads.")))
    ) {
      return yield* invalidRequest(
        `${bot.name} or one of its subagents is working. Reset its conversation once it is idle.`,
      );
    }

    const resetId = yield* randomUuidV4;
    const launched = yield* threadLaunch
      .launch({
        commandId: CommandId.make(`bot-reset:${bot.id}:${resetId}`),
        projectId: previous.projectId,
        title: bot.name,
        modelSelection: bot.modelSelection,
        runtimeMode: bot.runtimeMode,
        interactionMode: previous.interactionMode,
        ...(previous.toolOverrides === undefined ? {} : { toolOverrides: previous.toolOverrides }),
        workspaceStrategy: { type: "existing_worktree", worktreePath: bot.folderPath },
        createdBy: "user",
        creationSource: "server",
      })
      .pipe(Effect.mapError(failed("Couldn't start the Bot's new thread.")));
    yield* makeCaptain(launched.threadId);
    yield* store
      .moveThread({
        botId: bot.id,
        fromThreadId: bot.threadId,
        toThreadId: launched.threadId,
        updatedAt: yield* nowIso,
      })
      .pipe(Effect.mapError(failed("Couldn't move the Bot to its new thread.")));
    yield* syncAwaitedTasks(bot.id);
    workStreaks.delete(bot.threadId);
    unreadBotThreads.delete(bot.threadId);

    // From here on a retry starts from the new thread, so every failure names the old one.
    const unfinished = (whatFailed: string, toFinish: string) => (cause?: unknown) =>
      new BotError({
        code: "operation_failed",
        message: `${bot.name} moved to thread ${launched.threadId}, but ${whatFailed} previousThreadId: ${bot.threadId}. To finish, ${toFinish}`,
        cause,
      });
    const deleteOldThread = `delete thread ${bot.threadId} once it is idle.`;
    // Under the sync's lock, so a sync that read the old thread before the move lands first.
    yield* threads
      .dispatch({
        type: "thread.awaited-bot-tasks.set",
        commandId: CommandId.make(`bot-reset:${bot.id}:${resetId}:awaited`),
        threadId: bot.threadId,
        awaitedBotTasks: [],
      })
      .pipe(
        awaitedTasksLock.withPermits(1),
        Effect.mapError(unfinished("its old thread still waits on its tasks.", deleteOldThread)),
      );
    // Before the delete: deleting a thread also deletes the scheduled tasks bound to it.
    const reboundScheduledTaskIds = yield* scheduledTasks
      .rebindThreadTasks({ fromThreadId: bot.threadId, toThreadId: launched.threadId })
      .pipe(
        Effect.mapError(
          unfinished(
            "its scheduled tasks are still bound to the old thread.",
            `bind them to ${launched.threadId}, then ${deleteOldThread}`,
          ),
        ),
      );
    // A wake that landed before the move started a run here; the delete would cancel it.
    const settledFamily = yield* familyOf(bot.threadId).pipe(
      Effect.mapError(unfinished("its old threads couldn't be read.", deleteOldThread)),
    );
    const startedRun = yield* anyRunning(settledFamily).pipe(
      Effect.mapError(unfinished("its old threads couldn't be read.", deleteOldThread)),
    );
    if (startedRun) {
      return yield* unfinished("its old thread started a run after the move.", deleteOldThread)();
    }
    const sessions = (yield* Effect.forEach(settledFamily, (threadId) =>
      threads.getThreadRecords(threadId, ["providerThreads", "providerTurns", "attempts"]),
    ).pipe(
      Effect.mapError(unfinished("its old sessions couldn't be read.", deleteOldThread)),
    )).flatMap(providerSessionsOf);
    yield* threads
      .dispatch({
        type: "thread.delete",
        commandId: CommandId.make(`bot-reset:${bot.id}:${resetId}:delete`),
        threadId: bot.threadId,
      })
      .pipe(Effect.mapError(unfinished("its old thread couldn't be deleted.", deleteOldThread)));
    const sessionFiles = `delete the files of sessions ${sessions.map((session) => session.sessionId).join(", ")}.`;
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(unfinished("the server settings couldn't be read.", sessionFiles)),
    );
    const removedTranscripts = yield* deleteProviderTranscripts(
      { settings, stateDir },
      sessions,
    ).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.mapError(unfinished("its old transcripts couldn't be deleted.", sessionFiles)),
    );
    yield* notifyChanged;
    return {
      detail: yield* detail({ ...bot, threadId: launched.threadId }),
      previousThreadId: bot.threadId,
      deletedThreadIds: settledFamily,
      reboundScheduledTaskIds,
      removedTranscripts,
    };
  }, rosterLock.withPermits(1));

  const sendToBotThread = Effect.fn("BotService.sendToBotThread")(function* (input: {
    readonly bot: BotRecord;
    readonly commandId: CommandId;
    readonly messageId: MessageId;
    readonly senderThreadId: ThreadId;
    readonly text: string;
    readonly creationSource: "mcp" | "server";
  }) {
    const shell = yield* threads
      .getThreadShell(input.bot.threadId)
      .pipe(Effect.mapError(failed(`Couldn't read the thread of Bot "${input.bot.slug}".`)));
    if (shell === null) {
      return yield* new BotError({
        code: "operation_failed",
        message: `The thread of Bot "${input.bot.slug}" no longer exists.`,
      });
    }
    return yield* threads
      .sendToThread({
        projectId: shell.projectId,
        commandId: input.commandId,
        threadId: input.bot.threadId,
        messageId: input.messageId,
        senderThreadId: input.senderThreadId,
        text: input.text,
        attachments: [],
        mode: "queue",
        createdBy: "agent",
        creationSource: input.creationSource,
      })
      .pipe(Effect.mapError(failed(`Couldn't deliver the message to Bot "${input.bot.slug}".`)));
  });

  const wakeRequester = Effect.fnUntraced(function* (
    task: BotTask,
    wake: { readonly key: string; readonly text: string },
  ) {
    const requester = yield* store.get(task.requesterBotId);
    // An archived Bot isn't woken.
    if (Option.isNone(requester) || requester.value.archivedAt !== null) return;
    yield* sendToBotThread({
      bot: requester.value,
      commandId: CommandId.make(wake.key),
      messageId: MessageId.make(wake.key),
      senderThreadId: task.targetThreadId,
      text: wake.text,
      creationSource: "server",
    });
  });

  /** Wakes a stale task's owner Bot and its requester once each. */
  const wakeForStaleTask = Effect.fnUntraced(function* (task: BotTask) {
    const since = `status: ${task.status} since ${task.createdAt}`;
    const brief = truncate(task.brief);
    const owner = Option.getOrNull(yield* store.get(task.targetBotId));
    if (owner !== null && owner.archivedAt === null) {
      const requester = Option.getOrNull(yield* store.get(task.requesterBotId));
      const key = `bot-task-stale:${task.id}:owner`;
      yield* sendToBotThread({
        bot: owner,
        commandId: CommandId.make(key),
        messageId: MessageId.make(key),
        senderThreadId: requester?.threadId ?? owner.threadId,
        text: `[Stale task from Bot: ${requester === null ? "unknown" : botLabel(requester)}, task ${task.id}, ${since}]\n\n${brief}\n\nClose it with bot_done: the result, what blocks it, or why you stopped.`,
        creationSource: "server",
      });
    }
    yield* wakeRequester(task, {
      key: `bot-task-stale:${task.id}:requester`,
      text: `[Stale task ${task.id} for ${owner === null ? "a deleted Bot" : `Bot: ${botLabel(owner)}`}, ${since}]\n\n${brief}\n\nCheck on it, or tell the user it is stuck.`,
    });
  });

  const wakeStaleTasks = Effect.fn("BotService.wakeStaleTasks")(function* () {
    const now = yield* nowIso;
    for (const task of yield* store.listStaleTasks(now)) {
      yield* wakeForStaleTask(task).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Couldn't wake the Bots of a stale task.", { taskId: task.id, cause }),
        ),
      );
      yield* store.markStaleWoken({ taskId: task.id, at: now });
      yield* syncAwaitedTasks(task.requesterBotId);
    }
  });

  const requirePeers = Effect.fn("BotService.requirePeers")(function* (
    fromBotId: BotId,
    to: BotSlug,
  ) {
    const sender = yield* requireBot(fromBotId);
    const target = yield* getBySlug(to).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(
              new BotError({ code: "bot_not_found", message: `No Bot has the slug "${to}".` }),
            ),
          onSome: Effect.succeed,
        }),
      ),
    );
    if (target.id === sender.id) {
      return yield* invalidRequest("A Bot can't message itself or hand itself a task.");
    }
    if (target.archivedAt !== null) {
      return yield* invalidRequest(`Bot "${target.slug}" is archived.`);
    }
    return { sender, target };
  });

  /** The sender's current run and the user messages that started it; no run outside a turn. */
  const currentTurn = Effect.fn("BotService.currentTurn")(
    function* (sender: BotRecord) {
      const { runs } = yield* threads.getThreadRecords(sender.threadId, ["runs"], {
        runStatuses: PROPOSABLE_RUN_STATUSES,
      });
      const run = runs
        .filter((candidate) =>
          PROPOSABLE_RUN_STATUSES.some((status) => status === candidate.status),
        )
        .toSorted((left, right) => right.ordinal - left.ordinal)[0];
      if (run === undefined) return { runId: null, messageIds: [] };
      const { messages } = yield* threads.getThreadRecords(sender.threadId, ["messages"], {
        messageRunIds: [run.id],
        messageRoles: ["user"],
      });
      return { runId: run.id, messageIds: messages.map(({ id }) => id) };
    },
    Effect.mapError(failed("Couldn't read the sender's turn.")),
  );

  /** The task and its own parents, up to one past the depth limit. */
  const taskChain = Effect.fn("BotService.taskChain")(function* (taskId: BotTaskId | undefined) {
    const chain: Array<BotTask> = [];
    let next = taskId ?? null;
    while (next !== null && chain.length <= MAX_HANDOFF_DEPTH) {
      const task = Option.getOrUndefined(
        yield* store.getTask(next).pipe(Effect.mapError(failed("Couldn't read the task."))),
      );
      if (task === undefined) break;
      chain.push(task);
      next = task.parentTaskId;
    }
    return chain;
  });

  /** The task without a parent that has its result: only an unfinished parent is still served. */
  const withServedParent = Effect.fnUntraced(function* (task: BotTask) {
    const parent =
      task.parentTaskId === null
        ? undefined
        : Option.getOrUndefined(yield* store.getTask(task.parentTaskId));
    return parent !== undefined && awaitsResult(parent) ? task : { ...task, parentTaskId: null };
  });

  /** An open task from one Bot to another, not recorded yet; refused when it would loop. */
  const draftTask = Effect.fnUntraced(function* (input: BotHoldTaskInput) {
    const { sender, target } = yield* requirePeers(input.fromBotId, input.to);
    // Work handed on in a turn a brief started serves that task, unless the Bot names another.
    const servedId = (yield* currentTurn(sender)).messageIds
      .map(servedTaskId)
      .find((id) => id !== undefined);
    const ancestors = yield* taskChain(input.parentTaskId ?? servedId);
    const [first] = ancestors;
    const parent = first?.targetBotId === sender.id && awaitsResult(first) ? first : undefined;
    if (input.parentTaskId !== undefined && parent === undefined) {
      return yield* invalidRequest(`Task ${input.parentTaskId} isn't an open task you received.`);
    }
    const verdict = checkTaskChain({
      toBotId: target.id,
      ancestors: parent === undefined ? [] : ancestors,
    });
    if (Result.isFailure(verdict)) {
      return yield* new BotError({
        code: "handoff_refused",
        message: `${verdict.failure} Summarize for the user and wait.`,
      });
    }
    const task: BotTask = {
      id: BotTaskId.make(yield* randomUuidV4),
      requesterBotId: sender.id,
      targetBotId: target.id,
      targetThreadId: target.threadId,
      parentTaskId: parent?.id ?? null,
      brief: input.brief,
      status: "open",
      result: null,
      createdAt: yield* nowIso,
      closedAt: null,
    };
    return { sender, target, task };
  });

  /** Wakes the target with a recorded task's brief. A failed delivery moves the task to `undo`. */
  const deliverTask = Effect.fnUntraced(function* (
    { sender, target, task }: Effect.Success<ReturnType<typeof draftTask>>,
    undo: Pick<BotTask, "status" | "result" | "closedAt">,
  ) {
    const sent = yield* sendToBotThread({
      bot: target,
      // A refused command stays refused under its id, and a held task can be started again.
      commandId: CommandId.make(`bot-task:${task.id}:${task.createdAt}`),
      messageId: briefMessageId(task),
      senderThreadId: sender.threadId,
      text: `[Task from Bot: ${botLabel(sender)}, task ${task.id}]\n\n${task.brief}`,
      creationSource: "mcp",
    }).pipe(
      Effect.tapError(() =>
        store.closeTask({ taskId: task.id, from: ["open"], ...undo }).pipe(Effect.ignore),
      ),
      Effect.ensuring(syncAwaitedTasks(sender.id)),
    );
    yield* notifyChanged;
    return {
      task,
      delivery: { botId: target.id, threadId: target.threadId, runId: sent.run.id },
    };
  });

  const createTask: BotService["Service"]["createTask"] = Effect.fn("BotService.createTask")(
    function* (input) {
      const draft = yield* draftTask(input);
      // Recorded before delivery so a run that ends before this returns still finds it.
      yield* store
        .insertTask(draft.task, input.staleAfterMinutes)
        .pipe(Effect.mapError(failed("Couldn't record the task.")));
      return yield* deliverTask(draft, {
        status: "cancelled",
        result: "Delivery failed.",
        closedAt: draft.task.createdAt,
      });
    },
  );

  const holdTask: BotService["Service"]["holdTask"] = Effect.fn("BotService.holdTask")(
    function* (input) {
      const { task } = yield* draftTask(input);
      const held: BotTask = { ...task, status: "held" };
      yield* store.insertTask(held).pipe(Effect.mapError(failed("Couldn't record the task.")));
      yield* notifyChanged;
      return held;
    },
  );

  const startHeldTask: BotService["Service"]["startHeldTask"] = Effect.fn(
    "BotService.startHeldTask",
  )(function* (input) {
    const notHeld = invalidRequest(`Task ${input.heldTaskId} isn't one you have on hold.`);
    const held = Option.getOrUndefined(
      yield* store
        .getTask(input.heldTaskId)
        .pipe(Effect.mapError(failed("Couldn't read the task."))),
    );
    if (held?.status !== "held" || held.requesterBotId !== input.fromBotId) {
      return yield* notHeld;
    }
    const [target, { parentTaskId }] = yield* Effect.all([
      requireBot(held.targetBotId),
      withServedParent(held).pipe(Effect.mapError(failed("Couldn't read the task."))),
    ]);
    const draft = yield* draftTask({
      fromBotId: input.fromBotId,
      to: target.slug,
      brief: input.brief ?? held.brief,
      ...(parentTaskId === null ? {} : { parentTaskId }),
    });
    const task: BotTask = { ...draft.task, id: held.id };
    const started = yield* store
      .startHeldTask(task, input.staleAfterMinutes)
      .pipe(Effect.mapError(failed("Couldn't start the task.")));
    if (!started) return yield* notHeld;
    return yield* deliverTask({ ...draft, task }, { status: "held", result: null, closedAt: null });
  });

  /** Wakes the Bot that asked with a task's result: to tell the user, or to use it in its own task. */
  const returnResult = Effect.fnUntraced(function* (task: BotTask, userHasIt: boolean) {
    const helper = Option.getOrUndefined(yield* store.get(task.targetBotId));
    if (helper === undefined) return;
    const { parentTaskId: servedId } = yield* withServedParent(task);
    const ask =
      servedId !== null
        ? `It serves help task ${servedId}: use it to close that task with bot_done, and don't message the user.`
        : userHasIt
          ? `The user already has this from ${helper.name}. Don't repeat it: go on with your own work that needed it, if any.`
          : "Tell the user what's ready and its link.";
    yield* wakeRequester(task, {
      key: `${servedId === null ? "bot-task-update:" : `${SERVED_TASK_PREFIX}${servedId}:result:`}${task.id}:done`,
      text: helpUpdate(helper, task.id, "done", ask, cutResult(task)),
    });
  });

  const done: BotService["Service"]["done"] = Effect.fn("BotService.done")(function* (input) {
    const target = yield* requireBot(input.fromBotId);
    const task = Option.getOrUndefined(
      yield* store.getTask(input.taskId).pipe(Effect.mapError(failed("Couldn't read the task."))),
    );
    if (task?.status === "held" && task.requesterBotId === target.id) {
      const dropped = yield* store
        .closeTask({
          taskId: task.id,
          from: ["held"],
          status: "cancelled",
          result: input.result,
          closedAt: yield* nowIso,
        })
        .pipe(Effect.mapError(failed("Couldn't drop the task.")));
      if (Option.isNone(dropped)) {
        return yield* invalidRequest(`Task ${task.id} is no longer on hold.`);
      }
      yield* notifyChanged;
      return { task: dropped.value, requesterGone: false };
    }
    if (task?.targetBotId !== target.id) {
      return yield* invalidRequest(`Task ${input.taskId} isn't one you received.`);
    }
    const requesterGone = isRequesterGone(
      task,
      yield* store
        .get(task.requesterBotId)
        .pipe(Effect.mapError(failed("Couldn't read the task."))),
    );
    const result =
      input.link === undefined ? input.result : `Links: ${input.link}\n\n${input.result}`;
    const closed = yield* store
      .closeTask({
        taskId: task.id,
        from: ["held", "open", "blocked", "cancelled"],
        status: "done",
        result,
        closedAt: yield* nowIso,
      })
      .pipe(Effect.mapError(failed("Couldn't close the task.")));
    if (Option.isNone(closed)) {
      const current = Option.getOrUndefined(
        yield* store.getTask(task.id).pipe(Effect.mapError(failed("Couldn't read the task."))),
      );
      // A retry of the same close gets the task it closed.
      if (current?.status === "done" && current.result === result) {
        return { task: current, requesterGone };
      }
      return yield* invalidRequest(`Task ${task.id} is already closed.`);
    }
    yield* notifyChanged;
    if (!requesterGone) {
      yield* returnResult({ ...task, result }, input.userFollowedHere).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Couldn't report a task's result.", { taskId: task.id, cause }),
        ),
      );
    }
    yield* syncAwaitedTasks(task.requesterBotId);
    return { task: closed.value, requesterGone };
  });

  const sendMessage: BotService["Service"]["sendMessage"] = Effect.fn("BotService.sendMessage")(
    function* (input) {
      const { sender, target } = yield* requirePeers(input.fromBotId, input.to);
      const id = yield* randomUuidV4;
      const wakeDepth =
        input.wake === true
          ? Math.max(
              0,
              ...(yield* currentTurn(sender)).messageIds.map((messageId) =>
                Number(WOKEN_MESSAGE_DEPTH.exec(messageId)?.[1] ?? 0),
              ),
            ) + 1
          : null;
      if (wakeDepth === null || wakeDepth > MAX_WAKE_DEPTH) {
        yield* store
          .insertPeerMessage({
            id,
            fromBotId: sender.id,
            toBotId: target.id,
            text: input.message,
            createdAt: yield* nowIso,
          })
          .pipe(Effect.mapError(failed("Couldn't keep the message.")));
        return {
          botId: target.id,
          threadId: target.threadId,
          delivery: { when: "next_turn", reason: wakeDepth === null ? "quiet" : "too_deep" },
        };
      }
      const sent = yield* sendToBotThread({
        bot: target,
        commandId: CommandId.make(wokenMessageId(wakeDepth, id)),
        messageId: wokenMessageId(wakeDepth, id),
        senderThreadId: sender.threadId,
        text: `[From Bot: ${botLabel(sender)}]\n\n${input.message}`,
        creationSource: "mcp",
      });
      return {
        botId: target.id,
        threadId: target.threadId,
        delivery: { when: "now", runId: sent.run.id },
      };
    },
  );

  const undoNoteReview: BotService["Service"]["undoNoteReview"] = Effect.fn(
    "BotService.undoNoteReview",
  )(function* (input) {
    const bot = yield* requireBot(input.botId);
    // A turn's end marks the notes as the Bot's own text, so it would never read the undone ones.
    if ((yield* currentTurn(bot)).runId !== null) {
      return yield* invalidRequest(`${bot.name} is in a turn. Undo this once it finishes.`);
    }
    const undone = yield* store
      .undoNoteReview({ ...input, undoneAt: yield* nowIso })
      .pipe(Effect.mapError(failed("Couldn't undo the notes check.")));
    if (!undone) {
      return yield* invalidRequest("The notes changed since this check, so nothing was undone.");
    }
  });

  const listTasks: BotService["Service"]["listTasks"] = Effect.fn("BotService.listTasks")(
    function* (input) {
      const listed =
        input.botId === undefined
          ? store.listPeerTasks()
          : store.listTasksForBot((yield* requireBot(input.botId)).id);
      const tasks = yield* listed.pipe(Effect.mapError(failed("Couldn't list the Bot's tasks.")));
      return { tasks };
    },
  );

  const searchHistory: BotService["Service"]["searchHistory"] = Effect.fn(
    "BotService.searchHistory",
  )(function* (input) {
    const bot = yield* requireBot(input.botId);
    const [, ...runThreadIds] =
      input.includeCodingThreads === false
        ? [bot.threadId]
        : yield* familyOf(bot.threadId).pipe(
            Effect.mapError(failed("Couldn't list the Bot's threads.")),
          );
    const { matches } = yield* threadSearch
      .searchThreadMessages({
        threadIds: [bot.threadId, ...runThreadIds],
        query: input.query,
        ...(input.limit === undefined ? {} : { limit: input.limit }),
      })
      .pipe(Effect.mapError(failed("Couldn't search the Bot's history.")));
    return {
      matches: matches.map(({ quality: _quality, ...match }) => ({
        ...match,
        isBotThread: match.threadId === bot.threadId,
      })),
    };
  });

  /** The run each Bot task's brief went out in; a steer moves a brief to another run. */
  const loadBriefRunIds = Effect.fnUntraced(function* (
    threadId: ThreadId,
    tasks: ReadonlyArray<BotTask>,
  ) {
    const briefTaskIds = new Map(tasks.map((task) => [briefMessageId(task), task.id] as const));
    const { messages } = yield* threads.getThreadRecords(threadId, ["messages"], {
      messageIds: [...briefTaskIds.keys()],
    });
    return new Map(
      messages.flatMap((message) => {
        const taskId = briefTaskIds.get(message.id);
        return taskId === undefined ? [] : [[taskId, message.runId] as const];
      }),
    );
  });

  /** A Bot task's run: the one carrying its brief, or any its target started after receiving it. */
  const runDecides = (
    task: BotTask,
    briefRunIds: ReadonlyMap<BotTaskId, RunId | null>,
    run: Pick<OrchestrationV2Run, "id" | "startedAt">,
  ) =>
    briefRunIds.get(task.id) === run.id ||
    (run.startedAt !== null && DateTime.formatIso(run.startedAt) > task.createdAt);

  // The target can't speak once its run stops short, so its task is blocked for it.
  const blockTask = Effect.fnUntraced(function* (task: BotTask, run: OrchestrationV2Run) {
    const { messages, turnItems } = yield* threads.getThreadRecords(
      run.threadId,
      ["messages", "turnItems"],
      {
        messageRunIds: [run.id],
        messageRoles: ["assistant"],
        turnItemRunIds: [run.id],
        turnItemTypes: ["error"],
      },
    );
    const error = latestRootProviderFailure(run, turnItems)?.message;
    const lastMessage = latestMessage(messages.filter(({ text }) => text.trim() !== ""));
    const body = [
      `The run ${RUN_STOPPED[run.status] ?? `ended ${run.status}`}.`,
      error === undefined ? null : `Error: ${error}`,
      lastMessage === undefined
        ? null
        : `Its last message:\n\n${truncate(lastMessage.text.trim())}`,
    ]
      .filter((part) => part !== null)
      .join("\n\n");
    const closed = yield* store.closeTask({
      taskId: task.id,
      from: ["open"],
      status: "blocked",
      result: body,
      closedAt: yield* nowIso,
    });
    const target = yield* store.get(task.targetBotId);
    if (Option.isNone(closed) || Option.isNone(target)) return;
    yield* notifyChanged;
    yield* wakeRequester(task, {
      key: `bot-task-update:${task.id}:blocked`,
      text: helpUpdate(target.value, task.id, "blocked", "Tell the user what happened.", body),
    }).pipe(Effect.ensuring(syncAwaitedTasks(task.requesterBotId)));
  });

  const blockTasksOf = Effect.fnUntraced(function* (
    run: OrchestrationV2Run,
    tasks: ReadonlyArray<BotTask>,
  ) {
    const unanswered = tasks.filter(awaitsResult);
    if (run.status === "completed" || unanswered.length === 0) return;
    const briefRunIds = yield* loadBriefRunIds(run.threadId, unanswered);
    for (const task of unanswered) {
      // Finishing a turn is not finishing the task: only the target's bot_done closes it.
      if (runDecides(task, briefRunIds, run)) yield* blockTask(task, run);
    }
  });

  const notifyMentionedBot = Effect.fnUntraced(function* (
    message: OrchestrationV2ConversationMessage,
    botId: BotId,
  ) {
    const bot = Option.getOrUndefined(yield* store.get(botId));
    if (bot === undefined || bot.archivedAt !== null || bot.threadId === message.threadId) return;
    const source = yield* threads.getThreadShell(message.threadId);
    const mentionText = truncate(
      replaceComposerContextReferences(message.text, (reference) => reference.label).trim(),
    );
    // Command receipts replay a repeated id, so a repeated message.updated notifies once.
    const noticeId = `bot-mention:${message.id}:${bot.id}`;
    yield* sendToBotThread({
      bot,
      commandId: CommandId.make(noticeId),
      messageId: MessageId.make(noticeId),
      senderThreadId: message.threadId,
      text: `[Mention from the user in thread: ${source?.title ?? "Untitled thread"} (${message.threadId}). This is a notice, not a task. If you need its latest message, read it with t3_thread_read({"threadId":"${message.threadId}"}). Start work only when the user asks you directly in this thread or your own rules call for it. If this needs nothing from the user, end your turn without messaging them.]\n\n${mentionText}`,
      creationSource: "server",
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Couldn't notify a mentioned Bot.", { botId: bot.id, cause }),
      ),
    );
  });

  // Only Bots whose chip is still in the text count; a removed chip can leave its record behind.
  const notifyMentionedBots = Effect.fnUntraced(function* (
    message: OrchestrationV2ConversationMessage,
  ) {
    const records = message.context?.records ?? [];
    if (message.context?.guest !== undefined || !records.some(({ kind }) => kind === "bot")) return;
    const referenced = new Set(
      collectComposerContextReferences(message.text).map(({ contextId }) => contextId),
    );
    const botIds = new Set(
      records.flatMap((record) =>
        record.kind === "bot" && "botId" in record && referenced.has(record.contextId)
          ? [record.botId]
          : [],
      ),
    );
    for (const botId of botIds) yield* notifyMentionedBot(message, botId);
  });

  const notifyIfBotThread = Effect.fnUntraced(function* (threadId: ThreadId) {
    if (Option.isSome(yield* store.findByThreadId(threadId))) yield* notifyChanged;
  });

  /** The user stopped the Bot's thread, so it no longer owes them the work it was waiting on. */
  const onBotThreadStopped = Effect.fnUntraced(function* (threadId: ThreadId) {
    const bot = Option.getOrUndefined(yield* store.findByThreadId(threadId));
    if (bot === undefined) return;
    const awaited = yield* store.listAwaitedTasks(bot.id);
    if (awaited.length === 0) return;
    const closedAt = yield* nowIso;
    for (const task of awaited) {
      yield* store.closeTask({
        taskId: task.id,
        from: ["open"],
        status: "cancelled",
        result: "The user stopped the Bot's thread.",
        closedAt,
      });
    }
    yield* notifyChanged;
    yield* syncAwaitedTasks(bot.id);
  });

  /** Blocks the open tasks whose runs stopped short while no reactor ran. */
  const reconcileOpenTasks = Effect.fn("BotService.reconcileOpenTasks")(function* () {
    const open = yield* store.listOpenTasks();
    for (const [threadId, tasks] of Map.groupBy(open, (task) => task.targetThreadId)) {
      const briefRunIds = yield* loadBriefRunIds(threadId, tasks);
      const runIds = [...new Set([...briefRunIds.values()].filter((runId) => runId !== null))];
      if (runIds.length === 0) continue;
      const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], { runIds });
      for (const run of runs) {
        if (WAKING_RUN_STATUSES.has(run.status)) yield* blockTasksOf(run, tasks);
      }
    }
  });

  const handleEvent = Effect.fnUntraced(
    function* (event: OrchestrationV2DomainEvent) {
      switch (event.type) {
        case "message.updated":
          if (event.payload.role === "user" && isHumanInput(event.payload)) {
            yield* notifyMentionedBots(event.payload);
          }
          return;
        case "run.updated": {
          const run = event.payload;
          if (Option.isSome(yield* store.findByThreadId(run.threadId))) {
            workStreaks.set(
              run.threadId,
              nextWorkStreak(workStreaks.get(run.threadId), run, event.occurredAt),
            );
            yield* notifyChanged;
            if (WAKING_RUN_STATUSES.has(run.status)) {
              yield* applyNextModels(run.threadId);
              yield* blockTasksOf(run, yield* store.findOpenTasksByTargetThread(run.threadId));
            }
          }
          return;
        }
        case "turn-item.updated":
          if (isUserStopRequest(event.payload)) yield* onBotThreadStopped(event.threadId);
          return;
        case "thread.model-selection-updated":
        case "thread.provider-switched":
          // The waiting move just landed, or the user picked another model since.
          yield* store.clearNextModel(event.threadId);
          yield* notifyIfBotThread(event.threadId);
          return;
        case "runtime-request.updated":
        case "thread.runtime-mode-updated":
        case "thread.marked-unread":
          yield* notifyIfBotThread(event.threadId);
          return;
        case "thread.visit-recorded":
          if (unreadBotThreads.has(event.threadId)) yield* notifyChanged;
          return;
      }
    },
    (effect, event) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Bot reactor skipped an event.", { eventType: event.type, cause }),
        ),
      ),
  );

  const start: BotService["Service"]["start"] = Effect.fn("BotService.start")(function* () {
    yield* scheduler.register(
      "bot-stale-tasks",
      wakeStaleTasks().pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Couldn't check for stale Bot tasks.", { cause }),
        ),
      ),
    );
    const all = yield* store
      .list({ includeArchived: true })
      .pipe(Effect.orElseSucceed((): ReadonlyArray<BotRecord> => []));
    yield* Effect.forEach(
      all,
      (bot) =>
        makeCaptain(bot.threadId).pipe(
          Effect.andThen(folders.writeAgentsFile(bot)),
          Effect.catch((cause) =>
            Effect.logWarning("Couldn't bring a Bot up to date.", { botId: bot.id, cause }),
          ),
        ),
      { discard: true },
    );
    yield* forkParked(
      Effect.gen(function* () {
        // Subscribed first, so events during the catch-up wait for it instead of being missed.
        const events = yield* Stream.toQueue(threads.streamDomainEvents, { capacity: "unbounded" });
        yield* reconcileOpenTasks().pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Couldn't settle tasks whose runs ended while stopped.", { cause }),
          ),
        );
        yield* syncAllAwaitedTasks;
        yield* applyNextModels().pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Couldn't read the Bots' next models.", { cause }),
          ),
        );
        yield* Stream.runForEach(Stream.fromQueue(events), handleEvent);
      }).pipe(Effect.catch((cause) => Effect.logError("Bot reactor stopped.", { cause }))),
    );
  });

  return BotService.of({
    list,
    subscribeList,
    get,
    getBySlug,
    getByThreadId,
    create,
    propose,
    createProposed,
    assertCanCreateFrom,
    update,
    arrange,
    listIconRules,
    avatarPath,
    resetConversation,
    delete: deleteBot,
    createTask,
    holdTask,
    startHeldTask,
    done,
    sendMessage,
    undoNoteReview,
    listTasks,
    searchHistory,
    start,
  });
});

export const layer = Layer.effect(BotService, make);
