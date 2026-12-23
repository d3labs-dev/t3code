import { cardOutcome, type CardRequestItem } from "@t3tools/client-runtime/card-request";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useMessages } from "gt-react";

import ChatMarkdown from "../ChatMarkdown";
import { RequestCardFrame, RequestCardOutcome, useRuntimeRequest } from "./RequestCard";

/** A card in the timeline. While it waits on the user, the composer asks it as a question instead. */
export function CardRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string | undefined;
  readonly item: CardRequestItem;
}) {
  const { item, environmentId } = props;
  const messages = useMessages();
  const request = useRuntimeRequest(environmentId, item.threadId, item.requestId);
  const outcome =
    request === null || request.status === "pending" ? null : cardOutcome(item, request, messages);
  return (
    <RequestCardFrame
      environmentId={environmentId}
      threadId={item.threadId}
      itemType={item.type}
      title={item.title}
    >
      {item.body === undefined ? null : (
        <ChatMarkdown
          text={item.body}
          cwd={props.cwd}
          threadRef={{ environmentId, threadId: item.threadId }}
        />
      )}
      {outcome === null ? null : (
        <RequestCardOutcome answered={outcome.answered}>{outcome.label}</RequestCardOutcome>
      )}
    </RequestCardFrame>
  );
}
