import {
  botAvatarReference,
  BotId,
  type BotDocuments,
  type BotIconRule,
  type BotIconRules,
  type BotRecord,
  BotSlug,
  DEFAULT_BOT_ICON_RULES,
  DEFAULT_BOT_PROACTIVE_CONFIG,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { BOT_THEME_COLOR } from "./botAvatar.ts";
import {
  type BotIconRulesDraft,
  type BotIconTimelineDraftEntry,
  type BotSettingsPatch,
  botGroupSuggestions,
  botIconRulesDraft,
  botSettingsForm,
  shuffleBotIdentity,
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
  tools: ["Read"],
  mcpServerNames: [],
  customMcpServers: {},
  skills: [],
  systemPromptMode: "custom",
  proactive: DEFAULT_BOT_PROACTIVE_CONFIG,
  iconRules: DEFAULT_BOT_ICON_RULES,
  muted: false,
  threadId: ThreadId.make(`thread-${slug}`),
  folderPath: `/bots/${slug}`,
  archivedAt: null,
  createdAt: "2026-11-26T00:00:00.000Z",
  updatedAt: "2026-11-26T00:00:00.000Z",
  ...overrides,
});

const saved: BotDocuments = { soul: "soul", now: "", memory: "memory", heartbeat: "" };

describe("botSettingsForm", () => {
  it("saves only what changed, with the name and group trimmed", () => {
    const ada = bot("ada");
    const form = botSettingsForm(
      ada,
      {
        name: " Ada Lovelace ",
        tools: ["Read"],
        proactive: { ...DEFAULT_BOT_PROACTIVE_CONFIG },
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

  it("treats every draft as unsaved while the documents load", () => {
    const form = botSettingsForm(bot("ada"), {}, null, { soul: "soul" });
    expect(form.dirtyDocuments).toEqual(["soul"]);
    expect(form.pendingDrafts).toEqual({ soul: "soul" });
  });
});

describe("botSettingsForm icon rules", () => {
  const STORED = botAvatarReference("a".repeat(64), "webp");
  const UPLOAD = "data:image/webp;base64,UklGRg==";
  const savedRules: BotIconRules = {
    ...DEFAULT_BOT_ICON_RULES,
    timelines: {
      ...DEFAULT_BOT_ICON_RULES.timelines,
      workDuration: [{ startMinutes: 0, image: STORED }],
    },
    ruleShapes: { ...DEFAULT_BOT_ICON_RULES.ruleShapes, leftOnDelivered: "star" },
  };
  const ada = { ...bot("ada"), iconRules: savedRules };
  const savedDraft = botIconRulesDraft(savedRules);
  const entry = (
    key: string,
    startMinutes: number,
    image: string,
    invalidText: string | null = null,
  ): BotIconTimelineDraftEntry => ({ key, startMinutes, invalidText, image });
  const withTimeline = (
    rule: BotIconRule,
    entries: ReadonlyArray<BotIconTimelineDraftEntry>,
  ): BotIconRulesDraft => ({
    ...savedDraft,
    timelines: { ...savedDraft.timelines, [rule]: entries },
  });
  const form = (patch: BotSettingsPatch, record: BotRecord = ada) =>
    botSettingsForm(record, patch, saved, {});

  it("starts from the saved rules with stable keys and nothing to save, as after Discard", () => {
    const untouched = form({});
    expect(untouched.shown.iconRules).toEqual(savedDraft);
    expect(untouched.shown.iconRules.timelines.workDuration[0]?.key).toBe(
      botIconRulesDraft(structuredClone(savedRules)).timelines.workDuration[0]?.key,
    );
    expect(untouched.changeCount).toBe(0);
    expect(untouched.iconRulesProblem).toBeNull();
    expect(untouched.saveInput).toBeNull();
  });

  it("counts any difference from the saved rules as one change", () => {
    const reordered: BotIconRulesDraft = {
      ...withTimeline("lastCalled", [entry("new-1", 120, UPLOAD)]),
      order: ["lastCalled", "workDuration", "leftOnDelivered"],
    };
    expect(form({ iconRules: reordered }).changeCount).toBe(1);
  });

  it("never counts new keys as a change", () => {
    const rekeyed = withTimeline("workDuration", [entry("another-key", 0, STORED)]);
    const rekeyedForm = form({ iconRules: rekeyed });
    expect(rekeyedForm.changeCount).toBe(0);
    expect(rekeyedForm.saveInput).toBeNull();
  });

  it("sends the whole rules without keys or invalid text, new uploads included", () => {
    const iconRules = withTimeline("workDuration", [
      entry("saved", 0, STORED),
      entry("new-1", 15, UPLOAD),
    ]);
    expect(form({ iconRules }).saveInput).toEqual({
      botId: ada.id,
      iconRules: {
        ...savedRules,
        timelines: {
          ...savedRules.timelines,
          workDuration: [
            { startMinutes: 0, image: STORED },
            { startMinutes: 15, image: UPLOAD },
          ],
        },
      },
    });
  });

  it("keeps the other mode's hidden data in what it sends (D31)", () => {
    const shapeIcon = form({ iconRules: { ...savedDraft, lastCalledShapeAfterMinutes: 30 } });
    expect(shapeIcon.saveInput?.iconRules?.timelines).toEqual(savedRules.timelines);

    const imageIcon = form(
      { iconRules: withTimeline("leftOnDelivered", [entry("new-1", 5, UPLOAD)]) },
      { ...ada, icon: STORED },
    );
    expect(imageIcon.saveInput?.iconRules?.ruleShapes).toEqual(savedRules.ruleShapes);

    const emoji = form({ icon: "🦊" });
    expect(emoji.shown.iconRules).toEqual(savedDraft);
    expect(emoji.saveInput).toEqual({ botId: ada.id, icon: "🦊" });
  });

  const imageBot = { ...ada, icon: STORED };
  const badTimeline = withTimeline("workDuration", [
    entry("saved", 0, STORED),
    entry("new-1", 15, UPLOAD, "1.5h"),
  ]);
  const lastCalledShape: BotIconRulesDraft = {
    ...savedDraft,
    ruleShapes: { ...savedDraft.ruleShapes, lastCalled: "cat" },
  };

  it("blocks saving while a start time holds text it couldn't read", () => {
    const invalid = form({ iconRules: badTimeline }, imageBot);
    expect(invalid.iconRulesProblem).toBe("timeline");
    expect(invalid.saveInput).toBeNull();
  });

  it("blocks saving while two images in one rule share a start time", () => {
    const iconRules = withTimeline("workDuration", [
      entry("saved", 15, STORED),
      entry("new-1", 15, UPLOAD),
    ]);
    const repeated = form({ iconRules }, imageBot);
    expect(repeated.iconRulesProblem).toBe("timeline");
    expect(repeated.saveInput).toBeNull();
  });

  it("allows the same start time in different rules", () => {
    const iconRules = withTimeline("lastCalled", [entry("new-1", 0, UPLOAD)]);
    const sameMinute = form({ iconRules }, imageBot);
    expect(sameMinute.iconRulesProblem).toBeNull();
    expect(sameMinute.saveInput).not.toBeNull();
  });

  it("blocks saving on a bad lastCalled time only while lastCalled has a shape", () => {
    const unreadable = form({ iconRules: { ...lastCalledShape, lastCalledInvalidText: "soon" } });
    expect(unreadable.iconRulesProblem).toBe("shapes");
    expect(unreadable.saveInput).toBeNull();
    const zero = form({ iconRules: { ...lastCalledShape, lastCalledShapeAfterMinutes: 0 } });
    expect(zero.iconRulesProblem).toBe("shapes");
    expect(form({ iconRules: lastCalledShape }).iconRulesProblem).toBeNull();

    const unset = { ...savedDraft, lastCalledInvalidText: "soon", lastCalledShapeAfterMinutes: 0 };
    expect(form({ iconRules: unset }).iconRulesProblem).toBeNull();
  });

  it("counts text it couldn't read as a change, so Discard and the close prompt apply", () => {
    const unchangedTime = withTimeline("workDuration", [entry("saved", 0, STORED, "soon")]);
    expect(form({ iconRules: unchangedTime }, imageBot).changeCount).toBe(1);
    expect(form({ iconRules: { ...savedDraft, lastCalledInvalidText: "soon" } }).changeCount).toBe(
      1,
    );
    expect(form({}, imageBot).changeCount).toBe(0);
  });

  it("sends the saved timeline when a hidden one can't be read, rather than blocking Save", () => {
    const toStar = form({ icon: "star", iconRules: badTimeline }, imageBot);
    expect(toStar.iconRulesProblem).toBeNull();
    expect(toStar.saveInput).toEqual({
      botId: ada.id,
      icon: "star",
      iconRules: {
        ...savedRules,
        ruleShapes: { ...savedRules.ruleShapes, leftOnDelivered: null },
      },
    });
  });

  it("sends the saved lastCalled shape and time when hidden ones are bad", () => {
    const unreadable = form({
      icon: UPLOAD,
      iconRules: { ...lastCalledShape, lastCalledInvalidText: "soon" },
    });
    expect(unreadable.iconRulesProblem).toBeNull();
    expect(unreadable.saveInput).toEqual({ botId: ada.id, icon: UPLOAD, iconRules: savedRules });

    const zero = form({
      icon: UPLOAD,
      iconRules: { ...lastCalledShape, lastCalledShapeAfterMinutes: 0 },
    });
    expect(zero.iconRulesProblem).toBeNull();
    expect(zero.saveInput).toEqual({ botId: ada.id, icon: UPLOAD });
  });

  it("gates neither mode for an emoji Default Icon", () => {
    const bothBad: BotIconRulesDraft = {
      ...badTimeline,
      ruleShapes: lastCalledShape.ruleShapes,
      lastCalledInvalidText: "soon",
    };
    const emoji = form({ icon: "🦊", iconRules: bothBad });
    expect(emoji.iconRulesProblem).toBeNull();
    expect(emoji.saveInput?.iconRules).toEqual(savedRules);
  });

  it("still sends a valid edit to the hidden mode (D31)", () => {
    const iconRules = { ...lastCalledShape, lastCalledShapeAfterMinutes: 30 };
    expect(form({ iconRules }, imageBot).saveInput?.iconRules).toEqual({
      ...savedRules,
      ruleShapes: { ...savedRules.ruleShapes, lastCalled: "cat" },
      lastCalledShapeAfterMinutes: 30,
    });
  });

  it("turns off a rule shape the draft Default Icon now uses, as the server will (D32)", () => {
    const star = form({ icon: "star" });
    expect(star.shown.iconRules.ruleShapes.leftOnDelivered).toBeNull();
    expect(star.changeCount).toBe(2);
    expect(star.saveInput).toEqual({
      botId: ada.id,
      icon: "star",
      iconRules: {
        ...savedRules,
        ruleShapes: { ...savedRules.ruleShapes, leftOnDelivered: null },
      },
    });
    const back = form({ icon: "squircle" });
    expect(back.shown.iconRules.ruleShapes.leftOnDelivered).toBe("star");
    expect(back.saveInput).toBeNull();
  });
});

describe("botGroupSuggestions", () => {
  it("lists the environment's active groups once, sorted", () => {
    const bots = [
      { environmentId: local, bot: bot("a", { groupName: "Ops" }) },
      { environmentId: local, bot: bot("b", { groupName: "Design" }) },
      { environmentId: local, bot: bot("c", { groupName: "Ops" }) },
      {
        environmentId: local,
        bot: bot("d", { groupName: "Old", archivedAt: "2026-11-27T00:00:00.000Z" }),
      },
      { environmentId: remote, bot: bot("e", { groupName: "Remote" }) },
    ].map((entry) => ({
      ...entry,
      status: "idle" as const,
      workingSince: null,
      deliveredAt: null,
      erroredAt: null,
    }));
    expect(botGroupSuggestions(bots, local)).toEqual(["Design", "Ops"]);
  });

  it("offers starter groups when the environment has none", () => {
    expect(botGroupSuggestions([], local)).toEqual(["Engineering", "Operations", "Creative"]);
    expect(botGroupSuggestions([], null)).toEqual(["Engineering", "Operations", "Creative"]);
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
