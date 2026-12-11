import { cardOutcome } from "@t3tools/client-runtime/card-request";
import type { EnvironmentId, OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts";
import { useMessages } from "gt-react-native";
import type { ColorValue } from "react-native";

import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import { useMarkdownPreviewStyles } from "../files/FileMarkdownPreview";
import type { MarkdownLinkHandlers } from "./ThreadFeed";
import { RequestCardFrame, RequestCardOutcome, useRuntimeRequest } from "./RequestCard";

/** A card in the feed. While it waits on the user, the composer asks it as a question instead. */
export function CardRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly item: Extract<OrchestrationV2ProjectedTurnItem["item"], { type: "card_request" }>;
  readonly iconColor: ColorValue;
  readonly linkHandlers: MarkdownLinkHandlers | undefined;
}) {
  const { item, environmentId } = props;
  const m = useMessages();
  const markdownStyles = useMarkdownPreviewStyles();
  const request = useRuntimeRequest(environmentId, item.threadId, item.requestId);
  const outcome =
    request === null || request.status === "pending" ? null : cardOutcome(item, request, m);
  return (
    <RequestCardFrame
      environmentId={environmentId}
      threadId={item.threadId}
      title={item.title ?? ""}
    >
      {item.body === undefined ? null : (
        <SelectableMarkdownText
          markdown={item.body}
          textStyle={markdownStyles.nativeTextStyle}
          {...props.linkHandlers}
        />
      )}
      {outcome === null ? null : (
        <RequestCardOutcome
          answered={outcome.answered}
          label={outcome.label}
          iconColor={props.iconColor}
        />
      )}
    </RequestCardFrame>
  );
}
