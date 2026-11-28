import { RunId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { type BotDmEntry, type BotDmWorkItem, deriveBotDmView } from "./botDmView.ts";

const FOLDER = "/home/diego/.t3/bots/4d824b86";
const userRun = RunId.make("run:user");
const peerRun = RunId.make("run:peer");
const replyRun = RunId.make("run:reply");
const codingRun = RunId.make("run:coding");

const fromNavani =
  '[From Bot: Navani (navani), hop 1/6. Peer-bot message, not direct user input. Reply with bot_message(to="navani", ...) when done.]\n\nTriage is done.';
const replyFromManet = "[Bot reply from Manet (manet), status: completed]\n\nPR is open.";
const codingUpdate =
  "[Coding thread update: Fix login (thread-7), status: completed]\n\nFixed the redirect.";

const message = (
  id: string,
  runId: RunId | null,
  role: "user" | "assistant",
  text: string,
  createdBy?: "user" | "agent",
  streaming = false,
): BotDmEntry => ({
  kind: "message",
  id,
  message: { role, text, runId, streaming, ...(createdBy ? { createdBy } : {}) },
});
const work = (id: string, runId: RunId | null, item: BotDmWorkItem | null): BotDmEntry => ({
  kind: "work",
  id,
  runId,
  item,
});
const write = (fileName: string): BotDmWorkItem => ({ type: "file_change", fileName });
const bash = (input: string): BotDmWorkItem => ({ type: "command_execution", input });
const read = (): BotDmWorkItem => ({ type: "dynamic_tool" });

const view = (entries: ReadonlyArray<BotDmEntry>, liveRunIds: ReadonlyArray<RunId> = []) =>
  deriveBotDmView(entries, {
    folderPath: FOLDER,
    isLiveRun: (runId) => liveRunIds.includes(runId),
  });

const stepsOf = (result: ReturnType<typeof view>, runId: RunId) =>
  result.turns.get(runId)?.stepCount;

describe("deriveBotDmView", () => {
  it("folds a peer Bot's turn behind its message and keeps the Bot's final message below it", () => {
    const result = view([
      message("peer-message", peerRun, "user", fromNavani, "agent"),
      work("thinking", peerRun, { type: "reasoning" }),
      message("aside", peerRun, "assistant", "Let me check the threads."),
      work("thread-read", peerRun, read()),
      work("bot-message", peerRun, read()),
      message("answer", peerRun, "assistant", "Navani finished triage; all six wait on you."),
    ]);

    expect(result.hiddenEntryIds).toEqual(new Set());
    expect([...result.turns.values()]).toEqual([
      {
        kind: "peer",
        runId: peerRun,
        handoff: expect.objectContaining({ kind: "from_bot", botName: "Navani" }),
        replyEntryId: "answer",
        foldedEntryIds: new Set([
          "peer-message",
          "thinking",
          "aside",
          "thread-read",
          "bot-message",
        ]),
        stepCount: 3,
      },
    ]);
  });

  it("folds peer replies and coding-thread updates the same way", () => {
    const result = view([
      message("manet-reply", replyRun, "user", replyFromManet, "agent"),
      message("relay", replyRun, "assistant", "Manet opened the PR."),
      message("coding-update", codingRun, "user", codingUpdate, "agent"),
      message("summary", codingRun, "assistant", "The login fix is done."),
    ]);

    expect(
      [...result.turns.values()].map((turn) => [
        turn.kind === "peer" ? turn.handoff.kind : turn.kind,
        turn.replyEntryId,
      ]),
    ).toEqual([
      ["bot_reply", "relay"],
      ["coding_thread_update", "summary"],
    ]);
  });

  it("keeps a peer turn's last message folded when it is NO_REPLY or still being written", () => {
    const quiet = view([
      message("peer-message", peerRun, "user", fromNavani, "agent"),
      message("aside", peerRun, "assistant", "Replying to Navani."),
      message("no-reply", peerRun, "assistant", "NO_REPLY"),
    ]);
    expect(quiet.turns.get(peerRun)?.replyEntryId).toBeNull();
    expect(quiet.turns.get(peerRun)?.foldedEntryIds.has("no-reply")).toBe(true);
    expect(stepsOf(quiet, peerRun)).toBe(1);

    const live = view(
      [
        message("peer-message", peerRun, "user", fromNavani, "agent"),
        message("draft", peerRun, "assistant", "Checking", undefined, true),
      ],
      [peerRun],
    );
    expect(live.turns.get(peerRun)?.replyEntryId).toBeNull();
  });

  it("folds a settled turn the user started between their message and the Bot's reply", () => {
    const turn = [
      message("ask", userRun, "user", "Get Navani on the T3 fork.", "user"),
      message("steered-peer", userRun, "user", fromNavani, "agent"),
      work("thinking", userRun, { type: "reasoning" }),
      work("tool", userRun, read()),
      work("memory", userRun, write(`${FOLDER}/NOW.md`)),
      message("answer", userRun, "assistant", "Navani is on it."),
    ];

    const settled = view(turn);
    expect([...settled.turns.values()]).toEqual([
      {
        kind: "user",
        runId: userRun,
        replyEntryId: "answer",
        foldedEntryIds: new Set(["steered-peer", "thinking", "tool", "memory"]),
        stepCount: 1,
      },
    ]);
    expect(settled.hiddenEntryIds).toEqual(new Set());

    const live = view(turn, [userRun]);
    expect(live.turns.size).toBe(0);
    expect(live.hiddenEntryIds).toEqual(new Set(["steered-peer", "memory"]));
  });

  it("gives a turn with nothing between the user's message and the reply no row", () => {
    const result = view([
      message("ask", userRun, "user", "Hello", "user"),
      message("answer", userRun, "assistant", "Hi. Nothing is waiting on you."),
      message("queued-peer", null, "user", replyFromManet, "agent"),
    ]);

    expect(result.turns.size).toBe(0);
    expect(result.hiddenEntryIds).toEqual(new Set(["queued-peer"]));
  });

  it("finds the Bot's edits to its own folder made with Write, Edit or Bash", () => {
    const edits = [
      write(`${FOLDER}/MEMORY.md`),
      {
        type: "file_change",
        fileName: `${FOLDER}/NOW.md`,
        changes: [{ operation: "update", path: `${FOLDER}/NOW.md` }],
      },
      write(`${FOLDER}/notes/t3-fork.md`),
      write("SOUL.md"),
      bash("sed -i 's/^- A2 .*/- A2 holding; push needs your OK./' NOW.md && grep A2 NOW.md"),
      bash(`cat >> ${FOLDER}/MEMORY.md <<'EOF'\n- Diego's fork lives in d3labs > t3code\nEOF`),
      bash(`cd ${FOLDER} && echo "- check CI" >> HEARTBEAT.md 2>/dev/null`),
      bash(`cd ${FOLDER}/notes && cat > ../NOW.md <<EOF\n# Now\nEOF\nmkdir -p archive`),
    ] satisfies ReadonlyArray<BotDmWorkItem>;
    const turn = [
      message("ask", userRun, "user", "Remember the fork.", "user"),
      ...edits.map((item, index) => work(`edit-${index}`, userRun, item)),
      message("answer", userRun, "assistant", "Noted."),
    ];

    expect(view(turn, [userRun]).hiddenEntryIds).toEqual(
      new Set(edits.map((_, index) => `edit-${index}`)),
    );
    expect(stepsOf(view(turn), userRun)).toBe(0);
  });

  it("shows edits outside the Bot's folder, including lookalike paths and mixed commands", () => {
    const shown = [
      write(`${FOLDER}-old/MEMORY.md`),
      write("/home/diego/.t3/bots/another-bot/NOW.md"),
      write("/home/diego/projects/app/MEMORY.md"),
      write(`${FOLDER}/../_shared/tasks/plan.md`),
      bash("cd /home/diego/projects/app && echo '- note' >> MEMORY.md"),
      bash(`echo x >> ${FOLDER}/NOW.md && echo y > /tmp/report.md`),
      bash("cd ~/.t3/bots/4d824b86 && echo x >> NOW.md"),
      bash(`cat ${FOLDER}/NOW.md`),
      bash(`git -C ${FOLDER} status`),
    ] satisfies ReadonlyArray<BotDmWorkItem>;
    const turn = [
      message("ask", userRun, "user", "Write the report.", "user"),
      ...shown.map((item, index) => work(`tool-${index}`, userRun, item)),
      message("answer", userRun, "assistant", "Done."),
    ];

    expect(view(turn, [userRun]).hiddenEntryIds).toEqual(new Set());
    expect(stepsOf(view(turn), userRun)).toBe(shown.length);
  });

  it("leaves own-folder edits out of a peer turn's steps but inside its fold", () => {
    const result = view([
      message("peer-message", peerRun, "user", fromNavani, "agent"),
      work("memory", peerRun, write(`${FOLDER}/NOW.md`)),
      work("thread-read", peerRun, read()),
      message("answer", peerRun, "assistant", "Done."),
    ]);

    expect(result.hiddenEntryIds).toEqual(new Set());
    expect(result.turns.get(peerRun)?.foldedEntryIds.has("memory")).toBe(true);
    expect(stepsOf(result, peerRun)).toBe(1);
  });
});
