import {
  CommandId,
  EnvironmentId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  ProviderApprovalDecision,
  ProviderUserInputAnswers,
  UserInputAttachments,
} from "@t3tools/contracts/providerPolicy";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { ThreadTriageOutboxStorageError } from "./threadTriageOutboxStore.ts";

/** What the card's fields held, so taking the answer back shows it as it was typed. */
const SavedAnswerDrafts = Schema.Record(
  Schema.String,
  Schema.Struct({
    selectedOptionValues: Schema.optionalKey(Schema.Array(Schema.String)),
    customAnswer: Schema.optionalKey(Schema.String),
  }),
);

/**
 * An answer to a card that may wait on the device. Secret values, pairing codes and moves to
 * another machine have no variant here, so they cannot be stored.
 */
export const CardAnswer = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("approval"),
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
    feedback: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("user-input"),
    requestId: RuntimeRequestId,
    answers: ProviderUserInputAnswers,
    modelSelection: Schema.optionalKey(ModelSelection),
    attachmentsByQuestionId: Schema.optionalKey(UserInputAttachments),
    drafts: SavedAnswerDrafts,
  }),
  Schema.Struct({ type: Schema.Literal("dismiss"), requestId: RuntimeRequestId }),
  Schema.Struct({ type: Schema.Literal("create-bot"), requestId: RuntimeRequestId }),
  Schema.Struct({
    type: Schema.Literal("feedback"),
    requestId: RuntimeRequestId,
    turnItemId: TurnItemId,
    answer: Schema.Literals(["send", "decline"]),
    includeConversation: Schema.Boolean,
  }),
  Schema.Struct({
    type: Schema.Literal("decline-link"),
    requestId: RuntimeRequestId,
    turnItemId: TurnItemId,
  }),
  Schema.Struct({ type: Schema.Literal("decline-handoff"), turnItemId: TurnItemId }),
]);
export type CardAnswer = typeof CardAnswer.Type;

export const SavedCardAnswer = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  /** Sent with every attempt, so the server applies the answer once. */
  commandId: CommandId,
  answer: CardAnswer,
  state: Schema.Union([
    Schema.Struct({ type: Schema.Literal("saved") }),
    /** A send started and its reply never came, so the server may have it. */
    Schema.Struct({ type: Schema.Literal("unconfirmed") }),
    /** The card closed first. Kept until the client gives the typed text back. */
    Schema.Struct({ type: Schema.Literal("closed") }),
    Schema.Struct({ type: Schema.Literal("refused"), message: Schema.NullOr(Schema.String) }),
  ]),
});
export type SavedCardAnswer = typeof SavedCardAnswer.Type;
export type SavedCardAnswers = ReadonlyArray<SavedCardAnswer>;

const Stored = Schema.fromJsonString(Schema.Struct({ entries: Schema.Array(SavedCardAnswer) }));
const decodeStored = Schema.decodeUnknownExit(Stored);
const encodeStored = Schema.encodeSync(Stored);

/** Card answers taken while an environment is offline, beside the settle and snooze outbox. */
export interface CardAnswerOutboxStoreShape {
  /** Stores `change(stored)` in one step and returns it. Returning `stored` itself only reads. */
  readonly update: (
    change: (stored: SavedCardAnswers) => SavedCardAnswers,
  ) => Effect.Effect<SavedCardAnswers, ThreadTriageOutboxStorageError>;
  readonly clearEnvironment: (
    environmentId: EnvironmentId,
  ) => Effect.Effect<void, ThreadTriageOutboxStorageError>;
  /** Emits when another writer, such as another tab, changed what is stored. */
  readonly changes: Stream.Stream<void>;
}

/** Takes the same `modify` and `changes` as `makeThreadTriageOutboxStore`. */
export function makeCardAnswerOutboxStore(
  modify: (
    next: (stored: string | null) => string | null,
  ) => Effect.Effect<void, ThreadTriageOutboxStorageError>,
  changes: Stream.Stream<void> = Stream.empty,
): CardAnswerOutboxStoreShape {
  const lock = Semaphore.makeUnsafe(1);
  const update: CardAnswerOutboxStoreShape["update"] = (change) =>
    lock.withPermits(1)(
      Effect.suspend(() => {
        let result: SavedCardAnswers = [];
        return modify((raw) => {
          const decoded = raw === null ? undefined : decodeStored(raw);
          const stored =
            decoded !== undefined && Exit.isSuccess(decoded) ? decoded.value.entries : [];
          result = change(stored);
          return result === stored ? null : encodeStored({ entries: result });
        }).pipe(Effect.map(() => result));
      }),
    );
  return {
    update,
    changes,
    clearEnvironment: (environmentId) =>
      update((stored) =>
        stored.some((entry) => entry.environmentId === environmentId)
          ? stored.filter((entry) => entry.environmentId !== environmentId)
          : stored,
      ).pipe(Effect.asVoid),
  };
}

export class CardAnswerOutboxStore extends Context.Reference<CardAnswerOutboxStoreShape>(
  "@t3tools/client-runtime/state/CardAnswerOutboxStore",
  {
    defaultValue: () => {
      let value: string | null = null;
      return makeCardAnswerOutboxStore((next) =>
        Effect.sync(() => {
          value = next(value) ?? value;
        }),
      );
    },
  },
) {}
