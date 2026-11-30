import { botDesignCard } from "@t3tools/client-runtime/state/thread-requests";
import type { BotDesignApproval } from "@t3tools/contracts";
import { T, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { PullRequestMarkdown } from "../pull-requests/PullRequestMarkdown";

/** The Bot a `bot_create` approval would make, as the user weighs it. */
export function BotDesignApprovalDetails(props: { readonly design: BotDesignApproval }) {
  const { design } = props;
  const m = useMessages();
  const [soulOpen, setSoulOpen] = useState(false);
  const card = botDesignCard(design, m);
  return (
    <View className="gap-3">
      <View className="flex-row items-center gap-3">
        <View
          className="size-11 items-center justify-center rounded-full"
          style={{ backgroundColor: design.color }}
        >
          <Text className="font-t3-bold text-lg text-white">{card.initial}</Text>
        </View>
        <View className="flex-1">
          <Text className="font-t3-bold text-lg text-foreground" numberOfLines={1}>
            {design.name}
          </Text>
          <Text className="font-sans text-sm text-foreground-muted" numberOfLines={1}>
            {card.subtitle}
          </Text>
        </View>
      </View>
      {card.job ? (
        <Text
          numberOfLines={3}
          className={`font-sans text-base leading-normal ${design.soul ? "text-foreground" : "text-foreground-muted"}`}
        >
          {card.job}
        </Text>
      ) : null}
      <View
        className={`gap-1.5 rounded-xl px-3 py-2.5 ${card.alarming ? "border border-warning-border bg-warning" : "bg-subtle"}`}
      >
        <AccessLine alarming={card.alarming}>
          <Text
            className={`font-t3-bold ${card.alarming ? "text-warning-foreground" : "text-foreground"}`}
          >
            {card.access.label}
          </Text>{" "}
          {card.access.description}
        </AccessLine>
        {card.warnings.map((warning) => (
          <AccessLine key={warning.key} alarming>
            {warning.text}
          </AccessLine>
        ))}
      </View>
      <View className="gap-2">
        {card.toolGroups.map((group) => (
          <View key={group.label} className="flex-row items-start gap-3">
            <Text
              className="min-w-16 shrink-0 pt-1 font-sans text-xs text-foreground-muted"
              numberOfLines={1}
            >
              {group.label}
            </Text>
            <View className="flex-1 flex-row flex-wrap gap-1.5">
              {group.tools.map((tool) => (
                <Text
                  key={tool}
                  className="rounded-full border border-border px-2.5 py-1 font-mono text-xs text-foreground"
                >
                  {tool}
                </Text>
              ))}
            </View>
          </View>
        ))}
      </View>
      <Text className="font-sans text-xs text-foreground-muted">{card.footer}</Text>
      {design.soul ? (
        <View className="gap-2 border-t border-border pt-2">
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: soulOpen }}
            className="flex-row items-center gap-1"
            onPress={() => setSoulOpen((open) => !open)}
          >
            <Text className="font-t3-bold text-sm text-primary">
              {soulOpen ? <T>Hide SOUL</T> : <T>Read full SOUL</T>}
            </Text>
            <SymbolView
              name={soulOpen ? "chevron.up" : "chevron.down"}
              size={12}
              tintColorClassName="accent-primary"
              type="monochrome"
            />
          </Pressable>
          {soulOpen ? (
            <ScrollView
              className="max-h-72 rounded-xl border border-border px-3"
              nestedScrollEnabled
            >
              <PullRequestMarkdown markdown={design.soul} />
            </ScrollView>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function AccessLine(props: { readonly alarming: boolean; readonly children: React.ReactNode }) {
  return (
    <View className="flex-row gap-2">
      {props.alarming ? (
        <SymbolView
          name="exclamationmark.triangle"
          size={15}
          tintColorClassName="accent-warning-foreground"
          type="monochrome"
        />
      ) : null}
      <Text className="flex-1 font-sans text-sm leading-normal text-foreground">
        {props.children}
      </Text>
    </View>
  );
}
