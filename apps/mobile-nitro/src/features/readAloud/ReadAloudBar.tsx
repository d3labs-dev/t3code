import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { READ_ALOUD_SPEEDS } from "@t3tools/contracts/readAloud";
import { msg } from "gt-i18n";
import { useEffect, useSyncExternalStore } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import { preferencesAtom } from "../../state/preferences.ts";
import { saveReadAloudSettings } from "../../state/readAloud.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { useVoiceTalk } from "../voiceMode/useComposerVoiceMode.ts";
import { readAloudController } from "./playback.ts";
import { readAloudIdPrefix, reportReadAloudError } from "./ReadAloudButton.tsx";

const CONTROL_LAYOUT = {
  width: 44,
  height: 44,
  alignItems: "center",
  justifyContent: "center",
} as const;

/** Above the composer while one of the thread's replies is read: pause, speed and stop. */
export function ReadAloudBar({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const state = useSyncExternalStore(
    readAloudController.subscribe,
    readAloudController.getSnapshot,
  );
  const focused = useIsFocused();
  const prefix = readAloudIdPrefix(threadRef);
  const voiceTalk = useVoiceTalk(threadRef);

  useEffect(() => {
    const { id } = readAloudController.getSnapshot();
    if (focused && id !== null && !id.startsWith(prefix)) readAloudController.stop();
  }, [focused, prefix]);
  useEffect(
    () => () => {
      if (readAloudController.getSnapshot().id?.startsWith(prefix)) readAloudController.stop();
    },
    [prefix],
  );

  // The voice bar has its own way to stop the voice.
  if (voiceTalk !== null) return null;
  if (!state.id?.startsWith(prefix) || state.status === "idle" || state.status === "error") {
    return null;
  }
  return <Controls id={state.id} status={state.status} />;
}

function Controls(props: {
  readonly id: string;
  readonly status: "loading" | "playing" | "paused";
}) {
  const { id, status } = props;
  const theme = useTheme();
  const m = useMessages();
  const speed = useAtomValue(preferencesAtom, (preferences) => preferences.readAloud.speed);
  const format = new Intl.NumberFormat(useFormattingLocale());
  const speedLabel = (value: number) => m(msg`${{ speed: format.format(value) }}×`);

  return (
    <View
      layout={{ flexDirection: "row", alignItems: "center", height: 46, borderWidth: 1 }}
      style={{ background: theme.groupedCard, borderColor: theme.border, cornerRadius: 23 }}
    >
      {status === "loading" ? (
        <View layout={CONTROL_LAYOUT}>
          <ActivityIndicator layout={{ width: 18, height: 18 }} />
        </View>
      ) : (
        <Pressable
          onPress={() => {
            if (status === "playing") readAloudController.pause();
            else void readAloudController.resume().then(() => reportReadAloudError(id));
          }}
          accessibilityTitle={
            status === "playing" ? m(msg("Pause reading")) : m(msg("Resume reading"))
          }
          layout={CONTROL_LAYOUT}
        >
          <Icon
            name={status === "playing" ? "pause.fill" : "play.fill"}
            size={16}
            color={theme.foreground}
          />
        </Pressable>
      )}
      <Text
        fontSize={14}
        fontWeight="medium"
        color={theme.foreground}
        numberOfLines={1}
        layout={{ flex: 1 }}
      >
        {status === "loading"
          ? m(msg("Preparing to read"))
          : status === "paused"
            ? m(msg("Paused"))
            : m(msg("Reading aloud"))}
      </Text>
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "flex-end",
          gap: 4,
          width: 68,
          height: 44,
        }}
      >
        <Text fontSize={14} fontWeight="medium" color={theme.secondary}>
          {speedLabel(speed)}
        </Text>
        <Icon name="chevron.down" size={10} color={theme.iconMuted} />
        <MenuOverlay
          accessibilityTitle={m(msg`Playback speed: ${{ speed: format.format(speed) }}×`)}
          items={READ_ALOUD_SPEEDS.map((choice) => ({
            id: String(choice),
            title: speedLabel(choice),
            group: "",
            on: choice === speed,
          }))}
          onSelect={(choice) => {
            saveReadAloudSettings({ speed: Number(choice) });
            void readAloudController.setSpeed(Number(choice))?.then(() => reportReadAloudError(id));
          }}
        />
      </View>
      <Pressable
        onPress={readAloudController.stop}
        accessibilityTitle={m(msg("Stop reading"))}
        layout={CONTROL_LAYOUT}
      >
        <Icon name="stop.fill" size={14} color={theme.foreground} />
      </Pressable>
    </View>
  );
}
