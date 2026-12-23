import { cardOutcome, type CardRequestItem } from "@t3tools/client-runtime/card-request";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { useMessages } from "../../i18n/messages.ts";
import { MessageMarkdown } from "./MessageMarkdown.tsx";
import { Card, RequestOutcome, RequestTitle, useRuntimeRequest } from "./RequestCards.tsx";

/** A card in the feed. While it waits on the user, the composer asks it as a question instead. */
export function CardRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly item: CardRequestItem;
}) {
  const m = useMessages();
  const { environmentId, item } = props;
  const request = useRuntimeRequest(environmentId, item.threadId, item.requestId);
  const outcome =
    request === null || request.status === "pending" ? null : cardOutcome(item, request, m);
  return (
    <Card>
      <RequestTitle title={item.title ?? ""} />
      {item.body === undefined ? null : (
        <MessageMarkdown threadRef={{ environmentId, threadId: item.threadId }} text={item.body} />
      )}
      {outcome === null ? null : (
        <RequestOutcome icon={outcome.answered ? "checkmark" : "minus"} label={outcome.label} />
      )}
    </Card>
  );
}
