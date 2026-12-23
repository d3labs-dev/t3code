import { useAtomValue } from "@effect/atom-react";
import { BOT_TASK_STATUS_LABEL } from "@t3tools/client-runtime/state/bots";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { botsEnvironment } from "../../state/bots.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { openThreadLink } from "../thread/MessageMarkdown.tsx";
import { BotAvatar } from "./BotAvatar.tsx";

/** Above a coding thread's composer: the Bot that supervises it, which a tap opens. */
export function BotSupervisedBar({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const supervisor = useAtomValue(botsEnvironment.supervisorForThreadAtom(threadRef));
  if (supervisor === null) return null;
  const { botEntry, link } = supervisor;
  const { bot, environmentId, status } = botEntry;
  const watching = link.status === "open";
  return (
    <Pressable
      onPress={() =>
        openThreadLink(navigation, threadRef, { environmentId, threadId: bot.threadId })
      }
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        minHeight: 36,
        paddingLeft: 12,
        paddingRight: 12,
        borderWidth: 1,
      }}
      style={{ background: theme.groupedCard, borderColor: theme.border, cornerRadius: 18 }}
    >
      <BotAvatar environmentId={environmentId} bot={bot} size={20} status={status} />
      <Text fontSize={13} color={theme.foreground} numberOfLines={1} layout={{ flex: 1 }}>
        {m(msg`Supervised by ${{ name: bot.name }}`)}
      </Text>
      <Text
        fontSize={12}
        fontWeight="medium"
        color={watching ? theme.primaryText : theme.muted}
        numberOfLines={1}
      >
        {m(BOT_TASK_STATUS_LABEL.thread[link.status])}
      </Text>
      <Icon name="arrow.up.right" size={12} color={theme.iconMuted} />
    </Pressable>
  );
}
