import type { VoiceInputPhase } from "@t3tools/client-runtime/voice-input";
import type { VoiceModeNotice } from "@t3tools/client-runtime/voice-mode";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { type ReactNode, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { GestureRecognizerState, LongPressGestureRecognizer, Text, View } from "nitro-ui-renderer";

import { type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { useBotForThread } from "../../state/bots.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { useTheme } from "../../ui/theme.ts";
import { BotAvatar } from "../bots/BotAvatar.tsx";
import { ProviderIcon } from "../modelPicker/ProviderIcon.tsx";
import { readAloudController } from "../readAloud/playback.ts";
import { chooseMicMode, voiceTalk, type VoiceTalkOn } from "./voiceTalk.ts";

export const VOICE_BAR_RADIUS = 28;
const PADDING = 12;
const TALK_HEIGHT = 64;
const CONTROL_HEIGHT = 44;
const FACE = 40;
// Shorter than this nothing was said: the thumb only touched the button.
const SHORTEST_PRESS_MS = 300;
// The thumb may roll and slide while it holds; only lifting it ends the sentence.
const ANY_MOVEMENT = 10_000;

const BARS = 14;
const BAR_WIDTH = 3;
const BAR_HEIGHT = 22;

function statusText(
  m: MessageResolver,
  view: VoiceTalkOn,
  dictation: VoiceInputPhase,
  reading: "loading" | "playing" | null,
): string {
  if (reading === "loading") return m(msg("Preparing to speak"));
  if (reading === "playing") return m(msg({ context: "voice bar status" })`Speaking`);
  if (dictation === "recording") return m(msg({ context: "voice bar status" })`Listening`);
  if (dictation === "transcribing" || dictation === "post-processing" || view.phase === "sending")
    return m(msg({ context: "voice bar status" })`Sending`);
  if (view.held || dictation === "preparing") return m(msg("Opening the microphone"));
  switch (view.phase) {
    case "working":
      return m(msg({ context: "voice bar status, the agent is working" })`Working`);
    case "speaking":
      return m(msg("Preparing to speak"));
    case "paused":
      switch (view.reason) {
        case "approval":
          return m(msg("Waiting for your permission on the screen"));
        case "input":
          return m(msg("Waiting for your answer"));
        case "failed":
          return m(msg("The turn failed"));
        case "interrupted":
          return m(msg("The turn stopped"));
      }
    case "listening":
      return view.mic.mode === "open" && view.mic.muted
        ? m(msg({ context: "voice bar status, the microphone is off" })`Muted`)
        : m(msg({ context: "voice bar status, waiting for the person to talk" })`Ready`);
  }
}

export function voiceNoticeText(m: MessageResolver, notice: VoiceModeNotice) {
  switch (notice.kind) {
    case "silence":
      return {
        text: m(msg("Voice mode turned off")),
        detail: m(msg("Nothing was heard for 2 minutes.")),
      };
    case "not-sent":
      return {
        text: m(msg("Voice mode turned off")),
        detail: m(msg("Your message was not sent. It may still be in the composer.")),
      };
    case "read-error":
      return {
        text: m(msg("Could not read aloud")),
        ...(notice.message ? { detail: notice.message } : {}),
      };
    case "no-voice":
      return {
        text: m(msg("Replies cannot be read aloud")),
        detail: m(
          msg("Choose a voice in Settings → Voice. Voice mode keeps listening and sending."),
        ),
      };
  }
}

function MicrophoneLevel(props: { readonly levels: ReadonlyArray<number> }) {
  const theme = useTheme();
  return (
    <View layout={{ height: BAR_HEIGHT, flexDirection: "row", alignItems: "center", gap: 2 }}>
      {props.levels.slice(-BARS).map((level, index) => (
        <View
          // Bars are positional: index is the slot, its height the level shifting through it.
          // oxlint-disable-next-line react/no-array-index-key
          key={index}
          layout={{ width: BAR_WIDTH, height: BAR_WIDTH + level * (BAR_HEIGHT - BAR_WIDTH) }}
          style={{ background: theme.primaryText, cornerRadius: BAR_WIDTH / 2 }}
        />
      ))}
    </View>
  );
}

function PillButton(props: {
  readonly icon: string;
  readonly label: string;
  /** What a screen reader says when the word on the button is not enough. */
  readonly title: string;
  readonly disabled?: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const color = props.disabled ? theme.tertiary : theme.foreground;
  return (
    <Pressable
      onPress={props.onPress}
      disabled={props.disabled === true}
      accessibilityTitle={props.title}
      layout={{
        height: CONTROL_HEIGHT,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 6,
        paddingLeft: 14,
        paddingRight: 14,
      }}
      style={{ background: theme.subtleStrong, cornerRadius: CONTROL_HEIGHT / 2 }}
    >
      <Icon name={props.icon} size={13} color={color} />
      <Text fontSize={15} fontWeight="medium" color={color} numberOfLines={1}>
        {props.label}
      </Text>
    </Pressable>
  );
}

const TALK_LAYOUT = {
  height: TALK_HEIGHT,
  flexDirection: "row",
  alignItems: "center",
  justifyContent: "center",
  gap: 10,
} as const;

function TalkLabel(props: {
  readonly icon: string;
  readonly label: string;
  readonly color: string;
}) {
  return (
    <>
      <Icon name={props.icon} size={20} color={props.color} />
      <Text fontSize={17} fontWeight="medium" color={props.color} numberOfLines={1}>
        {props.label}
      </Text>
    </>
  );
}

function HoldToTalk(props: {
  readonly held: boolean;
  readonly recording: boolean;
  readonly disabled: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const disabled = useRef(props.disabled);
  useLayoutEffect(() => {
    disabled.current = props.disabled;
  });
  const gestureRecognizers = useMemo(() => {
    let pressedAt: number | null = null;
    const hold = new LongPressGestureRecognizer();
    hold.minimumPressDuration = 0;
    hold.allowableMovement = ANY_MOVEMENT;
    hold.onLongPress = (recognizer) => {
      switch (recognizer.state) {
        case GestureRecognizerState.Began:
          if (disabled.current) return;
          pressedAt = Date.now();
          voiceTalk.press();
          return;
        case GestureRecognizerState.Ended:
          if (pressedAt === null) return;
          if (Date.now() - pressedAt < SHORTEST_PRESS_MS) voiceTalk.drop();
          else voiceTalk.release();
          pressedAt = null;
          return;
        // The phone took the touch, as when a call comes in: the sentence was not finished.
        case GestureRecognizerState.Cancelled:
        case GestureRecognizerState.Failed:
          if (pressedAt !== null) voiceTalk.drop();
          pressedAt = null;
          return;
      }
    };
    return [hold];
  }, []);
  const color = props.disabled
    ? theme.tertiary
    : props.held
      ? theme.primaryText
      : theme.primaryForeground;
  return (
    <View
      gestureRecognizers={gestureRecognizers}
      layout={{ ...TALK_LAYOUT, borderWidth: 2 }}
      style={{
        background: props.disabled || props.held ? theme.subtleStrong : theme.primary,
        borderColor: props.held ? theme.primary : "#00000000",
        cornerRadius: TALK_HEIGHT / 2,
      }}
    >
      <TalkLabel
        icon="hand.raised"
        label={props.held && props.recording ? m(msg("Let go to send")) : m(msg("Hold to talk"))}
        color={color}
      />
    </View>
  );
}

function TalkButton(props: {
  readonly icon: string;
  readonly label: string;
  readonly prominent: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={props.onPress}
      layout={TALK_LAYOUT}
      style={{
        background: props.prominent ? theme.primary : theme.subtleStrong,
        cornerRadius: TALK_HEIGHT / 2,
      }}
    >
      <TalkLabel
        icon={props.icon}
        label={props.label}
        color={props.prominent ? theme.primaryForeground : theme.foreground}
      />
    </Pressable>
  );
}

/** The message box while voice mode is on: who is talking, what they are doing, and the controls. */
export function VoiceBar(props: {
  readonly threadRef: ScopedThreadRef;
  readonly view: VoiceTalkOn;
  /** Who answers in a thread that is not a Bot's chat. */
  readonly provider: {
    readonly name: string;
    readonly driver: string;
    readonly iconUrl: string | null;
  } | null;
  readonly dictation: VoiceInputPhase;
  readonly levels: ReadonlyArray<number>;
  /** Text already in the message box, which goes out with the next spoken words. */
  readonly draft: string;
  /** The request on screen takes no words of one's own, or nothing can be sent now. */
  readonly talkDisabled: boolean;
  /** Sends an answer picked on the screen; null while there is none. */
  readonly answer: { readonly label: string; readonly send: () => void } | null;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { view, provider, dictation } = props;
  const bot = useBotForThread(props.threadRef);
  const readAloud = useSyncExternalStore(
    readAloudController.subscribe,
    readAloudController.getSnapshot,
  );
  const reading =
    readAloud.status === "loading" || readAloud.status === "playing" ? readAloud.status : null;
  const { mic } = view;
  const muted = mic.mode === "open" && mic.muted;
  const recording = dictation === "recording";
  const paused = view.phase === "paused" ? view.reason : null;
  const busy =
    reading === "loading" ||
    view.phase === "sending" ||
    dictation === "transcribing" ||
    dictation === "post-processing" ||
    (view.phase === "working" && !recording && !view.held);

  let activity: ReactNode = null;
  if (recording) activity = <MicrophoneLevel levels={props.levels} />;
  else if (reading === "playing")
    activity = <Icon name="speaker.wave.2" size={20} color={theme.primaryText} />;
  else if (busy) activity = <ActivityIndicator layout={{ width: 18, height: 18 }} />;

  let talk: ReactNode;
  if (mic.mode === "hold" || paused === "input" || paused === "approval") {
    talk = (
      <HoldToTalk
        held={view.held}
        recording={recording}
        disabled={props.talkDisabled || paused === "approval"}
      />
    );
  } else if (paused !== null) {
    talk = (
      <TalkButton
        icon="mic"
        label={m(msg({ context: "verb, resumes voice mode" })`Resume`)}
        prominent
        onPress={voiceTalk.resume}
      />
    );
  } else {
    talk = (
      <TalkButton
        icon={muted ? "mic.slash" : "mic"}
        label={muted ? m(msg("Unmute the microphone")) : m(msg("Mute the microphone"))}
        prominent={muted}
        onPress={() => voiceTalk.setMic({ mode: "open", muted: !muted })}
      />
    );
  }

  return (
    <View
      layout={{
        gap: 10,
        paddingTop: PADDING,
        paddingBottom: PADDING,
        paddingLeft: PADDING,
        paddingRight: PADDING,
      }}
    >
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
        {bot ? (
          <BotAvatar environmentId={props.threadRef.environmentId} bot={bot.bot} size={FACE} />
        ) : provider ? (
          <ProviderIcon driver={provider.driver} iconUrl={provider.iconUrl} size={28} />
        ) : null}
        <View layout={{ flex: 1, minWidth: 0 }}>
          <Text fontSize={16} fontWeight="medium" color={theme.foreground} numberOfLines={1}>
            {bot?.bot.name ?? provider?.name ?? m(msg("Agent"))}
          </Text>
          <Text fontSize={13} color={theme.secondary} numberOfLines={2}>
            {statusText(m, view, dictation, reading)}
          </Text>
        </View>
        {activity}
        <PillButton
          icon="xmark"
          label={m(msg({ context: "verb, ends voice mode" })`End`)}
          title={m(msg("End voice mode. The work goes on."))}
          onPress={() => voiceTalk.close()}
        />
      </View>
      {props.draft.trim() ? (
        <Text fontSize={14} color={theme.foreground} numberOfLines={2}>
          {props.draft.trim()}
        </Text>
      ) : null}
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
        <SegmentedControl
          flex={1}
          options={[
            { value: "hold", label: m(msg({ context: "hold to talk, a mode" })`Hold`) },
            { value: "open", label: m(msg("Open mic")) },
          ]}
          selected={mic.mode}
          onSelect={chooseMicMode}
        />
        <PillButton
          icon="stop.fill"
          label={m(msg({ context: "verb, stops the voice" })`Interrupt`)}
          title={m(msg("Stop the voice. The work goes on."))}
          disabled={reading === null}
          onPress={readAloudController.stop}
        />
      </View>
      {props.answer ? (
        <TalkButton
          icon="arrow.up"
          label={props.answer.label}
          prominent
          onPress={props.answer.send}
        />
      ) : null}
      {talk}
    </View>
  );
}
