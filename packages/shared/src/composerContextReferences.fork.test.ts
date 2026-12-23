import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { BotId, BotSlug } from "@t3tools/contracts/bot";
import { describe, expect, it } from "vite-plus/test";

import {
  botContextRecord,
  formatComposerContextReference,
  projectComposerContextForProvider,
} from "./composerContextReferences.ts";

describe("provider projection", () => {
  it("projects a mentioned Bot as a card with its slug, role and thread", () => {
    const record = botContextRecord({
      id: BotId.make("bot-1"),
      name: "Reviewer",
      slug: BotSlug.make("reviewer"),
      role: "Reviews pull requests\nbefore merge",
      threadId: ThreadId.make("thread-reviewer"),
    });
    const projected = projectComposerContextForProvider({
      text: `Ask ${formatComposerContextReference(record)} later`,
      records: [record],
    });
    expect(projected.startsWith(`Ask [Bot: Reviewer; ref=${record.contextId}] later`)).toBe(true);
    expect(projected).toContain(`<context kind="bot" id="${record.contextId}">`);
    expect(projected).toContain("Bot: Reviewer (@reviewer)");
    expect(projected).toContain("role: Reviews pull requests before merge");
    expect(projected).toContain("Bot threadId: thread-reviewer");
  });
});
