import {
  botProposalCard,
  botProposalChanges,
  botProposalState,
  type BotProposalItem,
} from "@t3tools/client-runtime/bot-proposal";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  BOT_DEFAULT_COLOR,
  type EnvironmentId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2RuntimeRequest,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { AccessibilityInfo, Pressable, View, type ColorValue } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { cn } from "../../lib/cn";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import { useServerConfigs } from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { resolveBotAccentColor } from "../bots/botAvatarPaint";
import { useAtomCommand } from "../../state/use-atom-command";
import { useMarkdownPreviewStyles } from "../files/FileMarkdownPreview";
import { useRuntimeRequest } from "./RequestCard";

/** A Bot proposed with `bot_create`, one card per Bot in a single column. */
export function BotProposalCard(props: {
  readonly environmentId: EnvironmentId;
  readonly item: BotProposalItem;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
  readonly iconColor: ColorValue;
}) {
  const { environmentId, item } = props;
  const request = useRuntimeRequest(environmentId, item.threadId, item.requestId);
  const [answered, setAnswered] = useState(false);
  const state = botProposalState(request);
  if (state === null || request === null) return null;
  if (state.type !== "waiting") {
    return (
      <AnsweredBotProposal
        item={item}
        created={state.type === "created"}
        focus={answered}
        iconColor={props.iconColor}
      />
    );
  }
  return (
    <WaitingBotProposal
      environmentId={environmentId}
      item={item}
      request={request}
      recordError={state.error}
      actionable={props.visibility === "local"}
      iconColor={props.iconColor}
      onAnswered={() => setAnswered(true)}
    />
  );
}

function BotInitial(props: {
  readonly color: string | undefined;
  readonly initial: string;
  readonly small?: boolean;
}) {
  const { colors } = useControlTheme();
  return (
    <View
      className={cn("items-center justify-center rounded-full", props.small ? "size-7" : "size-10")}
      style={{
        backgroundColor: resolveBotAccentColor(
          props.color ?? BOT_DEFAULT_COLOR,
          colors["--color-primary"],
        ),
      }}
    >
      <Text className={cn("font-t3-bold text-white", props.small ? "text-xs" : "text-base")}>
        {props.initial}
      </Text>
    </View>
  );
}

function AnsweredBotProposal(props: {
  readonly item: BotProposalItem;
  readonly created: boolean;
  readonly focus: boolean;
  readonly iconColor: ColorValue;
}) {
  const m = useMessages();
  const { design } = props.item;
  const card = botProposalCard(design, m);
  return (
    <View
      accessible
      ref={
        props.focus
          ? (node) => {
              if (node) AccessibilityInfo.sendAccessibilityEvent(node, "focus");
            }
          : undefined
      }
      className="mb-3 flex-row items-center gap-2.5 rounded-[20px] border border-border bg-subtle px-3 py-3"
    >
      <BotInitial color={design.color} initial={card.initial} small />
      <Text className="shrink font-t3-bold text-sm text-foreground" numberOfLines={1}>
        {design.name}
      </Text>
      <Text className="shrink-2 font-sans text-sm text-foreground-muted" numberOfLines={1}>
        {card.role}
      </Text>
      <View className="ml-auto shrink-0 flex-row items-center gap-1">
        {props.created ? (
          <SymbolView name="checkmark" size={12} tintColor={props.iconColor} type="monochrome" />
        ) : null}
        <Text className="font-sans text-xs text-foreground-muted">
          {props.created ? <T>Created</T> : <T>Hidden</T>}
        </Text>
      </View>
    </View>
  );
}

const SOUL_CLAMP_CHARACTERS = 400;

function WaitingBotProposal(props: {
  readonly environmentId: EnvironmentId;
  readonly item: BotProposalItem;
  readonly request: OrchestrationV2RuntimeRequest;
  readonly recordError: string | null;
  readonly actionable: boolean;
  readonly iconColor: ColorValue;
  readonly onAnswered: () => void;
}) {
  const { environmentId, item, request } = props;
  const m = useMessages();
  const gt = useGT();
  const markdownStyles = useMarkdownPreviewStyles();
  const [open, setOpen] = useState(false);
  const [fullSoul, setFullSoul] = useState(false);
  const [sending, setSending] = useState(false);
  // The ack can arrive before the record update, so Create stays busy until the record changes.
  const [createdFrom, setCreatedFrom] = useState<{
    readonly outcome: OrchestrationV2RuntimeRequest["botDesign"];
  } | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const create = useAtomCommand(threadEnvironment.createProposedBot, { reportFailure: false });
  const dismiss = useAtomCommand(threadEnvironment.dismissRequest, { reportFailure: false });
  const { design } = item;
  const providers = useServerConfigs().get(props.environmentId)?.providers;
  const card = botProposalCard(design, m, providers);
  const changes = botProposalChanges(item.changedFields, m);
  const creating = createdFrom !== null && createdFrom.outcome === request.botDesign;
  const busy = sending || creating;
  const error = sendError ?? (creating ? null : props.recordError);
  const soulClamped = !fullSoul && card.soul.length > SOUL_CLAMP_CHARACTERS;
  const input = { threadId: item.threadId, requestId: item.requestId };

  const send = async (action: "create" | "hide") => {
    setSending(true);
    setSendError(null);
    const result = await (action === "create" ? create : dismiss)({ environmentId, input }).finally(
      () => setSending(false),
    );
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        setSendError(
          errorDisplayMessage(squashAtomCommandFailure(result), m) ??
            gt("Could not send your answer."),
        );
      }
      return;
    }
    if (action === "create") setCreatedFrom({ outcome: request.botDesign });
    props.onAnswered();
  };

  return (
    <View className="mb-3 gap-3 rounded-[20px] border border-border bg-card-alt p-4">
      <View className="flex-row items-start gap-3">
        <BotInitial color={design.color} initial={card.initial} />
        <View className="flex-1">
          <Text className="font-t3-bold text-base text-foreground" numberOfLines={1}>
            {design.name}
          </Text>
          <Text className="font-sans text-sm text-foreground-muted" numberOfLines={1}>
            {card.role}
          </Text>
        </View>
        {props.actionable ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt("Hide", { $context: "verb, hides a card the agent asked" })}
            accessibilityHint={design.name}
            disabled={busy}
            hitSlop={12}
            onPress={() => void send("hide")}
          >
            <SymbolView name="xmark" size={13} tintColor={props.iconColor} type="monochrome" />
          </Pressable>
        ) : null}
      </View>
      <Text
        numberOfLines={open ? undefined : 3}
        className="font-sans text-sm leading-normal text-foreground-secondary"
      >
        {card.job}
      </Text>
      {error !== null ? (
        <Text accessibilityRole="alert" className="font-sans text-sm text-danger-foreground">
          {error}
        </Text>
      ) : null}
      <View className="gap-1">
        {card.facts.map((fact) => (
          <View key={fact.label} className="flex-row gap-3">
            <Text className="w-24 font-sans text-xs text-foreground-muted">{fact.label}</Text>
            <Text className="flex-1 font-sans text-xs text-foreground" selectable>
              {fact.value}
            </Text>
          </View>
        ))}
      </View>
      {card.replacesPrimary ? (
        <Text className="font-sans text-xs text-foreground">
          <T>Replaces your primary Bot.</T>
        </Text>
      ) : null}
      {changes !== null ? <Text className="font-sans text-xs text-primary">{changes}</Text> : null}
      <View className="flex-row items-center justify-between gap-2">
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
          className="flex-row items-center gap-1 py-1"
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
        {props.actionable ? (
          <Button
            label={gt("Create", { $context: "creates a proposed Bot" })}
            accessibilityHint={design.name}
            size="compact"
            tone="primary"
            disabled={busy}
            onPress={() => void send("create")}
          />
        ) : null}
      </View>
      {open ? (
        <View className="gap-2 border-t border-border pt-3">
          <View className="flex-row gap-3">
            <Text className="w-24 font-sans text-xs text-foreground-muted">{card.tools.label}</Text>
            <Text className="flex-1 font-sans text-xs text-foreground" selectable>
              {card.tools.value}
            </Text>
          </View>
          {card.soul !== "" ? (
            <View className={cn(soulClamped && "max-h-40 overflow-hidden")}>
              <SelectableMarkdownText
                markdown={card.soul}
                textStyle={markdownStyles.nativeTextStyle}
              />
            </View>
          ) : null}
          {card.soul !== "" && soulClamped ? (
            <Pressable accessibilityRole="button" onPress={() => setFullSoul(true)}>
              <Text className="font-sans text-sm text-primary">
                <T>Show full SOUL</T>
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
