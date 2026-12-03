import { expect, it } from "vite-plus/test";

import { BOT_DREAMING_PROMPT } from "./botDreaming.ts";

it("tidies NOW.md down to decisions, commitments and next actions, dropping task bookkeeping", () => {
  const nowStep = BOT_DREAMING_PROMPT.split("\n").find((line) => line.includes("NOW.md")) ?? "";

  for (const kind of ["decision", "commitment", "next action"]) {
    expect(nowStep).toContain(kind);
  }
  expect(nowStep).not.toContain("active coding threads");
  expect(nowStep).toMatch(/(drop|remove)[^.]*task/i);
});
