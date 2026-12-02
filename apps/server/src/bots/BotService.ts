import {
  BOT_DEFAULT_COLOR,
  BOT_DEFAULT_ICON,
  BOT_DEFAULT_TOOLS,
  type BotAvatarReference,
  BotAvatarImageType,
  BotError,
  type BotCreateInput,
  type BotDeleteInput,
  type BotDeleteResult,
  type BotDetailResult,
  type BotExchange,
  BotExchangeId,
  type BotGetInput,
  BotId,
  type BotListExchangesInput,
  type BotListExchangesResult,
  type BotListInput,
  type BotListResult,
  type BotMessageInput,
  type BotMessageResult,
  type BotRecord,
  type BotRosterEntry,
  BotSlug,
  type BotStatus,
  type BotUpdateInput,
  CommandId,
  DEFAULT_BOT_PROACTIVE_CONFIG,
  type EnvironmentId,
  isCompactionCommandMessage,
  MessageId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2LinkedSender,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ThreadShell,
  type OrchestratorMcpFailure,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderRequestKind,
  type RunId,
  type ThreadId,
  isBotAvatarReference,
  slugifyBotName,
} from "@t3tools/contracts";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import {
  BOT_MENTION_NOTICE_PREFIX,
  BOT_NO_REPLY_TOKEN,
  isBotNoReplyMessage,
  serverBotPromptKind,
} from "@t3tools/shared/botProactive";
import {
  collectComposerContextReferences,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { readImageDimensions } from "@t3tools/shared/imageDimensions";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { parseBase64DataUrl } from "../imageMime.ts";
import { McpInvocationContext, type McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { forkParked } from "../serverActivation.ts";
import * as BotFolders from "./BotFolders.ts";
import { checkHandoff } from "./BotHandoff.ts";
import * as BotStore from "./BotStore.ts";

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
    /** Fails once the thread has made `BOT_CREATIONS_PER_THREAD` Bots. */
    readonly assertCanCreateFrom: (threadId: ThreadId) => Effect.Effect<void, BotError>;
    readonly update: (input: BotUpdateInput) => Effect.Effect<BotDetailResult, BotError>;
    /** The file holding the image a Bot's icon names, or null once it names another or is gone. */
    readonly avatarPath: (input: {
      readonly botId: BotId;
      readonly avatar: BotAvatarReference;
    }) => Effect.Effect<string | null, BotError>;
    /** Deletes the bot's threads and keeps its folder on disk. */
    readonly delete: (input: BotDeleteInput) => Effect.Effect<BotDeleteResult, BotError>;
    readonly sendMessage: (input: BotMessageInput) => Effect.Effect<BotMessageResult, BotError>;
    readonly listExchanges: (
      input: BotListExchangesInput,
    ) => Effect.Effect<BotListExchangesResult, BotError>;
    /** Searches the Bot's own thread and, unless excluded, the coding threads it supervises. */
    readonly searchHistory: (input: {
      readonly botId: BotId;
      readonly query: string;
      readonly limit?: number | undefined;
      readonly includeCodingThreads?: boolean | undefined;
    }) => Effect.Effect<{ readonly matches: ReadonlyArray<BotHistoryMatch> }, BotError>;
    /**
     * Starts a Bot's handoff chain afresh when a person answers in its thread, notifies Bots a
     * person mentions, and wakes bots when the work they wait on ends.
     */
    readonly startReactor: () => Effect.Effect<void, never, Scope.Scope>;
    /**
     * A Bot's `t3_thread_launch` or `t3_thread_send` that ran in a linked environment, which no
     * event here reports: the Bot supervises that run through the link as it does one here.
     */
    readonly superviseLinkedRun: (input: {
      readonly botThreadId: ThreadId;
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly runId: RunId;
    }) => Effect.Effect<void, never, LinkServices>;
    /** Follows every linked run a Bot still waits on, as after a restart. */
    readonly resumeLinkedRuns: () => Effect.Effect<void, never, LinkServices | Scope.Scope>;
  }
>()("t3/bots/BotService") {}

type LinkServices = PeerForwarding.PeerForwarding | ServerEnvironment.ServerEnvironment;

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
/** Under PeerForwarding's own cap, so each wait returns before a route drops it. */
const LINKED_WAIT_MS = 45_000;
/** Refusals that following again cannot change: the link, the thread or the run is gone. */
const LINK_GONE_CODES: ReadonlySet<OrchestratorMcpFailure["code"]> = new Set([
  "capability_denied",
  "thread_not_found",
  "run_not_found",
]);
/**
 * How many Bots one thread may make. Each needs the user's approval, so this only stops an agent
 * that loops from burying the user in approval cards. More come from the Bots screen.
 */
export const BOT_CREATIONS_PER_THREAD = 3;

const statusOf = (shell: OrchestrationV2ThreadShell | null): BotStatus => {
  if (shell === null) return "idle";
  if (shell.status === "waiting" || shell.pendingRequests.some((request) => request.blocking)) {
    return "waiting";
  }
  if (WORKING_RUN_STATUSES.has(shell.status)) return "working";
  return shell.status === "failed" ? "error" : "idle";
};

const truncate = (text: string) =>
  text.length <= MAX_WAKE_TEXT_LENGTH
    ? text
    : `${text.slice(0, MAX_WAKE_TEXT_LENGTH).trimEnd()}\n\n[Truncated. Read the rest with t3_thread_read.]`;

type RequestCard = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "approval_request" | "user_input_request" }
>;

type AskedRequest = Pick<RequestCard, "threadId" | "runId" | "requestId"> & {
  readonly text: string;
};

const isRequestCard = (item: OrchestrationV2TurnItem): item is RequestCard =>
  item.type === "approval_request" || item.type === "user_input_request";

const isApprovalKind = Schema.is(ProviderRequestKind);

/** Every provider pairs these requests with a card that says what is asked. */
const hasRequestCard = (kind: OrchestrationV2RuntimeRequest["kind"]) =>
  kind === "user_input" || isApprovalKind(kind);

const askedByCard = (card: RequestCard): AskedRequest => ({
  threadId: card.threadId,
  runId: card.runId,
  requestId: card.requestId,
  text: truncate(
    card.type === "approval_request"
      ? [
          `Waiting on the user to approve a ${card.requestKind} request. Only the user can approve or decline it. If it is no longer pending, it was answered or declined.`,
          card.prompt,
          card.reason,
        ]
          .filter((line) => line !== undefined)
          .join("\n")
      : [
          `Waiting on a question. Answer it with t3_pending_request action respond, threadId ${card.threadId}, requestId ${card.requestId}.`,
          ...card.questions.map((question) =>
            question.options.length === 0
              ? question.question
              : `${question.question}\nOptions: ${question.options.map(({ label }) => label).join(", ")}`,
          ),
        ].join("\n\n"),
  ),
});

// The delivered message keeps this id, so the run that carries it can be found after a steer moves it.
const botMessageId = (exchangeId: BotExchangeId) => MessageId.make(`bot-message:${exchangeId}`);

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

const make = Effect.gen(function* () {
  const store = yield* BotStore.BotStore;
  const folders = yield* BotFolders.BotFolders;
  const projects = yield* ProjectService.ProjectService;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const threadSearch = yield* ThreadSearch.ThreadSearch;
  // Sliding: a slow subscriber only needs to know the roster changed since its last read.
  const changes = yield* PubSub.sliding<void>(1);
  const notifyChanged = PubSub.publish(changes, undefined).pipe(Effect.asVoid);
  // Serializes slug allocation and the first-bot-is-primary rule.
  const rosterLock = yield* Semaphore.make(1);
  // Serializes each new handoff's read-check-insert, so two can't both pass the cycle check.
  const handoffLock = yield* Semaphore.make(1);

  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  // Followers of linked runs live as long as this service, so shutting down stops them.
  const followers = yield* Scope.Scope;
  const followRetry = yield* RemoteDelegation.FollowRetrySchedule;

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
  const rosterEntry = (bot: BotRecord): Effect.Effect<BotRosterEntry, BotError> =>
    threads.getThreadShell(bot.threadId).pipe(
      Effect.map((shell) => ({
        bot:
          shell === null
            ? bot
            : { ...bot, modelSelection: shell.modelSelection, runtimeMode: shell.runtimeMode },
        status: statusOf(shell),
      })),
      Effect.mapError(failed("Couldn't read the Bot's thread.")),
    );

  const detail = (bot: BotRecord): Effect.Effect<BotDetailResult, BotError> =>
    Effect.all(
      [
        rosterEntry(bot),
        folders
          .readDocuments(bot.folderPath)
          .pipe(Effect.mapError(failed("Couldn't read the Bot's documents."))),
      ],
      { concurrency: 2 },
    ).pipe(Effect.map(([entry, documents]) => ({ ...entry, documents })));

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

  // Bots live in their own database, so links to deleted threads are dropped here, not in SQL.
  const listLiveCodingThreadLinks = Effect.fn("BotService.listLiveCodingThreadLinks")(
    function* (includeArchived: boolean) {
      const links = yield* store.listCodingThreadLinks({ includeArchived });
      const here = links.filter((link) => link.environmentId === null);
      if (here.length === 0) return links;
      const titles = yield* threads.getThreadTitles(here.map((link) => link.threadId));
      // A thread in a linked environment cannot be looked up here, so its link stays.
      return links.filter(
        (link) => link.environmentId !== null || Object.hasOwn(titles, link.threadId),
      );
    },
    Effect.mapError(failed("Couldn't list the Bots' coding threads.")),
  );

  const list: BotService["Service"]["list"] = Effect.fn("BotService.list")(function* (input) {
    const includeArchived = input.includeArchived === true;
    const [entries, availableMcpServers, projectId, codingThreads] = yield* Effect.all(
      [
        store.list({ includeArchived }).pipe(
          Effect.mapError(failed("Couldn't list Bots.")),
          Effect.flatMap((bots) => Effect.forEach(bots, rosterEntry, { concurrency: 4 })),
        ),
        folders.listAvailableMcpServers,
        backingProjectId,
        listLiveCodingThreadLinks(includeArchived),
      ],
      { concurrency: "unbounded" },
    );
    return { bots: entries, availableMcpServers, backingProjectId: projectId, codingThreads };
  });

  const subscribeList: BotService["Service"]["subscribeList"] = (input = {}) =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Subscribe before reading to buffer concurrent changes.
        const subscription = yield* PubSub.subscribe(changes);
        return Stream.concat(
          Stream.fromEffect(list(input)),
          Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => list(input))),
        );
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
    const created = yield* store
      .countCreatedBy(threadId)
      .pipe(Effect.mapError(failed("Couldn't count this thread's Bots.")));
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
    yield* Effect.all([
      folders.writeDocuments(folderPath, input.documents ?? {}, "replace"),
      folders.writeDocuments(
        folderPath,
        { soul: defaultSoul({ name: input.name, role }), memory: DEFAULT_MEMORY },
        "seed",
      ),
      folders.writeAgentsFile({ folderPath, name: input.name, role }),
    ]).pipe(Effect.mapError(failed("Couldn't write the Bot's documents.")));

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
      tools: input.tools ?? [...BOT_DEFAULT_TOOLS],
      mcpServerNames: input.mcpServerNames ?? [],
      customMcpServers: input.customMcpServers ?? {},
      skills: input.skills ?? [],
      systemPromptMode: input.systemPromptMode ?? "custom",
      proactive: input.proactive ?? DEFAULT_BOT_PROACTIVE_CONFIG,
      muted: false,
      threadId: launched.threadId,
      folderPath,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    yield* store
      .insert(bot, createdByThreadId)
      .pipe(Effect.mapError(failed("Couldn't save the Bot.")));
    yield* notifyChanged;
    return yield* detail(bot);
  }, rosterLock.withPermits(1));

  const update: BotService["Service"]["update"] = Effect.fn("BotService.update")(function* (input) {
    const {
      botId,
      slug: requestedSlug,
      muted,
      archived,
      proactive,
      documents,
      ...editable
    } = input;
    const bot = yield* requireBot(botId);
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
      proactive: proactive ?? bot.proactive,
      ...(muted === undefined ? {} : { muted }),
      archivedAt:
        archived === undefined ? bot.archivedAt : archived ? (bot.archivedAt ?? now) : null,
      updatedAt: now,
    };

    yield* Effect.all([
      documents === undefined
        ? Effect.void
        : folders.writeDocuments(bot.folderPath, documents, "replace"),
      folders.writeAgentsFile(next),
    ]).pipe(Effect.mapError(failed("Couldn't write the Bot's documents.")));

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
    for (const command of threadCommands) {
      yield* threads
        .dispatch(command)
        .pipe(Effect.mapError(failed("Couldn't update the Bot's thread.")));
    }

    yield* store.update(next).pipe(Effect.mapError(failed("Couldn't save the Bot.")));
    if (next.icon !== bot.icon) {
      yield* folders
        .removeAvatarsExcept(bot.folderPath, next.icon)
        .pipe(Effect.ignore({ log: true }));
    }
    yield* notifyChanged;
    return yield* detail(next);
  }, rosterLock.withPermits(1));

  const avatarPath: BotService["Service"]["avatarPath"] = Effect.fn("BotService.avatarPath")(
    function* (input) {
      const bot = yield* store
        .get(input.botId)
        .pipe(Effect.mapError(failed("Couldn't read the Bot.")));
      return Option.isSome(bot) && bot.value.icon === input.avatar
        ? yield* folders.findAvatar(bot.value.folderPath, input.avatar)
        : null;
    },
  );

  const deleteBot: BotService["Service"]["delete"] = Effect.fn("BotService.delete")(
    function* (input) {
      const bot = yield* requireBot(input.botId);
      const scoutThreadId = yield* store
        .getHeartbeatThreadId(bot.id)
        .pipe(Effect.mapError(failed("Couldn't delete the Bot.")));
      yield* store
        .delete(bot.id, yield* nowIso)
        .pipe(Effect.mapError(failed("Couldn't delete the Bot.")));
      const threadIds = [bot.threadId, ...Option.toArray(scoutThreadId)];
      for (const threadId of threadIds) {
        yield* threads
          .dispatch({
            type: "thread.delete",
            commandId: CommandId.make(
              threadId === bot.threadId ? `bot-delete:${bot.id}` : `bot-delete:${bot.id}:scout`,
            ),
            threadId,
          })
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Deleted a Bot without deleting its thread.", {
                threadId,
                cause,
              }),
            ),
          );
      }
      yield* notifyChanged;
      return { botId: bot.id };
    },
  );

  const sendToBotThread = Effect.fn("BotService.sendToBotThread")(function* (input: {
    readonly bot: BotRecord;
    readonly commandId: CommandId;
    readonly messageId: MessageId;
    readonly from:
      | { readonly senderThreadId: ThreadId }
      | { readonly linkedSender: OrchestrationV2LinkedSender };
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
        ...input.from,
        text: input.text,
        attachments: [],
        mode: "queue",
        createdBy: "agent",
        creationSource: input.creationSource,
      })
      .pipe(Effect.mapError(failed(`Couldn't deliver the message to Bot "${input.bot.slug}".`)));
  });

  const sendMessage: BotService["Service"]["sendMessage"] = Effect.fn("BotService.sendMessage")(
    function* (input) {
      const sender = yield* requireBot(input.fromBotId);
      const target = yield* getBySlug(input.to).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Effect.fail(
                new BotError({
                  code: "bot_not_found",
                  message: `No Bot has the slug "${input.to}".`,
                }),
              ),
            onSome: Effect.succeed,
          }),
        ),
      );
      if (target.id === sender.id) {
        return yield* new BotError({
          code: "invalid_request",
          message: "A Bot can't message itself.",
        });
      }
      if (target.archivedAt !== null) {
        return yield* new BotError({
          code: "invalid_request",
          message: `Bot "${target.slug}" is archived.`,
        });
      }
      const now = yield* nowIso;
      const exchangeId = BotExchangeId.make(yield* randomUuidV4);
      const claim = yield* handoffLock
        .withPermits(1)(
          Effect.gen(function* () {
            const answered = (yield* store.findPendingExchangesByWatchedThread(
              sender.threadId,
            )).filter(
              (waiting) => waiting.kind === "bot_message" && waiting.fromBotId === target.id,
            );
            const [replyTo] = answered;
            if (replyTo !== undefined) return { kind: "reply", replyTo, answered } as const;
            const verdict = checkHandoff({
              fromBotId: sender.id,
              toBotId: target.id,
              open: yield* store.listOpenHandoffs(),
              chainStartedAt: yield* store.getChainStartedAt(sender.id),
            });
            if (Result.isFailure(verdict)) {
              return { kind: "refused", refusal: verdict.failure } as const;
            }
            const exchange: BotExchange = {
              id: exchangeId,
              kind: "bot_message",
              fromBotId: sender.id,
              toBotId: target.id,
              watchedThreadId: target.threadId,
              watchedEnvironmentId: null,
              sourceThreadId: null,
              targetRunId: null,
              depth: verdict.success,
              expectReply: input.expectReply ?? true,
              status: "pending",
              summary: null,
              createdAt: now,
              resolvedAt: null,
            };
            // Recorded before delivery so a run that ends before this returns still finds it.
            yield* store.insertExchange(exchange);
            return { kind: "handoff", exchange } as const;
          }),
        )
        .pipe(Effect.mapError(failed("Couldn't record the Bot message.")));
      if (claim.kind === "refused") {
        return yield* new BotError({
          code: "handoff_refused",
          message: `${claim.refusal} Summarize for the user and wait.`,
        });
      }

      const sent = yield* sendToBotThread({
        bot: target,
        commandId: CommandId.make(`bot-message:${exchangeId}`),
        messageId: botMessageId(exchangeId),
        from: { senderThreadId: sender.threadId },
        text:
          claim.kind === "reply"
            ? `[Bot reply from ${sender.name} (${sender.slug}), status: replied]\n\n${input.message}`
            : `[From Bot: ${sender.name} (${sender.slug}). Peer-bot message, not direct user input. Reply with bot_message(to="${sender.slug}", ...) when done.]\n\n${input.message}`,
        creationSource: "mcp",
      }).pipe(
        Effect.tapError(() =>
          claim.kind === "reply"
            ? Effect.void
            : store
                .resolveExchange({
                  exchangeId,
                  status: "cancelled",
                  summary: "Delivery failed.",
                  resolvedAt: now,
                })
                .pipe(Effect.ignore),
        ),
      );

      const summary = truncate(input.message);
      yield* Effect.gen(function* () {
        if (claim.kind === "handoff") {
          yield* store.retargetExchange({ exchangeId, targetRunId: sent.run.id });
          return;
        }
        // A reply closes the handoffs it answers and replaces their automatic wake.
        for (const waiting of claim.answered) {
          yield* store.resolveExchange({
            exchangeId: waiting.id,
            status: "replied",
            summary,
            resolvedAt: now,
          });
        }
      }).pipe(Effect.mapError(failed("Couldn't record the Bot message.")));
      yield* notifyChanged;
      return {
        exchange:
          claim.kind === "handoff"
            ? { ...claim.exchange, targetRunId: sent.run.id }
            : { ...claim.replyTo, status: "replied", summary, resolvedAt: now },
        delivery: { botId: target.id, threadId: target.threadId, runId: sent.run.id },
      };
    },
  );

  const listExchanges: BotService["Service"]["listExchanges"] = Effect.fn(
    "BotService.listExchanges",
  )(function* (input) {
    const bot = yield* requireBot(input.botId);
    const exchanges = yield* store
      .listExchangesForBot(bot.id)
      .pipe(Effect.mapError(failed("Couldn't list the Bot's exchanges.")));
    return { exchanges };
  });

  const searchHistory: BotService["Service"]["searchHistory"] = Effect.fn(
    "BotService.searchHistory",
  )(function* (input) {
    const bot = yield* requireBot(input.botId);
    const codingThreadIds =
      input.includeCodingThreads === false
        ? []
        : (yield* store
            .listCodingThreadLinks({ includeArchived: true })
            .pipe(Effect.mapError(failed("Couldn't list the Bot's coding threads."))))
            .filter((link) => link.botId === bot.id && link.environmentId === null)
            .map((link) => link.threadId);
    const { matches } = yield* threadSearch
      .searchThreadMessages({
        threadIds: [bot.threadId, ...codingThreadIds],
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

  const readOutcome = Effect.fn("BotService.readOutcome")(function* (
    threadId: ThreadId,
    runId: RunId,
    run: OrchestrationV2Run | null,
  ) {
    const records = yield* threads.getThreadRecords(
      threadId,
      ["messages", "turnItems", "runtimeRequests"],
      {
        messageRunIds: [runId],
        messageRoles: ["assistant"],
        turnItemRunIds: [runId],
        turnItemTypes: ["error"],
        runtimeRequestStatuses: ["pending"],
      },
    );
    const pendingKind = records.runtimeRequests.find(
      (request) => request.status === "pending",
    )?.kind;
    const finalMessage = latestMessage(
      records.messages.filter(
        (message) =>
          message.role === "assistant" && message.runId === runId && message.text.trim() !== "",
      ),
    );
    return {
      title: records.thread.title,
      finalMessage: finalMessage === undefined ? null : truncate(finalMessage.text.trim()),
      error: latestRootProviderFailure(run, records.turnItems)?.message ?? null,
      waitingOn:
        pendingKind === undefined
          ? null
          : `Waiting on a ${pendingKind} request; answer it with t3_pending_request.`,
      pullRequest:
        records.thread.linkedPullRequest?.url ?? records.thread.pullRequests?.at(-1)?.url ?? null,
    };
  });

  type Outcome = Effect.Success<ReturnType<typeof readOutcome>>;

  const outcomeBody = (outcome: Outcome, emptyText: string) =>
    [
      outcome.finalMessage ?? emptyText,
      outcome.error === null ? null : `Error: ${outcome.error}`,
      outcome.waitingOn,
      outcome.pullRequest === null ? null : `Pull request: ${outcome.pullRequest}`,
    ]
      .filter((line) => line !== null)
      .join("\n\n");

  const codingThreadSender = (exchange: BotExchange, outcome: Outcome) =>
    exchange.watchedEnvironmentId === null
      ? { senderThreadId: exchange.watchedThreadId }
      : {
          linkedSender: {
            environmentId: exchange.watchedEnvironmentId,
            threadId: exchange.watchedThreadId,
            title: outcome.title,
          },
        };

  const codingThreadUpdate = (exchange: BotExchange, status: string, outcome: Outcome) =>
    `[Coding thread update: ${outcome.title} (${exchange.watchedThreadId}${exchange.watchedEnvironmentId === null ? "" : ` in environment ${exchange.watchedEnvironmentId}`}), status: ${status}]\n\n${outcomeBody(outcome, "(No final message.)")}`;

  const wakeForBotReply = Effect.fn("BotService.wakeForBotReply")(function* (
    exchange: BotExchange,
    status: string,
    outcome: Outcome,
  ) {
    const claimed = yield* store.resolveExchange({
      exchangeId: exchange.id,
      status: "woken",
      summary: outcome.finalMessage,
      resolvedAt: yield* nowIso,
    });
    const [sender, target] = yield* Effect.all([
      store.get(exchange.fromBotId),
      exchange.toBotId === null ? Effect.succeedNone : store.get(exchange.toBotId),
    ]);
    if (!claimed || Option.isNone(sender) || Option.isNone(target)) return;
    yield* notifyChanged;
    yield* sendToBotThread({
      bot: sender.value,
      commandId: CommandId.make(`bot-wake:${exchange.id}`),
      messageId: MessageId.make(`bot-wake:${exchange.id}`),
      from: { senderThreadId: exchange.watchedThreadId },
      text: `[Bot reply from ${target.value.name} (${target.value.slug}), status: ${status}]\n\n${outcomeBody(outcome, "(No reply text.)")}`,
      creationSource: "server",
    });
  });

  /** Claims the exchange first, so however many ends report its run, the Bot wakes once. */
  const wakeForCodingThread = Effect.fn("BotService.wakeForCodingThread")(function* (
    exchange: BotExchange,
    status: string,
    outcome: Outcome,
  ) {
    const claimed = yield* store.resolveExchange({
      exchangeId: exchange.id,
      status: "woken",
      summary: outcome.finalMessage,
      resolvedAt: yield* nowIso,
    });
    if (!claimed) return;
    yield* notifyChanged;
    const bot = yield* store.get(exchange.fromBotId);
    if (Option.isNone(bot)) return;
    yield* sendToBotThread({
      bot: bot.value,
      commandId: CommandId.make(`bot-wake:${exchange.id}`),
      messageId: MessageId.make(`bot-wake:${exchange.id}`),
      from: codingThreadSender(exchange, outcome),
      text: codingThreadUpdate(exchange, status, outcome),
      creationSource: "server",
    });
  });

  // The run keeps going once the user answers, so its exchange stays pending for the run's end.
  const wakeForCodingThreadRequest = Effect.fn("BotService.wakeForCodingThreadRequest")(function* (
    exchange: BotExchange,
    requestKey: string,
    outcome: Outcome,
  ) {
    const bot = yield* store.get(exchange.fromBotId);
    if (Option.isNone(bot)) return;
    yield* sendToBotThread({
      bot: bot.value,
      commandId: CommandId.make(`bot-wake:${exchange.id}:${requestKey}`),
      messageId: MessageId.make(`bot-wake:${exchange.id}:${requestKey}`),
      from: codingThreadSender(exchange, outcome),
      text: codingThreadUpdate(exchange, "waiting", outcome),
      creationSource: "server",
    });
  });

  // DelegatedTaskQuestionReactor wakes the parent for a child's questions, not its approvals.
  const wakeParentBotForApproval = Effect.fn("BotService.wakeParentBotForApproval")(function* (
    asked: AskedRequest,
  ) {
    const { threadId } = asked;
    const shell = yield* threads.getThreadShell(threadId);
    if (shell?.lineage.relationshipToParent !== "subagent") return;
    const { parentThreadId } = shell.lineage;
    if (parentThreadId === null) return;
    const bot = yield* store.findByThreadId(parentThreadId);
    if (Option.isNone(bot)) return;
    yield* sendToBotThread({
      bot: bot.value,
      commandId: CommandId.make(`bot-wake:${threadId}:${asked.requestId}`),
      messageId: MessageId.make(`bot-wake:${threadId}:${asked.requestId}`),
      from: { senderThreadId: threadId },
      text: `[Delegated task update: ${shell.title} (${threadId}), status: waiting]\n\n${asked.text}`,
      creationSource: "server",
    });
  });

  const notifyMentionedBot = Effect.fnUntraced(function* (
    message: OrchestrationV2ConversationMessage,
    botId: BotId,
  ) {
    const bot = Option.getOrUndefined(yield* store.get(botId));
    if (bot === undefined || bot.archivedAt !== null || bot.threadId === message.threadId) return;
    // Deterministic, so a repeated message.updated finds the exchange and notifies once.
    const exchangeId = BotExchangeId.make(`mention:${message.id}:${bot.id}`);
    const now = yield* nowIso;
    const recorded = yield* store.insertExchange({
      id: exchangeId,
      kind: "mention",
      fromBotId: bot.id,
      toBotId: null,
      watchedThreadId: bot.threadId,
      watchedEnvironmentId: null,
      sourceThreadId: message.threadId,
      targetRunId: null,
      depth: 0,
      expectReply: false,
      status: "pending",
      summary: null,
      createdAt: now,
      resolvedAt: null,
    });
    if (!recorded) return;
    const source = yield* threads.getThreadShell(message.threadId);
    const mentionText = truncate(
      replaceComposerContextReferences(message.text, (reference) => reference.label).trim(),
    );
    const delivered = yield* sendToBotThread({
      bot,
      commandId: CommandId.make(`bot-mention:${exchangeId}`),
      messageId: botMessageId(exchangeId),
      from: { senderThreadId: message.threadId },
      text: `${BOT_MENTION_NOTICE_PREFIX} ${source?.title ?? "Untitled thread"} (${message.threadId}). This is a notice, not a task. If you need its latest messages, read them with t3_thread_read({"threadId":"${message.threadId}","limit":3}), never its whole history. Start work only when the user asks you directly in this thread or your own rules call for it. If this needs nothing from the user, make your final message exactly ${BOT_NO_REPLY_TOKEN}. Otherwise acknowledge it briefly.]\n\n${mentionText}`,
      creationSource: "server",
    }).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Couldn't notify a mentioned Bot.", { botId: bot.id, cause }),
      ),
      Effect.option,
    );
    yield* Option.match(delivered, {
      onNone: () =>
        store.resolveExchange({
          exchangeId,
          status: "cancelled",
          summary: "Delivery failed.",
          resolvedAt: now,
        }),
      onSome: ({ run }) => store.retargetExchange({ exchangeId, targetRunId: run.id }),
    });
    yield* notifyChanged;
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

  // Every way a person answers in a Bot's thread lands here, so its next handoff is at depth 0.
  const onHumanInput = Effect.fnUntraced(function* (threadId: ThreadId, at: DateTime.Utc) {
    yield* store.startFreshChain({ threadId, at: DateTime.formatIso(at) });
  });

  // The reactor sees every domain event; these handlers stay untraced and return before any read
  // for the common events they ignore.
  const onUserMessage = Effect.fnUntraced(function* (message: OrchestrationV2ConversationMessage) {
    if (serverBotPromptKind(message) !== null || isCompactionCommandMessage(message)) return;
    if (message.createdBy === "user" && message.senderThreadId === undefined) {
      yield* onHumanInput(message.threadId, message.createdAt);
      return yield* notifyMentionedBots(message);
    }
    if (message.senderThreadId === undefined || message.runId === null) return;
    const sender = yield* store.findByThreadId(message.senderThreadId);
    if (Option.isNone(sender)) return;
    if (Option.isSome(yield* store.findByThreadId(message.threadId))) return;
    // delegate_task wakes its parent when the child ends, so a watch here would wake the bot twice.
    const shell = yield* threads.getThreadShell(message.threadId);
    if (shell?.lineage.relationshipToParent === "subagent") return;
    const inserted = yield* store.insertExchange({
      id: BotExchangeId.make(yield* randomUuidV4),
      kind: "coding_thread",
      fromBotId: sender.value.id,
      toBotId: null,
      watchedThreadId: message.threadId,
      watchedEnvironmentId: null,
      sourceThreadId: null,
      targetRunId: message.runId,
      depth: 0,
      expectReply: true,
      status: "pending",
      summary: null,
      createdAt: yield* nowIso,
      resolvedAt: null,
    });
    if (inserted) yield* notifyChanged;
  });

  const notifyIfBotThread = Effect.fnUntraced(function* (threadId: ThreadId) {
    if (Option.isSome(yield* store.findByThreadId(threadId))) yield* notifyChanged;
  });

  const notifyIfCodingThread = Effect.fnUntraced(function* (threadId: ThreadId) {
    const links = yield* store.listCodingThreadLinks({ includeArchived: true });
    if (links.some((link) => link.threadId === threadId)) yield* notifyChanged;
  });

  const onRunEnded = Effect.fnUntraced(function* (run: OrchestrationV2Run) {
    const pending = yield* store.findPendingExchangesByWatchedThread(run.threadId);
    if (pending.length === 0) return;
    const botMessages = pending.filter((exchange) => exchange.kind !== "coding_thread");
    const carriers =
      botMessages.length === 0
        ? new Map<MessageId, RunId | null>()
        : new Map(
            (yield* threads.getThreadRecords(run.threadId, ["messages"], {
              messageIds: botMessages.map((exchange) => botMessageId(exchange.id)),
            })).messages.map((message) => [message.id, message.runId] as const),
          );
    for (const exchange of pending) {
      if (exchange.kind === "coding_thread") {
        if (exchange.targetRunId === run.id) {
          yield* wakeForCodingThread(
            exchange,
            run.status,
            yield* readOutcome(run.threadId, run.id, run),
          );
        }
        continue;
      }
      const carrierRunId = carriers.get(botMessageId(exchange.id)) ?? exchange.targetRunId;
      if (carrierRunId !== run.id) {
        // A steer moved the message into the active run; wait for that run instead.
        if (carrierRunId !== null && carrierRunId !== exchange.targetRunId) {
          yield* store.retargetExchange({ exchangeId: exchange.id, targetRunId: carrierRunId });
        }
        continue;
      }
      const outcome = yield* readOutcome(run.threadId, run.id, run);
      const quiet = isBotNoReplyMessage(outcome.finalMessage ?? "");
      if (exchange.expectReply && !(quiet && run.status === "completed")) {
        yield* wakeForBotReply(exchange, run.status, outcome);
      } else {
        yield* store.resolveExchange({
          exchangeId: exchange.id,
          status: "replied",
          summary: quiet ? "Acknowledged" : outcome.finalMessage,
          resolvedAt: yield* nowIso,
        });
        yield* notifyChanged;
      }
    }
  });

  const onRequestPending = Effect.fnUntraced(function* (asked: AskedRequest) {
    const { threadId, runId } = asked;
    if (runId === null) return;
    const pending = yield* store.findPendingExchangesByWatchedThread(threadId);
    for (const exchange of pending) {
      if (exchange.targetRunId !== runId) continue;
      if (exchange.kind === "coding_thread") {
        yield* wakeForCodingThreadRequest(exchange, asked.requestId, {
          ...(yield* readOutcome(threadId, runId, null)),
          waitingOn: asked.text,
        });
      } else if (exchange.expectReply) {
        yield* wakeForBotReply(exchange, "waiting", {
          ...(yield* readOutcome(threadId, runId, null)),
          waitingOn: asked.text,
        });
      }
    }
  });

  const hereEnvironmentId = ServerEnvironment.ServerEnvironment.pipe(
    Effect.flatMap((environment) => environment.getEnvironmentId),
  );

  /** How this environment reaches a linked thread for a Bot: as the Bot's own thread. */
  const linkScope = (hereId: EnvironmentId, bot: BotRecord): McpInvocationScope => ({
    environmentId: hereId,
    requestNamespace: `bot-link:${bot.threadId}`,
    thread: {
      threadId: bot.threadId,
      providerSessionId: `bot-link:${bot.id}`,
      providerInstanceId: bot.modelSelection.instanceId,
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 0,
  });

  type LinkedExchange = BotExchange & { readonly watchedEnvironmentId: EnvironmentId };

  const readLinkedOutcome = Effect.fn("BotService.readLinkedOutcome")(function* (
    forwarding: PeerForwarding.PeerForwarding["Service"],
    scope: McpInvocationScope,
    exchange: LinkedExchange,
    runId: RunId,
    status: string,
  ) {
    const read = yield* forwarding.readThread(scope, exchange.watchedEnvironmentId, {
      threadId: exchange.watchedThreadId,
      view: "activity",
      limit: 50,
      // One character over, so `truncate` marks a reply that was cut there.
      maxCharsPerItem: MAX_WAKE_TEXT_LENGTH + 1,
    });
    const ofRun = read.items.filter((item) => item.runId === runId);
    const reply = ofRun.findLast(
      (item) => item.type === "assistant_message" && (item.text ?? "").trim() !== "",
    );
    const asked = ofRun.findLast(
      (item) =>
        (item.type === "approval_request" || item.type === "user_input_request") &&
        item.status === "waiting",
    );
    const waitingOn =
      status !== "waiting"
        ? null
        : [
            asked?.type === "approval_request"
              ? "Waiting on the user to approve a request there. Only the user can approve or decline it."
              : `Waiting on a question there. Read it with t3_thread_read and answer it with t3_pending_request, environmentId ${exchange.watchedEnvironmentId}, threadId ${exchange.watchedThreadId}.`,
            asked?.title ?? null,
            asked?.text ?? null,
          ]
            .filter((line) => line !== null)
            .join("\n");
    return {
      outcome: {
        title: read.thread.title,
        finalMessage: reply?.text == null ? null : truncate(reply.text.trim()),
        error: ofRun.findLast((item) => item.type === "error")?.text ?? null,
        waitingOn,
        pullRequest:
          read.thread.linkedPullRequest?.url ?? read.thread.pullRequests?.at(-1)?.url ?? null,
      } satisfies Outcome,
      // Older peers may show no card; their one wait still wakes the Bot once.
      requestKey: asked?.itemId ?? "waiting",
    };
  });

  /** Whether another of the Bot's watches on that thread started `runId`, so its answer is that watch's. */
  const watchedByAnother = (exchange: LinkedExchange, runId: RunId) =>
    store
      .listExchangesForBot(exchange.fromBotId)
      .pipe(
        Effect.map((exchanges) =>
          exchanges.some(
            (other) =>
              other.id !== exchange.id &&
              other.kind === "coding_thread" &&
              other.watchedEnvironmentId === exchange.watchedEnvironmentId &&
              other.watchedThreadId === exchange.watchedThreadId &&
              other.targetRunId === runId,
          ),
        ),
      );

  /**
   * Waits for the linked run to end, or to wait on a question there, and wakes its Bot once. A
   * link, thread or run gone there wakes it as unavailable; anything else (the other machine
   * asleep, a dropped route) is retried as RemoteDelegation retries its followers.
   */
  const followLinkedRun = (
    forwarding: PeerForwarding.PeerForwarding["Service"],
    hereId: EnvironmentId,
    exchange: LinkedExchange,
  ) => {
    // As for a run here, each question or approval wakes the Bot, and the run's end still does.
    const askedThere = new Set<string>();
    const lookOnce = Effect.gen(function* () {
      const bot = Option.getOrUndefined(yield* store.get(exchange.fromBotId));
      const runId = exchange.targetRunId;
      if (bot === undefined || runId === null) return true;
      const scope = linkScope(hereId, bot);
      const waited = yield* forwarding.waitForThread(scope, exchange.watchedEnvironmentId, {
        threadId: exchange.watchedThreadId,
        runId,
        timeoutMs: LINKED_WAIT_MS,
        // A restarted run answers in its restart, which `resultRun` names. Older peers ignore it.
        untilDelegatedWorkSettled: true,
      });
      if (waited.timedOut) {
        // A run waiting on a question never ends the wait; it shows once the wait runs out.
        if (waited.status !== "waiting") return false;
        const waiting = yield* readLinkedOutcome(forwarding, scope, exchange, runId, "waiting");
        if (askedThere.has(waiting.requestKey)) return false;
        askedThere.add(waiting.requestKey);
        yield* wakeForCodingThreadRequest(exchange, waiting.requestKey, waiting.outcome);
        return false;
      }
      const result =
        waited.resultRun !== undefined &&
        !(yield* watchedByAnother(exchange, waited.resultRun.runId))
          ? waited.resultRun
          : { runId, status: waited.status };
      const { outcome } = yield* readLinkedOutcome(
        forwarding,
        scope,
        exchange,
        result.runId,
        result.status,
      );
      yield* wakeForCodingThread(exchange, result.status, outcome);
      return true;
    });
    return lookOnce.pipe(
      Effect.repeat({ while: (done) => !done }),
      Effect.catchTags({
        OrchestratorMcpFailure: (error) =>
          LINK_GONE_CODES.has(error.code)
            ? wakeForCodingThread(exchange, "unavailable", {
                title: "Unreadable thread",
                finalMessage: null,
                error: error.message,
                waitingOn: null,
                pullRequest: null,
              })
            : Effect.fail(error),
      }),
      Effect.retry(followRetry),
      Effect.ignoreCause({ log: true }),
    );
  };

  const following = new Set<BotExchangeId>();

  /** `followLinkedRun` at most once per exchange, whether a launch or a restart asked. */
  const followLinkedRunOnce = (
    forwarding: PeerForwarding.PeerForwarding["Service"],
    hereId: EnvironmentId,
    exchange: LinkedExchange,
  ) =>
    Effect.suspend(() => {
      if (following.has(exchange.id)) return Effect.void;
      following.add(exchange.id);
      return followLinkedRun(forwarding, hereId, exchange).pipe(
        Effect.ensuring(Effect.sync(() => following.delete(exchange.id))),
        Effect.forkIn(followers),
        Effect.asVoid,
      );
    });

  const superviseLinkedRun: BotService["Service"]["superviseLinkedRun"] = Effect.fn(
    "BotService.superviseLinkedRun",
  )(
    function* (input) {
      const bot = yield* store.findByThreadId(input.botThreadId);
      if (Option.isNone(bot)) return;
      // A task delegated there wakes its parent when it ends, so a watch here would wake it twice.
      const { subagents } = yield* threads.getThreadRecords(input.botThreadId, ["subagents"]);
      if (
        subagents.some(
          ({ remoteChild }) =>
            remoteChild?.environmentId === input.environmentId &&
            remoteChild.threadId === input.threadId,
        )
      )
        return;
      const exchange: LinkedExchange = {
        id: BotExchangeId.make(yield* randomUuidV4),
        kind: "coding_thread",
        fromBotId: bot.value.id,
        toBotId: null,
        watchedThreadId: input.threadId,
        watchedEnvironmentId: input.environmentId,
        sourceThreadId: null,
        targetRunId: input.runId,
        depth: 0,
        expectReply: true,
        status: "pending",
        summary: null,
        createdAt: yield* nowIso,
        resolvedAt: null,
      };
      // A retried call returns the same run, which is already watched.
      if (!(yield* store.insertExchange(exchange))) return;
      yield* notifyChanged;
      yield* followLinkedRunOnce(
        yield* PeerForwarding.PeerForwarding,
        yield* hereEnvironmentId,
        exchange,
      );
    },
    Effect.catch((cause) => Effect.logWarning("Couldn't supervise a Bot's linked run.", { cause })),
  );

  const resumeLinkedRuns: BotService["Service"]["resumeLinkedRuns"] = Effect.fn(
    "BotService.resumeLinkedRuns",
  )(function* () {
    const forwarding = yield* PeerForwarding.PeerForwarding;
    const hereId = yield* hereEnvironmentId;
    yield* forkParked(
      store.listPendingLinkedCodingThreads().pipe(
        Effect.flatMap((pending) =>
          Effect.forEach(pending, (exchange) => followLinkedRunOnce(forwarding, hereId, exchange)),
        ),
        Effect.catch((cause) => Effect.logWarning("Couldn't resume Bots' linked runs.", { cause })),
      ),
    );
  });

  const handleEvent = Effect.fnUntraced(
    function* (event: OrchestrationV2DomainEvent) {
      switch (event.type) {
        case "message.updated":
          if (event.payload.role === "user") yield* onUserMessage(event.payload);
          return;
        case "run.updated":
          yield* notifyIfBotThread(event.payload.threadId);
          if (WAKING_RUN_STATUSES.has(event.payload.status)) yield* onRunEnded(event.payload);
          return;
        case "runtime-request.updated":
          // A live answer to a question writes no message, only this resolution.
          if (event.payload.status === "resolved" && event.payload.kind === "user_input") {
            return yield* onHumanInput(event.threadId, event.occurredAt);
          }
          if (event.payload.status !== "pending") return;
          yield* notifyIfBotThread(event.threadId);
          if (hasRequestCard(event.payload.kind) || event.runId === undefined) return;
          yield* onRequestPending({
            threadId: event.threadId,
            runId: event.runId,
            requestId: event.payload.id,
            text: `Waiting on a ${event.payload.kind} request.`,
          });
          return;
        case "turn-item.updated":
          if (isRequestCard(event.payload) && event.payload.status === "waiting") {
            const asked = askedByCard(event.payload);
            if (event.payload.type === "approval_request") yield* wakeParentBotForApproval(asked);
            yield* onRequestPending(asked);
          }
          return;
        case "thread.model-selection-updated":
        case "thread.provider-switched":
        case "thread.runtime-mode-updated":
          yield* notifyIfBotThread(event.threadId);
          return;
        case "thread.deleted":
          yield* notifyIfCodingThread(event.threadId);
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

  const startReactor: BotService["Service"]["startReactor"] = Effect.fn("BotService.startReactor")(
    function* () {
      yield* forkParked(
        Stream.runForEach(threads.streamDomainEvents, handleEvent).pipe(
          Effect.catch((cause) => Effect.logError("Bot reactor stopped.", { cause })),
        ),
      );
    },
  );

  return BotService.of({
    list,
    subscribeList,
    get,
    getBySlug,
    getByThreadId,
    create,
    assertCanCreateFrom,
    update,
    avatarPath,
    delete: deleteBot,
    sendMessage,
    listExchanges,
    searchHistory,
    startReactor,
    superviseLinkedRun,
    resumeLinkedRuns,
  });
});

export const layer = Layer.effect(BotService, make);

/**
 * After a `t3_thread_launch` or `t3_thread_send` answered in a linked environment: the calling
 * thread, when it is a Bot's, supervises the run it started there.
 */
export const superviseForwardedRun = Effect.fn("BotService.superviseForwardedRun")(function* (
  environmentId: EnvironmentId,
  result: { readonly threadId: ThreadId; readonly runId: RunId | null },
) {
  const caller = (yield* McpInvocationContext).thread;
  // Optional, as McpToolAccess reads them: a toolkit that never reaches a Bot builds without them.
  const bots = yield* Effect.serviceOption(BotService);
  const forwarding = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
  const environment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  if (
    caller === undefined ||
    result.runId === null ||
    Option.isNone(bots) ||
    Option.isNone(forwarding) ||
    Option.isNone(environment)
  )
    return;
  yield* bots.value
    .superviseLinkedRun({
      botThreadId: caller.threadId,
      environmentId,
      threadId: result.threadId,
      runId: result.runId,
    })
    .pipe(
      Effect.provideService(PeerForwarding.PeerForwarding, forwarding.value),
      Effect.provideService(ServerEnvironment.ServerEnvironment, environment.value),
    );
});
