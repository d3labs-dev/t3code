import { MessageId, RunId } from "@t3tools/contracts";
import { BOT_DREAMING_PROMPT } from "@t3tools/shared/botDreaming";
import { describe, expect, it } from "vite-plus/test";

import { botBackgroundRuns } from "./botBackgroundRuns.ts";

const dreamRun = RunId.make("dream");

const prompt = (id: string, runId: RunId, text: string, sender: "server" | "web" = "server") => ({
  id: MessageId.make(id),
  role: "user",
  runId,
  text,
  streaming: false,
  createdBy: sender === "server" ? "agent" : "user",
  creationSource: sender,
});
const reply = (id: string, runId: RunId, text: string, streaming = false) => ({
  id: MessageId.make(id),
  role: "assistant",
  runId,
  text,
  streaming,
});

describe("botBackgroundRuns", () => {
  it("hides the server's consolidation runs unless someone wrote into them", () => {
    const dream = [
      prompt("dream", dreamRun, BOT_DREAMING_PROMPT),
      reply("dream-reply", dreamRun, "Updated NOW.md."),
    ];
    const never = (_runId: RunId) => false;

    expect(botBackgroundRuns(dream, never)).toEqual(new Set([dreamRun]));
    expect(
      botBackgroundRuns([...dream, prompt("steered", dreamRun, "Are you there?", "web")], never),
    ).toEqual(new Set());
    expect(
      botBackgroundRuns([prompt("typed-dream", dreamRun, BOT_DREAMING_PROMPT, "web")], never),
    ).toEqual(new Set());
  });

  it("hides a finished mention run only when the Bot answered it quietly", () => {
    const mentionRun = RunId.make("mention");
    const notice = prompt(
      "notice",
      mentionRun,
      "[Mention from the user in thread: Fix login (thread-7). This is a notice, not a task.]\n\nFYI, this shipped.",
    );
    const hidden = (last: ReturnType<typeof reply>, liveRunId: RunId | null = null) =>
      botBackgroundRuns([notice, last], (runId) => runId === liveRunId).has(mentionRun);

    expect(hidden(reply("ack", mentionRun, "NO_REPLY"))).toBe(true);
    expect(hidden(reply("ack", mentionRun, "Noted, I'll review it when you ask."))).toBe(false);
    expect(hidden(reply("ack", mentionRun, "NO_REPLY", true))).toBe(false);
    expect(hidden(reply("ack", mentionRun, "NO_REPLY"), mentionRun)).toBe(false);
    expect(
      botBackgroundRuns(
        [
          notice,
          prompt("typed", mentionRun, "What did they ask?", "web"),
          reply("ack", mentionRun, "NO_REPLY"),
        ],
        () => false,
      ),
    ).toEqual(new Set());
  });
});
