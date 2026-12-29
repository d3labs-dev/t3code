import { getSpeechSynthesisModels } from "@t3tools/client-runtime/voice-input";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";

import { m } from "../../i18n/messages.ts";
import { t3Platform } from "../../platform/native.ts";
import { readPreferences } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { getNativeVoice, runSpeech, voiceConnectionAtom } from "../../state/voice.ts";
import { confirmAlert, showAlert } from "../../ui/uikit.ts";
import { offerVoiceSettings } from "../readAloud/ReadAloudButton.tsx";

type VoiceProblem = "not-chosen" | "not-connected" | "not-downloaded";

async function voiceProblem(): Promise<VoiceProblem | null> {
  const { provider, environmentId, model } = readPreferences().readAloud;
  if (provider === "off" || provider === "system" || environmentId === null) return "not-chosen";
  if (provider !== "local") return null;
  const connection = appAtomRegistry.get(voiceConnectionAtom(environmentId));
  if (connection === null) return "not-connected";
  const catalog = await runSpeech(getSpeechSynthesisModels(connection, provider)).catch(() => null);
  if (catalog === null) return "not-connected";
  const chosen = catalog.models.find(({ id }) => id === (model || catalog.defaultModel));
  return chosen?.install !== undefined && chosen.install.state !== "installed"
    ? "not-downloaded"
    : null;
}

const VOICE_PROBLEM: Record<VoiceProblem, string> = {
  "not-chosen": msg(
    "Voice mode needs a voice that reads the replies. Pick the computer that makes it, then download a voice there.",
  ),
  "not-connected": msg("The computer that makes the voice isn't connected."),
  "not-downloaded": msg("The voice that reads the replies isn't downloaded yet."),
};

/** Asked before the bar opens, because the phone's question would end a first press. */
async function microphoneIsAllowed(): Promise<boolean> {
  const voice = getNativeVoice();
  if (voice.microphonePermission() === "granted") return true;
  if (
    voice.microphonePermission() === "undetermined" &&
    (await voice.requestMicrophonePermission())
  )
    return true;
  const open = await confirmAlert({
    title: m(msg("Microphone access is required for voice input.")),
    message: "",
    confirmTitle: m(msg("Open Settings")),
  });
  if (open) t3Platform().openAppSettings();
  return false;
}

/** Whether voice mode can listen and speak now. When it can't, says why and offers the setting. */
export async function voiceModeIsReady(canListen: boolean): Promise<boolean> {
  if (getNativeVoice().isInCall()) {
    await showAlert(
      m(msg("Voice mode can't start during a call")),
      m(msg("Try again when it ends.")),
    );
    return false;
  }
  const title = m(msg("Set up voice mode"));
  if (!canListen) {
    await offerVoiceSettings(
      title,
      m(msg("Choose what turns your speech into text, and check that its model is downloaded.")),
      "Voice",
    );
    return false;
  }
  const problem = await voiceProblem();
  if (problem !== null) {
    await offerVoiceSettings(title, m(VOICE_PROBLEM[problem]), "ReadAloud");
    return false;
  }
  if (!(await microphoneIsAllowed())) return false;
  // Voice mode also runs without its notification, so a refusal stops nothing.
  if (Platform.OS === "android") await t3Platform().requestNotificationPermission();
  return true;
}
