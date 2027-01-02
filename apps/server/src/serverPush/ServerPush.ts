/**
 * D3 Code fork: pushes agent activity to registered Android phones through
 * Expo's push service, in place of the T3 Connect relay the fork cannot use.
 * It follows the relay publisher's thread-state rules (AgentAwarenessRelay)
 * and the relay's Android delivery rules (serverPushPayloads).
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { type BotRecord, isBotAvatarReference } from "@t3tools/contracts/bot";
import {
  headlinePendingRequest,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { Project } from "@t3tools/contracts/project";
import type {
  RelayAgentActivityAggregateState,
  RelayAgentActivityState,
} from "@t3tools/contracts/relay";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import {
  type ServerPushDeviceRegistration,
  ServerPushDeviceRegistration as ServerPushDeviceRegistrationSchema,
} from "@t3tools/contracts/serverPush";
import {
  captainMayAnswer,
  subagentQuestion,
  subagentUserWait,
} from "@t3tools/shared/agentAwareness";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import { awaitedBotTaskId } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as BotService from "../bots/BotService.ts";
import * as BotStore from "../bots/BotStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import {
  agentAwarenessPublishIdentity,
  resolveAgentAwarenessRelayActiveThreadIds,
  resolveAgentAwarenessRelayPublishSnapshot,
  shouldPublishAgentAwarenessEvent,
} from "../relay/AgentAwarenessRelay.ts";
import { forkParked } from "../serverActivation.ts";
import {
  backgroundTaskDetail,
  type BotAlert,
  deliveryForDevice,
  failureDetail,
  fitPushData,
  isAttentionPhase,
  makeAggregateState,
  replySummary,
  requestDetail,
  requestItemType,
  type ThreadAlert,
} from "./serverPushPayloads.ts";

export const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";
// Expo accepts at most 100 messages per request.
const EXPO_BATCH_SIZE = 100;
const CONFIRMATION_DELAY_MS = 5_000;

const ExpoPushTicket = Schema.Union([
  Schema.Struct({ status: Schema.Literal("ok") }),
  Schema.Struct({
    status: Schema.Literal("error"),
    message: Schema.String,
    details: Schema.optional(Schema.Struct({ error: Schema.optional(Schema.String) })),
  }),
]);
const ExpoPushResponse = Schema.Struct({ data: Schema.Array(ExpoPushTicket) });
const DevicesJson = Schema.fromJsonString(Schema.Array(ServerPushDeviceRegistrationSchema));
const decodeDevicesJson = Schema.decodeUnknownEffect(DevicesJson);
const encodeDevicesJson = Schema.encodeEffect(DevicesJson);

export class ServerPush extends Context.Service<
  ServerPush,
  {
    /** Adds or replaces a phone, then replays the current card to it. */
    readonly registerDevice: (registration: ServerPushDeviceRegistration) => Effect.Effect<void>;
    readonly unregisterDevice: (deviceId: string) => Effect.Effect<void>;
    /** Resolves once queued thread updates, registrations and their pushes finish. */
    readonly drain: Effect.Effect<void>;
  }
>()("t3/serverPush/ServerPush") {}

type ServerPushJob =
  | { readonly _tag: "thread"; readonly threadId: ThreadId }
  | { readonly _tag: "register"; readonly registration: ServerPushDeviceRegistration }
  | { readonly _tag: "unregister"; readonly deviceId: string };

interface RegisteredDevice {
  readonly registration: ServerPushDeviceRegistration;
  /** The card last delivered to this phone, which the next update is compared with. */
  readonly baseline: RelayAgentActivityAggregateState | null;
}

function isTerminalState(state: RelayAgentActivityState | null): boolean {
  return state?.phase === "completed" || state?.phase === "failed";
}

// Mirrors AgentAwarenessRelay: only work from this process may produce an
// initial terminal alert.
function terminalWorkSinceStart(
  thread: Option.Option<OrchestrationV2ThreadShell>,
  startedAt: number,
): boolean {
  return (
    Option.isSome(thread) &&
    thread.value.latestRunCompletedAt != null &&
    DateTime.toEpochMillis(thread.value.latestRunCompletedAt) > startedAt
  );
}

function isSilentBot(bot: BotRecord): boolean {
  return bot.muted || bot.archivedAt !== null;
}

/** What a change to a Bot can change on its card. */
const botCardKey = (bot: BotRecord) =>
  JSON.stringify([bot.muted, bot.archivedAt, bot.name, bot.role]);

/** @public */
export const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const httpClient = yield* HttpClient.HttpClient;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const botStore = yield* Effect.serviceOption(BotStore.BotStore);
  const botService = yield* Effect.serviceOption(BotService.BotService);
  const scope = yield* Effect.scope;
  const startedAt = yield* Clock.currentTimeMillis;
  const devicesPath = path.join(config.stateDir, "server-push-devices.json");

  const loadDevices = Effect.gen(function* () {
    if (!(yield* fs.exists(devicesPath))) return [];
    return yield* fs.readFileString(devicesPath).pipe(Effect.flatMap(decodeDevicesJson));
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("server push device registrations could not be read", {
        path: devicesPath,
        cause: Cause.pretty(cause),
      }).pipe(Effect.as([])),
    ),
  );

  // Only the worker fiber reads or writes these, so jobs never interleave.
  const devices = new Map<string, RegisteredDevice>(
    (yield* loadDevices).map((registration) => [
      registration.deviceId,
      { registration, baseline: null },
    ]),
  );
  const states = new Map<ThreadId, RelayAgentActivityState>();
  const publishedIdentities = new Map<ThreadId, string>();
  const threadAlerts = new Map<ThreadId, ThreadAlert>();
  const confirmDeadlines = new Map<ThreadId, number>();
  /** The last run each Bot's thread alerted as finished, so work that ends later can't repeat it. */
  const alertedRuns = new Map<ThreadId, OrchestrationV2ThreadShell["latestRunId"]>();

  const persistDevices = Effect.suspend(() =>
    encodeDevicesJson([...devices.values()].map((device) => device.registration)),
  ).pipe(
    Effect.flatMap((contents) => writeFileStringAtomically({ filePath: devicesPath, contents })),
    Effect.catchCause((cause) =>
      Effect.logWarning("server push device registrations could not be saved", {
        path: devicesPath,
        cause: Cause.pretty(cause),
      }),
    ),
  );

  const hashAlertId = (alertId: string) =>
    digest
      .digest(Digest.sha256, new TextEncoder().encode(alertId))
      .pipe(
        Effect.map((hash) =>
          Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join(""),
        ),
      );

  const sendToExpo = (
    messages: ReadonlyArray<{ readonly to: string; readonly data: Record<string, string> }>,
  ) =>
    httpClient
      .execute(
        HttpClientRequest.post(EXPO_PUSH_URL).pipe(
          HttpClientRequest.acceptJson,
          // Data-only, so the app's own messaging service renders it.
          HttpClientRequest.bodyJsonUnsafe(
            messages.map((message) => ({ ...message, priority: "high" })),
          ),
        ),
      )
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(ExpoPushResponse)),
        Effect.map((response) => response.data),
        Effect.timeout("15 seconds"),
      );

  const deliver = Effect.fn("ServerPush.deliver")(function* (input: {
    readonly changedState: RelayAgentActivityState | null;
    readonly endedWait: RelayAgentActivityState | null;
    readonly deviceIds: ReadonlyArray<string>;
  }) {
    const nowMs = yield* Clock.currentTimeMillis;
    const aggregate = makeAggregateState({ states: [...states.values()], nowMs });
    const deliveries: Array<{
      readonly device: RegisteredDevice;
      readonly data: Record<string, string>;
      readonly baseline: RelayAgentActivityAggregateState | null;
    }> = [];
    for (const deviceId of input.deviceIds) {
      const device = devices.get(deviceId);
      if (device === undefined) continue;
      const delivery = deliveryForDevice({
        deviceId,
        userId: device.registration.userId,
        preferences: device.registration.preferences,
        previousAggregate: device.baseline,
        aggregate,
        changedState: input.changedState,
        endedWait: input.endedWait,
        nowMs,
        threadAlerts,
      });
      if (delivery === null) continue;
      const alertId = delivery.data.alert_id;
      // Grouped alert identities list every thread; the phone only compares them.
      const data =
        alertId === undefined
          ? delivery.data
          : { ...delivery.data, alert_id: yield* hashAlertId(alertId) };
      deliveries.push({ device, data: fitPushData(data), baseline: delivery.baseline });
    }

    let removedDevices = false;
    for (let start = 0; start < deliveries.length; start += EXPO_BATCH_SIZE) {
      const batch = deliveries.slice(start, start + EXPO_BATCH_SIZE);
      const tickets = yield* sendToExpo(
        batch.map(({ device, data }) => ({ to: device.registration.expoPushToken, data })),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("server push request to Expo failed", {
            devices: batch.length,
            cause: Cause.pretty(cause),
          }).pipe(Effect.as(null)),
        ),
      );
      if (tickets === null) continue;
      for (const [index, { device, baseline }] of batch.entries()) {
        const ticket = tickets[index];
        const deviceId = device.registration.deviceId;
        if (ticket?.status === "ok") {
          devices.set(deviceId, { ...device, baseline });
        } else if (ticket?.details?.error === "DeviceNotRegistered") {
          devices.delete(deviceId);
          removedDevices = true;
          yield* Effect.logInfo("server push device removed; Expo reports it unregistered", {
            deviceId,
          });
        } else {
          yield* Effect.logWarning("server push delivery rejected by Expo", {
            deviceId,
            error: ticket?.details?.error ?? null,
            message: ticket?.status === "error" ? ticket.message : "missing ticket",
          });
        }
      }
    }
    if (removedDevices) yield* persistDevices;
  });

  const enqueue = (job: ServerPushJob): Effect.Effect<void> => worker.enqueue(job);
  // One queued update per thread covers every event that arrives before it runs.
  const queuedThreads = new Set<ThreadId>();
  const enqueueThread = (threadId: ThreadId) =>
    Effect.suspend(() => {
      if (queuedThreads.has(threadId)) return Effect.void;
      queuedThreads.add(threadId);
      return enqueue({ _tag: "thread", threadId });
    });

  const catchUp = Effect.gen(function* () {
    const environmentId = yield* serverEnvironment.getEnvironmentId;
    const [projectSnapshot, shellSnapshot] = yield* Effect.all([
      projects.snapshot,
      threads.getShellSnapshot(),
    ]);
    const threadIds = resolveAgentAwarenessRelayActiveThreadIds({
      environmentId,
      startedAt,
      projects: projectSnapshot.projects,
      threads: shellSnapshot.threads,
    });
    yield* Effect.forEach(threadIds, enqueueThread, { discard: true });
  });

  // A failed lookup fails the job, so a muted Bot never falls back to an ordinary thread's alert.
  const findBot = (threadId: ThreadId) =>
    Option.isNone(botStore) ? Effect.succeedNone : botStore.value.findByThreadId(threadId);

  // A captain's threads alert as the captain, whose chat shows what they ask.
  const captainByWaitingThread = new Map<ThreadId, ThreadId>();
  const trackCaptainThread = Effect.fnUntraced(function* (thread: OrchestrationV2ThreadShell) {
    const captainId = thread.lineage.parentThreadId;
    const waits = subagentUserWait(thread) !== null || subagentQuestion(thread) !== null;
    if (captainId === null || (!waits && !captainByWaitingThread.delete(thread.id))) return;
    if (waits) captainByWaitingThread.set(thread.id, captainId);
    yield* enqueueThread(captainId);
  });

  /** The newest thing a captain's thread waits on the user for, by the relay's rules. */
  const readCaptainThreadWait = Effect.fnUntraced(function* (captain: OrchestrationV2ThreadShell) {
    if (captain.captain == null) return null;
    const waits = yield* Effect.forEach(
      [...captainByWaitingThread].filter(([, captainId]) => captainId === captain.id),
      ([threadId]) => threads.getThreadShell(threadId),
    );
    return (
      waits
        .flatMap((thread) => {
          if (thread === null || thread.archivedAt !== null) return [];
          const question = subagentQuestion(thread);
          const wait =
            subagentUserWait(thread) ??
            (question === null || captainMayAnswer(captain, question.createdAt)
              ? null
              : { id: question.id, waitsForInput: true });
          return wait === null ? [] : [{ thread, wait }];
        })
        .toSorted((left, right) =>
          DateTime.Order(right.thread.updatedAt, left.thread.updatedAt),
        )[0] ?? null
    );
  });

  // The reply is null when the run ended without one, undefined when it could not be read, so the
  // alert falls back to the status line. A captain replies only with what it sends.
  const readLastTurn = (shell: OrchestrationV2ThreadShell) =>
    shell.latestRunId === null
      ? Effect.succeed({ reply: undefined, reports: false })
      : threads
          .getThreadRecords(shell.id, ["messages", "turnItems"], {
            messageRunIds: [shell.latestRunId],
            messageRoles: ["user", "assistant"],
            turnItemRunIds: [shell.latestRunId],
            turnItemTypes: ["dynamic_tool"],
          })
          .pipe(
            Effect.map(({ messages, turnItems }) => ({
              reply:
                (shell.captain == null
                  ? messages.findLast(
                      (message) => message.role === "assistant" && !message.streaming,
                    )?.text
                  : turnItems
                      .flatMap((item) =>
                        item.type === "dynamic_tool" && item.status === "completed"
                          ? (sentMessageFromToolItem(item) ?? [])
                          : [],
                      )
                      .at(-1)) ?? null,
              reports: messages.some(
                (message) => message.role === "user" && message.createdBy === "agent",
              ),
            })),
            Effect.catchCause((cause) =>
              Effect.logWarning("server push could not read the thread's reply", {
                threadId: shell.id,
                cause: Cause.pretty(cause),
              }).pipe(Effect.as({ reply: undefined, reports: false })),
            ),
          );

  // Reads through the (thread, type) index, so it touches only this thread's requests of one type.
  const readWaitDetail = (shell: OrchestrationV2ThreadShell) => {
    const request = headlinePendingRequest(shell.pendingRequests);
    if (request === undefined)
      return Effect.succeed(backgroundTaskDetail(shell.pendingBackgroundTasks ?? []));
    const itemType = requestItemType(request.kind);
    if (itemType === null) return Effect.succeed(null);
    return threads
      .getThreadRecords(shell.id, ["turnItems"], {
        turnItemTypes: [itemType],
        turnItemRequestIds: [request.id],
      })
      .pipe(
        Effect.map((records) => {
          const item = records.turnItems.findLast(
            (candidate) => candidate.type === itemType && candidate.requestId === request.id,
          );
          return item?.type === itemType ? requestDetail(item) : null;
        }),
        Effect.catchCause((cause) =>
          Effect.logWarning("server push could not read the pending request", {
            threadId: shell.id,
            cause: Cause.pretty(cause),
          }).pipe(Effect.as(null)),
        ),
      );
  };

  /**
   * The open work that makes a Bot's finished turn an "I started it" reply, which stays silent:
   * what the turn itself started, unless it reports other work.
   */
  const workTurnStarted = (shell: OrchestrationV2ThreadShell, reports: boolean) => {
    const turnStartedAt = shell.latestRunStartedAt?.epochMilliseconds ?? 0;
    return Effect.filter(shell.pendingBackgroundTasks ?? [], (task) => {
      if (reports) return Effect.succeed(false);
      const botTaskId = awaitedBotTaskId(task);
      if (botTaskId === null || Option.isNone(botStore)) {
        return Effect.succeed(
          task.runId === undefined ||
            task.runId === shell.latestRunId ||
            // A monitor's progress line is not a reply.
            (task.kind === "monitor" && shell.latestRunBackgroundWake === true),
        );
      }
      return Effect.map(
        botStore.value.getTask(botTaskId),
        (stored) => !Option.exists(stored, (row) => Date.parse(row.createdAt) < turnStartedAt),
      );
    });
  };

  const resolveThreadState = Effect.fn("ServerPush.resolveThreadState")(function* (
    threadId: ThreadId,
  ) {
    const environmentId = yield* serverEnvironment.getEnvironmentId;
    const bot = yield* findBot(threadId);
    // Archived threads leave the card, as they do for the relay; muted and archived Bots never
    // reach it.
    const shell = yield* threads.getThreadShell(threadId);
    const thread =
      shell === null || shell.archivedAt !== null || (Option.isSome(bot) && isSilentBot(bot.value))
        ? Option.none<OrchestrationV2ThreadShell>()
        : Option.some(shell);
    const project = Option.isSome(thread)
      ? yield* projects.getById(thread.value.projectId)
      : Option.none<Project>();
    const childWait = Option.isSome(thread) ? yield* readCaptainThreadWait(thread.value) : null;
    const snapshot = (shown: typeof thread) =>
      resolveAgentAwarenessRelayPublishSnapshot({
        environmentId,
        thread: shown,
        project,
        pendingSubagentRequest:
          childWait === null
            ? null
            : {
                child: { topLevelThreadId: threadId },
                requestId: childWait.wait.id,
                updatedAt: childWait.thread.updatedAt,
                waitsForInput: childWait.wait.waitsForInput,
              },
      });
    const { state, waitRequestId, subagentWait } = snapshot(thread);
    const waiting = subagentWait === null ? thread : Option.fromNullOr(childWait?.thread ?? null);
    if (state === null || Option.isNone(thread) || Option.isNone(bot)) {
      return {
        thread,
        waiting,
        state,
        announced: state,
        waitRequestId,
        bot: null,
        botReply: undefined,
      };
    }
    const icon = bot.value.icon.trim();
    const botAlert: BotAlert = {
      id: bot.value.id,
      // The phone draws a shape Bot's face itself; emoji Bots keep the app icon.
      avatar: isBotAvatarReference(icon) ? icon : null,
    };
    const botState: RelayAgentActivityState = {
      ...state,
      projectTitle: bot.value.role.trim() || "Bot",
      threadTitle: bot.value.name,
    };
    const working = {
      thread,
      waiting,
      state: botState,
      announced: botState,
      waitRequestId,
      bot: botAlert,
      botReply: undefined,
    };
    const heldByWork =
      botState.phase === "running" &&
      (thread.value.pendingBackgroundTasks ?? []).length > 0 &&
      terminalWorkSinceStart(thread, startedAt);
    if (botState.phase !== "completed" && !heldByWork) return working;
    const { reply: botReply, reports } = yield* readLastTurn(thread.value);
    // A Bot that ended its turn without a reply stays silent.
    if (botReply === null) {
      return heldByWork ? working : { ...working, state: null, announced: null, bot: null };
    }
    if (!heldByWork) return { ...working, botReply };
    const pendingBackgroundTasks = yield* workTurnStarted(thread.value, reports);
    const { state: unheld } = snapshot(Option.some({ ...thread.value, pendingBackgroundTasks }));
    return unheld?.phase === "completed"
      ? { ...working, announced: { ...botState, phase: unheld.phase }, botReply }
      : working;
  });

  /** What the thread's alert says beyond its status; read only once its state changed. */
  const readAlertDetail = Effect.fn("ServerPush.readAlertDetail")(function* (
    shell: OrchestrationV2ThreadShell,
    phase: RelayAgentActivityState["phase"],
    bot: BotAlert | null,
    botReply: string | undefined,
  ) {
    switch (phase) {
      case "waiting_for_input":
      case "waiting_for_approval":
        return yield* readWaitDetail(shell);
      case "failed":
        return failureDetail(shell, yield* Clock.currentTimeMillis);
      case "completed": {
        if (bot !== null) return botReply === undefined ? null : replySummary(botReply);
        if (shell.hasActionableProposedPlan) return "Plan ready";
        const { reply } = yield* readLastTurn(shell);
        return reply == null ? null : replySummary(reply);
      }
      default:
        return null;
    }
  });

  // The relay publisher's guards against startup and transient noise.
  const updateThread = Effect.fn("ServerPush.updateThread")(function* (threadId: ThreadId) {
    if (devices.size === 0) return;
    // `announced` differs from the card's `state` when a Bot answers while older work is open.
    const { thread, waiting, state, announced, waitRequestId, bot, botReply } =
      yield* resolveThreadState(threadId);
    if (Option.isSome(thread)) yield* trackCaptainThread(thread.value);
    const latestRunId = Option.isSome(thread) ? thread.value.latestRunId : null;
    const previous = states.get(threadId);
    if (isTerminalState(state) && previous === undefined) {
      if (!terminalWorkSinceStart(thread, startedAt)) return;
    }
    // A turn that ended before this process started has already alerted, or chose not to.
    if (
      previous === undefined &&
      Option.isSome(thread) &&
      thread.value.latestRunCompletedAt != null &&
      !terminalWorkSinceStart(thread, startedAt)
    ) {
      alertedRuns.set(threadId, latestRunId);
    }
    // The request and run ids make a next question or a next turn's result a new state.
    const identity = agentAwarenessPublishIdentity(
      state,
      announced === state ? waitRequestId : latestRunId,
      latestRunId,
    );
    if (identity === (publishedIdentities.get(threadId) ?? agentAwarenessPublishIdentity(null))) {
      confirmDeadlines.delete(threadId);
      return;
    }
    // A removed thread and a first-state completion both appear transiently
    // while the projector is mid-write; hold them until they persist.
    // A side chat has no state while it runs, so its old result clears at once: a quick next
    // answer would otherwise look like the same result and stay silent.
    const sideChatResumed =
      Option.isSome(thread) &&
      thread.value.lineage.sideChat === true &&
      thread.value.activeRunId !== null;
    const requiresConfirmation =
      announced === null
        ? !sideChatResumed
        : announced.phase === "completed" && previous === undefined;
    if (requiresConfirmation) {
      const nowMs = yield* Clock.currentTimeMillis;
      const deadline = confirmDeadlines.get(threadId);
      if (deadline === undefined) {
        confirmDeadlines.set(threadId, nowMs + CONFIRMATION_DELAY_MS);
        yield* Effect.sleep(CONFIRMATION_DELAY_MS).pipe(
          Effect.andThen(enqueueThread(threadId)),
          Effect.forkIn(scope),
        );
        return;
      }
      if (nowMs < deadline) return;
    }
    confirmDeadlines.delete(threadId);

    if (state === null || announced === null || Option.isNone(thread)) {
      states.delete(threadId);
      publishedIdentities.delete(threadId);
      threadAlerts.delete(threadId);
    } else {
      states.set(threadId, state);
      publishedIdentities.set(threadId, identity);
      threadAlerts.set(threadId, {
        detail: yield* readAlertDetail(
          isAttentionPhase(announced.phase)
            ? Option.getOrElse(waiting, () => thread.value)
            : thread.value,
          announced.phase,
          bot,
          botReply,
        ),
        bot,
      });
    }
    const botFinished = bot !== null && announced?.phase === "completed";
    const repeated = botFinished && alertedRuns.get(threadId) === latestRunId;
    if (botFinished) alertedRuns.set(threadId, latestRunId);
    const waited = previous !== undefined && isAttentionPhase(previous.phase);
    const waits = state !== null && isAttentionPhase(state.phase);
    yield* deliver({
      changedState: repeated ? null : announced,
      endedWait: waited && !waits ? previous : null,
      deviceIds: [...devices.keys()],
    });
  });

  const runJob = Effect.fn("ServerPush.runJob")(function* (job: ServerPushJob) {
    switch (job._tag) {
      case "thread":
        queuedThreads.delete(job.threadId);
        return yield* updateThread(job.threadId);
      case "register": {
        const deviceId = job.registration.deviceId;
        const firstDevice = devices.size === 0;
        devices.set(deviceId, {
          registration: job.registration,
          baseline: devices.get(deviceId)?.baseline ?? null,
        });
        yield* persistDevices;
        if (firstDevice) {
          // Thread states are not tracked while no phone listens.
          states.clear();
          publishedIdentities.clear();
          threadAlerts.clear();
          confirmDeadlines.clear();
          yield* catchUp;
        }
        return yield* deliver({ changedState: null, endedWait: null, deviceIds: [deviceId] });
      }
      case "unregister":
        if (devices.delete(job.deviceId)) yield* persistDevices;
        return;
    }
  });

  const worker = yield* makeDrainableWorker((job: ServerPushJob) =>
    runJob(job).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("server push job failed", { job: job._tag, cause: Cause.pretty(cause) }),
      ),
    ),
  );

  if (devices.size > 0) {
    yield* forkParked(catchUp.pipe(Effect.ignoreCause({ log: true })));
  }
  yield* forkParked(
    Stream.runForEach(threads.streamDomainEvents, (event) =>
      devices.size > 0 && shouldPublishAgentAwarenessEvent(event, false)
        ? enqueueThread(event.threadId)
        : Effect.void,
    ),
  );

  if (Option.isSome(botService)) {
    const cardKeys = new Map<ThreadId, string>();
    yield* forkParked(
      Stream.runForEach(
        botService.value.subscribeList({ includeArchived: true }).pipe(
          Stream.tapCause((cause) =>
            Effect.logWarning("server push Bot list failed", { cause: Cause.pretty(cause) }),
          ),
          Stream.retry(Schedule.spaced(Duration.seconds(5))),
        ),
        (list) =>
          Effect.forEach(
            list.bots,
            ({ bot }) => {
              const previous = cardKeys.get(bot.threadId);
              const next = botCardKey(bot);
              cardKeys.set(bot.threadId, next);
              const changed =
                previous === undefined
                  ? isSilentBot(bot) && states.has(bot.threadId)
                  : previous !== next;
              return devices.size > 0 && changed ? enqueueThread(bot.threadId) : Effect.void;
            },
            { discard: true },
          ),
      ),
    );
  }

  return ServerPush.of({
    registerDevice: Effect.fn("ServerPush.registerDevice")((registration) =>
      enqueue({ _tag: "register", registration }),
    ),
    unregisterDevice: Effect.fn("ServerPush.unregisterDevice")((deviceId) =>
      enqueue({ _tag: "unregister", deviceId }),
    ),
    drain: worker.drain,
  });
});

export const layer = Layer.effect(ServerPush, make);

/** The WebSocket handlers for this module's RPCs, spread into ws.ts's handler map. */
export const makeRpcHandlers = ServerPush.pipe(
  Effect.map((serverPush) => ({
    [WS_METHODS.serverPushRegisterDevice]: (registration: ServerPushDeviceRegistration) =>
      serverPush.registerDevice(registration),
    [WS_METHODS.serverPushUnregisterDevice]: (input: { readonly deviceId: string }) =>
      serverPush.unregisterDevice(input.deviceId),
  })),
);
