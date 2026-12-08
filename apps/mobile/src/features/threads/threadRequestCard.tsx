import type { ThreadStructureVisibleTurnItem } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId } from "@t3tools/contracts";
import { waitingCardTitle } from "@t3tools/client-runtime/state/thread-requests";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View, type ColorValue } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";

import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { BotProposalCard } from "./BotProposalCard";
import { CardRequestCard } from "./CardRequestCard";
import { FeedbackRequestCard } from "./FeedbackRequestCard";
import { HandoffRequestCard } from "./HandoffRequestCard";
import { LinkRequestCard } from "./LinkRequestCard";
import { useAskingBot } from "./RequestCard";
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

/**
 * The waiting card above the composer. It collapses to one line and stays collapsed until the user
 * expands it or the next card docks. It reads its icon color here, outside the feed.
 */
export function WaitingRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly projectedItem: Pick<ThreadStructureVisibleTurnItem, "item" | "visibility">;
  readonly waitingCount: number;
}) {
  const gt = useGT();
  const { item } = props.projectedItem;
  const iconColor = useUniwindTheme()["--color-icon-subtle"];
  const asker = useAskingBot(props.environmentId, item.threadId)?.bot.name ?? gt`Agent`;
  const [collapsedKey, setCollapsedKey] = useState<string | null>(null);
  if (collapsedKey === item.id) {
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Expand the card`}
        onPress={() => setCollapsedKey(null)}
        className="min-h-11 flex-row items-center gap-2 rounded-full border border-border bg-card-alt py-1.5 pl-4 pr-3 active:opacity-70"
      >
        <Text className="font-sans text-xs text-foreground-secondary">{asker}</Text>
        <Text className="flex-1 font-sans text-sm text-foreground" numberOfLines={1}>
          {waitingCardTitle(item)}
        </Text>
        {props.waitingCount > 1 ? (
          <Text className="font-sans text-xs text-foreground-muted">
            {gt`${{ count: props.waitingCount }} waiting`}
          </Text>
        ) : null}
        <SymbolView name="chevron.up" size={12} tintColor={iconColor} type="monochrome" />
      </Pressable>
    );
  }
  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Collapse the card`}
        onPress={() => setCollapsedKey(item.id)}
        hitSlop={8}
        className="z-10 -mb-3 h-6 w-10 items-center justify-center self-center rounded-full border border-border bg-card-alt active:opacity-70"
      >
        <SymbolView name="chevron.down" size={12} tintColor={iconColor} type="monochrome" />
      </Pressable>
      {threadRequestCard(props.environmentId, props.projectedItem, iconColor, undefined)}
    </View>
  );
}
