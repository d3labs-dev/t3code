import { botDesignCard } from "@t3tools/client-runtime/state/thread-requests";
import type { BotDesignApproval } from "@t3tools/contracts";
import { T, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";

/** The Bot a `bot_create` approval would make: who it is up front, everything else on request. */
export function BotDesignApprovalDetails(props: { readonly design: BotDesignApproval }) {
  const { design } = props;
  const m = useMessages();
  const [open, setOpen] = useState(false);
  const card = botDesignCard(design, m);
  return (
    <View className="gap-2">
      <View className="flex-row items-center gap-3">
        <View
          className="size-10 items-center justify-center rounded-full"
          style={{ backgroundColor: design.color }}
        >
          <Text className="font-t3-bold text-base text-white">{card.initial}</Text>
        </View>
        <View className="flex-1">
          <Text className="font-t3-bold text-base text-foreground" numberOfLines={1}>
            {design.name}
          </Text>
          <Text className="font-sans text-sm text-foreground-muted" numberOfLines={1}>
            {card.role}
          </Text>
        </View>
      </View>
      {card.job ? (
        <Text
          numberOfLines={3}
          className="font-sans text-sm leading-normal text-foreground-secondary"
        >
          {card.job}
        </Text>
      ) : null}
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        className="flex-row items-center gap-1 self-start py-1"
        onPress={() => setOpen((value) => !value)}
      >
        <Text className="font-sans text-sm text-foreground-muted">
          <T>Details</T>
        </Text>
        <SymbolView
          name={open ? "chevron.up" : "chevron.down"}
          size={12}
          tintColorClassName="accent-foreground-muted"
          type="monochrome"
        />
      </Pressable>
      {open ? (
        <View className="gap-2">
          <Text selectable className="font-sans text-xs leading-normal text-foreground-muted">
            {card.details.join("\n")}
          </Text>
          {design.soul ? (
            <Text selectable className="font-sans text-xs leading-normal text-foreground">
              {design.soul}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
