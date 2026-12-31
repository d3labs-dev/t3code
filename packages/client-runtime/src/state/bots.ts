import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type BotId,
  BotListResult,
  type BotRosterEntry,
  type BotStatus,
  type BotTask,
  type BotTaskStatus,
} from "@t3tools/contracts/bot";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  headlinePendingRequest,
  type OrchestrationV2PendingRequestSummary,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { mSource, msg } from "gt-i18n";
import type { M, Msg } from "gt-i18n";

import { type BotAvatarOwner, botAvatarState, botIconAt } from "../botAvatar.ts";
import { type BotPeerMessage, botHandoffPreviewLine } from "../botHandoffMessage.ts";
import { deadlineStore, fromServerClock, toServerClock } from "../clock.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { parseScopedThreadKey, scopedProjectKey, scopedThreadKey } from "../environment/scoped.ts";
import { type EnvironmentCatalogState, enabledEnvironmentIds } from "./connections.ts";
import type { LeadWorker } from "./lead.ts";
import type { EnvironmentThreadShell, PendingSubagentRequest } from "./models.ts";
import { persistQuery } from "./queryPersistence.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

const NO_BOT = Atom.make(null).pipe(Atom.withLabel("environment-data:bots:no-bot"));

export function createBotsEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  catalogValueAtom: Atom.Atom<EnvironmentCatalogState>,
) {
  const botDetail = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bots:detail",
    tag: WS_METHODS.botsGet,
  });
  // Saved so a relaunch can tell Bot chats from threads before the environment reconnects.
  const botsLive = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:bots:live",
    tag: WS_METHODS.botsSubscribe,
    persistence: persistQuery(BotListResult),
  });
  const botTasks = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bots:tasks",
    tag: WS_METHODS.botsListTasks,
    refreshTrigger: ({ environmentId }) =>
      botsLive({ environmentId, input: { includeArchived: true } }),
  });
  const rosterOf = (environmentId: EnvironmentId) =>
    botsLive({ environmentId, input: { includeArchived: true } });
  // The roster leaves rules out to stay small; editing them moves the Bot's `updatedAt`.
  const botIconRules = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bots:icon-rules",
    tag: WS_METHODS.botsIconRules,
    refreshTrigger: ({ environmentId }) =>
      Atom.make((get) =>
        AsyncResult.getOrElse(get(rosterOf(environmentId)), () => null)
          ?.bots.map(({ bot }) => `${bot.id}@${bot.updatedAt}`)
          .join(","),
      ),
  });
  // Archived Bots too, so their settings edit the rules they keep.
  const iconRulesOf = (environmentId: EnvironmentId) =>
    botIconRules({ environmentId, input: { includeArchived: true } });
  /**
   * The icon a Bot's rules show now, or null when its base icon applies. One per Bot, so all its
   * avatars share one timer for the next step.
   */
  const resolvedBotIcon = Atom.family(
    (target: { readonly environmentId: EnvironmentId; readonly botId: BotId }) =>
      Atom.make((get): string | null => {
        const { environmentId, botId } = target;
        const entry = AsyncResult.getOrElse(get(rosterOf(environmentId)), () => null)?.bots.find(
          ({ bot }) => bot.id === botId,
        );
        const state = entry === undefined ? null : botAvatarState(entry);
        if (entry === undefined || state === null) return null;
        const rules = AsyncResult.getOrElse(get(iconRulesOf(environmentId)), () => null)?.[botId];
        if (rules?.[state] === undefined) return null;
        const { icon, nextChangeAtMs } = botIconAt({
          baseIcon: entry.bot.icon,
          rules,
          state,
          sinceMs: entry.since * 1000,
          // oxlint-disable-next-line effecttsgo/global-date -- botIconAt compares against the live clock to schedule its next refresh.
          serverNowMs: toServerClock(environmentId, Date.now()),
        });
        if (nextChangeAtMs !== null) {
          const changeAtMs = Math.ceil(fromServerClock(environmentId, nextChangeAtMs));
          get.addFinalizer(deadlineStore(changeAtMs).subscribe(() => get.refreshSelf()));
        }
        return icon === entry.bot.icon ? null : icon;
      }).pipe(Atom.withLabel(`environment-data:bots:resolved-icon:${target.botId}`)),
  );
  // Every emission decodes fresh objects, so equal rosters must compare structurally to keep the index.
  // A roster outlives its connection, so Bot chats stay hidden while their environment reconnects.
  const rostersAtom = Atom.make((get) => {
    const rosters: Array<readonly [EnvironmentId, BotListResult]> = [];
    for (const environmentId of enabledEnvironmentIds(get(catalogValueAtom))) {
      const roster = AsyncResult.getOrElse(get(rosterOf(environmentId)), () => null);
      if (roster !== null) rosters.push([environmentId, roster]);
    }
    return rosters;
  }).pipe(Atom.withEquality(Equal.equals), Atom.withLabel("environment-data:bots:rosters"));
  // No Bots means none exist only once an environment has answered or its saved roster has loaded.
  const rosterPendingAtom = Atom.make((get) => {
    const environmentIds = [...enabledEnvironmentIds(get(catalogValueAtom))];
    return (
      environmentIds.length > 0 &&
      environmentIds.every((environmentId) => AsyncResult.isInitial(get(rosterOf(environmentId))))
    );
  }).pipe(Atom.withLabel("environment-data:bots:roster-pending"));
  const indexAtom = Atom.make((get) => {
    const rosters = get(rostersAtom);
    return rosters.length === 0 ? EMPTY_BOTS_INDEX : indexBotsAcrossEnvironments(rosters);
  }).pipe(Atom.withLabel("environment-data:bots:index"));
  const botByThreadKeyAtom = Atom.family((threadKey: string) =>
    Atom.make((get) => get(indexAtom).botByThreadKey.get(threadKey) ?? null).pipe(
      Atom.withEquality(Equal.equals),
      Atom.withLabel(`environment-data:bots:by-thread:${threadKey}`),
    ),
  );
  // A thread missing from its environment's roster is a coding thread only once that roster has loaded.
  const isBotChatByThreadKeyAtom = Atom.family((threadKey: string) =>
    Atom.make((get): boolean | null => {
      if (get(indexAtom).botByThreadKey.has(threadKey)) return true;
      const environmentId = parseScopedThreadKey(threadKey)?.environmentId;
      return get(rostersAtom).some(([loadedId]) => loadedId === environmentId) ? false : null;
    }).pipe(Atom.withLabel(`environment-data:bots:is-bot-chat:${threadKey}`)),
  );
  return {
    botsLive,
    botDetail,
    botTasks,
    iconRulesOf,
    rosterPendingAtom,
    indexAtom,
    botForThreadAtom: (ref: ScopedThreadRef | null): Atom.Atom<ScopedBotEntry | null> =>
      ref === null ? NO_BOT : botByThreadKeyAtom(scopedThreadKey(ref)),
    /** Null until the thread's environment has loaded its roster. */
    isBotChatAtom: (ref: ScopedThreadRef | null): Atom.Atom<boolean | null> =>
      ref === null ? NO_BOT : isBotChatByThreadKeyAtom(scopedThreadKey(ref)),
    /** The icon the Bot's rules show now in place of its own, or null when its own applies. */
    resolvedBotIconAtom: (owner: BotAvatarOwner | null): Atom.Atom<string | null> =>
      owner === null
        ? NO_BOT
        : resolvedBotIcon({ environmentId: owner.environmentId, botId: owner.bot.id }),
    createBot: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:create",
      tag: WS_METHODS.botsCreate,
    }),
    // The roster streams its changes, but a Bot's documents only come back from a fresh read.
    updateBot: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:update",
      tag: WS_METHODS.botsUpdate,
      onSuccess: ({ environmentId, input }, registry) =>
        Effect.sync(() => {
          const live =
            input.documents?.team !== undefined
              ? AsyncResult.getOrElse(
                  registry.get(botsLive({ environmentId, input: { includeArchived: true } })),
                  () => undefined,
                )
              : undefined;
          const ids =
            live !== undefined
              ? [...new Set([input.botId, ...live.bots.map(({ bot }) => bot.id)])]
              : [input.botId];
          for (const botId of ids) {
            registry.refresh(botDetail({ environmentId, input: { botId } }));
          }
        }),
    }),
    undoNoteReview: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:undo-note-review",
      tag: WS_METHODS.botsUndoNoteReview,
      onSuccess: ({ environmentId, input: { botId } }, registry) =>
        Effect.sync(() => registry.refresh(botDetail({ environmentId, input: { botId } }))),
    }),
    deleteBot: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:delete",
      tag: WS_METHODS.botsDelete,
    }),
    // Each move places a Bot against the server's order, so moves apply in the order they were made.
    arrangeBots: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:arrange",
      tag: WS_METHODS.botsArrange,
      concurrency: { mode: "serial", key: ({ environmentId }) => environmentId },
    }),
  };
}

/** What the Bots' threads show now. Apart from the roster, whose index the thread shells read. */
export function createBotActivityAtoms(input: {
  readonly indexAtom: Atom.Atom<BotsIndex>;
  readonly threadShellAtom: (thread: ScopedThreadRef) => Atom.Atom<EnvironmentThreadShell | null>;
  readonly leadWorkersAtom: (thread: ScopedThreadRef) => Atom.Atom<ReadonlyArray<LeadWorker>>;
}) {
  return {
    /** Keyed by `botKey`. */
    attentionAtom: Atom.make((get) =>
      botAttentionByKey(get(input.indexAtom), (thread) => get(input.threadShellAtom(thread))),
    ).pipe(Atom.withEquality(Equal.equals), Atom.withLabel("environment-data:bots:attention")),
    /** The threads each unarchived Bot has at work, keyed by `botKey`. */
    workersAtom: Atom.make((get) => {
      const workers: Record<string, ReadonlyArray<LeadWorker>> = {};
      for (const { environmentId, bot } of get(input.indexAtom).bots) {
        if (bot.archivedAt !== null) continue;
        workers[botKey(environmentId, bot.id)] = get(
          input.leadWorkersAtom({ environmentId, threadId: bot.threadId }),
        );
      }
      return workers;
    }).pipe(Atom.withEquality(Equal.equals), Atom.withLabel("environment-data:bots:workers")),
  };
}

export type ScopedBotEntry = Pick<BotRosterEntry, "bot" | "status" | "unread"> & {
  readonly environmentId: EnvironmentId;
};

export const BOT_STATUS_LABEL: { readonly [Status in BotStatus]: string | Msg } = {
  idle: msg({ context: "Bot status" })`Idle`,
  working: msg({ context: "Bot status" })`Working`,
  waiting: msg({ context: "Bot status" })`Waiting`,
  error: msg({ context: "Bot status" })`Error`,
};

const BOT_TASK_STATUS_LABEL: { readonly [Status in BotTaskStatus]: string | Msg } = {
  held: msg("On hold"),
  open: msg({ context: "a task still in progress" })`Open`,
  done: msg({ context: "a finished task" })`Done`,
  blocked: msg({ context: "a task that cannot go on" })`Blocked`,
  cancelled: msg({ context: "a task called off" })`Cancelled`,
};

/**
 * One row per piece of work: a thread a Bot has at work or a task between two Bots. A thread
 * row's title is its thread's; a peer row carries its own.
 */
export interface BotWorkItem {
  readonly kind: "thread" | "peer";
  readonly key: string;
  readonly environmentId: EnvironmentId;
  /** What a click opens; null for a requester gone from the roster. */
  readonly threadId: ThreadId | null;
  /** The requesting Bot's name; null when unknown. */
  readonly lead: string | null;
  readonly title: string | null;
  readonly status: BotTaskStatus;
  /** When it started while active, when it ended once finished. */
  readonly at: string;
}

const FINISHED_WORK_SHOWN = 12;

/** A blocked peer task still waits on its target. A held one has not started. */
export const isActiveWork = (item: Pick<BotWorkItem, "kind" | "status">): boolean =>
  item.status === "open" || (item.kind === "peer" && item.status === "blocked");

const isHeldWork = (item: Pick<BotWorkItem, "status">) => item.status === "held";

const isFinishedWork = (item: Pick<BotWorkItem, "kind" | "status">) =>
  !isActiveWork(item) && !isHeldWork(item);

/** Only exceptions get words; running and done read from the row's mark. */
export const workExceptionLabel = ({ status }: BotWorkItem): string | Msg | null =>
  status === "blocked" || status === "cancelled" ? BOT_TASK_STATUS_LABEL[status] : null;

const workItem = (
  fields: Omit<BotWorkItem, "key" | "at"> & { readonly id: string },
  startedAt: string,
  endedAt: string | null,
): BotWorkItem => {
  const { id, ...item } = fields;
  return {
    ...item,
    key: `${item.kind}:${id}`,
    at: isActiveWork(item) ? startedAt : (endedAt ?? startedAt),
  };
};

const leadThreadWork = (workers: ReadonlyArray<LeadWorker>): ReadonlyArray<BotWorkItem> =>
  workers.map(({ environmentId, threadId, since }) =>
    workItem(
      {
        kind: "thread",
        id: threadId,
        environmentId,
        threadId,
        lead: null,
        title: null,
        status: "open",
      },
      since ?? "",
      null,
    ),
  );

/** A peer task is the target's work. */
export const peerTaskWork = (
  bots: ReadonlyArray<ScopedBotEntry>,
  owner: ScopedBotEntry,
  tasks: ReadonlyArray<BotTask>,
): ReadonlyArray<BotWorkItem> =>
  tasks.flatMap((task) => {
    if (task.targetBotId !== owner.bot.id) return [];
    const requester = bots.find(
      ({ environmentId, bot }) =>
        environmentId === owner.environmentId && bot.id === task.requesterBotId,
    )?.bot;
    const fields = {
      kind: "peer" as const,
      id: task.id,
      environmentId: owner.environmentId,
      threadId: requester?.threadId ?? null,
      lead: requester?.name ?? null,
      title: botHandoffPreviewLine(task.brief),
      status: task.status,
    };
    return [workItem(fields, task.createdAt, task.closedAt)];
  });

const newestWorkFirst = (left: BotWorkItem, right: BotWorkItem) => right.at.localeCompare(left.at);

export function splitBotWork(items: ReadonlyArray<BotWorkItem>) {
  const sorted = [...items].sort(newestWorkFirst);
  return {
    active: sorted.filter(isActiveWork),
    held: sorted.filter(isHeldWork),
    finished: sorted.filter(isFinishedWork).slice(0, FINISHED_WORK_SHOWN),
  };
}

export type OwnedBotWorkItem = BotWorkItem & { readonly owner: ScopedBotEntry };

/**
 * The primary Bot's view of its environment today: each Bot with active work, in roster order, and
 * everything any Bot has on hold or finished today, newest first. A Bot's work is the threads it
 * has at work and the peer tasks it was given; the primary's own threads list in its chat already.
 */
export function botWorkToday(
  index: BotsIndex,
  environmentId: EnvironmentId,
  peerTasks: ReadonlyArray<BotTask>,
  workers: Readonly<Record<string, ReadonlyArray<LeadWorker>>>,
  nowMs: number,
) {
  const dayStartMs = DateTime.toEpochMillis(
    DateTime.startOf(
      DateTime.makeZonedUnsafe(nowMs, { timeZone: DateTime.zoneMakeLocal() }),
      "day",
    ),
  );
  const workByBot = index.bots.flatMap((entry) => {
    if (entry.environmentId !== environmentId || entry.bot.archivedAt !== null) return [];
    const items = [
      ...(entry.bot.isPrimary
        ? []
        : leadThreadWork(workers[botKey(environmentId, entry.bot.id)] ?? [])),
      ...peerTaskWork(index.bots, entry, peerTasks),
    ].sort(newestWorkFirst);
    return [{ entry, items }];
  });
  const ownedWork = (shown: (item: BotWorkItem) => boolean) =>
    workByBot
      .flatMap(({ entry, items }) =>
        items.filter(shown).map((item): OwnedBotWorkItem => ({ ...item, owner: entry })),
      )
      .sort(newestWorkFirst);
  return {
    busy: workByBot.flatMap(({ entry, items }) => {
      const active = items.filter(isActiveWork);
      return active.length === 0 ? [] : [{ entry, active }];
    }),
    held: ownedWork(isHeldWork),
    finishedToday: ownedWork((item) => isFinishedWork(item) && Date.parse(item.at) >= dayStartMs),
  };
}

export interface BotsIndex {
  readonly bots: ReadonlyArray<ScopedBotEntry>;
  /** Groups added in the sidebar, which list even with no Bot in them. */
  readonly groups: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly name: string }>;
  readonly botByThreadKey: ReadonlyMap<string, ScopedBotEntry>;
  /** Keyed by `projectKey`. */
  readonly backingProjectKeys: ReadonlySet<string>;
}

export const botKey = (environmentId: EnvironmentId, botId: BotId): string =>
  `${environmentId}:${botId}`;

export const projectKey = (environmentId: EnvironmentId, projectId: ProjectId): string =>
  scopedProjectKey({ environmentId, projectId });

/** Archived Bots stay indexed so their threads still resolve to a Bot. */
export function indexBotsAcrossEnvironments(
  entries: ReadonlyArray<readonly [EnvironmentId, BotListResult]>,
): BotsIndex {
  const bots: Array<ScopedBotEntry> = [];
  const groups: Array<BotsIndex["groups"][number]> = [];
  const botByThreadKey = new Map<string, ScopedBotEntry>();
  const backingProjectKeys = new Set<string>();

  for (const [environmentId, result] of entries) {
    if (result.backingProjectId !== null) {
      backingProjectKeys.add(projectKey(environmentId, result.backingProjectId));
    }
    for (const name of result.groups) groups.push({ environmentId, name });
    for (const { bot, status, unread } of result.bots) {
      const entry = { environmentId, bot, status, ...(unread ? { unread } : {}) };
      bots.push(entry);
      botByThreadKey.set(scopedThreadKey({ environmentId, threadId: bot.threadId }), entry);
    }
  }

  return { bots, groups, botByThreadKey, backingProjectKeys };
}

const EMPTY_BOTS_INDEX = indexBotsAcrossEnvironments([]);

/** The Bot whose thread asks, or the Bot whose chat runs the thread that asks. */
export function askingBot(
  index: BotsIndex,
  thread: ScopedThreadRef,
  runningLead: ScopedThreadRef | null,
): ScopedBotEntry | null {
  return (
    index.botByThreadKey.get(scopedThreadKey(thread)) ??
    (runningLead === null ? null : index.botByThreadKey.get(scopedThreadKey(runningLead))) ??
    null
  );
}

/** Who a peer card names and what it opens: the Bot at the other end, or the thread of a mention. */
export function botMessagePeer(
  index: BotsIndex,
  environmentId: EnvironmentId,
  message: BotPeerMessage,
  senderThreadId: ThreadId | undefined,
): {
  readonly botEntry: ScopedBotEntry | null;
  readonly name: string;
  readonly threadId: ThreadId | null;
} {
  if (message.kind === "mention") {
    return { botEntry: null, name: message.title, threadId: message.threadId };
  }
  const botEntry =
    (senderThreadId !== undefined
      ? index.botByThreadKey.get(scopedThreadKey({ environmentId, threadId: senderThreadId }))
      : undefined) ??
    index.bots.find(
      (entry) => entry.environmentId === environmentId && entry.bot.slug === message.botSlug,
    ) ??
    null;
  return {
    botEntry,
    name: botEntry?.bot.name ?? (message.kind === "to_bot" ? message.botSlug : message.botName),
    threadId: botEntry?.bot.threadId ?? senderThreadId ?? null,
  };
}

/**
 * Drops Bot threads and the backing project's threads, which belong to Bots mode. Coding threads
 * a Bot starts live in real projects and stay. Returns the same array when nothing is dropped.
 */
export function withoutBotsModeThreads<
  T extends {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly id: ThreadId;
  },
>(threads: ReadonlyArray<T>, index: BotsIndex): ReadonlyArray<T> {
  if (index.bots.length === 0 && index.backingProjectKeys.size === 0) return threads;
  const kept = threads.filter(
    (thread) =>
      !index.backingProjectKeys.has(projectKey(thread.environmentId, thread.projectId)) &&
      !index.botByThreadKey.has(
        scopedThreadKey({ environmentId: thread.environmentId, threadId: thread.id }),
      ),
  );
  return kept.length === threads.length ? threads : kept;
}

/** What a Bot's row says it waits on the user for. */
export type BotWaitingFor = "approval" | "question" | "secret" | "card";

/** Null where no thread shows the request as waiting on the user. */
const WAITING_FOR: {
  readonly [Kind in OrchestrationV2PendingRequestSummary["kind"]]: BotWaitingFor | null;
} = {
  command: "approval",
  "file-read": "approval",
  "file-change": "approval",
  "mcp-elicitation": "approval",
  permission: "approval",
  dynamic_tool_call: "approval",
  auth_refresh: null,
  user_input: "question",
  secret: "secret",
  card: "card",
  link: "card",
  feedback: "card",
  bot_design: "card",
};

const WAITING_LABEL: { readonly [For in BotWaitingFor]: string } = {
  approval: msg("Waiting on you: approval"),
  question: msg("Waiting on you: question"),
  secret: msg("Waiting on you: secret"),
  card: msg("Waiting on you: card"),
};

/** A subagent's questions go to the agent that started it, so only its cards roll up as input. */
const SUBAGENT_WAITING_FOR: { readonly [Request in PendingSubagentRequest]: BotWaitingFor } = {
  approval: "approval",
  user_input: "card",
};

type AttentionThread = Pick<EnvironmentThreadShell, "pendingSubagentRequest"> & {
  readonly source: Pick<OrchestrationV2ThreadShell, "pendingRequests">;
};

/**
 * A Bot waits on the user while its thread or the threads it runs have an open request, as its
 * thread's own row does. Otherwise it is unread when the roster says its chat shows something new
 * since the last visit.
 */
export type BotAttention =
  | { readonly kind: "waiting"; readonly count: number; readonly waitingFor: BotWaitingFor }
  | { readonly kind: "unread" }
  | { readonly kind: "none" };

const NO_ATTENTION: BotAttention = { kind: "none" };
const UNREAD: BotAttention = { kind: "unread" };

/** A waiting subagent counts once, as its parent's row in the thread list does. */
export function botAttention(
  entry: Pick<ScopedBotEntry, "unread">,
  botThread: AttentionThread | null,
): BotAttention {
  const requests = (botThread?.source.pendingRequests ?? []).filter(
    (request) => WAITING_FOR[request.kind] !== null,
  );
  const subagent = botThread?.pendingSubagentRequest ?? null;
  const headline = headlinePendingRequest(requests);
  const waitingFor =
    headline !== undefined
      ? WAITING_FOR[headline.kind]
      : subagent === null
        ? null
        : SUBAGENT_WAITING_FOR[subagent];
  if (waitingFor !== null) {
    return { kind: "waiting", count: requests.length + (subagent === null ? 0 : 1), waitingFor };
  }
  return entry.unread === true ? UNREAD : NO_ATTENTION;
}

/** Keyed by `botKey`. */
export function botAttentionByKey(
  index: BotsIndex,
  threadOf: (thread: ScopedThreadRef) => AttentionThread | null,
): Readonly<Record<string, BotAttention>> {
  const attention: Record<string, BotAttention> = {};
  for (const entry of index.bots) {
    const { environmentId, bot } = entry;
    attention[botKey(environmentId, bot.id)] = botAttention(
      entry,
      threadOf({ environmentId, threadId: bot.threadId }),
    );
  }
  return attention;
}

export const attentionOf = (
  attention: Readonly<Record<string, BotAttention>>,
  entry: ScopedBotEntry,
): BotAttention => attention[botKey(entry.environmentId, entry.bot.id)] ?? NO_ATTENTION;

/** The line under a Bot's name: what it waits on you for, else its status and role. */
export function botSubtitle(
  entry: ScopedBotEntry,
  attention: BotAttention,
  resolve: M = mSource,
): string | null {
  if (attention.kind === "waiting") return resolve(WAITING_LABEL[attention.waitingFor]);
  const role = entry.bot.role.trim();
  if (entry.status === "idle") return role || null;
  const statusLabel = resolve(BOT_STATUS_LABEL[entry.status]);
  return role ? `${statusLabel} · ${role}` : statusLabel;
}

/** Whether a Bot's name, role or group contains what the user typed. */
export function matchesBotSearch({ bot }: ScopedBotEntry, query: string): boolean {
  const needle = query.trim().toLowerCase();
  return [bot.name, bot.role, bot.groupName ?? ""].some((text) =>
    text.toLowerCase().includes(needle),
  );
}

const waitingCount = (attention: BotAttention) =>
  attention.kind === "waiting" ? attention.count : 0;

export interface BotSidebarGroup {
  readonly name: string | null;
  readonly bots: ReadonlyArray<ScopedBotEntry>;
}

export interface BotSidebar {
  /** Most open cards first. */
  readonly waiting: ReadonlyArray<ScopedBotEntry>;
  readonly primary: ScopedBotEntry | null;
  readonly groups: ReadonlyArray<BotSidebarGroup>;
}

/**
 * Archived Bots stay out. Bots waiting on the user lead, ahead of the primary Bot. Named groups,
 * `listedGroups` included while empty, keep their listed order and ungrouped Bots come last.
 */
export function groupBotsForSidebar(
  bots: ReadonlyArray<ScopedBotEntry>,
  attention: Readonly<Record<string, BotAttention>>,
  listedGroups: BotsIndex["groups"] = [],
): BotSidebar {
  const countOf = (entry: ScopedBotEntry) => waitingCount(attentionOf(attention, entry));
  const unarchived = bots.filter(({ bot }) => bot.archivedAt === null);
  const waiting = unarchived
    .filter((entry) => countOf(entry) > 0)
    .sort((left, right) => countOf(right) - countOf(left));
  const active = unarchived.filter((entry) => countOf(entry) === 0);
  const primary = active.find(({ bot }) => bot.isPrimary) ?? null;
  const byGroup = new Map<string | null, Array<ScopedBotEntry>>(
    listedGroups.map(({ name }) => [name, []]),
  );
  for (const entry of active) {
    if (entry === primary) continue;
    const group = byGroup.get(entry.bot.groupName);
    if (group === undefined) byGroup.set(entry.bot.groupName, [entry]);
    else group.push(entry);
  }
  const groups = [...byGroup]
    .map(([name, members]) => ({ name, bots: members }))
    .sort((left, right) => Number(left.name === null) - Number(right.name === null));
  return { waiting, primary, groups };
}

/**
 * The `@` menu's Bots on `environmentId` whose slug or name contains the query, in roster order.
 * Archived Bots and the Bot whose own thread holds the composer are left out.
 */
export function mentionableBotItems(
  bots: ReadonlyArray<ScopedBotEntry>,
  environmentId: EnvironmentId,
  query: string,
  composerThreadId: ThreadId | null,
) {
  const needle = query.trim().toLowerCase().replace(/^@/, "");
  return bots.flatMap((entry) => {
    const { bot } = entry;
    const offered =
      entry.environmentId === environmentId &&
      bot.archivedAt === null &&
      bot.threadId !== composerThreadId &&
      (bot.slug.includes(needle) || bot.name.toLowerCase().includes(needle));
    if (!offered) return [];
    const role = bot.role.trim();
    return [
      {
        id: `bot:${bot.id}`,
        bot,
        label: bot.name,
        description: role ? `@${bot.slug} · ${role}` : `@${bot.slug}`,
      },
    ];
  });
}
