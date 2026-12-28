// oxlint-disable effecttsgo/global-timers, effecttsgo/global-date -- plain callbacks a phone app runs outside an Effect runtime
import type { MessageId } from "@t3tools/contracts/baseSchemas";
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
// The completed run's reply can reach the thread detail a moment after its status.
const REPLY_WAIT_MS = 10_000;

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
  readonly turnItemsAtom: (ref: ScopedThreadRef) => Atom.Atom<TurnItems>;
  readonly readAloud: ReturnType<typeof createReadAloudController>;
  readonly readingSettings: () => ReadAloudSettings;
  readonly subscribeDictation: (listener: () => void) => () => void;
  /** Reports the recording's level while there is one; see `voiceActivityLevel`. */
  readonly subscribeLevel: (listener: (level: number) => void) => () => void;
  /** Loads the listening and speaking models, or keeps them loaded. */
  readonly warmModels: () => void;
  /** Called while voice mode is on, to end it when the phone is needed elsewhere. */
  readonly watch: (end: () => void) => () => void;
  readonly notify: (notice: VoiceModeNotice, threadRef: ScopedThreadRef) => void;
};

const turnOf = (shell: EnvironmentThreadShell | null): VoiceModeTurn => ({
  runId: shell?.latestRun?.runId ?? null,
  status: shell?.latestRun?.status ?? null,
  request: shell?.hasPendingApprovals ? "approval" : shell?.hasPendingUserInput ? "input" : null,
});

const sameView = (a: VoiceTalkView, b: VoiceTalkView) =>
  a.mic === b.mic &&
  a.held === b.held &&
  a.phase === b.phase &&
  (a.phase === "off" || (b.phase !== "off" && a.threadKey === b.threadKey)) &&
  (a.phase !== "paused" || (b.phase === "paused" && a.reason === b.reason));

type Reply = { readonly messageId: MessageId; readonly text: string };

/** The run's last finished message that is not commentary, with its last commentary as `fallback`. */
function findReply(rows: TurnItems, runId: string) {
  let fallback: Reply | null = null;
  for (const { item } of [...rows].reverse()) {
    if (item.type !== "assistant_message" || item.runId !== runId) continue;
    if (item.streaming) return { reply: null, fallback: null };
    if (!item.text.trim()) continue;
    const found = { messageId: item.messageId, text: item.text };
    if (item.phase !== "commentary" && item.delivery !== "async")
      return { reply: found, fallback: null };
    fallback ??= found;
  }
  return { reply: null, fallback };
}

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
  let release = () => {};
  let clock: ReturnType<typeof setInterval> | undefined;
  let starting: ReturnType<typeof setTimeout> | undefined;
  let starts = 0;

  const dispatch = (event: VoiceTalkEvent) => {
    const current = host;
    const transition = transitionVoiceTalk(talk, event);
    talk = transition.talk;
    syncClock();
    const next = voiceTalkView(talk);
    if (!sameView(view, next)) {
      view = next;
      for (const listener of listeners) listener();
    }
    if (current === null) return;
    for (const effect of transition.effects) run(effect, current);
    if (talk.mode.phase === "off" && host === current) {
      release();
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

  const waitForReply = (current: VoiceTalkHost, runId: string) =>
    new Promise<Reply | null>((resolve) => {
      const atom = platform.turnItemsAtom(current.threadRef);
      const finish = (reply: Reply | null) => {
        clearTimeout(timer);
        off();
        resolve(reply);
      };
      const check = () => {
        const { reply } = findReply(registry.get(atom), runId);
        if (reply) finish(reply);
      };
      const off = registry.subscribe(atom, check);
      // The answer can trail its commentary, so commentary is read only once the wait is over.
      const timer = setTimeout(
        () => finish(findReply(registry.get(atom), runId).fallback),
        REPLY_WAIT_MS,
      );
      check();
    });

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
            reply: reply && {
              readId: `${scopedThreadKey(current.threadRef)}:${reply.messageId}`,
              markdown: reply.text,
            },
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
        void readAloud
          .start(effect.readId, effect.markdown, platform.readingSettings())
          .then(() => {
            if (host !== current) return;
            dispatch({
              type: "speak-settled",
              at: Date.now(),
              readId: effect.readId,
              reading: readAloud.getSnapshot(),
            });
          });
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
      dispatch({ type: "dictation", at: Date.now(), dictation });
    });
    const offLevel = platform.subscribeLevel((level) => {
      if (talk.mode.phase === "listening")
        dispatch({ type: "sample", at: Date.now(), level, previewLength: 0 });
    });
    const offShell = registry.subscribe(platform.threadShellAtom(current.threadRef), (shell) =>
      dispatch({ type: "turn", at: Date.now(), turn: turnOf(shell) }),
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
        // The bar has no pause: a voice that another app silenced is over.
        if (reading.status === "paused") readAloud.stop();
        else dispatch({ type: "reading", at: Date.now(), reading });
      });
    });
    platform.warmModels();
    const warming = setInterval(platform.warmModels, WARM_MS);
    const offPlatform = platform.watch(close);
    return () => {
      offDictation();
      offLevel();
      offShell();
      offReading();
      clearInterval(warming);
      offPlatform();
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
    },
    close,
    press: () => dispatch({ type: "press", at: Date.now() }),
    release: () => dispatch({ type: "release", at: Date.now() }),
    /** Lets go without sending what was said. */
    drop: () => dispatch({ type: "drop", at: Date.now() }),
    setMic: (mic: VoiceMic) => dispatch({ type: "mic", at: Date.now(), mic }),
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
