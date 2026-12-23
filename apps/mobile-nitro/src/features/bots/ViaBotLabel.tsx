import type { ScopedBotEntry } from "@t3tools/client-runtime/state/bots";
import { themeColorWithAlpha } from "@t3tools/shared/mobileTheme";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useTheme } from "../../ui/theme.ts";
import { BotAvatar } from "./BotAvatar.tsx";

/** On a thread row outside the Bots shelf: the Bot that started the thread. */
export function ViaBotLabel(props: {
  readonly entry: ScopedBotEntry;
  readonly color: string;
  /** The row's own color where a selected sidebar row replaces the screen's surface. */
  readonly selectedColor: string | null;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { bot, environmentId } = props.entry;
  return (
    <View
      layout={{
        flexShrink: 1,
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        paddingLeft: 4,
        paddingRight: 6,
      }}
      style={{
        background:
          props.selectedColor === null
            ? theme.subtle
            : themeColorWithAlpha(props.selectedColor, 0.15),
        cornerRadius: 9,
      }}
    >
      <BotAvatar environmentId={environmentId} bot={bot} size={14} muted={bot.muted} />
      <Text
        fontSize={12}
        lineHeight={17}
        fontWeight="medium"
        color={props.color}
        numberOfLines={1}
        layout={{ flexShrink: 1 }}
      >
        {m(msg`via ${{ name: bot.name }}`)}
      </Text>
    </View>
  );
}
