import {
  botChangeCard,
  botProposalCard,
  botProposalChanges,
  botProposalState,
  type BotProposalItem,
} from "@t3tools/client-runtime/bot-proposal";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { ApprovalTextPart } from "@t3tools/client-runtime/state/thread-requests";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  BOT_DEFAULT_COLOR,
  type EnvironmentId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2RuntimeRequest,
  type ProviderApprovalBotChange,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react-native";
import { type ReactNode, useState } from "react";
import { AccessibilityInfo, Pressable, View, type ColorValue } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { cn } from "../../lib/cn";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import type { MarkdownLinkHandlers } from "./ThreadFeed";
import { useServerConfigs } from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { BotAvatar } from "../bots/BotAvatar";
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
  readonly linkHandlers: MarkdownLinkHandlers | undefined;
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
      onAnswered={() => setAnswered(true)}
      linkHandlers={props.linkHandlers}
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

function WaitingBotProposal(props: {
  readonly environmentId: EnvironmentId;
  readonly item: BotProposalItem;
  readonly request: OrchestrationV2RuntimeRequest;
  readonly recordError: string | null;
  readonly actionable: boolean;
  readonly onAnswered: () => void;
  readonly linkHandlers: MarkdownLinkHandlers | undefined;
}) {
  const { environmentId, item, request } = props;
  const m = useMessages();
  const gt = useGT();
  const markdownStyles = useMarkdownPreviewStyles();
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
            gt`Could not send your answer.`,
        );
      }
      return;
    }
    if (action === "create") setCreatedFrom({ outcome: request.botDesign });
    props.onAnswered();
  };

  return (
    <BotCard
      avatar={<BotInitial color={design.color} initial={card.initial} />}
      name={design.name}
      role={card.role}
      lead={card.job}
      error={error}
      facts={card.facts}
      changes={changes}
      busy={busy}
      dismiss={
        props.actionable
          ? {
              label: gt({ context: "verb, hides a card the agent asked" })`Hide`,
              onPress: () => void send("hide"),
            }
          : undefined
      }
      primary={
        props.actionable
          ? {
              label: gt({ context: "creates a proposed Bot" })`Create`,
              onPress: () => void send("create"),
            }
          : undefined
      }
      note={
        card.replacesPrimary ? (
          <Text className="font-sans text-xs text-foreground">
            <T>Replaces your primary Bot.</T>
          </Text>
        ) : null
      }
      details={
        <>
          <View className="flex-row gap-3">
            <Text className="w-24 font-sans text-xs text-foreground-muted">{card.tools.label}</Text>
            <Text className="flex-1 font-sans text-xs text-foreground" selectable>
              {card.tools.value}
            </Text>
          </View>
          {card.soul !== "" ? (
            <SelectableMarkdownText
              markdown={card.soul}
              textStyle={markdownStyles.nativeTextStyle}
              {...props.linkHandlers}
            />
          ) : null}
        </>
      }
    />
  );
}

/** A Bot's card: who it is, what it does, and the one answer it waits on. */
function BotCard(props: {
  readonly eyebrow?: ReactNode;
  readonly avatar: ReactNode;
  readonly name: string;
  readonly role: string;
  readonly lead?: string;
  readonly error: ReactNode;
  readonly facts: ReadonlyArray<{ readonly label: string; readonly value: ReactNode }>;
  readonly changes: string | null;
  readonly note?: ReactNode;
  readonly busy: boolean;
  readonly dismiss: { readonly label: string; readonly onPress: () => void } | undefined;
  readonly primary: { readonly label: string; readonly onPress: () => void } | undefined;
  readonly details: ReactNode;
  /** Details start open when the answer rests on them. */
  readonly detailsOpen?: boolean;
}) {
  const [open, setOpen] = useState(props.detailsOpen === true);
  return (
    <View className="mb-3 gap-3 rounded-[20px] border border-border bg-card-alt p-4">
      {props.eyebrow}
      <View className="flex-row items-start gap-3">
        {props.avatar}
        <View className="flex-1">
          <Text className="font-t3-bold text-base text-foreground" numberOfLines={1}>
            {props.name}
          </Text>
          <Text className="font-sans text-sm text-foreground-muted" numberOfLines={1}>
            {props.role}
          </Text>
        </View>
        {props.dismiss ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={props.dismiss.label}
            accessibilityHint={props.name}
            disabled={props.busy}
            hitSlop={12}
            onPress={props.dismiss.onPress}
          >
            <SymbolView
              name="xmark"
              size={13}
              tintColorClassName="accent-icon-subtle"
              type="monochrome"
            />
          </Pressable>
        ) : null}
      </View>
      {props.lead === undefined ? null : (
        <Text
          numberOfLines={open ? undefined : 3}
          className="font-sans text-sm leading-normal text-foreground-secondary"
        >
          {props.lead}
        </Text>
      )}
      {props.error ? (
        <Text accessibilityRole="alert" className="font-sans text-sm text-danger-foreground">
          {props.error}
        </Text>
      ) : null}
      {props.facts.length === 0 ? null : (
        <View className="gap-1">
          {props.facts.map((fact) => (
            <View key={fact.label} className="flex-row gap-3">
              <Text className="w-24 font-sans text-xs text-foreground-muted">{fact.label}</Text>
              <Text className="flex-1 font-sans text-xs text-foreground" selectable>
                {fact.value}
              </Text>
            </View>
          ))}
        </View>
      )}
      {props.note}
      {props.changes !== null ? (
        <Text className="font-sans text-xs text-primary">{props.changes}</Text>
      ) : null}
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
        {props.primary ? (
          <Button
            label={props.primary.label}
            accessibilityHint={props.name}
            size="compact"
            tone="primary"
            disabled={props.busy}
            onPress={props.primary.onPress}
          />
        ) : null}
      </View>
      {open ? <View className="gap-2 border-t border-border pt-3">{props.details}</View> : null}
    </View>
  );
}

/** A `bot_update` waiting on the user, drawn as the card of the Bot it changes. */
export function BotChangeApprovalCard(props: {
  readonly eyebrow?: ReactNode;
  readonly environmentId: EnvironmentId;
  readonly change: ProviderApprovalBotChange;
  readonly busy: boolean;
  /** Absent when this client cannot answer. */
  readonly onRespond: ((decision: "accept" | "decline") => void) | undefined;
  readonly error: ReactNode;
}) {
  const m = useMessages();
  const gt = useGT();
  const card = botChangeCard(props.change, m);
  const { onRespond } = props;
  return (
    <BotCard
      eyebrow={props.eyebrow}
      avatar={
        card.avatar === null ? (
          <BotInitial color={undefined} initial={card.name.charAt(0)} />
        ) : (
          <BotAvatar
            icon={card.avatar.icon}
            color={card.avatar.color}
            owner={{ environmentId: props.environmentId, bot: { id: card.avatar.id } }}
            size="lg"
          />
        )
      }
      name={card.name}
      role={card.role}
      error={props.error}
      facts={card.facts.map((fact) => ({
        label: fact.label,
        value: <ShownParts parts={fact.parts} />,
      }))}
      changes={card.changes}
      busy={props.busy}
      detailsOpen={card.documents.length > 0}
      dismiss={
        onRespond
          ? {
              label: gt({ context: "verb, rejects the approval request" })`Decline`,
              onPress: () => onRespond("decline"),
            }
          : undefined
      }
      primary={onRespond ? { label: gt`Approve`, onPress: () => onRespond("accept") } : undefined}
      details={card.documents.map((document) => (
        <View key={document.label} className="gap-1">
          <Text className="font-sans text-xs text-foreground-muted">{document.label}</Text>
          {document.hunks.map((hunk, hunkIndex) => (
            // oxlint-disable-next-line react/no-array-index-key -- hunks never reorder
            <View key={hunkIndex} className="rounded-lg border border-border py-1">
              {hunk.map((line, lineIndex) => (
                <Text
                  // oxlint-disable-next-line react/no-array-index-key -- lines never reorder and two may read alike
                  key={lineIndex}
                  selectable
                  className={cn("px-2 font-mono text-xs leading-5", DIFF_LINE_CLASS[line.type])}
                >
                  {DIFF_LINE_MARK[line.type]}
                  <ShownParts parts={line.parts} />
                </Text>
              ))}
            </View>
          ))}
        </View>
      ))}
    />
  );
}

const DIFF_LINE_MARK = { kept: "  ", added: "+ ", removed: "- " } as const;
const DIFF_LINE_CLASS = {
  kept: "text-foreground-muted",
  added: "bg-adaptive-emerald-500-a12-a16 text-adaptive-emerald-600-400",
  removed: "bg-danger/15 text-danger-foreground",
} as const;

function ShownParts(props: { readonly parts: ReadonlyArray<ApprovalTextPart> }) {
  return props.parts.map((part, index) =>
    part.named ? (
      // oxlint-disable-next-line react/no-array-index-key -- parts never reorder and two may read alike
      <Text key={index} className="text-warning-foreground">
        {part.text}
      </Text>
    ) : (
      part.text
    ),
  );
}
