import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { type M, mSource, msg } from "gt-i18n";

import type {
  CardAnswer,
  SavedCardAnswer,
  SavedCardAnswers,
} from "../platform/cardAnswerOutboxStore.ts";
import { cardAnswerKey, isWaitingCardAnswer } from "./cardAnswerOutbox.ts";
import type { PendingUserInputDraftAnswer } from "./pendingUserInput.ts";
import { createRuntimeCommand, runAtomCommand } from "./runtime.ts";
import { ThreadCommandQueue } from "./threadCommandQueue.ts";

export { cardAnswerKey, isWaitingCardAnswer };
export type { CardAnswer, SavedCardAnswer, SavedCardAnswers };

const NO_ANSWERS: SavedCardAnswers = [];

/** Commands and atoms over `ThreadCommandQueue.cardAnswers`. */
export function createCardAnswerCommands<R, E>(
  runtime: Atom.AtomRuntime<ThreadCommandQueue | R, E>,
) {
  const savedCardAnswersAtom = Atom.map(
    runtime.atom(
      Stream.unwrap(Effect.map(ThreadCommandQueue, ({ cardAnswers }) => cardAnswers.saved)),
      { initialValue: NO_ANSWERS },
    ),
    (result) => AsyncResult.getOrElse(result, () => NO_ANSWERS),
  ).pipe(Atom.keepAlive);
  const takeUndelivered = createRuntimeCommand(runtime, {
    label: "environment-data:commands:thread:take-undelivered-card-answer",
    execute: (saved: SavedCardAnswer) =>
      ThreadCommandQueue.use(({ cardAnswers }) => cardAnswers.takeUndelivered(saved)),
  });
  return {
    /** Answers or dismisses a card. Offline it succeeds with the answer saved on the device. */
    answerCard: createRuntimeCommand(runtime, {
      label: "environment-data:commands:thread:answer-card",
      execute: (target: {
        readonly environmentId: EnvironmentId;
        readonly input: { readonly threadId: ThreadId; readonly answer: CardAnswer };
      }) =>
        ThreadCommandQueue.use(({ cardAnswers }) =>
          cardAnswers.answer(
            { environmentId: target.environmentId, threadId: target.input.threadId },
            target.input.answer,
          ),
        ),
    }),
    /** Resolves with the answer taken back, or null when it already went. */
    takeBackCardAnswer: createRuntimeCommand(runtime, {
      label: "environment-data:commands:thread:take-back-card-answer",
      execute: (saved: SavedCardAnswer) =>
        ThreadCommandQueue.use(({ cardAnswers }) => cardAnswers.takeBack(saved)),
    }),
    savedCardAnswersAtom,
    /** Hands `giveBack` each saved answer the server did not take, in one tab only. */
    onCardAnswerUndelivered: (
      registry: AtomRegistry.AtomRegistry,
      giveBack: (saved: SavedCardAnswer) => void,
    ) =>
      registry.subscribe(
        savedCardAnswersAtom,
        (answers) => {
          for (const answer of answers) {
            if (isWaitingCardAnswer(answer)) continue;
            void runAtomCommand(registry, takeUndelivered, answer).then((result) => {
              if (result._tag === "Success" && result.value !== null) giveBack(result.value);
            });
          }
        },
        { immediate: true },
      ),
  };
}

/** The answer a card waits to send, by its request id, or its item id when it has no request. */
export const waitingCardAnswer = (
  answers: SavedCardAnswers,
  environmentId: EnvironmentId,
  cardKey: string | undefined,
): SavedCardAnswer | null =>
  answers.find(
    (saved) =>
      saved.environmentId === environmentId &&
      cardAnswerKey(saved.answer) === cardKey &&
      isWaitingCardAnswer(saved),
  ) ?? null;

/** What a waiting answer holds per question; undefined when the card's own drafts still do. */
export const savedAnswerDrafts = (
  saved: SavedCardAnswer | null,
): Record<string, PendingUserInputDraftAnswer> | undefined =>
  saved?.answer.type === "user-input" ? saved.answer.drafts : undefined;

/** The words the user typed into a saved answer, which must not be lost with it. */
export const savedAnswerText = ({ answer }: SavedCardAnswer): ReadonlyArray<string> =>
  (answer.type === "approval"
    ? [answer.feedback]
    : answer.type === "user-input"
      ? Object.values(answer.drafts).map((draft) => draft.customAnswer)
      : []
  ).flatMap((text) => text?.trim() || []);

export const CARD_ANSWER_SAVED = msg("Saved. It will be sent when the server reconnects.");

export const undeliveredCardAnswerNotice = (
  { state }: SavedCardAnswer,
  resolve: M = mSource,
): string =>
  state.type === "refused"
    ? (state.message ?? resolve(msg("The server refused your saved answer.")))
    : resolve(msg("Your saved answer wasn't sent because the card is closed."));
