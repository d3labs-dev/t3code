import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { BotDesign, BotListResult, BotSlug, slugifyBotName } from "./bot.ts";

const decodeSlug = Schema.decodeUnknownSync(BotSlug);
const decodeListResult = Schema.decodeUnknownSync(BotListResult);
const encodeListResult = Schema.encodeSync(BotListResult);
const decodeDesign = Schema.decodeUnknownSync(BotDesign);
const encodeDesign = Schema.encodeSync(BotDesign);

describe("slugifyBotName", () => {
  it.each([
    ["Chief of Staff", "chief-of-staff"],
    ["  Matcha!! ", "matcha"],
    ["Café Crème", "cafe-creme"],
    ["Eng Lead #2", "eng-lead-2"],
    ["--already-slugged--", "already-slugged"],
    ["🤖", "bot"],
    ["抹茶", "bot"],
    ["", "bot"],
  ])("slugifies %j as %j", (name, slug) => {
    expect(slugifyBotName(name)).toBe(slug);
  });

  it("keeps long names within the slug limit without a trailing hyphen", () => {
    const slug = slugifyBotName(`${"a".repeat(39)} tail`);
    expect(slug).toBe("a".repeat(39));
    expect(decodeSlug(slugifyBotName("word ".repeat(20)))).toHaveLength(39);
  });
});

describe("BotSlug", () => {
  it.each(["a", "matcha", "eng-lead-2", "0", "a".repeat(40)])("accepts %j", (slug) => {
    expect(decodeSlug(slug)).toBe(slug);
  });

  it.each(["", "-a", "a-", "Matcha", "a_b", " matcha", "a".repeat(41)])("rejects %j", (slug) => {
    expect(() => decodeSlug(slug)).toThrow();
  });
});

describe("BotListResult", () => {
  const link = {
    botId: "bot-1",
    threadId: "thread-2",
    status: "open",
    createdAt: "2026-11-26T00:00:00.000Z",
    closedAt: null,
  };

  it("drops coding-thread links a newer server sends with an unknown status", () => {
    const decoded = decodeListResult({
      bots: [],
      backingProjectId: null,
      codingThreads: [link, { ...link, threadId: "thread-3", status: "paused" }],
    });
    expect(decoded.codingThreads.map(({ threadId }) => threadId)).toEqual(["thread-2"]);
  });

  it("decodes a roster from a server that predates avatar states", () => {
    const decoded = decodeListResult({
      bots: [
        {
          bot: {
            id: "bot-1",
            slug: "ada",
            name: "Ada",
            role: "",
            groupName: null,
            icon: "circle",
            color: "theme",
            isPrimary: true,
            modelSelection: { instanceId: "claudeAgent", model: "claude-haiku" },
            runtimeMode: "full-access",
            tools: ["Read"],
            skills: ["grilling"],
            systemPromptMode: "custom",
            muted: false,
            threadId: "thread-1",
            folderPath: "/bots/bot-1",
            archivedAt: null,
            createdAt: "2026-11-26T00:00:00.000Z",
            updatedAt: "2026-11-26T00:00:00.000Z",
          },
          status: "working",
        },
      ],
      backingProjectId: null,
      codingThreads: [],
    });
    expect(decoded.bots.map(({ status, since }) => ({ status, since }))).toEqual([
      { status: "working", since: 0 },
    ]);
    // Apps installed before every Bot had the same tools and skills drop a Bot without these fields.
    expect(decoded.bots[0]?.bot).not.toHaveProperty("tools");
    expect(decoded.bots[0]?.bot).not.toHaveProperty("skills");
    expect(encodeListResult(decoded).bots[0]?.bot).toMatchObject({ tools: [], skills: [] });
  });
});

describe("BotDesign", () => {
  it("sends the tool list installed apps require, and reads none", () => {
    const design = decodeDesign({
      name: "Scout",
      modelSelection: { instanceId: "claudeAgent", model: "claude-haiku" },
      runtimeMode: "full-access",
    });
    expect(design).not.toHaveProperty("tools");
    expect(encodeDesign(design)).toMatchObject({ tools: [] });
  });
});
