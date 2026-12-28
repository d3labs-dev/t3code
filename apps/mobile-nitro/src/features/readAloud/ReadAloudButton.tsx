import { useAtomValue } from "@effect/atom-react";
import { readAloudButtonAction } from "@t3tools/client-runtime/read-aloud";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { memo, useSyncExternalStore } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { openAppLink } from "../../navigation/rootNavigation.ts";
import { readPreferences } from "../../state/preferences.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { confirmAlert } from "../../ui/uikit.ts";
import { readAloudController } from "./playback.ts";

const LAYOUT = { width: 30, height: 30, alignItems: "center", justifyContent: "center" } as const;

const LABELS = {
  read: msg("Read aloud"),
  resume: msg("Resume reading"),
  stop: msg("Stop reading"),
  cancel: msg("Cancel speech generation"),
};

export const readAloudIdPrefix = (ref: ScopedThreadRef) => `${ref.environmentId}:${ref.threadId}:`;

export async function offerVoiceSettings(
  title: string,
  message: string,
  screen: "ReadAloud" | "Voice" = "ReadAloud",
): Promise<void> {
  const open = await confirmAlert({
    title,
    message,
    confirmTitle: mNow(msg("Voice settings")),
  });
  if (open) openAppLink({ kind: "settings", screen: { name: screen } });
}

/** Shows why reading message `id` failed, if it did. */
export async function reportReadAloudError(id: string): Promise<void> {
  const state = readAloudController.getSnapshot();
  if (state.id !== id || state.status !== "error") return;
  await offerVoiceSettings(mNow(msg("Could not read aloud")), state.error ?? "");
}

export const ReadAloudButton = memo(function ReadAloudButton(props: {
  readonly threadRef: ScopedThreadRef;
  readonly messageId: string;
  readonly text: string;
}) {
  const theme = useTheme();
  const m = useMessages();
  const id = readAloudIdPrefix(props.threadRef) + props.messageId;
  const action = useSyncExternalStore(readAloudController.subscribe, () =>
    readAloudButtonAction(readAloudController.getSnapshot(), id),
  );
  const windowsDrivePaths = useAtomValue(
    serverEnvironment.configValueAtom(props.threadRef.environmentId),
    (config) => config?.environment.capabilities.windowsDrivePaths,
  );
  if (props.text.trim().length === 0) return null;

  const press = async () => {
    const settings = readPreferences().readAloud;
    if (settings.environmentId === null) {
      await offerVoiceSettings(
        mNow(msg("Choose a voice first")),
        mNow(msg("One of your computers makes the voice. Pick it, then download a voice to it.")),
      );
      return;
    }
    await readAloudController.toggle(id, props.text, settings, { windowsDrivePaths });
    await reportReadAloudError(id);
  };

  return (
    <Pressable onPress={() => void press()} accessibilityTitle={m(LABELS[action])} layout={LAYOUT}>
      <Icon
        name="speaker.wave.2"
        size={13}
        color={action === "read" ? theme.iconSubtle : theme.primaryText}
      />
    </Pressable>
  );
});
