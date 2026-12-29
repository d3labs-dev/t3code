import {
  transitionVoiceMode,
  VOICE_MODE_OFF,
  voiceModeView,
  type VoiceModeEffect,
  type VoiceModeEvent,
  type VoiceModeState,
  type VoiceModeView,
} from "../voice-mode/index.ts";
import type { VoiceMessage } from "./messages.ts";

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

/** Reads the agent's messages one at a time while its run goes on, the answer included. */
type Narration = {
  /** Null until the thread's messages are first known. */
  readonly messages: ReadonlyArray<VoiceMessage> | null;
  /** The last message read or passed over. Only messages after it are read. */
  readonly heard: string | null;
  readonly reading: { readonly readId: string; readonly started: boolean } | null;
  /** The microphone is open, so what arrives waits until it closes. */
  readonly recording: boolean;
  /** The finished run's reply, which lets the loop listen again once every message is read. */
  readonly reply: Extract<VoiceModeEvent, { type: "reply" }> | null;
};

const SILENT: Narration = {
  messages: null,
  heard: null,
  reading: null,
  recording: false,
  reply: null,
};

/** Upstream's talk loop, plus who opens its microphone and what is read before the run ends. */
export type VoiceTalk = {
  readonly mode: VoiceModeState;
  readonly mic: VoiceMic;
  readonly press: Press;
  readonly narration: Narration;
};

export type VoiceTalkEvent =
  | VoiceModeEvent
  /** The thread's finished messages: once after `enable`, then whenever they change. */
  | {
      readonly type: "messages";
      readonly at: number;
      readonly messages: ReadonlyArray<VoiceMessage>;
    }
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
  narration: SILENT,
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

function onMessages(
  { messages: known, heard, ...narration }: Narration,
  messages: ReadonlyArray<VoiceMessage>,
): Narration {
  // What was there when voice mode began is not read, nor what a rewind left behind.
  const kept =
    known !== null && (heard === null || messages.some(({ readId }) => readId === heard));
  return { ...narration, messages, heard: kept ? heard : (messages.at(-1)?.readId ?? null) };
}

/** Passes over every message so far; the ones still to come are read. */
const quiet = (narration: Narration): Narration => ({
  ...narration,
  heard: narration.messages?.at(-1)?.readId ?? null,
  reading: null,
});

const STOP_SPEAKING: ReadonlyArray<VoiceModeEffect> = [{ type: "stop-speaking" }];

/** Stops the message being read and passes over those waiting behind it. */
const hush = (talk: VoiceTalk): VoiceTalkTransition =>
  talk.narration.reading === null
    ? stay(talk)
    : { talk: { ...talk, narration: quiet(talk.narration) }, effects: STOP_SPEAKING };

function after(first: VoiceTalkTransition, second: VoiceTalkTransition): VoiceTalkTransition {
  return { talk: second.talk, effects: [...first.effects, ...second.effects] };
}

/** Hands the held reply to upstream's loop, which reads it only if nothing here did. */
function settle(talk: VoiceTalk): VoiceTalkTransition {
  const { reply, messages } = talk.narration;
  if (reply === null) return stay(talk);
  const read = reply.voice && messages?.some(({ readId }) => readId === reply.reply?.readId);
  return onModeEvent(
    { ...talk, narration: { ...talk.narration, reply: null } },
    read ? { ...reply, reply: null } : reply,
  );
}

function onReading(
  talk: VoiceTalk,
  event: Extract<VoiceModeEvent, { type: "reading" | "speak-settled" }>,
): VoiceTalkTransition {
  const { narration, mode } = talk;
  const { reading } = event;
  const set = (next: Narration["reading"]) => ({
    ...talk,
    narration: { ...narration, reading: next },
  });
  const ended = reading.status === "idle" || reading.status === "error";
  if (narration.reading === null) {
    // A message read by hand while the agent works: the next ones wait for it.
    return mode.phase === "working" && event.type === "reading" && reading.id !== null && !ended
      ? stay(set({ readId: reading.id, started: true }))
      : onModeEvent(talk, event);
  }
  if (event.type === "speak-settled") {
    // Nothing in the message was speakable, so Read Aloud never started.
    if (event.readId !== narration.reading.readId || narration.reading.started || !ended)
      return stay(talk);
  } else if (!ended) {
    return stay(set({ ...narration.reading, started: true }));
  } else if (reading.status === "idle" && !narration.reading.started) return stay(talk);
  return {
    talk: set(null),
    effects:
      reading.status === "error"
        ? [
            {
              type: "notice",
              notice: { kind: "read-error", message: reading.error ?? null },
            },
          ]
        : [],
  };
}

function onEvent(talk: VoiceTalk, event: VoiceTalkEvent): VoiceTalkTransition {
  switch (event.type) {
    case "messages":
      return stay({ ...talk, narration: onMessages(talk.narration, event.messages) });
    case "reply":
      return stay({ ...talk, narration: { ...talk.narration, reply: event } });
    case "reading":
    case "speak-settled":
      return onReading(talk, event);
    case "toggle":
    case "escape":
      return talk.narration.reading === null ? onModeEvent(talk, event) : hush(talk);
    case "dictation":
    case "listen-settled": {
      const { phase } = event.dictation;
      const recording = phase === "preparing" || phase === "recording";
      const heard = recording ? hush(talk) : stay(talk);
      const narration = { ...heard.talk.narration, recording };
      return after(heard, onModeEvent({ ...heard.talk, narration }, event));
    }
    case "press": {
      if (talk.press !== "up") return stay(talk);
      const hushed = hush(talk);
      return after(
        hushed,
        // The run is over, so this press starts the next message at once.
        talk.narration.reply === null
          ? onPress(hushed.talk, event.at)
          : settle({ ...hushed.talk, press: "starting" }),
      );
    }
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

/** Reads the next message, or lets the loop go on once there is none. */
function narrate(talk: VoiceTalk): VoiceTalkTransition {
  const { mode, narration } = talk;
  switch (mode.phase) {
    case "off":
      return {
        talk: { ...talk, narration: SILENT },
        effects: narration.reading === null ? [] : STOP_SPEAKING,
      };
    case "sending":
      return stay(talk);
    case "listening":
    case "speaking":
      // Upstream's loop has the voice and the microphone here.
      return stay({ ...talk, narration: { ...quiet(narration), reply: null } });
    case "working":
    case "paused": {
      if (mode.phase === "paused" && mode.reason === "interrupted")
        return {
          talk: { ...talk, narration: quiet(narration) },
          effects: narration.reading === null ? [] : STOP_SPEAKING,
        };
      if (narration.reading !== null) return stay(talk);
      const messages = narration.messages ?? [];
      const next = messages[messages.findIndex(({ readId }) => readId === narration.heard) + 1];
      if (next === undefined) return settle(talk);
      if (talk.press !== "up" || narration.recording) return stay(talk);
      const { readId, markdown } = next;
      return {
        talk: {
          ...talk,
          narration: { ...narration, heard: readId, reading: { readId, started: false } },
        },
        effects: [{ type: "speak", readId, markdown }],
      };
    }
  }
}

export function transitionVoiceTalk(talk: VoiceTalk, event: VoiceTalkEvent): VoiceTalkTransition {
  const next = onEvent(talk, event);
  return after(next, narrate(next.talk));
}

/** What the voice bar shows of the loop; it changes only when the bar does. */
export type VoiceTalkView = VoiceModeView & {
  readonly mic: VoiceMic;
  /** Hold to talk is held down. */
  readonly held: boolean;
};

export const voiceTalkView = (talk: VoiceTalk): VoiceTalkView => ({
  ...(talk.mode.phase !== "off" && talk.narration.reading !== null
    ? { phase: "speaking", threadKey: talk.mode.threadKey }
    : voiceModeView(talk.mode)),
  mic: talk.mic,
  held: talk.press === "starting" || talk.press === "talking",
});
