import {
  cardChoices,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { mSource, msg, part, plural } from "gt-i18n";
import type { M } from "gt-i18n";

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

/** The line a closed card keeps: what the user chose, or how the card ended without an answer. */
export function cardOutcome(
  item: Pick<CardRequestItem, "actions" | "field">,
  request: Pick<OrchestrationV2RuntimeRequest, "status" | "card" | "replacedBy">,
  resolve: M = mSource,
): { readonly answered: boolean; readonly label: string } {
  if (request.status === "dismissed") return { answered: false, label: resolve(msg("Hidden")) };
  if (request.replacedBy !== undefined)
    return { answered: false, label: resolve(msg("Replaced by a newer card")) };
  if (request.card === undefined)
    return {
      answered: false,
      label: resolve(msg({ context: "a card that ended without an answer" })`Closed`),
    };
  const count = request.card.attachments?.length ?? 0;
  const files =
    count === 0
      ? []
      : [
          resolve(
            msg`${plural({ count }, { one: part`${{ count }} file`, other: part`${{ count }} files` })}`,
          ),
        ];
  if ("reply" in request.card) {
    return {
      answered: true,
      label: [resolve(msg`You answered`), request.card.reply, ...files].join(" · "),
    };
  }
  if (!("actionId" in request.card)) {
    return {
      answered: true,
      label: resolve(
        msg`${plural(
          { count },
          {
            one: part`You answered with ${{ count }} file`,
            other: part`You answered with ${{ count }} files`,
          },
        )}`,
      ),
    };
  }
  const { actionId, values } = request.card;
  const action = item.actions.find((candidate) => candidate.id === actionId)?.label ?? actionId;
  const picked = item.field === undefined ? [] : cardChoices(values[item.field.name]);
  return {
    answered: true,
    label: [
      resolve(msg`You chose ${{ action }}`),
      ...(picked.length === 0 ? [] : [picked.join(", ")]),
      ...files,
    ].join(" · "),
  };
}
