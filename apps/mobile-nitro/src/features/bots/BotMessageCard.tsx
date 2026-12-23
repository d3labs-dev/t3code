import { useAtomValue } from "@effect/atom-react";
import {
  botHandoffPreviewLine,
  type BotPeerMessage,
  parseBotHandoffMessage,
} from "@t3tools/client-runtime/bot-handoff-message";
import { botMessagePeer } from "@t3tools/client-runtime/state/bots";
import type { ThreadFeedEntry } from "@t3tools/client-runtime/work-log/thread-feed";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { msg } from "gt-i18n";
import type { ReactNode } from "react";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { botsEnvironment } from "../../state/bots.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { MessageMarkdown, openThreadLink } from "../thread/MessageMarkdown.tsx";
import { BotAvatar } from "./BotAvatar.tsx";

/** The message a feed entry carries between two Bots or from a mention; null for any other entry. */
export function botPeerMessage(entry: ThreadFeedEntry): BotPeerMessage | null {
  if (entry.type === "sent-message") {
    return entry.toBotSlug === null
      ? null
      : { kind: "to_bot", botSlug: entry.toBotSlug, body: entry.text };
  }
  return entry.type === "message" && entry.message.role === "user"
    ? parseBotHandoffMessage(entry.message)
    : null;
}

/** Folds a message between Bots, or a mention, to who sent it and its first line. */
export function BotMessageCard(props: {
  readonly threadRef: ScopedThreadRef;
  readonly message: BotPeerMessage;
  readonly senderThreadId: ThreadId | undefined;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  /** Shown beside the link while the message is open. */
  readonly meta: ReactNode;
}) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { threadRef, message, expanded } = props;
  const index = useAtomValue(botsEnvironment.indexAtom);
  const peer = botMessagePeer(index, threadRef.environmentId, message, props.senderThreadId);
  const body = replaceComposerContextReferences(message.body, (reference) => reference.label);
  const preview = botHandoffPreviewLine(body);
  const heading =
    message.kind === "from_bot"
      ? m(msg`From ${{ name: peer.name }}`)
      : message.kind === "to_bot"
        ? m(msg`To ${{ name: peer.name }}`)
        : m(msg`Mentioned in ${{ title: message.title }}`);
  const { threadId } = peer;
  const sent = message.kind === "to_bot";
  return (
    <View
      layout={{
        alignItems: sent ? "flex-start" : "flex-end",
        gap: 6,
        paddingLeft: sent ? 16 : 56,
        paddingRight: sent ? 56 : 16,
        paddingTop: 14,
      }}
    >
      <View
        layout={expanded ? { alignSelf: "stretch" } : { maxWidth: "100%" }}
        style={{ background: theme.userBubble, cornerRadius: 20 }}
      >
        <Pressable
          onPress={props.onToggle}
          layout={{
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            minHeight: 44,
            paddingLeft: 14,
            paddingRight: 14,
            paddingTop: 8,
            paddingBottom: 8,
          }}
        >
          {message.kind === "mention" ? (
            <Icon name="text.bubble" size={16} color={theme.userBubbleForegroundMuted} />
          ) : (
            <BotAvatar
              environmentId={threadRef.environmentId}
              bot={peer.botEntry?.bot ?? null}
              size={24}
            />
          )}
          <View layout={{ flexShrink: 1, minWidth: 0, ...(expanded ? { flex: 1 } : {}) }}>
            <Text
              fontSize={14}
              fontWeight="medium"
              color={theme.userBubbleForeground}
              numberOfLines={1}
            >
              {heading}
            </Text>
            {expanded || preview === "" ? null : (
              <Text fontSize={14} color={theme.userBubbleForegroundMuted} numberOfLines={1}>
                {preview}
              </Text>
            )}
          </View>
          <Icon
            name={expanded ? "chevron.up" : "chevron.down"}
            size={11}
            color={theme.iconSubtle}
          />
        </Pressable>
        {expanded && body !== "" ? (
          <View layout={{ paddingLeft: 14, paddingRight: 14, paddingBottom: 10 }}>
            <MessageMarkdown
              threadRef={threadRef}
              workspaceRoot={null}
              text={body}
              variant="userBubble"
            />
          </View>
        ) : null}
      </View>
      {expanded ? (
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          {threadId === null ? null : (
            <Pressable
              onPress={() =>
                openThreadLink(navigation, threadRef, {
                  environmentId: threadRef.environmentId,
                  threadId,
                })
              }
              layout={{ minHeight: 28, justifyContent: "center" }}
            >
              <Text fontSize={12} fontWeight="medium" color={theme.secondary}>
                {message.kind === "mention"
                  ? m(msg("Open thread"))
                  : m(msg`Open ${{ name: peer.name }}`)}
              </Text>
            </Pressable>
          )}
          {props.meta}
        </View>
      ) : null}
    </View>
  );
}
