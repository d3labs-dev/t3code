import { CARD_QUESTION_ID } from "@t3tools/contracts/cardQuestions";
import type { OrchestrationV2UserInputQuestion } from "@t3tools/contracts/orchestrationV2";
import { msg, type M } from "gt-i18n";

/** What voice mode reads aloud for a waiting question: its text, then the names of its buttons. */
export function spokenQuestion(question: OrchestrationV2UserInputQuestion, resolve: M): string {
  const title =
    question.id === CARD_QUESTION_ID && !question.question.includes(question.header)
      ? [question.header]
      : [];
  const options = question.options.map((option) => option.label).join(", ");
  return [
    ...title,
    question.question,
    ...(options === "" ? [] : [resolve(msg`Options: ${{ options }}.`)]),
  ].join("\n\n");
}

/** Said when a permission request waits; voice never answers one. */
export const SPOKEN_APPROVAL = msg("A permission request is waiting. Answer it on the screen.");
