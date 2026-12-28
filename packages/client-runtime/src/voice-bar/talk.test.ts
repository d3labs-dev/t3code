import type { OrchestrationV2RunStatus } from "@t3tools/contracts/orchestrationV2";
import { describe, expect, it } from "vite-plus/test";

import {
  transitionVoiceTalk,
  VOICE_TALK_OFF,
  voiceMic,
  voiceTalkView,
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

const press: VoiceTalkEvent = { type: "press", at: 0 };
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
});
