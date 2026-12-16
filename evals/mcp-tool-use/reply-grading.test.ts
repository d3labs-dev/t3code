import { assert, it } from "@effect/vitest";

import { gradeReply } from "./reply-grading.ts";

const ended = (finalText: string) => ({ stopReason: "end_turn", finalText });
const results = (checks: ReturnType<typeof gradeReply>) =>
  Object.fromEntries(checks.map(({ check, pass }) => [check, pass]));

it("counts words, headings and list lines the way the reply reads", () => {
  const reply = [
    "## Root cause",
    "**What changed**",
    "The worker sent the email twice.",
    "- dedupe on the invoice id",
    "2. add a test",
    "```sh",
    "# not a heading",
    "- not a list",
    "```",
    "See [the fix](https://github.com/acme/app/pull/587).",
  ].join("\n");
  assert.deepStrictEqual(
    results(gradeReply({ maxWords: 30, maxHeadings: 0, maxListLines: 0 }, ended(reply))),
    {
      "reply words 27 <= 30": true,
      "reply headings 2 <= 0": false,
      "reply list lines 2 <= 0": false,
    },
  );
});

it("bounds reply length from both sides", () => {
  const reply =
    "Yes. A rebase replays each commit onto the new base, so every replayed commit gets a new SHA.";
  assert.deepStrictEqual(results(gradeReply({ maxWords: 10, minWords: 5 }, ended(reply))), {
    "reply words 18 <= 10": false,
    "reply words 18 >= 5": true,
  });
});

it("fails every check when the turn never ended", () => {
  const run = { stopReason: "max_steps", finalText: "" };
  assert.deepStrictEqual(results(gradeReply({ maxWords: 40, maxListLines: 0 }, run)), {
    "reply words 0 <= 40": false,
    "reply list lines 0 <= 0": false,
  });
});
