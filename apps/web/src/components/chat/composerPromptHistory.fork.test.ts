import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { BotId, BotSlug } from "@t3tools/contracts/bot";
import {
  botContextRecord,
  formatComposerContextReference,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";
import { describe, expect, it } from "vite-plus/test";

import {
  buildComposerPromptHistoryEntries,
  stepComposerPromptHistory,
} from "./composerPromptHistory";
import { environmentContextRecord } from "@t3tools/shared/composerContextReferences";

describe("buildComposerPromptHistoryEntries", () => {
  it("keeps thread, machine and Bot mentions with the records the draft needs to resolve them", () => {
    const environmentId = EnvironmentId.make("env-1");
    const thread = threadContextRecord(
      { environmentId, threadId: ThreadId.make("thread-1") },
      "Correct invoice charge categories",
    );
    const unmentioned = threadContextRecord(
      { environmentId, threadId: ThreadId.make("thread-2") },
      "Removed before send",
    );
    const machine = environmentContextRecord(environmentId, "Build box");
    const bot = botContextRecord({
      id: BotId.make("bot-1"),
      name: "Reviewer",
      slug: BotSlug.make("reviewer"),
      role: "Reviews PRs",
      threadId: ThreadId.make("thread-reviewer"),
    });
    const threadChip = formatComposerContextReference(thread);
    const machineChip = formatComposerContextReference(machine);
    const botChip = formatComposerContextReference(bot);
    const [entry] = buildComposerPromptHistoryEntries([
      {
        id: "m1",
        role: "user",
        text: `Agent in ${threadChip} finished on ${machineChip}, ask ${botChip}. See [Gone](t3-context://v1/thread/gone) ![shot](t3-context://v1/image/img-1)`,
        context: { version: 1, records: [thread, unmentioned, machine, bot] },
      },
    ]);
    expect(entry).toEqual({
      id: "m1",
      prompt: `Agent in ${threadChip} finished on ${machineChip}, ask ${botChip}. See`,
      mentions: { threadContexts: [thread], environmentContexts: [machine] },
    });
    const recalled = stepComposerPromptHistory({
      direction: "backward",
      entries: [entry!],
      position: null,
      currentPrompt: "",
    });
    expect(recalled?.mentions).toEqual({
      threadContexts: [thread],
      environmentContexts: [machine],
    });
  });
});
