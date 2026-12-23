import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";

import * as BotService from "../bots/BotService.ts";
import * as BotStore from "../bots/BotStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { MAX_WAIT_TIMEOUT_MS } from "../mcp/threadAccess.ts";
import { forkParked } from "../serverActivation.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as RemoteDelegation from "./RemoteDelegation.ts";

/**
 * Runs a Bot started in a linked environment, which no event here reports. Each is followed
 * through the link as RemoteDelegation follows a task there, and its Bot is woken as a run here
 * would wake it.
 */
export class LinkedRunFollower extends Context.Service<
  LinkedRunFollower,
  {
    /** After a `t3_thread_launch` or `t3_thread_send` the calling thread made there. */
    readonly forwarded: (
      environmentId: EnvironmentId,
      result: { readonly threadId: ThreadId; readonly runId: RunId | null },
    ) => Effect.Effect<void, never, McpInvocationContext.McpInvocationContext>;
    /** Follows every linked run a Bot still waits on, including after a restart. */
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/peer/LinkedRunFollower") {}

const make = Effect.gen(function* () {
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const bots = yield* BotService.BotService;
  const store = yield* BotStore.BotStore;
  const hereId = yield* ServerEnvironment.ServerEnvironment.pipe(
    Effect.flatMap((environment) => environment.getEnvironmentId),
  );
  const retry = yield* RemoteDelegation.FollowRetrySchedule;
  // Followers live as long as this service, so shutting down stops them.
  const followers = yield* Scope.Scope;
  const followOne = RemoteDelegation.makeFollowOne<BotStore.LinkedThreadTask["id"]>();

  const readRun = Effect.fn("LinkedRunFollower.readRun")(function* (
    scope: McpInvocationContext.McpInvocationScope,
    task: BotStore.LinkedThreadTask,
    runId: RunId,
    waiting: boolean,
  ) {
    const read = yield* forwarding.readThread(scope, task.watchedEnvironmentId, {
      threadId: task.targetThreadId,
      view: "activity",
      limit: 50,
      // One character over, so the wake marks a reply that was cut here.
      maxCharsPerItem: BotService.MAX_WAKE_TEXT_LENGTH + 1,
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
    const outcome: BotService.CodingThreadOutcome = {
      title: read.thread.title,
      finalMessage: reply?.text?.trim() ?? null,
      error: ofRun.findLast((item) => item.type === "error")?.text ?? null,
      waitingOn: waiting
        ? [
            `Waiting there. Only the user can approve a request; answer a question with t3_pending_request, environmentId ${task.watchedEnvironmentId}, threadId ${task.targetThreadId}.`,
            asked?.title,
            asked?.text,
          ]
            .filter((line) => line != null)
            .join("\n")
        : null,
      pullRequest:
        read.thread.linkedPullRequest?.url ?? read.thread.pullRequests?.at(-1)?.url ?? null,
    };
    // Older peers may show no card; their one wait still wakes the Bot once.
    return { outcome, requestKey: asked?.itemId ?? "waiting" };
  });

  // A send while a look waits moves the task to the run it started, so each look reads it again.
  const openTask = (taskId: BotStore.LinkedThreadTask["id"]) =>
    store
      .listOpenLinkedThreadTasks()
      .pipe(Effect.map((open) => open.find((task) => task.id === taskId)));

  /** One wait on the thread there; true once its rest woke the Bot. */
  const lookOnce = Effect.fn("LinkedRunFollower.lookOnce")(function* (
    taskId: BotStore.LinkedThreadTask["id"],
  ) {
    const task = yield* openTask(taskId);
    if (task === undefined) return true;
    // A Bot's deletion deletes the tasks it asked for, so nothing is left to wake.
    const bot = Option.getOrUndefined(yield* store.get(task.requesterBotId));
    if (bot === undefined) return true;
    const scope = RemoteDelegation.followScope(
      hereId,
      { threadId: bot.threadId, providerInstanceId: bot.modelSelection.instanceId },
      "bot-link",
      task.targetThreadId,
    );
    const waitThere = (runId: RunId | undefined) =>
      forwarding.waitForThread(scope, task.watchedEnvironmentId, {
        threadId: task.targetThreadId,
        ...(runId === undefined ? {} : { runId }),
        timeoutMs: MAX_WAIT_TIMEOUT_MS,
        // A run can end while subagents or awaited jobs still hold the thread, as
        // RemoteDelegation's tasks wait out. An older peer ignores this and reports the run alone.
        untilDelegatedWorkSettled: true,
      });
    // A wait on the sent run leaves out work an earlier run still runs, so once the sent run is
    // done the thread as a whole must rest too, as a coding thread here does.
    const sent = yield* waitThere(task.watchedRunId);
    const waited = sent.timedOut ? sent : yield* waitThere(undefined);
    if (waited.timedOut) {
      // A run waiting on a question never ends the wait; it shows once the wait runs out.
      if (waited.status !== "waiting" || waited.runId === null) return false;
      const { outcome, requestKey } = yield* readRun(scope, task, waited.runId, true);
      yield* bots.wakeForLinkedRun(task, { type: "waiting", requestKey, outcome });
      return false;
    }
    const resultRun = waited.resultRun ?? {
      runId: waited.runId ?? task.watchedRunId,
      status: waited.status,
    };
    const { outcome } = yield* readRun(scope, task, resultRun.runId, false);
    yield* bots.wakeForLinkedRun(task, { type: "ended", status: resultRun.status, outcome });
    return true;
  });

  const unavailable = Effect.fnUntraced(function* (
    taskId: BotStore.LinkedThreadTask["id"],
    reason: string,
  ) {
    const task = yield* openTask(taskId);
    if (task === undefined) return;
    yield* bots.wakeForLinkedRun(task, {
      type: "ended",
      status: "unavailable",
      outcome: {
        title: "Unreadable thread",
        finalMessage: null,
        error: reason,
        waitingOn: null,
        pullRequest: null,
      },
    });
  });

  const followTask = (task: BotStore.LinkedThreadTask) =>
    followOne(task.id, () =>
      RemoteDelegation.follow({
        retry,
        lookOnce: lookOnce(task.id),
        onRefused: (error) =>
          RemoteDelegation.isFinal(error)
            ? unavailable(task.id, error.message)
            : Effect.fail(error),
        onGaveUp: unavailable(
          task.id,
          `Following the thread ${task.targetThreadId} there failed repeatedly, so it may still run.`,
        ),
      }),
    ).pipe(Effect.forkIn(followers), Effect.asVoid);

  const forwarded: LinkedRunFollower["Service"]["forwarded"] = Effect.fn(
    "LinkedRunFollower.forwarded",
  )(
    function* (environmentId, result) {
      const caller = (yield* McpInvocationContext.McpInvocationContext).thread;
      if (caller === undefined || result.runId === null) return;
      const task = yield* bots.superviseLinkedRun({
        botThreadId: caller.threadId,
        environmentId,
        threadId: result.threadId,
        runId: result.runId,
      });
      if (Option.isSome(task)) yield* followTask(task.value);
    },
    Effect.catch((cause) => Effect.logWarning("Couldn't supervise a Bot's linked run.", { cause })),
  );

  const start: LinkedRunFollower["Service"]["start"] = () =>
    forkParked(
      store.listOpenLinkedThreadTasks().pipe(
        Effect.flatMap((open) => Effect.forEach(open, followTask, { discard: true })),
        Effect.catch((cause) => Effect.logWarning("Couldn't resume Bots' linked runs.", { cause })),
      ),
    );

  return LinkedRunFollower.of({ forwarded, start });
});

export const layer = Layer.effect(LinkedRunFollower, make);

/**
 * For the hooks after a forwarded `t3_thread_launch` or `t3_thread_send`. Optional, as
 * McpToolAccess reads BotService: a toolkit built without Bots builds without it.
 */
export const afterForwarded = (
  environmentId: EnvironmentId,
  result: { readonly threadId: ThreadId; readonly runId: RunId | null },
) =>
  Effect.serviceOption(LinkedRunFollower).pipe(
    Effect.flatMap((follower) =>
      Option.isSome(follower) ? follower.value.forwarded(environmentId, result) : Effect.void,
    ),
  );
