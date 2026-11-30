import {
  botAccessWarningMessage,
  botDesignAccess,
  botDesignJob,
  botDesignToolGroups,
} from "@t3tools/client-runtime/state/thread-requests";
import { botAccessWarnings, type BotDesignApproval } from "@t3tools/contracts";
import { formatModelSlugName } from "@t3tools/shared/model";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { PullRequestMarkdown } from "../pull-requests/PullRequestMarkdown";

/** The Bot a `bot_create` approval would make, as the user weighs it. */
export function BotDesignApprovalDetails(props: { readonly design: BotDesignApproval }) {
  const { design } = props;
  const m = useMessages();
  const gt = useGT();
  const [soulOpen, setSoulOpen] = useState(false);
  const job = botDesignJob(design.soul);
  const access = botDesignAccess(design.runtimeMode, m);
  const warnings = botAccessWarnings(design);
  const alarming = design.runtimeMode === "full-access" || warnings.length > 0;
  const footer = [
    formatModelSlugName(design.model),
    design.mcpServers.length === 0 ? gt("no MCP servers") : design.mcpServers.join(", "),
    ...(design.isPrimary ? [gt("replaces your primary Bot")] : []),
  ];
  return (
    <View className="gap-3">
      <View className="flex-row items-center gap-3">
        <View className="size-10 items-center justify-center rounded-full bg-subtle">
          <Text className="font-t3-bold text-base text-foreground-secondary">
            {design.name.charAt(0).toUpperCase()}
          </Text>
        </View>
        <View className="flex-1">
          <Text className="font-t3-bold text-lg text-foreground" numberOfLines={1}>
            {design.name}
          </Text>
          <Text className="font-sans text-sm text-foreground-muted" numberOfLines={1}>
            {design.role === "" ? gt("new Bot") : gt("{role} · new Bot", { role: design.role })}
          </Text>
        </View>
      </View>
      {job ? (
        <Text selectable className="font-sans text-base leading-normal text-foreground">
          {job}
        </Text>
      ) : null}
      <View
        className={`gap-1.5 rounded-xl px-3 py-2.5 ${alarming ? "bg-warning/20" : "bg-subtle"}`}
      >
        <AccessLine alarming={alarming}>
          <Text className="font-t3-bold text-warning-foreground">{access.label}</Text>{" "}
          {access.description}
        </AccessLine>
        {warnings.map((warning) => (
          <AccessLine key={warning.kind === "reaches" ? warning.server : warning.kind} alarming>
            {botAccessWarningMessage(warning, m)}
          </AccessLine>
        ))}
      </View>
      <View className="gap-2">
        {botDesignToolGroups(design.tools, m).map((group) => (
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
      <Text className="font-sans text-xs text-foreground-muted">{footer.join(" · ")}</Text>
      {design.soul ? (
        <View className="gap-2 border-t border-border pt-2">
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: soulOpen }}
            onPress={() => setSoulOpen((open) => !open)}
          >
            <Text className="font-t3-bold text-sm text-primary">
              {soulOpen ? <T>Hide SOUL</T> : <T>Read full SOUL</T>}
            </Text>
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
          name={{ ios: "exclamationmark.triangle", android: "error" }}
          size={14}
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
