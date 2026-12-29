import { CommandId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as RcMap from "effect/RcMap";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { errorDisplayMessage } from "../errors/translatable.ts";
import {
  createProposedBot,
  dismissThreadRequest,
  respondToThreadApproval,
  respondToThreadUserInput,
} from "../operations/commands.ts";
import {
  type CardAnswer,
  CardAnswerOutboxStore,
  type SavedCardAnswer,
  type SavedCardAnswers,
} from "../platform/cardAnswerOutboxStore.ts";
import type { ThreadTriageOutboxStorageError } from "../platform/threadTriageOutboxStore.ts";
import {
  EnvironmentRpcUnavailableError,
  isLostTransportCause,
  requestGuarded,
} from "../rpc/client.ts";
import { EMPTY_SHELL_STATE, type EnvironmentShells } from "./environmentShells.ts";

/** What a card is known by: its request, or its timeline item when it has no request. */
export const cardAnswerKey = (answer: CardAnswer): string =>
  answer.type === "decline-handoff" ? answer.turnItemId : answer.requestId;

export const isWaitingCardAnswer = ({ state }: SavedCardAnswer) =>
  state.type === "saved" || state.type === "unconfirmed";

/** The server answers a repeated command id from its receipt, except for these answers. */
const repeatsAreRefused = ({ type }: CardAnswer) =>
  type !== "approval" && type !== "user-input" && type !== "dismiss";

/** How long an answer without a receipt waits before it repeats: another tab may be sending it. */
const IN_FLIGHT_ELSEWHERE = "10 seconds";

const isUnavailable = Schema.is(EnvironmentRpcUnavailableError);

/** Whether a failed send left the answer undelivered, may have delivered it, or was refused. */
function sendOutcome(cause: Cause.Cause<unknown>): "unsent" | "unconfirmed" | "refused" {
  const error = Option.getOrNull(Cause.findErrorOption(cause));
  if (isUnavailable(error)) return error.outcomeUnknown ? "unconfirmed" : "unsent";
  return isLostTransportCause(cause) ? "unconfirmed" : "refused";
}

/** Sends an answer under its command id and resolves with the command's sequence, if it has one. */
export const sendCardAnswer = Effect.fn("CardAnswerOutbox.send")(function* ({
  threadId,
  commandId,
  answer,
}: Pick<SavedCardAnswer, "threadId" | "commandId" | "answer">) {
  const command = { threadId, commandId };
  switch (answer.type) {
    case "approval": {
      const { type: _type, ...response } = answer;
      return (yield* respondToThreadApproval({ ...command, ...response })).sequence;
    }
    case "user-input": {
      const { type: _type, drafts: _drafts, ...response } = answer;
      return (yield* respondToThreadUserInput({ ...command, ...response })).sequence;
    }
    case "dismiss":
      return (yield* dismissThreadRequest({ ...command, requestId: answer.requestId })).sequence;
    case "create-bot":
      return (yield* createProposedBot({ ...command, requestId: answer.requestId })).sequence;
    case "feedback":
      yield* requestGuarded(WS_METHODS.agentFeedbackAnswerRequest, {
        threadId,
        turnItemId: answer.turnItemId,
        answer: answer.answer,
        includeConversation: answer.includeConversation,
      });
      return null;
    case "decline-link":
      yield* requestGuarded(WS_METHODS.peerLinksAnswerRequest, {
        threadId,
        turnItemId: answer.turnItemId,
        answer: { type: "decline" },
      });
      return null;
    case "decline-handoff":
      yield* requestGuarded(WS_METHODS.threadHandoffCancel, {
        threadId,
        turnItemId: answer.turnItemId,
      });
      return null;
  }
});

const sameAnswers = (a: SavedCardAnswers, b: SavedCardAnswers) =>
  a.length === b.length &&
  a.every(
    (entry, index) =>
      entry.commandId === b[index]!.commandId && entry.state.type === b[index]!.state.type,
  );

export type CardAnswerResult =
  | { readonly savedOnDevice: false; readonly sequence: number | null }
  | { readonly savedOnDevice: true };

export interface CardAnswerOutbox<SendError> {
  /** Answers a card, or stores the answer when its environment cannot be reached. */
  readonly answer: (
    thread: ScopedThreadRef,
    answer: CardAnswer,
  ) => Effect.Effect<CardAnswerResult, SendError>;
  /** Takes a waiting answer back. Null when it is gone or on its way. */
  readonly takeBack: (
    saved: SavedCardAnswer,
  ) => Effect.Effect<SavedCardAnswer | null, ThreadTriageOutboxStorageError>;
  /** Claims an answer that was not delivered, so only one tab gives its text back. */
  readonly takeUndelivered: (
    saved: SavedCardAnswer,
  ) => Effect.Effect<SavedCardAnswer | null, ThreadTriageOutboxStorageError>;
  /** Every stored answer, then each change. */
  readonly saved: Stream.Stream<SavedCardAnswers>;
  /** Sends the environment's stored answers while the scope is open. */
  readonly sync: (environmentId: EnvironmentId) => Effect.Effect<void, never, Scope.Scope>;
}

/**
 * Answers to cards. One that cannot reach its environment is stored on the device and sent once,
 * when the environment's shell is synchronized again.
 */
export const makeCardAnswerOutbox = Effect.fn("CardAnswerOutbox.make")(function* <
  SendError,
>(input: {
  readonly shells: EnvironmentShells["Service"];
  /** Runs a send after the commands already started for its thread. */
  readonly runInLane: <A, E, R>(
    thread: ScopedThreadRef,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  readonly send: (entry: SavedCardAnswer) => Effect.Effect<number | null, SendError>;
}) {
  const store = yield* CardAnswerOutboxStore;
  const random = yield* SecureRandom.SecureRandom;
  const entries = yield* SubscriptionRef.make<SavedCardAnswers>([]);
  // Storage is shared with other tabs, so memory takes each result in the order storage gave it.
  const order = yield* Semaphore.make(1);
  const update = (change: (stored: SavedCardAnswers) => SavedCardAnswers) =>
    store.update(change).pipe(
      Effect.tap((stored) =>
        SubscriptionRef.update(entries, (current) =>
          sameAnswers(current, stored) ? current : stored,
        ),
      ),
      order.withPermit,
    );
  const read = update((stored) => stored);
  /** Moves an answer on from the state it was read in. False when it changed or went meanwhile. */
  const setState = Effect.fnUntraced(function* (
    from: SavedCardAnswer,
    state: SavedCardAnswer["state"],
  ) {
    let moved = false;
    yield* update((stored) => {
      const current = stored.find(
        (entry) => entry.commandId === from.commandId && entry.state.type === from.state.type,
      );
      moved = current !== undefined;
      return current === undefined
        ? stored
        : stored.map((entry) => (entry === current ? { ...entry, state } : entry));
    });
    return moved;
  });
  /** Removes the answer when `when` allows it, and returns it to the one caller that removed it. */
  const remove = Effect.fnUntraced(function* (
    commandId: CommandId,
    when: (entry: SavedCardAnswer) => boolean = () => true,
  ) {
    let removed: SavedCardAnswer | null = null;
    yield* update((stored) => {
      removed = stored.find((entry) => entry.commandId === commandId && when(entry)) ?? null;
      return removed === null ? stored : stored.filter((entry) => entry !== removed);
    });
    return removed as SavedCardAnswer | null;
  });
  const shellState = (environmentId: EnvironmentId) =>
    input.shells
      .changes(environmentId)
      .pipe(Stream.runHead, Effect.map(Option.getOrElse(() => EMPTY_SHELL_STATE)));
  /** Whether the server still waits on the card; undefined when the shell cannot tell. */
  const cardIsOpen = Effect.fnUntraced(function* ({
    environmentId,
    threadId,
    answer,
  }: SavedCardAnswer) {
    if (answer.type === "decline-handoff") return undefined;
    const snapshot = Option.getOrUndefined((yield* shellState(environmentId)).snapshot);
    const thread = snapshot?.threads.find((candidate) => candidate.id === threadId);
    return thread?.pendingRequests.some((request) => request.id === answer.requestId);
  });

  const sendSaved = Effect.fnUntraced(function* (saved: SavedCardAnswer) {
    const { commandId, answer } = saved;
    const mayHaveArrived = saved.state.type === "unconfirmed";
    // Without a receipt to ask for, a closed card is the only sign that this answer arrived.
    const arrivedIfClosed = mayHaveArrived && repeatsAreRefused(answer);
    const settleClosed = (entry: SavedCardAnswer) =>
      arrivedIfClosed ? remove(commandId) : setState(entry, { type: "closed" });

    if ((yield* cardIsOpen(saved)) === false && (!mayHaveArrived || arrivedIfClosed)) {
      yield* settleClosed(saved);
      return;
    }
    if (!(yield* setState(saved, { type: "unconfirmed" }))) return;
    const claimed: SavedCardAnswer = { ...saved, state: { type: "unconfirmed" } };
    const sent = yield* Effect.exit(input.send(claimed));
    if (Exit.isSuccess(sent)) {
      yield* remove(commandId);
      return;
    }
    switch (sendOutcome(sent.cause)) {
      case "unconfirmed":
        return;
      case "unsent":
        yield* setState(claimed, saved.state);
        return;
      case "refused": {
        const open = yield* cardIsOpen(saved);
        if (open === false || (open === undefined && arrivedIfClosed)) {
          yield* settleClosed(claimed);
          return;
        }
        yield* setState(claimed, {
          type: "refused",
          message: errorDisplayMessage(Cause.squash(sent.cause)),
        });
      }
    }
  });

  const sendInLane = ({ commandId, environmentId, threadId }: SavedCardAnswer) =>
    input.runInLane(
      { environmentId, threadId },
      Effect.gen(function* () {
        if ((yield* shellState(environmentId)).status !== "live") return;
        // Read again inside the lane: the user or another tab may have taken it.
        const saved = (yield* read).find((entry) => entry.commandId === commandId);
        if (saved !== undefined && isWaitingCardAnswer(saved)) yield* sendSaved(saved);
      }),
    );
  const replay = Effect.fnUntraced(
    function* (environmentId: EnvironmentId) {
      const waiting = (yield* read).filter(
        (entry) => entry.environmentId === environmentId && isWaitingCardAnswer(entry),
      );
      if (waiting.length === 0 || (yield* shellState(environmentId)).status !== "live") return;
      const mayBeInFlight = (entry: SavedCardAnswer) =>
        entry.state.type === "unconfirmed" && repeatsAreRefused(entry.answer);
      yield* Effect.forEach(
        waiting.filter((entry) => !mayBeInFlight(entry)),
        sendInLane,
      );
      const repeats = waiting.filter(mayBeInFlight);
      if (repeats.length === 0) return;
      yield* Effect.sleep(IN_FLIGHT_ELSEWHERE);
      yield* Effect.forEach(repeats, sendInLane);
    },
    Effect.catchCause((cause) => Effect.logWarning("Saved card answers could not sync", cause)),
  );

  const syncs = yield* RcMap.make({
    lookup: (environmentId: EnvironmentId) =>
      Stream.merge(
        input.shells.changes(environmentId).pipe(
          Stream.map((state) => state.status),
          Stream.changesWith((a, b) => a === b),
        ),
        // An answer stored just as the shell turned live, or by another tab, has no status to wait for.
        SubscriptionRef.changes(entries).pipe(
          Stream.map((current) =>
            current
              .filter((entry) => entry.environmentId === environmentId)
              .map((entry) => entry.commandId)
              .join(),
          ),
          Stream.changesWith((a, b) => a === b),
        ),
      ).pipe(
        Stream.runForEach(() => replay(environmentId)),
        Effect.forkScoped,
      ),
  });
  yield* Stream.runForEach(store.changes, () => Effect.ignore(read)).pipe(Effect.forkScoped);

  const answer = Effect.fn("CardAnswerOutbox.answer")(function* (
    thread: ScopedThreadRef,
    cardAnswer: CardAnswer,
  ) {
    const commandId = CommandId.make(yield* random.uuidV4());
    const entry = (state: "saved" | "unconfirmed"): SavedCardAnswer => ({
      environmentId: thread.environmentId,
      threadId: thread.threadId,
      commandId,
      answer: cardAnswer,
      state: { type: state },
    });
    return yield* input.runInLane(thread, input.send(entry("saved"))).pipe(
      Effect.map((sequence): CardAnswerResult => ({ savedOnDevice: false, sequence })),
      Effect.catchCause((cause) => {
        const outcome = sendOutcome(cause);
        if (outcome === "refused") return Effect.failCause(cause);
        return update((stored) => [
          ...stored.filter(
            (other) =>
              other.environmentId !== thread.environmentId ||
              other.threadId !== thread.threadId ||
              cardAnswerKey(other.answer) !== cardAnswerKey(cardAnswer),
          ),
          entry(outcome === "unsent" ? "saved" : "unconfirmed"),
        ]).pipe(
          Effect.as<CardAnswerResult>({ savedOnDevice: true }),
          Effect.catch(() => Effect.failCause(cause)),
        );
      }),
    );
  });

  const takeBack = Effect.fn("CardAnswerOutbox.takeBack")(function* (saved: SavedCardAnswer) {
    const live = (yield* shellState(saved.environmentId)).status === "live";
    return yield* remove(
      saved.commandId,
      (entry) => isWaitingCardAnswer(entry) && !(live && entry.state.type === "unconfirmed"),
    );
  });

  const outbox: CardAnswerOutbox<SendError> = {
    answer,
    takeBack,
    takeUndelivered: ({ commandId }) => remove(commandId, (entry) => !isWaitingCardAnswer(entry)),
    saved: SubscriptionRef.changes(entries),
    sync: (environmentId) => Effect.asVoid(RcMap.get(syncs, environmentId)),
  };
  return outbox;
});
