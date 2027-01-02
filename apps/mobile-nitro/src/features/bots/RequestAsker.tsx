import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useAskingBot } from "../../state/bots.ts";
import { runningCaptainAtom } from "../../state/threads.ts";
import { useTheme } from "../../ui/theme.ts";
import { BotAvatar } from "./BotAvatar.tsx";

/** Who asked a card: the thread's Bot with its face, or the agent. */
export function RequestAsker({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const theme = useTheme();
  const m = useMessages();
  const asker = useAskingBot(threadRef, useAtomValue(runningCaptainAtom(threadRef)));
  return (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1 }}>
      {asker === null ? null : (
        <BotAvatar environmentId={asker.environmentId} bot={asker.bot} size={16} />
      )}
      <Text fontSize={12} color={theme.muted} numberOfLines={1} layout={{ flexShrink: 1 }}>
        {asker?.bot.name ?? m(msg("Agent"))}
      </Text>
    </View>
  );
}
