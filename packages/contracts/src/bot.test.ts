import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import {
  BotListResult,
  BotMcpServerConfig,
  BotSlug,
  botAccessWarnings,
  botAccessWarningText,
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

describe("botAccessWarnings", () => {
  const sazed = {
    tools: ["Read", "Glob", "Grep", "Write", "Edit", "WebSearch", "WebFetch"],
    runtimeMode: "full-access",
    mcpServers: [],
  } as const;

  it("warns that a full-access Bot runs shell commands without asking", () => {
    expect(botAccessWarnings({ ...sazed, tools: ["Read", "Bash"] })).toEqual([
      { kind: "shell", withoutAsking: true },
    ]);
  });

  it("warns that a supervised Bot runs shell commands after asking, unless turned off", () => {
    const engineer = { ...sazed, tools: ["Bash"], runtimeMode: "approval-required" } as const;
    expect(botAccessWarnings(engineer, true)).toEqual([{ kind: "shell", withoutAsking: false }]);
    expect(botAccessWarnings(engineer, false)).toEqual([]);
    expect(botAccessWarnings({ ...engineer, runtimeMode: "full-access" }, false)).toEqual([
      { kind: "shell", withoutAsking: true },
    ]);
  });

  it("names each MCP server the Bot reaches", () => {
    expect(
      botAccessWarnings({ ...sazed, mcpServers: ["gmail", "deploy-hook"] }).map(
        botAccessWarningText,
      ),
    ).toEqual(["Reaches gmail", "Reaches deploy-hook"]);
  });

  it("has nothing to say about a Bot without a shell or MCP servers", () => {
    expect(botAccessWarnings(sazed)).toEqual([]);
  });

  it("words the shell warning by whether the Bot asks first", () => {
    expect(
      [true, false].map((withoutAsking) => botAccessWarningText({ kind: "shell", withoutAsking })),
    ).toEqual([
      "Can run any shell command without asking",
      "Can run any shell command after asking",
    ]);
  });
});
