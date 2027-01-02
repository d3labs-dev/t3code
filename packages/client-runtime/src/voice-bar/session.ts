// oxlint-disable effecttsgo/global-timers, effecttsgo/global-date -- plain callbacks a phone app runs outside an Effect runtime
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import type { ReadAloudSettings } from "@t3tools/contracts/readAloud";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { scopedThreadKey } from "../environment/index.ts";
import type { createReadAloudController } from "../readAloud.ts";
import type { EnvironmentThreadShell } from "../state/models.ts";
import {
  voiceModeNeedsClock,
  type VoiceModeDictation,
  type VoiceModeEffect,
  type VoiceModeNotice,
  type VoiceModeTurn,
} from "../voice-mode/index.ts";
import { voiceMessages, voiceReply, type VoiceMessage } from "./messages.ts";
import {
  transitionVoiceTalk,
  VOICE_TALK_OFF,
  voiceMic,
  voiceTalkView,
  type MicMode,
  type VoiceMic,
  type VoiceTalkEvent,
  type VoiceTalkView,
} from "./talk.ts";

type TurnItems = OrchestrationV2ThreadProjection["visibleTurnItems"];

const TICK_MS = 250;
// Shorter than the shortest idle unload of either model.
const WARM_MS = 60_000;
// The completed run's last message can reach the thread detail a moment after its status.
const REPLY_WAIT_MS = 10_000;
const HOLD_CHECK_MS = 500;
/** A connection gone this long ends voice mode. */
const OFFLINE_LIMIT_MS = 120_000;
// A ringing phone can silence the voice just before it reports the call.
const SILENCED_WAIT_MS = 1_000;

export type VoiceTalkNotice = VoiceModeNotice | { readonly kind: "connection-lost" };

/** The message box voice mode listens and sends through. */
export type VoiceTalkHost = {
  readonly threadRef: ScopedThreadRef;
  /** This box's dictation, as of now. */
  readonly dictation: () => VoiceModeDictation;
  /** Settles once the recording started or was refused. */
  readonly startDictation: () => Promise<void>;
  /** Ends the recording and sends its words once they are written down. */
  readonly submit: () => void;
  readonly cancelDictation: () => void;
};

export type VoiceTalkPlatform = {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly threadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadShell | null>;
  /** The thread's own record, null until it is loaded. */
  readonly threadAtom: (
    ref: ScopedThreadRef,
  ) => Atom.Atom<{ readonly projection: Pick<OrchestrationV2ThreadProjection, "runs"> } | null>;
  readonly turnItemsAtom: (ref: ScopedThreadRef) => Atom.Atom<TurnItems>;
  readonly readAloud: ReturnType<typeof createReadAloudController>;
  readonly readingSettings: () => ReadAloudSettings;
  readonly subscribeDictation: (listener: () => void) => () => void;
  /** Reports the recording's level while there is one; see `voiceActivityLevel`. */
  readonly subscribeLevel: (listener: (level: number) => void) => () => void;
  /** Loads the listening and speaking models, or keeps them loaded. */
  readonly warmModels: () => void;
  /** Whether a call rings or is on. */
  readonly inCall: () => boolean;
  /** Whether everything a turn needs can be reached: the thread, the listening and the voice. */
  readonly connectedAtom: (ref: ScopedThreadRef) => Atom.Atom<boolean>;
  /**
   * Called when voice mode turns on. Returns what to do when it turns off, which learns whether it
   * ended by itself or was closed.
   */
  readonly watch: (threadRef: ScopedThreadRef, end: () => void) => (byItself: boolean) => void;
  readonly notify: (notice: VoiceTalkNotice, threadRef: ScopedThreadRef) => void;
};

const turnOf = (shell: EnvironmentThreadShell | null): VoiceModeTurn => ({
  runId: shell?.latestRun?.runId ?? null,
  status: shell?.latestRun?.status ?? null,
  request: shell?.hasPendingApprovals ? "approval" : shell?.hasPendingUserInput ? "input" : null,
});

const sameView = (a: VoiceTalkView, b: VoiceTalkView) =>
  a.mic === b.mic &&
  a.held === b.held &&
  a.hold === b.hold &&
  a.phase === b.phase &&
  (a.phase === "off" || (b.phase !== "off" && a.threadKey === b.threadKey)) &&
  (a.phase !== "paused" || (b.phase === "paused" && a.reason === b.reason));

/**
 * Runs the voice bar's talk loop for the one message box it is open in. The web app has upstream's
 * own runner, which also handles several message boxes and a browser's recorder.
 */
export function createVoiceTalkSession(platform: VoiceTalkPlatform) {
  const { registry, readAloud } = platform;
  const listeners = new Set<() => void>();
  let talk = VOICE_TALK_OFF;
  let view = voiceTalkView(talk);
  let host: VoiceTalkHost | null = null;
  let release = (_byItself: boolean) => {};
  let clock: ReturnType<typeof setInterval> | undefined;
  let starting: ReturnType<typeof setTimeout> | undefined;
  let starts = 0;

  const dispatch = (event: VoiceTalkEvent, byItself = event.type !== "disable") => {
    const current = host;
    const transition = transitionVoiceTalk(talk, event);
    // An effect can dispatch again; only the event that turned voice mode off ends it.
    const turnedOff = talk.mode.phase !== "off" && transition.talk.mode.phase === "off";
    talk = transition.talk;
    syncClock();
    const next = voiceTalkView(talk);
    if (!sameView(view, next)) {
      view = next;
      for (const listener of listeners) listener();
    }
    if (current === null) return;
    for (const effect of transition.effects) run(effect, current);
    if (turnedOff && host === current) {
      release(byItself);
      host = null;
    }
  };

  const syncClock = () => {
    const needed = voiceModeNeedsClock(talk.mode);
    if (needed) clock ??= setInterval(() => dispatch({ type: "tick", at: Date.now() }), TICK_MS);
    else {
      clearInterval(clock);
      clock = undefined;
    }
  };

  const dispatchMessages = (ref: ScopedThreadRef) => {
    // While the thread is not loaded its messages are unknown, not gone.
    if (registry.get(platform.threadAtom(ref)) !== null)
      dispatch({ type: "messages", at: Date.now(), messages: readMessages(ref) });
  };

  const readMessages = (ref: ScopedThreadRef) =>
    voiceMessages(
      registry.get(platform.turnItemsAtom(ref)),
      registry.get(platform.threadShellAtom(ref))?.captain,
      (id) => `${scopedThreadKey(ref)}:${id}`,
    );

  const waitForReply = ({ threadRef }: VoiceTalkHost, runId: string) =>
    new Promise<VoiceMessage | null>((resolve) => {
      const thread = platform.threadAtom(threadRef);
      const finish = (reply: VoiceMessage | null) => {
        clearTimeout(timer);
        off();
        resolve(reply);
      };
      const check = () => {
        const runs = registry.get(thread)?.projection.runs ?? [];
        const reply = voiceReply(readMessages(threadRef), runs, runId);
        if (reply !== undefined) finish(reply);
      };
      const off = registry.subscribe(thread, check);
      const timer = setTimeout(() => finish(null), REPLY_WAIT_MS);
      check();
    });

  const speak = async (current: VoiceTalkHost, readId: string, markdown: string) => {
    const settings = platform.readingSettings();
    if (settings.provider !== "off") await readAloud.start(readId, markdown, settings);
    if (host === current)
      dispatch({
        type: "speak-settled",
        at: Date.now(),
        readId,
        reading: readAloud.getSnapshot(),
      });
  };

  const run = (effect: VoiceModeEffect, current: VoiceTalkHost): void => {
    switch (effect.type) {
      case "start-listening": {
        const reading = readAloud.getSnapshot();
        if (reading.status === "loading" || reading.status === "playing") {
          dispatch({ type: "reading", at: Date.now(), reading });
          return;
        }
        const start = ++starts;
        clearTimeout(starting);
        // The end of one recording can ask for the next while the recorder still closes.
        starting = setTimeout(() => {
          if (host !== current) return;
          void current.startDictation().finally(() => {
            if (host !== current || start !== starts) return;
            dispatch({
              type: "listen-settled",
              at: Date.now(),
              attempt: effect.attempt,
              dictation: current.dictation(),
            });
          });
        });
        return;
      }
      case "submit":
        current.submit();
        return;
      case "cancel-listening":
        starts++;
        clearTimeout(starting);
        current.cancelDictation();
        return;
      case "find-reply":
        void waitForReply(current, effect.runId).then((reply) => {
          if (host !== current) return;
          dispatch({
            type: "reply",
            at: Date.now(),
            runId: effect.runId,
            reply,
            voice: platform.readingSettings().provider !== "off",
          });
        });
        return;
      case "speak": {
        const dictation = current.dictation();
        // Words being said are not read over; they become the next message.
        if (dictation.phase === "preparing" || dictation.phase === "recording") {
          dispatch({ type: "dictation", at: Date.now(), dictation });
          return;
        }
        void speak(current, effect.readId, effect.markdown);
        return;
      }
      case "stop-speaking":
        readAloud.stop();
        return;
      case "notice":
        platform.notify(effect.notice, current.threadRef);
        return;
    }
  };

  const watch = (current: VoiceTalkHost) => {
    const connected = platform.connectedAtom(current.threadRef);
    let offlineSince: number | null = null;
    const checkHold = () => {
      if (host !== current) return;
      const now = Date.now();
      const online = registry.get(connected);
      offlineSince = online ? null : (offlineSince ?? now);
      if (offlineSince !== null && now - offlineSince >= OFFLINE_LIMIT_MS) {
        platform.notify({ kind: "connection-lost" }, current.threadRef);
        dispatch({ type: "disable" }, true);
        return;
      }
      const hold = platform.inCall() ? "call" : online ? null : "offline";
      if (hold !== talk.hold) dispatch({ type: "hold", at: now, hold });
    };
    const holds = setInterval(checkHold, HOLD_CHECK_MS);
    const offConnected = registry.subscribe(connected, checkHold);
    let last = current.dictation();
    const offDictation = platform.subscribeDictation(() => {
      const dictation = current.dictation();
      if (
        last.phase === dictation.phase &&
        last.errorCode === dictation.errorCode &&
        last.sendQueued === dictation.sendQueued
      )
        return;
      last = dictation;
      const { mode } = talk;
      // The bar cannot discard a recording, so its connection went away, perhaps before it shows.
      if (
        mode.phase === "listening" &&
        mode.recordingSince !== null &&
        dictation.phase === "idle"
      ) {
        dispatch({ type: "hold", at: Date.now(), hold: "offline" });
        return;
      }
      dispatch({ type: "dictation", at: Date.now(), dictation });
    });
    const offLevel = platform.subscribeLevel((level) => {
      if (talk.mode.phase === "listening")
        dispatch({ type: "sample", at: Date.now(), level, previewLength: 0 });
    });
    const offShell = registry.subscribe(platform.threadShellAtom(current.threadRef), (shell) =>
      dispatch({ type: "turn", at: Date.now(), turn: turnOf(shell) }),
    );
    const offMessages = registry.subscribe(platform.turnItemsAtom(current.threadRef), () =>
      dispatchMessages(current.threadRef),
    );
    // A new speed can pass through idle within one task, so the state is read once it has settled.
    let readingQueued = false;
    const offReading = readAloud.subscribe(() => {
      if (readingQueued) return;
      readingQueued = true;
      queueMicrotask(() => {
        readingQueued = false;
        if (host !== current) return;
        const reading = readAloud.getSnapshot();
        // The bar has no pause: a voice that another app silenced is over, unless a call did it.
        if (reading.status === "paused")
          setTimeout(() => {
            if (host === current && readAloud.getSnapshot().status === "paused") readAloud.stop();
          }, SILENCED_WAIT_MS);
        else dispatch({ type: "reading", at: Date.now(), reading });
      });
    });
    platform.warmModels();
    const warming = setInterval(platform.warmModels, WARM_MS);
    const offPlatform = platform.watch(current.threadRef, close);
    return (byItself: boolean) => {
      clearInterval(holds);
      offConnected();
      offDictation();
      offLevel();
      offShell();
      offMessages();
      offReading();
      clearInterval(warming);
      offPlatform(byItself);
    };
  };

  /** Ends voice mode, or only that of `host`. A sentence still being said is dropped. */
  const close = (only?: VoiceTalkHost) => {
    if (host === null || (only !== undefined && host !== only)) return;
    dispatch({ type: "disable" });
  };

  return {
    open: (next: VoiceTalkHost, micMode: MicMode) => {
      close();
      readAloud.stop();
      host = next;
      release = watch(next);
      talk = { ...VOICE_TALK_OFF, mic: voiceMic(micMode) };
      dispatch({
        type: "enable",
        threadKey: scopedThreadKey(next.threadRef),
        at: Date.now(),
        turn: turnOf(registry.get(platform.threadShellAtom(next.threadRef))),
      });
      dispatchMessages(next.threadRef);
    },
    close,
    press: () => dispatch({ type: "press", at: Date.now() }),
    release: () => dispatch({ type: "release", at: Date.now() }),
    /** Lets go without sending what was said. */
    drop: () => dispatch({ type: "drop", at: Date.now() }),
    setMic: (mic: VoiceMic) => dispatch({ type: "mic", at: Date.now(), mic }),
    /** Stops the voice and passes over what waits behind it. The agent's work goes on. */
    interrupt: () => {
      if (view.phase === "speaking") dispatch({ type: "escape", at: Date.now() });
      else readAloud.stop();
    },
    /** Talks again after a turn that failed or was stopped. */
    resume: () => dispatch({ type: "toggle", at: Date.now() }),
    getView: () => view,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
