import type { ThreadStructureVisibleTurnItem } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId } from "@t3tools/contracts";
import type { ColorValue } from "react-native";

import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { BotProposalCard } from "./BotProposalCard";
import { CardRequestCard } from "./CardRequestCard";
import { FeedbackRequestCard } from "./FeedbackRequestCard";
import { HandoffRequestCard } from "./HandoffRequestCard";
import { LinkRequestCard } from "./LinkRequestCard";
import { SecretRequestCard } from "./SecretRequestCard";
import type { MarkdownLinkHandlers } from "./ThreadFeed";

/** A request item's card, in the feed or above the composer; null for any other item. */
export function threadRequestCard(
  environmentId: EnvironmentId,
  projectedItem: Pick<ThreadStructureVisibleTurnItem, "item" | "visibility">,
  iconColor: ColorValue,
  linkHandlers: MarkdownLinkHandlers | undefined,
) {
  const { item, visibility } = projectedItem;
  const card = { environmentId, visibility, iconColor };
  switch (item.type) {
    case "secret_request":
      return <SecretRequestCard {...card} item={item} />;
    case "feedback_request":
      return <FeedbackRequestCard {...card} item={item} />;
    case "card_request":
      return <CardRequestCard {...card} item={item} linkHandlers={linkHandlers} />;
    case "bot_design_request":
      return <BotProposalCard {...card} item={item} linkHandlers={linkHandlers} />;
    case "handoff_request":
      return (
        <HandoffRequestCard
          environmentId={environmentId}
          projectedItem={projectedItem}
          iconColor={iconColor}
        />
      );
    case "link_request":
      return <LinkRequestCard {...card} item={item} />;
    default:
      return null;
  }
}

/** The waiting card above the composer, which reads its icon color here, outside the feed. */
export function WaitingRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly projectedItem: Pick<ThreadStructureVisibleTurnItem, "item" | "visibility">;
}) {
  const iconColor = useUniwindTheme()["--color-icon-subtle"];
  return threadRequestCard(props.environmentId, props.projectedItem, iconColor, undefined);
}
