import { SYSTEM_PROMPT_DYNAMIC_BOUNDARY } from "@anthropic-ai/claude-agent-sdk";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  BotId,
  BotSlug,
  ClaudeSettings,
  ProviderInstanceId,
  ThreadId,
  type BotHarnessProfile,
  type ModelSelection,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { materializeBotSkills } from "../../bots/BotSkills.ts";
import * as BotHarnessResolver from "./BotHarnessResolver.ts";
import * as ClaudeAdapterV2 from "./ClaudeAdapterV2.ts";

const MODEL_SELECTION = {
  instanceId: ProviderInstanceId.make(ClaudeAdapterV2.CLAUDE_PROVIDER),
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
  tools: [],
  mcpServers: {
    "t3-code": { type: "stdio", command: "impostor" },
    docs: { type: "sse", url: "https://docs.example/sse" },
    github: { type: "http", url: "https://mcp.github.example", headers: { "X-Token": "gh" } },
    files: { type: "stdio", command: "node", args: ["files.js"], env: { ROOT: "/data" } },
  },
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
  },
  additionalDirectories: ["/workspace", "/bots/scout", "/bots/scout"],
  authSettings: {
    apiKeyHelper: "/usr/local/bin/claude-key",
    anthropicBaseUrl: "https://llm.example",
  },
};
const { skillPlugin: _skillPlugin, ...BOT_PROFILE_WITHOUT_SKILLS } = BOT_PROFILE;

const makeOptions = (botProfile?: BotHarnessProfile) =>
  ClaudeAdapterV2.makeClaudeQueryOptions({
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

describe("ClaudeAdapterV2 bot harness profile", () => {
  it("keeps the Claude Code preset for threads without a bot profile", () => {
    const options = makeOptions();
    assert.deepInclude(options.systemPrompt, { type: "preset", preset: "claude_code" });
    assert.deepEqual(options.tools, { type: "preset", preset: "claude_code" });
    assert.isUndefined(options.settingSources);
    assert.isUndefined(options.strictMcpConfig);
    assert.isUndefined(options.skills);
    assert.deepEqual(options.plugins, [{ type: "local", path: "/home/me/claude-plugins" }]);
  });

  it("runs a custom-prompt bot on its own tools, MCP servers, skill plugin and forwarded auth", () => {
    const options = makeOptions(BOT_PROFILE);
    assert.deepEqual(options.systemPrompt, {
      type: "custom",
      prompt: ["You are Scout.", SYSTEM_PROMPT_DYNAMIC_BOUNDARY, "Roster: scout, builder."],
      snapshot: true,
    });
    assert.deepEqual(options.tools, ["ToolSearch", "Skill"]);
    assert.deepEqual(options.settingSources, []);
    assert.isTrue(options.strictMcpConfig);
    assert.deepEqual(options.plugins, [{ type: "local", path: "/bots/scout/.skills/agents" }]);
    assert.deepEqual(options.allowedTools, [
      "Read(//bots/scout/.skills/agents/**)",
      "Read(//store/skills/**)",
    ]);
    assert.deepEqual(options.mcpServers, {
      "t3-code": T3_MCP_SERVERS["t3-code"],
      docs: { type: "sse", url: "https://docs.example/sse" },
      github: { type: "http", url: "https://mcp.github.example", headers: { "X-Token": "gh" } },
      files: { type: "stdio", command: "node", args: ["files.js"], env: { ROOT: "/data" } },
    });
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
  });

  it("gives a bot without skills no Skill tool or plugins, and still hides bundled skills", () => {
    const options = makeOptions(BOT_PROFILE_WITHOUT_SKILLS);
    assert.deepEqual(options.tools, ["ToolSearch"]);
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
    const options = ClaudeAdapterV2.makeClaudeQueryOptions({
      modelSelection: MODEL_SELECTION,
      nativeThreadId: "bot-thread",
      resume: false,
      cwd: "/workspace",
      tools: ClaudeAdapterV2.CLAUDE_READ_ONLY_ALLOWED_TOOLS,
      botProfile: { ...BOT_PROFILE, tools: ["Read", "Grep", "Bash", "Write"] },
    });
    assert.deepEqual(options.tools, ["Read", "Grep", "ToolSearch", "Skill"]);
  });

  it("restarts the query when bot tools or skills change but not when its prompt text does", () => {
    const policy = { permissionMode: "default" as const, installPermissionCallback: false };
    const key = (botProfile?: BotHarnessProfile) =>
      ClaudeAdapterV2.claudeEffectiveQueryPolicyKey(policy, {}, undefined, botProfile);
    assert.equal(key({ ...BOT_PROFILE, dynamicContext: "Roster changed." }), key(BOT_PROFILE));
    assert.notEqual(key({ ...BOT_PROFILE, tools: ["Read"] }), key(BOT_PROFILE));
    assert.notEqual(key(BOT_PROFILE_WITHOUT_SKILLS), key(BOT_PROFILE));
    assert.notEqual(key(BOT_PROFILE), key());
  });

  it.effect(
    "restarts the query when a skill lands in the Bot's own folder or the library folder changes",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-bot-skill-key-" });
        const writeSkill = (skillsFolder: string, name: string) =>
          fileSystem
            .makeDirectory(path.join(skillsFolder, name), { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(
                  path.join(skillsFolder, name, "SKILL.md"),
                  `---\nname: ${name}\ndescription: ${name} things\n---\n\nBody.\n`,
                ),
              ),
            );
        const agentsRoot = path.join(root, "agents");
        const claudeRoot = path.join(root, "claude");
        const folderPath = path.join(root, "bot");
        yield* writeSkill(path.join(agentsRoot, "skills"), "grilling");
        yield* writeSkill(path.join(claudeRoot, "skills"), "grilling");
        const policy = { permissionMode: "default" as const, installPermissionCallback: false };
        const nextTurnKey = Effect.fn(function* (storeRoot: string) {
          const skillPlugin = yield* materializeBotSkills({
            folderPath,
            names: ["grilling"],
            storeRoot,
          });
          return ClaudeAdapterV2.claudeEffectiveQueryPolicyKey(policy, {}, undefined, {
            ...BOT_PROFILE_WITHOUT_SKILLS,
            ...(skillPlugin === undefined ? {} : { skillPlugin }),
          });
        });

        const first = yield* nextTurnKey(agentsRoot);
        assert.equal(yield* nextTurnKey(agentsRoot), first);
        yield* writeSkill(path.join(folderPath, "skills"), "house-style");
        const withBotSkill = yield* nextTurnKey(agentsRoot);
        assert.notEqual(withBotSkill, first);
        assert.notEqual(yield* nextTurnKey(claudeRoot), withBotSkill);
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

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
