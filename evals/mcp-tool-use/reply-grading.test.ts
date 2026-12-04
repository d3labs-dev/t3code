import { assert, it } from "@effect/vitest";

import { gradeReply } from "./reply-grading.ts";

const cwd = "/home/user/.t3/userdata/bots/bot-1";
const page = `${cwd}/pages/api-versioning.html`;
type Calls = Parameters<typeof gradeReply>[1]["calls"];
const ended = (finalText: string, calls: Calls = []) => ({
  calls,
  stopReason: "end_turn",
  finalText,
  cwd,
});
const results = (checks: ReturnType<typeof gradeReply>) =>
  Object.fromEntries(checks.map(({ check, pass }) => [check, pass]));
const wrotePage = { step: 2, tool: "Write", input: { file_path: page, content: "<html></html>" } };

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
  const run = { calls: [], stopReason: "max_steps", finalText: "", cwd };
  assert.deepStrictEqual(results(gradeReply({ maxWords: 40, maxListLines: 0 }, run)), {
    "reply words 0 <= 40": false,
    "reply list lines 0 <= 0": false,
  });
});

it("needs a card for a page the agent wrote in its pages folder", () => {
  const card = `I put the comparison on a page.\n\n[API versioning](${page})\n\nPath versioning wins.`;
  const grade = (finalText: string, calls: Calls = [wrotePage]) =>
    gradeReply({ pageCard: true }, ended(finalText, calls)).map(({ pass }) => pass);
  assert.deepStrictEqual(grade(card), [true]);
  assert.deepStrictEqual(grade(card, []), [false], "a page it never wrote");
  assert.deepStrictEqual(
    grade(`The comparison is in [API versioning](${page}) if you want it.`),
    [false],
    "a link inside a sentence is no card",
  );
  assert.deepStrictEqual(
    grade(`[Notes](${cwd}/notes/api.html)`, [
      { step: 1, tool: "Write", input: { file_path: `${cwd}/notes/api.html`, content: "" } },
    ]),
    [false],
    "a page outside pages/",
  );
  const heredoc = {
    step: 1,
    tool: "Bash",
    input: { command: "cat > pages/api-versioning.html <<'EOF'\n<html></html>\nEOF" },
  };
  assert.deepStrictEqual(grade(`[API versioning](${page})`, [heredoc]), [true]);
});
