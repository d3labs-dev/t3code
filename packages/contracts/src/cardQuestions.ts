import type {
  OrchestrationV2CardAction,
  OrchestrationV2CardAnswer,
  OrchestrationV2CardField,
  OrchestrationV2UserInputQuestion,
} from "./orchestrationV2.ts";

/** The question that picks a card's action. A field given this name would shadow it. */
export const CARD_ACTION_QUESTION_ID = "card:action";

type CardQuestionSource = {
  readonly title: string | null;
  readonly body?: string | undefined;
  readonly fields?: ReadonlyArray<OrchestrationV2CardField> | undefined;
  readonly actions: ReadonlyArray<OrchestrationV2CardAction>;
};

/**
 * A card asked the way a provider asks: a question per field, then one picking the action when
 * there is a choice of actions or nothing else to answer.
 */
export function cardQuestions(
  card: CardQuestionSource,
): Array<OrchestrationV2UserInputQuestion & { readonly multiSelect: boolean }> {
  const header = card.title ?? "";
  const fields = card.fields ?? [];
  const withBody = (text: string, index: number) =>
    index === 0 && card.body !== undefined ? `${card.body}\n\n${text}` : text;
  const questions = fields.map((field, index) => ({
    id: field.name,
    header,
    question: withBody(field.label, index),
    options:
      field.type === "choice"
        ? field.options.map((option) => ({
            label: option.label,
            description: option.description ?? option.label,
          }))
        : [],
    multiSelect: field.type === "choice" && field.multiple === true,
    required: field.required === true,
  }));
  if (fields.length > 0 && card.actions.length === 1) return questions;
  return [
    ...questions,
    {
      id: CARD_ACTION_QUESTION_ID,
      header,
      question: withBody(header, questions.length),
      options: card.actions.map((action) => ({
        label: action.label,
        description: action.label,
        value: action.id,
      })),
      multiSelect: false,
      allowCustomAnswer: false,
    },
  ];
}

/** The card answer that `cardQuestions` answers stand for. */
export function cardAnswerFromQuestions(
  card: CardQuestionSource,
  answers: Readonly<Record<string, unknown>>,
): OrchestrationV2CardAnswer {
  const picked = answers[CARD_ACTION_QUESTION_ID];
  const values: Record<string, string | ReadonlyArray<string>> = {};
  for (const field of card.fields ?? []) {
    const value = answers[field.name];
    if (typeof value === "string" && value.trim() !== "")
      values[field.name] = field.type === "choice" && field.multiple === true ? [value] : value;
    if (Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === "string"))
      values[field.name] = value;
  }
  return {
    actionId: typeof picked === "string" ? picked : (card.actions[0]?.id ?? ""),
    values,
  };
}
