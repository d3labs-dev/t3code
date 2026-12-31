import type {
  OrchestrationV2CardAction,
  OrchestrationV2CardAnswer,
  OrchestrationV2CardAnswerFiles,
  OrchestrationV2UserInputQuestion,
} from "./orchestrationV2.ts";

/** The id of the one question a card asks. */
export const CARD_QUESTION_ID = "card";

type CardQuestionSource = {
  readonly title: string | null;
  readonly body?: string | undefined;
  readonly actions: ReadonlyArray<OrchestrationV2CardAction>;
};

/** A card asked the way a provider asks: with its buttons as the options. */
export function cardQuestion(
  card: CardQuestionSource,
): OrchestrationV2UserInputQuestion & { readonly multiSelect: boolean } {
  const header = card.title ?? "";
  return {
    id: CARD_QUESTION_ID,
    header,
    question: card.body === undefined ? header : `${card.body}\n\n${header}`,
    options: card.actions.map((action) => ({
      label: action.label,
      description: action.label,
      value: action.id,
    })),
    multiSelect: false,
  };
}

/** The card answer that the answer to `cardQuestion` stands for. */
export function cardAnswer(
  card: CardQuestionSource,
  answers: Readonly<Record<string, unknown>>,
  attachments?: OrchestrationV2CardAnswerFiles,
): OrchestrationV2CardAnswer {
  const answer = answers[CARD_QUESTION_ID];
  const files = attachments === undefined ? {} : { attachments };
  if (typeof answer !== "string") {
    return { actionId: card.actions[0]?.id ?? "", values: {}, ...files };
  }
  const reply = answer.trim();
  if (reply === "" && attachments !== undefined) return { attachments };
  return reply === "" || card.actions.some((action) => action.id === reply)
    ? { actionId: reply, values: {}, ...files }
    : { reply, ...files };
}
