import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { threadKey } from "./entities.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { isThreadRunWorking } from "./threadInbox.ts";
import { effectiveSnoozed } from "./threadSettled.ts";

// A reconnect after a long absence can report many finished threads at once.
const MAX_IDLE_PAGES_PER_UPDATE = 8;

type ListedThread = Pick<EnvironmentThreadShell, "environmentId" | "id" | "settledOverride"> &
  Parameters<typeof isThreadRunWorking>[0] &
  Parameters<typeof effectiveSnoozed>[0] & {
    readonly source: Pick<EnvironmentThreadShell["source"], "pendingRequests">;
  };

interface IdleThread extends ScopedThreadRef {
  /** It stopped to ask the user something, rather than finished. */
  readonly waiting: boolean;
}

interface SeenThread {
  readonly environmentId: EnvironmentId;
  readonly working: boolean;
  readonly runId: string | null;
  readonly finished: boolean;
  readonly requestId: string | null;
}

const newestRequestId = (thread: ListedThread) => thread.source.pendingRequests.at(-1)?.id ?? null;

/**
 * The listed threads that stopped working or asked something new since `seen`, and the next
 * `seen`. Threads waiting on the user come first, then the newest.
 * An environment's first rows are never returned: at launch that is every row. A finished row that
 * joins them later started and finished since, and one that leaves the list keeps its last state.
 */
export function threadsThatWentIdle(
  seen: ReadonlyMap<string, SeenThread>,
  threads: ReadonlyArray<ListedThread>,
  now: string,
): {
  readonly seen: ReadonlyMap<string, SeenThread>;
  readonly idle: ReadonlyArray<IdleThread>;
} {
  const next = new Map(seen);
  const listed = new Set(Array.from(seen.values(), (thread) => thread.environmentId));
  const idle: ListedThread[] = [];
  for (const thread of threads) {
    const key = threadKey({ environmentId: thread.environmentId, threadId: thread.id });
    // A guest request leaves the run going, so its finish must still save the page.
    const working = isThreadRunWorking(thread);
    const runId = thread.latestRun?.runId ?? null;
    const finished = (thread.latestRun?.completedAt ?? null) !== null;
    const requestId = newestRequestId(thread);
    const previous = seen.get(key);
    next.set(key, { environmentId: thread.environmentId, working, runId, finished, requestId });
    if (working) continue;
    // A run can start, or resume from a pause, and finish between two updates.
    const unchanged =
      previous === undefined
        ? !finished || !listed.has(thread.environmentId)
        : !previous.working &&
          previous.runId === runId &&
          previous.finished === finished &&
          (requestId === null || previous.requestId === requestId);
    if (unchanged) continue;
    if (thread.settledOverride === "settled" || effectiveSnoozed(thread, { now })) continue;
    idle.push(thread);
  }
  const finishedAt = (thread: ListedThread) => thread.latestRun?.completedAt ?? "";
  return {
    seen: next,
    idle: idle
      .map((thread) => ({ thread, waiting: newestRequestId(thread) !== null }))
      .sort(
        (left, right) =>
          Number(right.waiting) - Number(left.waiting) ||
          finishedAt(right.thread).localeCompare(finishedAt(left.thread)),
      )
      .slice(0, MAX_IDLE_PAGES_PER_UPDATE)
      .map(({ thread, waiting }) => ({
        environmentId: thread.environmentId,
        threadId: thread.id,
        waiting,
      })),
  };
}

/**
 * Calls `save` for each listed thread as it stops working or asks the user something, whatever
 * screen shows, so its latest page is on the device before the user opens it. Returns the stop.
 */
export function startIdleThreadPageSaver(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  /** The rows a thread list can show: no archived rows and no subagents shown under a parent. */
  readonly threadsAtom: Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
  readonly save: (thread: IdleThread) => void;
}): () => void {
  let seen: ReadonlyMap<string, SeenThread> = new Map();
  let previous: ReadonlyArray<EnvironmentThreadShell> = [];
  const update = (listed: ReadonlyArray<EnvironmentThreadShell>) => {
    // Streaming updates one row at a time, and a row that kept its object is already in `seen`.
    const threads = listed.filter((thread, index) => thread !== previous[index]);
    previous = listed;
    if (threads.length === 0) return;
    // oxlint-disable-next-line effecttsgo/global-date -- Atom subscriptions run outside an Effect runtime
    const result = threadsThatWentIdle(seen, threads, new Date().toISOString());
    seen = result.seen;
    for (const ref of result.idle) input.save(ref);
  };
  return input.registry.subscribe(input.threadsAtom, update, { immediate: true });
}
