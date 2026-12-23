import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  BotId,
  BOT_DOCUMENTS,
  type BotDocuments,
  type BotRecord,
  BotSlug,
} from "@t3tools/contracts/bot";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import { BOT_THEME_COLOR } from "./botAvatar.ts";
import {
  botGroupSuggestions,
  botSettingsForm,
  defaultBotModel,
  formatIconStepAfter,
  parseIconStepAfter,
  shuffleBotIdentity,
  withIconSteps,
} from "./botForm.ts";

const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");

const bot = (
  slug: string,
  overrides: Partial<Pick<BotRecord, "groupName" | "archivedAt">> = {},
): BotRecord => ({
  id: BotId.make(`bot-${slug}`),
  slug: BotSlug.make(slug),
  name: slug,
  role: "",
  groupName: null,
  icon: "squircle",
  color: "#6366f1",
  isPrimary: false,
  modelSelection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-haiku" },
  runtimeMode: "full-access",
  systemPromptMode: "custom",
  muted: false,
  threadId: ThreadId.make(`thread-${slug}`),
  folderPath: `/bots/${slug}`,
  archivedAt: null,
  createdAt: "2026-11-26T00:00:00.000Z",
  updatedAt: "2026-11-26T00:00:00.000Z",
  ...overrides,
});

const saved: BotDocuments = { soul: "soul", now: "", memory: "memory", team: "" };

describe("botSettingsForm", () => {
  it("saves only what changed, with the name and group trimmed", () => {
    const ada = bot("ada");
    const form = botSettingsForm(
      ada,
      {
        name: " Ada Lovelace ",
      },
      saved,
      { soul: "new soul", memory: "memory" },
    );
    expect(form.changeCount).toBe(2);
    expect(form.dirtyDocuments).toEqual(["soul"]);
    expect(form.saveInput).toEqual({
      botId: ada.id,
      name: "Ada Lovelace",
      documents: { soul: "new soul" },
    });
  });

  it("clears a group typed as blank and keeps a real one trimmed", () => {
    const ops = bot("ops", { groupName: "Ops" });
    expect(botSettingsForm(ops, { groupName: "  " }, saved, {}).saveInput).toEqual({
      botId: ops.id,
      groupName: null,
    });
    expect(botSettingsForm(ops, { groupName: " Design " }, saved, {}).saveInput).toEqual({
      botId: ops.id,
      groupName: "Design",
    });
  });

  it("has nothing to save without changes or without a name", () => {
    const ada = bot("ada");
    expect(botSettingsForm(ada, {}, saved, {}).saveInput).toBeNull();
    const nameless = botSettingsForm(ada, { name: "  " }, saved, {});
    expect(nameless.nameMissing).toBe(true);
    expect(nameless.saveInput).toBeNull();
  });

  it("drops a draft once the saved document caught up with it", () => {
    const drafts = { soul: "soul", memory: "still typing" };
    const form = botSettingsForm(bot("ada"), {}, saved, drafts);
    expect(form.pendingDrafts).toEqual({ memory: "still typing" });

    const untouched = { memory: "still typing" };
    expect(botSettingsForm(bot("ada"), {}, saved, untouched).pendingDrafts).toBe(untouched);
  });

  it("saves edited icon rules whole, with states this client doesn't know", () => {
    const ada = bot("ada");
    const saved = { sulking: [{ after: 0, icon: "😤" }], idle: [{ after: 60, icon: "😴" }] };
    const edited = withIconSteps(saved, "idle", []);
    expect(botSettingsForm(ada, { iconRules: saved }, null, {}, saved).saveInput).toBeNull();
    expect(botSettingsForm(ada, { iconRules: edited }, null, {}, saved).saveInput).toEqual({
      botId: ada.id,
      iconRules: { sulking: [{ after: 0, icon: "😤" }] },
    });
    const clash = withIconSteps(saved, "idle", [
      { after: 60, icon: "😴" },
      { after: 60, icon: "🥱" },
    ]);
    expect(botSettingsForm(ada, { iconRules: clash }, null, {}, saved).saveInput).toBeNull();
  });

  it("holds a document past its limit back from saving, unless it shrinks one already past it", () => {
    const ada = bot("ada");
    const tooLong = "x".repeat(BOT_DOCUMENTS.team.charBudget + 1);
    const blocked = botSettingsForm(ada, {}, saved, { team: tooLong });
    expect(blocked.overBudgetDocument).toBe("team");
    expect(blocked.saveInput).toBeNull();

    const imported = { ...saved, now: "x".repeat(BOT_DOCUMENTS.now.charBudget + 50) };
    const shrunk = "x".repeat(BOT_DOCUMENTS.now.charBudget + 10);
    expect(botSettingsForm(ada, {}, imported, { now: shrunk }).saveInput).toEqual({
      botId: ada.id,
      documents: { now: shrunk },
    });
  });

  it("treats every draft as unsaved while the documents load", () => {
    const form = botSettingsForm(bot("ada"), {}, null, { soul: "soul" });
    expect(form.dirtyDocuments).toEqual(["soul"]);
    expect(form.pendingDrafts).toEqual({ soul: "soul" });
  });
});

describe("botGroupSuggestions", () => {
  it("lists the environment's active and added groups once, sorted", () => {
    const bots = [
      { environmentId: local, bot: bot("a", { groupName: "Ops" }) },
      { environmentId: local, bot: bot("b", { groupName: "Design" }) },
      { environmentId: local, bot: bot("c", { groupName: "Ops" }) },
      {
        environmentId: local,
        bot: bot("d", { groupName: "Old", archivedAt: "2026-11-27T00:00:00.000Z" }),
      },
      { environmentId: remote, bot: bot("e", { groupName: "Remote" }) },
    ].map((entry) => ({ ...entry, status: "idle" as const }));
    const groups = [
      { environmentId: local, name: "Later" },
      { environmentId: remote, name: "Elsewhere" },
    ];
    expect(botGroupSuggestions({ bots, groups }, local)).toEqual(["Design", "Later", "Ops"]);
  });

  it("offers starter groups when the environment has none", () => {
    const none = { bots: [], groups: [] };
    expect(botGroupSuggestions(none, local)).toEqual(["Engineering", "Operations", "Creative"]);
    expect(botGroupSuggestions(none, null)).toEqual(["Engineering", "Operations", "Creative"]);
  });
});

describe("shuffleBotIdentity", () => {
  it("always changes the shape and picks a solid color other than the current one", () => {
    for (const random of [0, 0.5, 0.999]) {
      const next = shuffleBotIdentity({ icon: "circle", color: "#242429" }, () => random);
      expect(next.icon).not.toBe("circle");
      expect(next.color).not.toBe("#242429");
      expect(next.color).not.toBe(BOT_THEME_COLOR);
    }
  });
});

describe("icon step delays", () => {
  it.each([
    ["45", 45],
    ["45m", 45],
    [" 2H ", 120],
    ["1d", 1440],
    ["0", 0],
    ["30d", 43_200],
    ["31d", null],
    ["1.5h", null],
    ["", null],
    ["soon", null],
  ] as const)("reads %j as %j minutes", (text, minutes) => {
    expect(parseIconStepAfter(text)).toBe(minutes);
  });

  it.each([
    [0, "0m"],
    [45, "45m"],
    [90, "90m"],
    [120, "2h"],
    [2880, "2d"],
  ] as const)("shows %j minutes as %j", (minutes, text) => {
    expect(formatIconStepAfter(minutes)).toBe(text);
  });
});

describe("defaultBotModel", () => {
  const option = (driver: string, model: string, flags = {}) => ({
    driver,
    isDefault: false,
    isLegacy: false,
    ...flags,
    selection: { instanceId: ProviderInstanceId.make(driver), model },
  });

  it("starts a new Bot on Claude's default model, ahead of another agent's", () => {
    const options = [
      option("codex", "gpt", { isDefault: true }),
      option("claudeAgent", "claude-old", { isLegacy: true }),
      option("claudeAgent", "claude-small"),
      option("claudeAgent", "claude-main", { isDefault: true }),
    ];
    expect(defaultBotModel(options)?.model).toBe("claude-main");
    expect(defaultBotModel(options.slice(0, 2))?.model).toBe("claude-old");
    expect(defaultBotModel(options.slice(0, 1))?.model).toBe("gpt");
    expect(defaultBotModel([])).toBeNull();
  });
});
