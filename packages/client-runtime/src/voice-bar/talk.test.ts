import { RunId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2RunStatus } from "@t3tools/contracts/orchestrationV2";
import { describe, expect, it } from "vite-plus/test";

import {
  transitionVoiceTalk,
  VOICE_TALK_OFF,
  voiceMic,
  voiceTalkView,
  type VoiceHold,
  type VoiceMessage,
  type VoiceTalkEvent,
} from "./index.ts";

const turn = (status: OrchestrationV2RunStatus, request: "approval" | "input" | null = null) => ({
  type: "turn" as const,
  at: 0,
  turn: { runId: "run", status, request },
});
const dictation = (phase: "recording" | "transcribing", sendQueued = false) => ({
  type: "dictation" as const,
  at: 0,
  dictation: { phase, errorCode: null, sendQueued },
});

function play(mode: "hold" | "open", events: ReadonlyArray<VoiceTalkEvent>) {
  let talk = { ...VOICE_TALK_OFF, mic: voiceMic(mode) };
  const enable: VoiceTalkEvent = {
    type: "enable",
    threadKey: "thread",
    at: 0,
    turn: { runId: "run", status: "completed", request: null },
  };
  const effects: Array<string> = [];
  for (const event of [enable, ...events]) {
    const next = transitionVoiceTalk(talk, event);
    talk = next.talk;
    effects.push(...next.effects.map((effect) => effect.type));
  }
  return { view: voiceTalkView(talk), effects };
}

const early = { runId: RunId.make("run"), readId: "early", markdown: "I'll check." };
const answer = { runId: RunId.make("run"), readId: "answer", markdown: "It left yesterday." };

/** Starts voice mode in a thread whose agent is at work, and records what is spoken and heard. */
function converse(mode: "hold" | "open", events: ReadonlyArray<VoiceTalkEvent>) {
  let talk = { ...VOICE_TALK_OFF, mic: voiceMic(mode) };
  const said: Array<string> = [];
  const phases: Array<string> = [];
  for (const event of [
    { type: "enable", threadKey: "thread", at: 0, turn: turn("running").turn } as const,
    messages(),
    ...events,
  ]) {
    const next = transitionVoiceTalk(talk, event);
    talk = next.talk;
    phases.push(voiceTalkView(talk).phase);
    for (const effect of next.effects)
      if (effect.type === "speak") said.push(effect.readId);
      else if (effect.type === "stop-speaking" || effect.type === "start-listening")
        said.push(effect.type);
  }
  return { said, phase: phases.at(-1) };
}
const messages = (...list: ReadonlyArray<VoiceMessage>): VoiceTalkEvent => ({
  type: "messages",
  at: 0,
  messages: list,
});
const reading = (id: string, status: "playing" | "idle"): VoiceTalkEvent => ({
  type: "reading",
  at: 0,
  reading: status === "idle" ? { id: null, status } : { id, status },
});
const reply: VoiceTalkEvent = { type: "reply", at: 0, runId: "run", reply: answer, voice: true };

const press: VoiceTalkEvent = { type: "press", at: 0 };
const hold = (reason: VoiceHold | null): VoiceTalkEvent => ({ type: "hold", at: 0, hold: reason });
const SPEECH_THEN_SILENCE: ReadonlyArray<VoiceTalkEvent> = [
  ...[0, 300, 600].map((at) => ({ type: "sample" as const, at, level: 0.8, previewLength: 0 })),
  { type: "tick", at: 200_000 },
];
const release: VoiceTalkEvent = { type: "release", at: 0 };

describe("voice bar talk", () => {
  it("opens no microphone and sends nothing while a permission request waits", () => {
    const { view, effects } = play("hold", [turn("completed", "approval"), press, release]);
    expect(view).toMatchObject({ phase: "paused", reason: "approval", held: false });
    expect(effects).not.toContain("start-listening");
    expect(effects).not.toContain("submit");
  });

  it("closes an open mic when a question appears, and hold to talk still answers it", () => {
    const waiting = play("open", [dictation("recording"), turn("completed", "input")]);
    expect(waiting.view).toMatchObject({ phase: "paused", reason: "input" });
    expect(waiting.effects.at(-1)).toBe("cancel-listening");

    const answered = play("open", [
      dictation("recording"),
      turn("completed", "input"),
      press,
      dictation("recording"),
      release,
    ]);
    expect(answered.effects.at(-1)).toBe("submit");
    expect(answered.view.phase).toBe("paused");
  });

  it("sends a press let go before the recorder was ready", () => {
    const { view, effects } = play("hold", [press, release, dictation("recording")]);
    expect(effects.slice(-2)).toEqual(["start-listening", "submit"]);
    expect(view.phase).toBe("sending");
  });

  it("sends nothing when the press is interrupted, and the next press still talks", () => {
    const drop: VoiceTalkEvent = { type: "drop", at: 0 };
    const dropped = play("hold", [press, dictation("recording"), drop, release]);
    expect(dropped.effects.at(-1)).toBe("cancel-listening");
    expect(dropped.view).toMatchObject({ phase: "listening", held: false });

    const again = play("hold", [
      press,
      dictation("recording"),
      drop,
      press,
      dictation("recording"),
    ]);
    expect(again.view.held).toBe(true);
  });

  it("reads each message as it arrives, one at a time, then listens without repeating any", () => {
    const working = [messages(early), reading("early", "playing")];
    expect(converse("open", working)).toMatchObject({ said: ["early"], phase: "speaking" });

    const finished = [...working, messages(early, answer), turn("completed"), reply];
    expect(converse("open", finished).said).toEqual(["early"]);

    const answered = [
      ...finished,
      reading("early", "idle"),
      reading("answer", "playing"),
      reading("answer", "idle"),
    ];
    expect(converse("open", answered)).toEqual({
      said: ["early", "answer", "start-listening"],
      phase: "listening",
    });
  });

  it("holds what arrives while the person talks, and reads it once the microphone closes", () => {
    const talking = [
      messages(early),
      reading("early", "playing"),
      press,
      reading("early", "idle"),
      dictation("recording"),
      messages(early, answer),
      release,
    ];
    expect(converse("hold", talking).said).not.toContain("answer");
    expect(converse("hold", [...talking, dictation("transcribing", true)]).said.at(-1)).toBe(
      "answer",
    );
  });

  it("drops the sentence a call interrupts, and listens again when the call ends", () => {
    const calling = play("open", [dictation("recording"), hold("call")]);
    expect(calling.effects.at(-1)).toBe("cancel-listening");
    expect(calling.view).toMatchObject({ phase: "listening", hold: "call" });

    const during = play("open", [dictation("recording"), hold("call"), ...SPEECH_THEN_SILENCE]);
    expect(during.effects).not.toContain("submit");
    expect(during.view.phase).toBe("listening");

    const after = play("open", [dictation("recording"), hold("call"), hold(null)]);
    expect(after.effects.at(-1)).toBe("start-listening");
    expect(after.view.hold).toBeNull();
  });

  it("reads the message a call cut off again, and what arrived during the call after it", () => {
    const calling = [
      messages(early),
      reading("early", "playing"),
      hold("call"),
      reading("early", "idle"),
      messages(early, answer),
      turn("completed"),
      reply,
    ];
    expect(converse("open", calling).said).toEqual(["early", "stop-speaking"]);

    const after = [...calling, hold(null), reading("early", "playing"), reading("early", "idle")];
    expect(converse("open", after).said).toEqual(["early", "stop-speaking", "early", "answer"]);
  });

  it("reads a message again when a lost connection broke it off", () => {
    const { said } = converse("open", [
      messages(early),
      reading("early", "playing"),
      hold("offline"),
      { type: "reading", at: 0, reading: { id: "early", status: "error" } },
      hold(null),
    ]);
    expect(said).toEqual(["early", "early"]);
  });

  it("reads nothing that was in the chat before voice mode began", () => {
    const { effects } = play("hold", [messages(early), turn("running")]);
    expect(effects).not.toContain("speak");
  });
});
