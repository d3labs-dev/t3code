import { useAtomValue } from "@effect/atom-react";
import {
  pendingRuntimeRequestIds,
  waitingCards,
  waitingCardTitle,
} from "@t3tools/client-runtime/state/thread-requests";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { type ReactNode, useState } from "react";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { environmentThreadDetails } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { useTheme } from "../../ui/theme.ts";
import { RequestAsker } from "../bots/RequestAsker.tsx";
import { AgentRequestCard } from "./AgentRequestCards.tsx";
import { CardSourceContext, useCardMaxHeight } from "./RequestCards.tsx";

const NOOP_SELECT = () => {};
const DOCK_LAYOUT = {};

/**
 * The oldest card waiting on the user, above the composer. Folded, it stays folded until the user
 * opens it or the next card takes its place.
 */
export function WaitingRequestCard({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const theme = useTheme();
  const m = useMessages();
  const projection = useAtomValue(environmentThreadDetails.quietThreadAtom(threadRef))?.projection;
  const [foldedId, setFoldedId] = useState<string | null>(null);
  const cards = waitingCards(
    projection?.visibleTurnItems ?? [],
    pendingRuntimeRequestIds(projection?.runtimeRequests ?? []),
  );
  const card = cards[0];
  if (card === undefined) return null;
  const { item } = card;
  const folded = foldedId === item.id;
  const waiting =
    cards.length > 1 ? (
      <Text fontSize={12} color={theme.muted}>
        {m(msg`${{ count: cards.length }} waiting`)}
      </Text>
    ) : null;

  if (folded) {
    return (
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          height: 44,
          paddingLeft: 14,
          paddingRight: 14,
          borderWidth: 1,
        }}
        style={{ background: theme.cardAlt, borderColor: theme.border, cornerRadius: 22 }}
      >
        <RequestAsker threadRef={threadRef} />
        <Text fontSize={14} color={theme.foreground} numberOfLines={1} layout={{ flex: 1 }}>
          {waitingCardTitle(item)}
        </Text>
        {waiting}
        <Icon name="chevron.up" size={12} color={theme.icon} />
        <MenuOverlay
          items={[]}
          onSelect={NOOP_SELECT}
          accessibilityTitle={m(msg("Expand the card"))}
          onPress={() => setFoldedId(null)}
        />
      </View>
    );
  }
  return (
    <CardSourceContext.Provider
      value={
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 28 }}>
          <View layout={{ flex: 1, flexDirection: "row" }}>
            <RequestAsker threadRef={threadRef} />
          </View>
          {waiting}
          <Icon name="chevron.down" size={12} color={theme.icon} />
          <MenuOverlay
            items={[]}
            onSelect={NOOP_SELECT}
            accessibilityTitle={m(msg("Collapse the card"))}
            onPress={() => setFoldedId(item.id)}
          />
        </View>
      }
    >
      <ScreenBound key={item.id}>
        <AgentRequestCard
          environmentId={threadRef.environmentId}
          projectedItem={card}
          layout={DOCK_LAYOUT}
        />
      </ScreenBound>
    </CardSourceContext.Provider>
  );
}

function ScreenBound(props: { readonly children: ReactNode }) {
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="never"
      isNestedScrollingEnabled
      layout={{ flex: undefined, maxHeight: useCardMaxHeight() }}
    >
      <ScrollViewContent>{props.children}</ScrollViewContent>
    </ScrollView>
  );
}
