import type {
  OrchestrationV2CardAction,
  OrchestrationV2CardAnswer,
  OrchestrationV2CardAnswerFiles,
  OrchestrationV2CardField,
  OrchestrationV2UserInputQuestion,
} from "./orchestrationV2.ts";

/** The id of the one question a card asks. */
export const CARD_QUESTION_ID = "card";

type CardQuestionSource = {
  readonly title: string | null;
  readonly body?: string | undefined;
  readonly field?: OrchestrationV2CardField | undefined;
  readonly actions: ReadonlyArray<OrchestrationV2CardAction>;
};

/** A card asked the way a provider asks: its field when it has one, otherwise its buttons. */
export function cardQuestion(
  card: CardQuestionSource,
): OrchestrationV2UserInputQuestion & { readonly multiSelect: boolean } {
  const header = card.title ?? "";
  const { field } = card;
  const question = (text: string) => (card.body === undefined ? text : `${card.body}\n\n${text}`);
  if (field !== undefined) {
    return {
      id: CARD_QUESTION_ID,
      header,
      question: question(field.label),
      options:
        field.type === "choice"
          ? field.options.map((option) => ({
              label: option.label,
              description: option.description ?? option.label,
            }))
          : [],
      multiSelect: field.type === "choice" && field.multiple === true,
      required: field.required === true,
    };
  }
  return {
    id: CARD_QUESTION_ID,
    header,
    question: question(header),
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
  const firstAction = card.actions[0]?.id ?? "";
  const files = attachments === undefined ? {} : { attachments };
  const { field } = card;
  if (field === undefined) {
    if (typeof answer !== "string") return { actionId: firstAction, values: {}, ...files };
    const reply = answer.trim();
    if (reply === "" && attachments !== undefined) return { attachments };
    return reply === "" || card.actions.some((action) => action.id === reply)
      ? { actionId: reply, values: {}, ...files }
      : { reply, ...files };
  }
  const multiple = field.type === "choice" && field.multiple === true;
  const value =
    typeof answer === "string" && answer.trim() !== ""
      ? multiple
        ? [answer]
        : answer
      : Array.isArray(answer) && answer.length > 0 && answer.every((v) => typeof v === "string")
        ? answer
        : undefined;
  return {
    actionId: firstAction,
    values: value === undefined ? {} : { [field.name]: value },
    ...files,
  };
}
