import type { ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import type {
  ScheduledTask,
  ScheduledTaskMcpEventSubscription,
} from "@t3tools/contracts/scheduledTask";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";

import type { McpEventPublisher, McpEventServer, McpEventTarget } from "./McpEventClient.ts";

const MIN_REFRESH_MS = 30_000;
// Publishers keep subscriptions in memory, so this also bounds what one restart of theirs loses.
const MAX_REFRESH_MS = 60 * 60_000;
const FIRST_RETRY_MS = 30_000;

export type McpEventSchedule = Extract<ScheduledTask["schedule"], { readonly type: "mcp_event" }>;

/** An enabled event task, where its deliveries go and the secret that signs them. */
export interface McpEventDesired {
  readonly task: Pick<ScheduledTask, "id" | "createdAt" | "projectId"> & {
    readonly schedule: McpEventSchedule;
  };
  /** Null while this server has no address to receive deliveries at. */
  readonly url: string | null;
  readonly secret: string;
}

interface Entry {
  readonly createdAt: string;
  readonly serverName: string;
  // Kept from the last resolve, so a subscription can still end after its Bot is gone.
  readonly server: McpEventServer | null;
  readonly target: McpEventTarget | null;
  /** Null until the server names it; any subscription id is accepted until then. */
  readonly subscriptionId: string | null;
  readonly state: ScheduledTaskMcpEventSubscription;
  readonly failures: number;
  readonly nextAttemptAt: number;
}

const PENDING: ScheduledTaskMcpEventSubscription = {
  status: "pending",
  refreshBefore: null,
  lastError: null,
};

const sameTarget = (a: McpEventTarget | null, b: McpEventTarget | null) =>
  a !== null &&
  b !== null &&
  a.event === b.event &&
  a.url === b.url &&
  JSON.stringify(Object.entries(a.arguments).toSorted()) ===
    JSON.stringify(Object.entries(b.arguments).toSorted());

const refreshAt = (now: number, refreshBefore: string | null) => {
  const deadline = Option.fromNullishOr(refreshBefore).pipe(
    Option.flatMap(DateTime.make),
    Option.map(DateTime.toEpochMillis),
  );
  const half = Option.isSome(deadline) ? (deadline.value - now) / 2 : MAX_REFRESH_MS;
  return now + Math.min(MAX_REFRESH_MS, Math.max(MIN_REFRESH_MS, half));
};

const retryAt = (now: number, failures: number) =>
  now + Math.min(MAX_REFRESH_MS, FIRST_RETRY_MS * 2 ** (failures - 1));

/**
 * Keeps event tasks subscribed at their MCP servers. State lives in memory: the server's own
 * subscriptions are finite and in memory too, so after a restart every enabled task subscribes
 * again, which the server treats as a refresh.
 */
export const make = Effect.fnUntraced(function* (input: {
  readonly publisher: McpEventPublisher;
  readonly notifyChanged: Effect.Effect<void>;
}) {
  const { publisher, notifyChanged } = input;
  const scope = yield* Effect.scope;
  const entries = yield* Ref.make<ReadonlyMap<ScheduledTaskId, Entry>>(new Map());
  const locks = yield* Ref.make<ReadonlyMap<ScheduledTaskId, Semaphore.Semaphore>>(new Map());

  // Clients see only `state`, so a retry that changes nothing else stays off the wire.
  const setEntry = (id: ScheduledTaskId, entry: Entry | undefined) =>
    Ref.modify(entries, (current) => {
      const previous = current.get(id);
      const next = new Map(current);
      if (entry === undefined) next.delete(id);
      else next.set(id, entry);
      const unchanged =
        previous !== undefined &&
        entry !== undefined &&
        previous.createdAt === entry.createdAt &&
        previous.state.status === entry.state.status &&
        previous.state.refreshBefore === entry.state.refreshBefore &&
        previous.state.lastError === entry.state.lastError &&
        previous.state.needsSignIn === entry.state.needsSignIn &&
        previous.state.signedIn === entry.state.signedIn;
      return [unchanged, next] as const;
    }).pipe(Effect.flatMap((unchanged) => (unchanged ? Effect.void : notifyChanged)));

  // One operation per task at a time. Forked into the service scope, so a caller that goes away
  // cannot stop a subscribe between the server's answer and the record of it.
  const exclusive = <A, E>(id: ScheduledTaskId, effect: Effect.Effect<A, E>) =>
    Ref.modify(locks, (current) => {
      const existing = current.get(id);
      if (existing !== undefined) return [existing, current] as const;
      const created = Semaphore.makeUnsafe(1);
      return [created, new Map(current).set(id, created)] as const;
    }).pipe(
      Effect.flatMap((lock) => lock.withPermits(1)(effect)),
      Effect.forkIn(scope),
      Effect.flatMap(Fiber.join),
    );

  // A subscription may exist only while this succeeds: the project still has the server in
  // Settings → Tools, switched on, and the server is HTTP.
  const resolve = (task: Pick<McpEventDesired["task"], "projectId" | "schedule">) =>
    publisher
      .resolve({ projectId: task.projectId, server: task.schedule.server })
      .pipe(Effect.mapError((error) => error.message));

  const end = (entry: Entry) =>
    entry.server === null || entry.target === null
      ? Effect.void
      : publisher.unsubscribe({ server: entry.server, target: entry.target }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not end an MCP event subscription.", {
              event: entry.target?.event,
              error: error.message,
            }),
          ),
        );

  // `ensure` and `drop` run only inside `sync`, which owns the span.
  const ensure = Effect.fnUntraced(function* (desired: McpEventDesired) {
    const { task } = desired;
    const target: McpEventTarget | null =
      desired.url === null
        ? null
        : { event: task.schedule.event, arguments: task.schedule.arguments, url: desired.url };
    const previous = (yield* Ref.get(entries)).get(task.id);
    const same =
      previous !== undefined &&
      previous.createdAt === task.createdAt &&
      previous.serverName === task.schedule.server &&
      sameTarget(previous.target, target);
    if (previous !== undefined && !same) {
      yield* end(previous);
      yield* setEntry(task.id, undefined);
    }
    const resolved = yield* Effect.result(resolve(task));
    if (Result.isFailure(resolved) && same) yield* end(previous);
    // The sign-in is the server's, shared with the gateway and every task on it: any of them,
    // or Settings → Tools, can complete it. Until one does, the check reads only the store.
    if (
      same &&
      previous.state.needsSignIn === true &&
      Result.isSuccess(resolved) &&
      !(yield* publisher.signedIn(resolved.success))
    ) {
      const now = yield* Clock.currentTimeMillis;
      return yield* setEntry(task.id, { ...previous, nextAttemptAt: now + MIN_REFRESH_MS });
    }
    const failed = (message: string) => Result.fail({ message, needsSignIn: false });
    const subscribed: Result.Result<
      { readonly id: string; readonly refreshBefore: string | null },
      { readonly message: string; readonly needsSignIn: boolean }
    > =
      target === null
        ? failed("This server has no address for event deliveries yet.")
        : Result.isFailure(resolved)
          ? failed(resolved.failure)
          : yield* publisher
              .subscribe({
                server: resolved.success,
                target,
                secret: desired.secret,
              })
              .pipe(
                Effect.mapError((error) =>
                  error._tag === "McpEventSignInRequiredError"
                    ? {
                        message: `Sign in to ${task.schedule.server} so this task can receive its events (Settings → Scheduled tasks).`,
                        needsSignIn: true,
                      }
                    : { message: error.message, needsSignIn: false },
                ),
                Effect.result,
              );
    // Read after the subscribe, which drops a sign-in the server no longer honors.
    const signedIn = Result.isSuccess(resolved) && (yield* publisher.signedIn(resolved.success));
    const now = yield* Clock.currentTimeMillis;
    const base = {
      createdAt: task.createdAt,
      serverName: task.schedule.server,
      server: Result.isSuccess(resolved) ? resolved.success : null,
      target,
    };
    if (Result.isSuccess(subscribed)) {
      return yield* setEntry(task.id, {
        ...base,
        subscriptionId: subscribed.success.id,
        state: {
          status: "active",
          refreshBefore: subscribed.success.refreshBefore,
          lastError: null,
          ...(signedIn ? { signedIn } : {}),
        },
        failures: 0,
        nextAttemptAt: refreshAt(now, subscribed.success.refreshBefore),
      });
    }
    const failures = (same ? previous.failures : 0) + 1;
    const { message, needsSignIn } = subscribed.failure;
    yield* setEntry(task.id, {
      ...base,
      subscriptionId: same && Result.isSuccess(resolved) ? previous.subscriptionId : null,
      state: {
        status: "failed",
        refreshBefore: same ? previous.state.refreshBefore : null,
        lastError: message,
        ...(needsSignIn ? { needsSignIn } : {}),
        ...(signedIn ? { signedIn } : {}),
      },
      failures,
      // Neither a needed sign-in's recheck nor resolve reaches the MCP server, so neither backs off.
      nextAttemptAt:
        needsSignIn || Result.isFailure(resolved) ? now + MIN_REFRESH_MS : retryAt(now, failures),
    });
  });

  const drop = Effect.fnUntraced(function* (id: ScheduledTaskId) {
    const entry = (yield* Ref.get(entries)).get(id);
    if (entry === undefined) return;
    yield* setEntry(id, undefined);
    // Outside the task's lock, so a slow or unreachable server cannot hold up a delete.
    yield* end(entry).pipe(Effect.forkIn(scope));
  });

  /**
   * Subscribes, refreshes or unsubscribes to match the task as `load` reads it under the task's
   * lock, so a refresh that read the task before a pause cannot subscribe it again.
   */
  const sync = Effect.fn("McpEventSubscriptions.sync")(function* <E>(
    id: ScheduledTaskId,
    /** Null when the task should hold no subscription: it is off, or gone. */
    load: Effect.Effect<McpEventDesired | null, E>,
  ) {
    yield* exclusive(
      id,
      Effect.flatMap(load, (desired) => (desired === null ? drop(id) : ensure(desired))),
    );
  });

  /** The server ended the subscription itself; subscribe again with backoff. */
  const terminated = Effect.fn("McpEventSubscriptions.terminated")(function* (
    id: ScheduledTaskId,
    message: string,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const entry = (yield* Ref.get(entries)).get(id);
    if (entry === undefined) return;
    const failures = entry.failures + 1;
    yield* setEntry(id, {
      ...entry,
      state: { ...entry.state, status: "failed", lastError: message },
      failures,
      nextAttemptAt: retryAt(now, failures),
    });
  });

  return {
    sync,
    terminated,
    /** Why the task can no longer hold its subscription, or null while it can. */
    unavailable: (task: Pick<McpEventDesired["task"], "projectId" | "schedule">) =>
      resolve(task).pipe(Effect.match({ onFailure: (reason) => reason, onSuccess: () => null })),
    /** Tasks whose refresh or retry is due. */
    due: (now: number) =>
      Ref.get(entries).pipe(
        Effect.map((current) =>
          [...current].flatMap(([id, entry]) => (entry.nextAttemptAt <= now ? [id] : [])),
        ),
      ),
    /** The subscription state of an enabled event task, pending until it first answers. */
    state: (task: Pick<ScheduledTask, "id" | "createdAt">) =>
      Ref.get(entries).pipe(
        Effect.map((current) => {
          const entry = current.get(task.id);
          return entry?.createdAt === task.createdAt ? entry.state : PENDING;
        }),
      ),
    /**
     * Whether a delivery comes from the task's current subscription. One replaced by an edit,
     * or left at a URL this server no longer uses, can live on at the server until it expires.
     */
    isCurrent: (id: ScheduledTaskId, subscriptionId: string | undefined) =>
      Ref.get(entries).pipe(
        Effect.map((current) => {
          const known = current.get(id)?.subscriptionId ?? null;
          return known === null || subscriptionId === undefined || subscriptionId === known;
        }),
      ),
  };
});
