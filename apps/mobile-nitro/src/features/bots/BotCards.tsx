import { useAtomValue } from "@effect/atom-react";
import { botAccentColor, flatBotBody } from "@t3tools/client-runtime/bot-avatar-paint";
import {
  botChangeCard,
  botProposalCard,
  botProposalChanges,
  type BotProposalItem,
  botProposalState,
} from "@t3tools/client-runtime/bot-proposal";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { SavedCardAnswer } from "@t3tools/client-runtime/state/threads";
import type { ApprovalTextPart } from "@t3tools/client-runtime/state/thread-requests";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { BOT_DEFAULT_COLOR, type ProviderApprovalBotChange } from "@t3tools/contracts/bot";
import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2RuntimeRequest,
} from "@t3tools/contracts/orchestrationV2";
import { msg } from "gt-i18n";
import { type ReactNode, useState } from "react";
import { ScrollView, ScrollViewContent, Text, View, type ViewProps } from "nitro-ui-renderer";

import monoFont from "../../assets/fonts/MesloLGS-NF-Regular.ttf";
import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { useWaitingCardAnswer } from "../../state/threadRequests.ts";
import { threadEnvironment } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { MessageMarkdown } from "../thread/MessageMarkdown.tsx";
import { Card, RequestError, RequestNote, useRuntimeRequest } from "../thread/RequestCards.tsx";
import { SavedCardAnswerNote } from "../thread/SavedCardAnswerNote.tsx";
import { BotAvatar } from "./BotAvatar.tsx";

const DOCUMENTS_MAX_HEIGHT = 260;

interface CardAnswer {
  readonly label: string;
  readonly onPress: () => void;
}

/** A Bot proposed with `bot_create`, waiting on the user or answered. */
export function BotProposalCard(props: {
  readonly environmentId: EnvironmentId;
  readonly item: BotProposalItem;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
  readonly layout: ViewProps["layout"];
}) {
  const { environmentId, item } = props;
  const request = useRuntimeRequest(environmentId, item.threadId, item.requestId);
  const state = botProposalState(request);
  if (state === null || request === null) return null;
  return (
    <View layout={props.layout}>
      {state.type === "waiting" ? (
        <WaitingProposal {...props} request={request} recordError={state.error} />
      ) : (
        <AnsweredProposal item={item} created={state.type === "created"} />
      )}
    </View>
  );
}

function AnsweredProposal(props: { readonly item: BotProposalItem; readonly created: boolean }) {
  const theme = useTheme();
  const m = useMessages();
  const { design } = props.item;
  const card = botProposalCard(design, m);
  return (
    <View
      layout={{ flexDirection: "row", alignItems: "center", gap: 10, padding: 12 }}
      style={{ background: theme.subtle, cornerRadius: 20 }}
    >
      <Initial color={design.color} letter={card.initial} size={28} />
      <Text fontSize={14} fontWeight="bold" color={theme.foreground} numberOfLines={1}>
        {design.name}
      </Text>
      <Text fontSize={14} color={theme.muted} numberOfLines={1} layout={{ flex: 1 }}>
        {card.role}
      </Text>
      {props.created ? <Icon name="checkmark" size={12} color={theme.iconSubtle} /> : null}
      <Text fontSize={12} color={theme.muted}>
        {props.created ? m(msg("Created")) : m(msg("Hidden"))}
      </Text>
    </View>
  );
}

function WaitingProposal(props: {
  readonly environmentId: EnvironmentId;
  readonly item: BotProposalItem;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
  readonly request: OrchestrationV2RuntimeRequest;
  readonly recordError: string | null;
}) {
  const { environmentId, item, request } = props;
  const m = useMessages();
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? undefined;
  const [sending, setSending] = useState(false);
  // The answer can arrive before the record changes, so Create stays busy until it does.
  const [createdFrom, setCreatedFrom] = useState<{
    readonly outcome: OrchestrationV2RuntimeRequest["botDesign"];
  } | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const card = botProposalCard(item.design, m, providers);
  const saved = useWaitingCardAnswer(environmentId, item.requestId);
  const creating = createdFrom !== null && createdFrom.outcome === request.botDesign;

  const send = async (action: "create" | "hide") => {
    setSending(true);
    setSendError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      threadEnvironment.answerCard,
      {
        environmentId,
        input: {
          threadId: item.threadId,
          answer: {
            type: action === "create" ? "create-bot" : "dismiss",
            requestId: item.requestId,
          },
        },
      },
      { reportFailure: false },
    );
    setSending(false);
    if (result._tag === "Success") {
      if (action === "create" && !result.value.savedOnDevice)
        setCreatedFrom({ outcome: request.botDesign });
    } else if (!isAtomCommandInterrupted(result)) {
      setSendError(
        errorDisplayMessage(squashAtomCommandFailure(result), mNow) ??
          mNow(msg("Could not send your answer.")),
      );
    }
  };
  const answerable = props.visibility === "local";

  return (
    <BotCard
      face={<Initial color={item.design.color} letter={card.initial} size={40} />}
      name={item.design.name}
      role={card.role}
      lead={card.job}
      problem={sendError ?? (creating ? null : props.recordError)}
      facts={card.facts}
      note={card.replacesPrimary ? m(msg("Replaces your primary Bot.")) : null}
      changes={botProposalChanges(item.changedFields, m)}
      busy={sending || creating || saved !== null}
      saved={saved}
      decline={
        answerable
          ? {
              label: m(msg({ context: "verb, hides a card the agent asked" })`Hide`),
              onPress: () => void send("hide"),
            }
          : null
      }
      accept={
        answerable
          ? {
              label: m(msg({ context: "creates a proposed Bot" })`Create`),
              onPress: () => void send("create"),
            }
          : null
      }
      details={
        card.soul === "" ? null : (
          <MessageMarkdown
            threadRef={{ environmentId, threadId: item.threadId }}
            workspaceRoot={null}
            text={card.soul}
          />
        )
      }
    />
  );
}

/** A change to a Bot, its SOUL, the TEAM or a SKILL, waiting on the user. */
export function BotChangeCard(props: {
  readonly environmentId: EnvironmentId;
  readonly change: ProviderApprovalBotChange;
  /** Why this phone cannot answer, or null when it can. */
  readonly problem: string | null;
  readonly busy: boolean;
  readonly saved: SavedCardAnswer | null;
  readonly onRespond: (decision: "accept" | "decline") => void;
}) {
  const m = useMessages();
  const { environmentId, onRespond } = props;
  const card = botChangeCard(props.change, m);
  const documents = card.documents.filter((document) => document.hunks.length > 0);
  const answerable = props.problem === null;
  return (
    <BotCard
      face={
        card.avatar === null ? (
          <Initial color={undefined} letter={card.name.charAt(0)} size={40} />
        ) : (
          <BotAvatar environmentId={environmentId} bot={card.avatar} size={40} />
        )
      }
      name={card.name}
      role={card.role}
      problem={props.problem}
      facts={card.facts.map(({ label, parts }) => ({ label, value: textOf(parts) }))}
      changes={card.changes}
      busy={props.busy}
      saved={props.saved}
      decline={
        answerable
          ? {
              label: m(msg({ context: "verb, rejects the approval request" })`Decline`),
              onPress: () => onRespond("decline"),
            }
          : null
      }
      accept={answerable ? { label: m(msg("Approve")), onPress: () => onRespond("accept") } : null}
      details={
        documents.length === 0 ? null : (
          <ScrollView
            contentInsetAdjustmentBehavior="never"
            isNestedScrollingEnabled
            layout={{ flex: undefined, maxHeight: DOCUMENTS_MAX_HEIGHT }}
          >
            <ScrollViewContent layout={{ gap: 10 }}>
              {documents.map((document) => (
                <DocumentDiff key={document.label} {...document} />
              ))}
            </ScrollViewContent>
          </ScrollView>
        )
      }
      detailsOpen
    />
  );
}

const textOf = (parts: ReadonlyArray<ApprovalTextPart>) => parts.map(({ text }) => text).join("");

type ChangedDocument = ReturnType<typeof botChangeCard>["documents"][number];

const DIFF_MARK = { kept: "  ", added: "+ ", removed: "- " } as const;

function DocumentDiff({ label, hunks }: ChangedDocument) {
  const theme = useTheme();
  const lines = {
    kept: { color: theme.muted, background: undefined },
    added: { color: theme.done, background: `${theme.done}1f` },
    removed: { color: theme.danger, background: theme.dangerBackground },
  } as const;
  return (
    <View layout={{ gap: 4 }}>
      <Text fontSize={12} color={theme.muted}>
        {label}
      </Text>
      {hunks.map((hunk, hunkIndex) => (
        <View
          // oxlint-disable-next-line react/no-array-index-key -- hunks never reorder
          key={hunkIndex}
          layout={{ paddingTop: 4, paddingBottom: 4, borderWidth: 1, overflow: "hidden" }}
          style={{ borderColor: theme.border, cornerRadius: 10 }}
        >
          {hunk.map((line, lineIndex) => {
            const { color, background } = lines[line.type];
            return (
              <View
                // oxlint-disable-next-line react/no-array-index-key -- lines never reorder and two may read alike
                key={lineIndex}
                layout={{ paddingLeft: 8, paddingRight: 8 }}
                {...(background === undefined ? {} : { style: { background } })}
              >
                <Text font={monoFont} fontSize={12} lineHeight={20} color={color} numberOfLines={0}>
                  {`${DIFF_MARK[line.type]}${textOf(line.parts)}`}
                </Text>
              </View>
            );
          })}
        </View>
      ))}
    </View>
  );
}

function Initial(props: {
  readonly color: string | undefined;
  readonly letter: string;
  readonly size: number;
}) {
  const theme = useTheme();
  const accent = botAccentColor(props.color ?? BOT_DEFAULT_COLOR, theme.primary);
  return (
    <View
      layout={{
        width: props.size,
        height: props.size,
        alignItems: "center",
        justifyContent: "center",
      }}
      style={{ background: accent, cornerRadius: props.size / 2 }}
    >
      <Text fontSize={props.size * 0.42} fontWeight="bold" color={flatBotBody(accent).eyes}>
        {props.letter}
      </Text>
    </View>
  );
}

/** Who the Bot is, what it does or what changes, and the one answer it waits on. */
function BotCard(props: {
  readonly face: ReactNode;
  readonly name: string;
  readonly role: string;
  readonly lead?: string;
  readonly problem: string | null;
  readonly facts: ReadonlyArray<{ readonly label: string; readonly value: string }>;
  readonly note?: string | null;
  readonly changes: string | null;
  readonly busy: boolean;
  readonly saved: SavedCardAnswer | null;
  readonly decline: CardAnswer | null;
  readonly accept: CardAnswer | null;
  readonly details: ReactNode;
  /** Details start open when the answer rests on them. */
  readonly detailsOpen?: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const [open, setOpen] = useState(props.detailsOpen === true);
  return (
    <Card>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
        {props.face}
        <View layout={{ flex: 1 }}>
          <Text fontSize={16} fontWeight="bold" color={theme.foreground} numberOfLines={1}>
            {props.name}
          </Text>
          <Text fontSize={14} color={theme.muted} numberOfLines={1}>
            {props.role}
          </Text>
        </View>
        {props.details === null && props.lead === undefined ? null : (
          <Pressable
            onPress={() => setOpen((shown) => !shown)}
            layout={{ flexDirection: "row", alignItems: "center", gap: 4, minHeight: 40 }}
          >
            <Text fontSize={14} color={theme.muted}>
              {m(msg("Details"))}
            </Text>
            <Icon name={open ? "chevron.up" : "chevron.down"} size={12} color={theme.iconMuted} />
          </Pressable>
        )}
      </View>
      {props.lead === undefined ? null : (
        <Text fontSize={14} lineHeight={20} color={theme.secondary} numberOfLines={open ? 0 : 3}>
          {props.lead}
        </Text>
      )}
      <RequestError message={props.problem} />
      {props.facts.map((fact) => (
        <View key={fact.label} layout={{ flexDirection: "row", gap: 12 }}>
          <Text fontSize={12} color={theme.muted} layout={{ width: 96 }}>
            {fact.label}
          </Text>
          <Text fontSize={12} color={theme.foreground} numberOfLines={0} layout={{ flex: 1 }}>
            {fact.value}
          </Text>
        </View>
      ))}
      {props.note ? <RequestNote>{props.note}</RequestNote> : null}
      {props.changes === null ? null : (
        <Text fontSize={12} color={theme.primaryText}>
          {props.changes}
        </Text>
      )}
      {open ? props.details : null}
      <SavedCardAnswerNote saved={props.saved} />
      {props.accept === null || props.decline === null ? null : (
        <View layout={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
          <Button
            label={props.decline.label}
            tone="secondary"
            compact
            disabled={props.busy}
            onPress={props.decline.onPress}
          />
          <Button
            label={props.accept.label}
            tone="primary"
            compact
            disabled={props.busy}
            onPress={props.accept.onPress}
          />
        </View>
      )}
    </Card>
  );
}
