import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import {
  BOT_ICON_LAST_CALLED_SHAPE_DEFAULT_MINUTES,
  BOT_ICON_MAX_START_MINUTES,
  BOT_ICON_RULE_DEFAULT_ORDER,
  BOT_ICON_TIMELINE_MAX_ENTRIES,
  BotCreateInput,
  BotListResult,
  BotMcpServerConfig,
  BotRosterEntry,
  BotSlug,
  BotUpdateInput,
  DEFAULT_BOT_ICON_RULES,
  DEFAULT_BOT_PROACTIVE_CONFIG,
  slugifyBotName,
} from "./bot.ts";

const decodeSlug = Schema.decodeUnknownSync(BotSlug);
const decodeMcpServer = Schema.decodeUnknownSync(BotMcpServerConfig);
const decodeListResult = Schema.decodeUnknownSync(BotListResult);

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

describe("BotMcpServerConfig", () => {
  it("decodes each transport by its type", () => {
    expect(
      decodeMcpServer({
        type: "stdio",
        command: " npx ",
        args: ["-y", "server"],
        env: { TOKEN: "x" },
      }),
    ).toEqual({ type: "stdio", command: "npx", args: ["-y", "server"], env: { TOKEN: "x" } });
    expect(decodeMcpServer({ type: "http", url: "https://mcp.test", headers: { a: "b" } })).toEqual(
      { type: "http", url: "https://mcp.test", headers: { a: "b" } },
    );
    expect(decodeMcpServer({ type: "sse", url: "https://mcp.test/sse" })).toEqual({
      type: "sse",
      url: "https://mcp.test/sse",
    });
  });

  it.each([
    { type: "stdio", command: "  " },
    { type: "stdio", url: "https://mcp.test" },
    { type: "http" },
    { type: "ws", url: "wss://mcp.test" },
  ])("rejects %j", (config) => {
    expect(() => decodeMcpServer(config)).toThrow();
  });
});

describe("BotListResult", () => {
  const link = {
    botId: "bot-1",
    threadId: "thread-2",
    status: "pending",
    createdAt: "2026-11-26T00:00:00.000Z",
    resolvedAt: null,
  };

  it("drops coding-thread links a newer server sends with an unknown status", () => {
    const decoded = decodeListResult({
      bots: [],
      availableMcpServers: [],
      backingProjectId: null,
      codingThreads: [link, { ...link, threadId: "thread-3", status: "paused" }],
    });
    expect(decoded.codingThreads.map(({ threadId }) => threadId)).toEqual(["thread-2"]);
  });
});

const decodeRoster = Schema.decodeUnknownSync(BotRosterEntry);
const decodeCreate = Schema.decodeUnknownSync(BotCreateInput);
const decodeUpdate = Schema.decodeUnknownSync(BotUpdateInput);

const storedBot = {
  id: "bot-1",
  slug: "kelsier",
  name: "Kelsier",
  role: "",
  groupName: null,
  icon: "squircle",
  color: "#6366f1",
  isPrimary: true,
  modelSelection: { instanceId: "codex", model: "gpt-5.4" },
  runtimeMode: "full-access",
  tools: [],
  mcpServerNames: [],
  customMcpServers: {},
  skills: [],
  systemPromptMode: "custom",
  proactive: DEFAULT_BOT_PROACTIVE_CONFIG,
  muted: false,
  threadId: "thread-1",
  folderPath: "/bots/kelsier",
  archivedAt: null,
  createdAt: "2026-11-26T00:00:00.000Z",
  updatedAt: "2026-11-26T00:00:00.000Z",
};

const reference = (type: string, digit = "a") => `avatar:${digit.repeat(64)}.${type}`;
const entry = (startMinutes: number, image = reference("png")) => ({ startMinutes, image });

const iconRules = (overrides: Record<string, unknown> = {}) => ({
  order: [...BOT_ICON_RULE_DEFAULT_ORDER],
  timelines: { workDuration: [entry(0)], leftOnDelivered: [], lastCalled: [] },
  ruleShapes: { workDuration: "star", leftOnDelivered: null, lastCalled: null },
  lastCalledShapeAfterMinutes: 120,
  ...overrides,
});

describe("BotRosterEntry", () => {
  it("decodes a Bot and roster from before icon rules to the defaults", () => {
    const decoded = decodeRoster({ bot: storedBot, status: "idle" });
    expect(decoded.bot.iconRules).toEqual(DEFAULT_BOT_ICON_RULES);
    expect(decoded.bot.iconRules.lastCalledShapeAfterMinutes).toBe(
      BOT_ICON_LAST_CALLED_SHAPE_DEFAULT_MINUTES,
    );
    expect([decoded.workingSince, decoded.deliveredAt, decoded.erroredAt]).toEqual([
      null,
      null,
      null,
    ]);
  });

  it("keeps stored icon rules that exceed today's input limits", () => {
    const overLimit = {
      order: ["lastCalled", "someFutureRule", "workDuration"],
      timelines: {
        workDuration: Array.from({ length: BOT_ICON_TIMELINE_MAX_ENTRIES + 2 }, () =>
          entry(BOT_ICON_MAX_START_MINUTES + 1, reference("gif")),
        ),
        leftOnDelivered: [],
        lastCalled: [],
      },
      ruleShapes: { workDuration: "someFutureShape", leftOnDelivered: null, lastCalled: null },
      lastCalledShapeAfterMinutes: 0,
    };
    const decoded = decodeRoster({
      bot: { ...storedBot, iconRules: overLimit },
      status: "working",
      workingSince: "2026-11-26T01:00:00.000Z",
    });
    expect(decoded.bot.iconRules.order).toEqual(["lastCalled", "workDuration"]);
    expect(decoded.bot.iconRules.timelines.workDuration).toHaveLength(8);
    expect(decoded.bot.iconRules.ruleShapes.workDuration).toBeNull();
    expect(decoded.workingSince).toBe("2026-11-26T01:00:00.000Z");
  });
});

describe("BotIconRulesInput", () => {
  it("accepts stored references and png, jpeg or webp uploads", () => {
    const rules = iconRules({
      order: ["lastCalled", "workDuration", "leftOnDelivered"],
      timelines: {
        workDuration: [
          entry(0, reference("webp")),
          entry(30, "data:image/png;base64,AAAA"),
          entry(60, "data:image/jpeg;base64,AAAA"),
          entry(90, "data:image/webp;base64,AAAA"),
        ],
        leftOnDelivered: [entry(BOT_ICON_MAX_START_MINUTES)],
        lastCalled: [],
      },
    });
    expect(
      decodeCreate({ name: "Kelsier", modelSelection: storedBot.modelSelection, iconRules: rules })
        .iconRules,
    ).toEqual(rules);
    expect(decodeUpdate({ botId: "bot-1", iconRules: rules }).iconRules).toEqual(rules);
  });

  it.each([
    [
      "a GIF upload",
      {
        timelines: {
          workDuration: [entry(0, "data:image/gif;base64,AAAA")],
          leftOnDelivered: [],
          lastCalled: [],
        },
      },
    ],
    [
      "a stored GIF",
      {
        timelines: {
          workDuration: [entry(0, reference("gif"))],
          leftOnDelivered: [],
          lastCalled: [],
        },
      },
    ],
    [
      "an svg upload",
      {
        timelines: {
          workDuration: [entry(0, "data:image/svg+xml;base64,AAAA")],
          leftOnDelivered: [],
          lastCalled: [],
        },
      },
    ],
    [
      "a 7th timeline entry",
      {
        timelines: {
          workDuration: Array.from({ length: BOT_ICON_TIMELINE_MAX_ENTRIES + 1 }, (_, index) =>
            entry(index),
          ),
          leftOnDelivered: [],
          lastCalled: [],
        },
      },
    ],
    [
      "a repeated start minute",
      {
        timelines: {
          workDuration: [entry(5), entry(5, reference("png", "b"))],
          leftOnDelivered: [],
          lastCalled: [],
        },
      },
    ],
    [
      "a start minute past a year",
      {
        timelines: {
          workDuration: [entry(BOT_ICON_MAX_START_MINUTES + 1)],
          leftOnDelivered: [],
          lastCalled: [],
        },
      },
    ],
    [
      "a negative start minute",
      { timelines: { workDuration: [entry(-1)], leftOnDelivered: [], lastCalled: [] } },
    ],
    ["a repeated rule in the order", { order: ["workDuration", "workDuration", "lastCalled"] }],
    ["a missing rule in the order", { order: ["workDuration", "lastCalled"] }],
    [
      "an unknown rule in the order",
      { order: ["workDuration", "leftOnDelivered", "lastCalled", "typing"] },
    ],
    [
      "an unknown shape",
      { ruleShapes: { workDuration: "hexagram", leftOnDelivered: null, lastCalled: null } },
    ],
    ["a zero-minute last-called delay", { lastCalledShapeAfterMinutes: 0 }],
    [
      "a last-called delay past a year",
      { lastCalledShapeAfterMinutes: BOT_ICON_MAX_START_MINUTES + 1 },
    ],
  ])("rejects %s", (_, overrides) => {
    expect(() => decodeUpdate({ botId: "bot-1", iconRules: iconRules(overrides) })).toThrow();
  });
});
