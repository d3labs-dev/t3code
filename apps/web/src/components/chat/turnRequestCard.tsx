import type { BotProposalRow } from "@t3tools/client-runtime/bot-proposal";
import type { ThreadStructureVisibleTurnItem } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId } from "@t3tools/contracts";

import { BotProposalCards } from "./BotProposalCards";
import { CardRequestCard } from "./CardRequestCard";
import { FeedbackRequestCard } from "./FeedbackRequestCard";
import { HandoffRequestCard } from "./HandoffRequestCard";
import { LinkRequestCard } from "./LinkRequestCard";
import { SecretRequestCard } from "./SecretRequestCard";

type RequestCardRow = Pick<ThreadStructureVisibleTurnItem, "item" | "visibility">;

/** A request item's card, in the timeline or above the composer; null for any other item. */
export function turnRequestCard(
  environmentId: EnvironmentId,
  cwd: string | undefined,
  row: RequestCardRow,
  botProposals?: ReadonlyArray<Pick<BotProposalRow, "item" | "visibility">>,
) {
  const { item, visibility } = row;
  switch (item.type) {
    case "secret_request":
      return (
        <SecretRequestCard environmentId={environmentId} item={item} visibility={visibility} />
      );
    case "feedback_request":
      return (
        <FeedbackRequestCard environmentId={environmentId} item={item} visibility={visibility} />
      );
    case "card_request":
      return (
        <CardRequestCard
          environmentId={environmentId}
          cwd={cwd}
          item={item}
          visibility={visibility}
        />
      );
    case "bot_design_request":
      return (
        <BotProposalCards
          environmentId={environmentId}
          cwd={cwd}
          proposals={botProposals ?? [{ item, visibility }]}
        />
      );
    case "handoff_request":
      return (
        <HandoffRequestCard environmentId={environmentId} item={item} visibility={visibility} />
      );
    case "link_request":
      return <LinkRequestCard environmentId={environmentId} item={item} visibility={visibility} />;
    default:
      return null;
  }
}
