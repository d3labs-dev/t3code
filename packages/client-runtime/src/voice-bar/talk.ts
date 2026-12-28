import {
  transitionVoiceMode,
  VOICE_MODE_OFF,
  voiceModeView,
  type VoiceModeEffect,
  type VoiceModeEvent,
  type VoiceModeState,
  type VoiceModeView,
} from "../voice-mode/index.ts";

/** Who ends a sentence: the finger that lets go, or a moment of silence. */
export type MicMode = "hold" | "open";

export type VoiceMic =
  | { readonly mode: "hold" }
  | { readonly mode: "open"; readonly muted: boolean };

/**
 * The hold to talk press. `starting` waits for the recorder; `released` was let go before the
 * recorder was ready, and sends once it is.
 */
type Press = "up" | "starting" | "talking" | "released";

/** Upstream's talk loop, plus who opens its microphone. */
export type VoiceTalk = {
  readonly mode: VoiceModeState;
  readonly mic: VoiceMic;
  readonly press: Press;
};

export type VoiceTalkEvent =
  | VoiceModeEvent
  | { readonly type: "press"; readonly at: number }
  | { readonly type: "release"; readonly at: number }
  /** The press ended without the person letting go, or too soon to have said anything. */
  | { readonly type: "drop"; readonly at: number }
  | { readonly type: "mic"; readonly at: number; readonly mic: VoiceMic };

export type VoiceTalkTransition = {
  readonly talk: VoiceTalk;
  readonly effects: ReadonlyArray<VoiceModeEffect>;
};

export const voiceMic = (mode: MicMode): VoiceMic =>
  mode === "hold" ? { mode } : { mode, muted: false };

export const VOICE_TALK_OFF: VoiceTalk = {
  mode: VOICE_MODE_OFF,
  mic: { mode: "hold" },
  press: "up",
};

type Listening = Extract<VoiceModeState, { phase: "listening" }>;

const micIsOpen = (mic: VoiceMic) => mic.mode === "open" && !mic.muted;

const stay = (talk: VoiceTalk): VoiceTalkTransition => ({ talk, effects: [] });

/** Starts the listening over, so nothing from the recording before it counts. */
function relisten(mode: Listening, at: number): Listening {
  const { state } = transitionVoiceMode(mode, {
    type: "dictation",
    at,
    dictation: { phase: "error", errorCode: "no-speech", sendQueued: false },
  });
  return state.phase === "listening" ? { ...state, since: at } : mode;
}

/** Sends what was said so far without waiting for silence. */
function submit(talk: VoiceTalk, at: number): VoiceTalkTransition {
  const { mode } = talk;
  return {
    talk: {
      ...talk,
      press: "up",
      mode: mode.phase === "listening" ? { ...mode, submittedAt: at } : mode,
    },
    effects: [{ type: "submit" }],
  };
}

function onPress(talk: VoiceTalk, at: number): VoiceTalkTransition {
  const { mode } = talk;
  if (talk.press !== "up" || mode.phase === "off" || mode.phase === "sending") return stay(talk);
  // A permission request is answered on screen, never by voice.
  if (mode.phase === "paused" && mode.reason === "approval") return stay(talk);
  if (mode.phase === "listening" && (mode.recordingSince !== null || mode.submittedAt !== null))
    return stay(talk);
  const held: VoiceTalk = { ...talk, press: "starting" };
  if (
    mode.phase === "speaking" ||
    (mode.phase === "paused" && (mode.reason === "failed" || mode.reason === "interrupted"))
  ) {
    const next = transitionVoiceMode(mode, { type: "toggle", at });
    return { talk: { ...held, mode: next.state }, effects: next.effects };
  }
  return {
    talk: held,
    effects: [{ type: "stop-speaking" }, { type: "start-listening", attempt: mode.attempt }],
  };
}

function onRelease(talk: VoiceTalk, at: number): VoiceTalkTransition {
  const { mode, press } = talk;
  if (press === "starting") return stay({ ...talk, press: "released" });
  if (press === "talking") return submit(talk, at);
  return press === "up" &&
    mode.phase === "listening" &&
    mode.recordingSince !== null &&
    mode.submittedAt === null
    ? submit(talk, at)
    : stay(talk);
}

/** Lets go of the button and discards what was said into it. */
function onDrop(talk: VoiceTalk, at: number): VoiceTalkTransition {
  if (talk.press === "up") return stay(talk);
  const mode = talk.mode.phase === "listening" ? relisten(talk.mode, at) : talk.mode;
  return { talk: { ...talk, press: "up", mode }, effects: [{ type: "cancel-listening" }] };
}

function onMic(talk: VoiceTalk, mic: VoiceMic, at: number): VoiceTalkTransition {
  const next = { ...talk, mic };
  const { mode } = talk;
  if (
    mode.phase !== "listening" ||
    mode.submittedAt !== null ||
    talk.press !== "up" ||
    micIsOpen(mic) === micIsOpen(talk.mic)
  )
    return stay(next);
  const listening = relisten(mode, at);
  return {
    talk: { ...next, mode: listening },
    effects: [
      micIsOpen(mic)
        ? { type: "start-listening", attempt: listening.attempt }
        : { type: "cancel-listening" },
    ],
  };
}

function pressAfter(press: Press, event: VoiceModeEvent): Press {
  if (press === "up" || (event.type !== "dictation" && event.type !== "listen-settled"))
    return press;
  switch (event.dictation.phase) {
    case "recording":
      return press === "starting" ? "talking" : press;
    case "preparing":
      return press;
    case "idle":
    case "error":
      // The error of an earlier recording can still show while this one starts.
      return press === "talking" || event.type === "listen-settled" ? "up" : press;
    case "transcribing":
    case "post-processing":
      return "up";
  }
}

const requestOf = (mode: VoiceModeState) => (mode.phase === "off" ? null : mode.turn.request);

/** Upstream's loop keeps an open mic beside a request that no new run brought; this closes it. */
function pauseForRequest(mode: VoiceModeState, at: number): VoiceModeState {
  if (mode.phase !== "listening" || mode.turn.request === null) return mode;
  const { threadKey, turn, attempt, noVoiceNoticeShown } = mode;
  const { state } = transitionVoiceMode(VOICE_MODE_OFF, { type: "enable", threadKey, at, turn });
  return state.phase === "paused" ? { ...state, attempt, noVoiceNoticeShown } : mode;
}

function onModeEvent(talk: VoiceTalk, event: VoiceModeEvent): VoiceTalkTransition {
  const held = talk.press !== "up";
  // While the button is held, and in hold to talk, silence ends nothing.
  if (event.type === "sample" && (held || !micIsOpen(talk.mic))) return stay(talk);
  if (event.type === "tick" && held) return stay(talk);
  const next = transitionVoiceMode(talk.mode, event);
  if (event.type === "enable" || event.type === "disable")
    return {
      talk: { ...talk, press: "up", mode: next.state },
      effects:
        held && talk.mode.phase !== "listening"
          ? [{ type: "cancel-listening" }, ...next.effects]
          : next.effects.filter(
              (effect) => effect.type !== "start-listening" || micIsOpen(talk.mic),
            ),
    };
  const press = pressAfter(talk.press, event);
  if (
    press === "released" &&
    (event.type === "dictation" || event.type === "listen-settled") &&
    event.dictation.phase === "recording"
  ) {
    const sent = submit({ ...talk, press, mode: next.state }, event.at);
    return { talk: sent.talk, effects: [...next.effects, ...sent.effects] };
  }
  const mode = pauseForRequest(next.state, event.at);
  // Words begun before a card appeared were not meant as its answer.
  const interrupted = press !== "up" && requestOf(talk.mode) === null && requestOf(mode) !== null;
  const listens =
    mode.phase === "listening" && !interrupted && (press !== "up" || micIsOpen(talk.mic));
  const effects = next.effects.filter((effect) => effect.type !== "start-listening" || listens);
  return {
    talk: { ...talk, mode, press: interrupted || mode.phase === "off" ? "up" : press },
    effects:
      interrupted || mode !== next.state ? [...effects, { type: "cancel-listening" }] : effects,
  };
}

export function transitionVoiceTalk(talk: VoiceTalk, event: VoiceTalkEvent): VoiceTalkTransition {
  switch (event.type) {
    case "press":
      return onPress(talk, event.at);
    case "release":
      return onRelease(talk, event.at);
    case "drop":
      return onDrop(talk, event.at);
    case "mic":
      return onMic(talk, event.mic, event.at);
    default:
      return onModeEvent(talk, event);
  }
}

/** What the voice bar shows of the loop; it changes only when the bar does. */
export type VoiceTalkView = VoiceModeView & {
  readonly mic: VoiceMic;
  /** Hold to talk is held down. */
  readonly held: boolean;
};

export const voiceTalkView = (talk: VoiceTalk): VoiceTalkView => ({
  ...voiceModeView(talk.mode),
  mic: talk.mic,
  held: talk.press === "starting" || talk.press === "talking",
});
