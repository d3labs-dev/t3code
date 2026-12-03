import {
  cardAnswerProblem,
  cardChoices,
  type OrchestrationV2CardAnswer,
  type OrchestrationV2CardValues,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

/**
 * The status of a card T3 Code asked the user. A card reads its record from the thread that asked.
 * While that thread is loading, and for good once it is deleted or the viewer cannot read it, the
 * card falls back to the status its item mirrors.
 */
export function userRequestStatus(
  item: Pick<OrchestrationV2TurnItem, "status">,
  request: Pick<OrchestrationV2RuntimeRequest, "status"> | null,
): OrchestrationV2RuntimeRequest["status"] {
  if (request !== null) return request.status;
  return item.status === "waiting"
    ? "pending"
    : item.status === "completed"
      ? "resolved"
      : "cancelled";
}

export type CardRequestItem = Extract<OrchestrationV2TurnItem, { readonly type: "card_request" }>;
type CardField = NonNullable<CardRequestItem["fields"]>[number];

/**
 * What the user has typed or picked so far, by field name. `other` holds the text typed in a
 * choice's Other row, which a single choice answers with instead of a picked option.
 */
export type CardDraft = {
  readonly values: Readonly<Record<string, string | ReadonlyArray<string>>>;
  readonly other: Readonly<Record<string, string>>;
};

export const emptyCardDraft: CardDraft = { values: {}, other: {} };

export function setCardText(draft: CardDraft, field: CardField, text: string): CardDraft {
  return { ...draft, values: { ...draft.values, [field.name]: text } };
}

export function toggleCardChoice(draft: CardDraft, field: CardField, option: string): CardDraft {
  if (field.type !== "choice") return draft;
  const current = draft.values[field.name];
  if (field.multiple !== true) {
    return {
      values: { ...draft.values, [field.name]: current === option ? "" : option },
      other: { ...draft.other, [field.name]: "" },
    };
  }
  const chosen = Array.isArray(current) ? current : [];
  return {
    ...draft,
    values: {
      ...draft.values,
      [field.name]: chosen.includes(option)
        ? chosen.filter((choice) => choice !== option)
        : [...chosen, option],
    },
  };
}

export function setCardOther(draft: CardDraft, field: CardField, text: string): CardDraft {
  const other = { ...draft.other, [field.name]: text };
  if (field.type !== "choice" || field.multiple === true || text.trim() === "") {
    return { ...draft, other };
  }
  return { values: { ...draft.values, [field.name]: "" }, other };
}

export function isCardOptionPicked(draft: CardDraft, field: CardField, option: string): boolean {
  const value = draft.values[field.name];
  return Array.isArray(value) ? value.includes(option) : value === option;
}

/** What a field answers with: its picked options, plus any text typed in its Other row. */
function cardFieldChoices(field: CardField, draft: CardDraft): ReadonlyArray<string> {
  const picked = cardChoices(draft.values[field.name]);
  const other = field.type === "choice" && field.other === true ? draft.other[field.name] : "";
  return [...picked, ...cardChoices(other)];
}

/** The answer to send, or null while the server would refuse it, such as a required field empty. */
export function cardAnswer(
  item: Pick<CardRequestItem, "fields" | "actions">,
  actionId: string,
  draft: CardDraft,
): OrchestrationV2CardAnswer | null {
  const values: Record<string, string | ReadonlyArray<string>> = {};
  for (const field of item.fields ?? []) {
    const picked = cardFieldChoices(field, draft);
    if (picked.length === 0) continue;
    values[field.name] = field.type === "choice" && field.multiple === true ? picked : picked[0]!;
  }
  const answer = { actionId, values: values satisfies OrchestrationV2CardValues };
  return cardAnswerProblem(item, answer) === undefined ? answer : null;
}

/** Whether a card stepping one field at a time can move past `field`, by the rules `cardAnswer` sends by. */
export function isCardFieldReady(field: CardField, draft: CardDraft): boolean {
  const step = { fields: [field], actions: [{ id: field.name, label: field.label }] };
  return cardAnswer(step, field.name, draft) !== null;
}

/** The line a closed card keeps: what the user chose, or how the card ended without an answer. */
export function cardOutcome(
  item: Pick<CardRequestItem, "actions" | "fields">,
  request: Pick<OrchestrationV2RuntimeRequest, "status" | "card">,
  resolve: MFunctionType = mFallback,
): { readonly answered: boolean; readonly label: string } {
  if (request.status === "dismissed") return { answered: false, label: resolve(msg("Hidden")) };
  if (request.card === undefined)
    return {
      answered: false,
      label: resolve(msg("Closed", { $context: "a card that ended without an answer" })),
    };
  const { actionId, values } = request.card;
  const action = item.actions.find((candidate) => candidate.id === actionId)?.label ?? actionId;
  const parts = (item.fields ?? []).flatMap((field) => {
    const picked = cardChoices(values[field.name]);
    return picked.length === 0 ? [] : [picked.join(", ")];
  });
  return {
    answered: true,
    label: [resolve(msg("You chose {action}", { action })), ...parts].join(" · "),
  };
}
