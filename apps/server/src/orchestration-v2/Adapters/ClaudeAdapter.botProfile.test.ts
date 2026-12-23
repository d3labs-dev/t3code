import { SYSTEM_PROMPT_DYNAMIC_BOUNDARY } from "@anthropic-ai/claude-agent-sdk";
import { assert, describe, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { BotId, BotSlug, type BotHarnessProfile } from "@t3tools/contracts/bot";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as BotHarnessResolver from "@t3tools/provider-core/server/BotHarnessResolver";
import * as ClaudeAdapter from "./ClaudeAdapter.ts";

const MODEL_SELECTION = {
  instanceId: ProviderInstanceId.make(ClaudeAdapter.CLAUDE_PROVIDER),
  model: "claude-sonnet-4-6",
} satisfies ModelSelection;

const CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({
  launchArgs: "--plugin-dir /home/me/claude-plugins",
});

const T3_MCP_SERVERS = {
  "t3-code": {
    type: "http" as const,
    url: "http://127.0.0.1:3773/mcp",
    headers: { Authorization: "Bearer t3" },
  },
};

const BOT_PROFILE: BotHarnessProfile = {
  botId: BotId.make("bot-scout"),
  slug: BotSlug.make("scout"),
  name: "Scout",
  systemPromptMode: "custom",
  staticInstructions: "You are Scout.",
  dynamicContext: "Roster: scout, builder.",
  skillPlugin: {
    path: "/bots/scout/.skills/agents",
    skills: [
      {
        name: "agents:research",
        path: "/bots/scout/.skills/agents/skills/research/SKILL.md",
        enabled: true,
      },
    ],
    readRoots: ["/bots/scout/.skills/agents", "/store/skills"],
    textHash: 0,
  },
  additionalDirectories: ["/workspace", "/bots/scout", "/bots/scout"],
  authSettings: {
    apiKeyHelper: "/usr/local/bin/claude-key",
    anthropicBaseUrl: "https://llm.example",
  },
};
const { skillPlugin: _skillPlugin, ...BOT_PROFILE_WITHOUT_SKILLS } = BOT_PROFILE;

const makeOptions = (botProfile?: BotHarnessProfile) =>
  ClaudeAdapter.makeClaudeQueryOptions({
    modelSelection: MODEL_SELECTION,
    nativeThreadId: "bot-thread",
    resume: false,
    cwd: "/workspace",
    attachmentsDir: "/attachments",
    settings: CLAUDE_SETTINGS,
    mcpServers: T3_MCP_SERVERS,
    toolSearchOverride: "true",
    ...(botProfile === undefined ? {} : { botProfile }),
  });

describe("ClaudeAdapter bot harness profile", () => {
  it("keeps the Claude Code preset for threads without a bot profile", () => {
    const options = makeOptions();
    assert.deepInclude(options.systemPrompt, { type: "preset", preset: "claude_code" });
    assert.deepEqual(options.tools, { type: "preset", preset: "claude_code" });
    assert.isUndefined(options.settingSources);
    assert.isUndefined(options.strictMcpConfig);
    assert.isUndefined(options.skills);
    assert.deepEqual(options.plugins, [{ type: "local", path: "/home/me/claude-plugins" }]);
    assert.notProperty(options.settings, "idleCompaction");
  });

  it("runs a custom-prompt bot on the shared Bot tools, the session's MCP servers, skill plugin and forwarded auth", () => {
    const options = makeOptions(BOT_PROFILE);
    assert.deepEqual(options.systemPrompt, {
      type: "custom",
      prompt: ["You are Scout.", SYSTEM_PROMPT_DYNAMIC_BOUNDARY, "Roster: scout, builder."],
      snapshot: true,
    });
    assert.deepEqual(options.tools, [
      "Read",
      "Write",
      "Edit",
      "Glob",
      "Grep",
      "Bash",
      "WebSearch",
      "WebFetch",
      "AskUserQuestion",
      "ToolSearch",
      "Skill",
    ]);
    assert.deepEqual(options.settingSources, []);
    assert.isTrue(options.strictMcpConfig);
    assert.deepEqual(options.plugins, [{ type: "local", path: "/bots/scout/.skills/agents" }]);
    assert.deepEqual(options.allowedTools, [
      "Read(//bots/scout/.skills/agents/**)",
      "Read(//store/skills/**)",
    ]);
    assert.deepEqual(options.mcpServers, T3_MCP_SERVERS);
    assert.deepEqual(options.additionalDirectories, ["/workspace", "/attachments", "/bots/scout"]);
    const settings = options.settings;
    assert.isObject(settings);
    if (typeof settings !== "object") return;
    assert.equal(settings.apiKeyHelper, "/usr/local/bin/claude-key");
    assert.equal(settings.showThinkingSummaries, true);
    assert.deepInclude(settings.env, {
      ANTHROPIC_BASE_URL: "https://llm.example",
      ENABLE_TOOL_SEARCH: "true",
      CLAUDE_CODE_PLUGIN_DIRS: "",
    });
    assert.isTrue(settings.disableBundledSkills);
    assert.deepEqual(settings.enabledPlugins, { "plugin-authoring@builtin": false });
    assert.notProperty(settings, "idleCompaction");
  });

  it("gives a bot without skills no Skill tool or plugins, and still hides bundled skills", () => {
    const options = makeOptions(BOT_PROFILE_WITHOUT_SKILLS);
    assert.notInclude(options.tools as ReadonlyArray<string>, "Skill");
    assert.isUndefined(options.plugins);
    assert.isUndefined(options.allowedTools);
    const settings = options.settings;
    assert.isObject(settings);
    if (typeof settings !== "object") return;
    assert.isTrue(settings.disableBundledSkills);
    assert.deepEqual(settings.enabledPlugins, { "plugin-authoring@builtin": false });
    assert.equal(settings.env?.CLAUDE_CODE_PLUGIN_DIRS, "");
  });

  it("appends bot instructions to a static Claude Code preset", () => {
    const options = makeOptions({ ...BOT_PROFILE, systemPromptMode: "preset" });
    assert.deepEqual(options.systemPrompt, {
      type: "preset",
      preset: "claude_code",
      excludeDynamicSections: true,
      append: "You are Scout.\n\nRoster: scout, builder.",
      snapshot: true,
    });
  });

  it("keeps a read-only sandbox's tool list for a bot", () => {
    const options = ClaudeAdapter.makeClaudeQueryOptions({
      modelSelection: MODEL_SELECTION,
      nativeThreadId: "bot-thread",
      resume: false,
      cwd: "/workspace",
      tools: ClaudeAdapter.CLAUDE_READ_ONLY_ALLOWED_TOOLS,
      botProfile: BOT_PROFILE,
    });
    assert.deepEqual(options.tools, ["Read", "Glob", "Grep", "Skill"]);
  });

  it("restarts the query when bot skills change but not when its prompt text does", () => {
    const policy = { permissionMode: "default" as const, installPermissionCallback: false };
    const key = (botProfile?: BotHarnessProfile) =>
      ClaudeAdapter.claudeEffectiveQueryPolicyKey(policy, {}, undefined, botProfile);
    assert.deepEqual(key({ ...BOT_PROFILE, dynamicContext: "Roster changed." }), key(BOT_PROFILE));
    assert.notDeepEqual(key(BOT_PROFILE_WITHOUT_SKILLS), key(BOT_PROFILE));
    assert.notDeepEqual(key(BOT_PROFILE), key());
  });

  it.effect("resolves no bot profile by default", () =>
    Effect.gen(function* () {
      const resolver = yield* BotHarnessResolver.BotHarnessResolver;
      const profile = yield* resolver.resolve({
        threadId: ThreadId.make("thread-scout"),
        cwd: null,
      });
      assert.isTrue(Option.isNone(profile));
    }),
  );
});
