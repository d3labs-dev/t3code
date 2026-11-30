import type {
  OrchestrationV2CardAnswer,
  OrchestrationV2CardValues,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

export type CardRequestItem = Extract<OrchestrationV2TurnItem, { readonly type: "card_request" }>;
type CardField = NonNullable<CardRequestItem["fields"]>[number];

/** What the user has typed or picked so far, by field name. */
export type CardDraft = Readonly<Record<string, string | ReadonlyArray<string>>>;

export function toggleCardChoice(draft: CardDraft, field: CardField, option: string): CardDraft {
  if (field.type !== "choice") return draft;
  const current = draft[field.name];
  if (field.multiple !== true) {
    return { ...draft, [field.name]: current === option ? "" : option };
  }
  const chosen = Array.isArray(current) ? current : [];
  return {
    ...draft,
    [field.name]: chosen.includes(option)
      ? chosen.filter((choice) => choice !== option)
      : [...chosen, option],
  };
}

const chosen = (value: string | ReadonlyArray<string> | undefined): ReadonlyArray<string> =>
  value === undefined
    ? []
    : typeof value === "string"
      ? value.trim() === ""
        ? []
        : [value.trim()]
      : value;

/** The answer to send, or null while a required field is empty. */
export function cardAnswer(
  item: Pick<CardRequestItem, "fields">,
  actionId: string,
  draft: CardDraft,
): OrchestrationV2CardAnswer | null {
  const values: Record<string, string | ReadonlyArray<string>> = {};
  for (const field of item.fields ?? []) {
    const picked = chosen(draft[field.name]);
    if (picked.length === 0) {
      if (field.required === true) return null;
      continue;
    }
    values[field.name] = field.type === "choice" && field.multiple === true ? picked : picked[0]!;
  }
  return { actionId, values: values satisfies OrchestrationV2CardValues };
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
    const picked = chosen(values[field.name]);
    return picked.length === 0 ? [] : [picked.join(", ")];
  });
  return {
    answered: true,
    label: [resolve(msg("You chose {action}", { action })), ...parts].join(" · "),
  };
}
