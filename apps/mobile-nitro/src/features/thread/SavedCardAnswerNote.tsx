import { CARD_ANSWER_SAVED, type SavedCardAnswer } from "@t3tools/client-runtime/state/threads";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { takeBackCardAnswer } from "../../state/threadRequests.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";

/** On a card whose answer waits for the server: that it will be sent, and a way to take it back. */
export function SavedCardAnswerNote(props: { readonly saved: SavedCardAnswer | null }) {
  const theme = useTheme();
  const m = useMessages();
  const { saved } = props;
  if (saved === null) return null;
  return (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      <Icon name="clock" size={14} color={theme.iconSubtle} />
      <Text fontSize={14} lineHeight={20} color={theme.muted} layout={{ flex: 1 }}>
        {m(CARD_ANSWER_SAVED)}
      </Text>
      <Pressable
        onPress={() => void takeBackCardAnswer(saved)}
        layout={{ minHeight: 44, justifyContent: "center", paddingLeft: 8, paddingRight: 4 }}
      >
        <Text fontSize={14} fontWeight="medium" color={theme.primaryText}>
          {m(msg("Undo"))}
        </Text>
      </Pressable>
    </View>
  );
}
