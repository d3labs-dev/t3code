import {
  botAvatarReference,
  type BotIconRule,
  type BotIconRules,
  type BotIconRulesInput,
  type BotIconTimelineEntry,
  DEFAULT_BOT_ICON_RULES,
  RuntimeRequestId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  type BotIconInput,
  botIconInputs,
  botLeftForYouSinceMs,
  isUnreadSinceVisit,
  resolveBotIcon,
  upcomingBotIconImage,
} from "./botIconRules.ts";

const MINUTE = 60_000;
const NOW = Date.UTC(2026, 10, 30, 12);
const minutesAgo = (minutes: number) => NOW - minutes * MINUTE;

const image = (name: string) => botAvatarReference(name.repeat(64).slice(0, 64), "webp");
const IMAGE_ICON = image("0");
const WORK_0 = image("a");
const WORK_15 = image("b");
const WORK_60 = image("c");
const LEFT_0 = image("d");
const LEFT_30 = image("e");
const CALLED_120 = image("f");

const entry = (
  startMinutes: number,
  reference: ReturnType<typeof image>,
): BotIconTimelineEntry => ({
  startMinutes,
  image: reference,
});

const DRAFT_AT_30 = { startMinutes: 30, image: "data:image/webp;base64,UklGRg==" };

const EMPTY_RULES = DEFAULT_BOT_ICON_RULES;

const TIMELINES: BotIconRules = {
  ...EMPTY_RULES,
  timelines: {
    workDuration: [entry(60, WORK_60), entry(0, WORK_0), entry(15, WORK_15)],
    leftOnDelivered: [entry(0, LEFT_0), entry(30, LEFT_30)],
    lastCalled: [entry(120, CALLED_120)],
  },
};

const SHAPES: BotIconRules = {
  ...EMPTY_RULES,
  ruleShapes: { workDuration: "star", leftOnDelivered: "cloud", lastCalled: "cat" },
};

function resolve(overrides: Partial<BotIconInput>) {
  return resolveBotIcon({
    icon: IMAGE_ICON,
    iconRules: TIMELINES,
    muted: false,
    nowMs: NOW,
    workStartMs: null,
    leftForYouSinceMs: null,
    lastActionMs: null,
    ...overrides,
  });
}

const withOrder = (rules: BotIconRules, order: ReadonlyArray<BotIconRule>): BotIconRules => ({
  ...rules,
  order,
});

describe("resolveBotIcon in image mode", () => {
  it("shows the Default Icon when no rule applies", () => {
    expect(resolve({})).toEqual({ glyph: "default", rule: null, nextChangeAtMs: null });
  });

  it("shows the latest entry reached, in whole minutes", () => {
    expect(resolve({ workStartMs: minutesAgo(20) })).toEqual({
      glyph: { kind: "image", reference: WORK_15 },
      rule: "workDuration",
      nextChangeAtMs: minutesAgo(20) + 60 * MINUTE,
    });
    expect(resolve({ workStartMs: NOW - 15 * MINUTE + 1 }).glyph).toEqual({
      kind: "image",
      reference: WORK_0,
    });
    expect(resolve({ workStartMs: minutesAgo(15) }).glyph).toEqual({
      kind: "image",
      reference: WORK_15,
    });
  });

  it("changes nothing after the last entry", () => {
    expect(resolve({ workStartMs: minutesAgo(600) })).toEqual({
      glyph: { kind: "image", reference: WORK_60 },
      rule: "workDuration",
      nextChangeAtMs: null,
    });
  });

  it("gives the slot to the earliest rule in the Bot's order", () => {
    const both = { workStartMs: minutesAgo(5), leftForYouSinceMs: minutesAgo(5) };
    expect(resolve(both).glyph).toEqual({ kind: "image", reference: WORK_0 });
    const reordered = withOrder(TIMELINES, ["leftOnDelivered", "workDuration", "lastCalled"]);
    expect(resolve({ ...both, iconRules: reordered }).glyph).toEqual({
      kind: "image",
      reference: LEFT_0,
    });
  });

  it("skips a rule before its first entry, until that entry is reached (D27)", () => {
    const lateWork: BotIconRules = {
      ...TIMELINES,
      timelines: { ...TIMELINES.timelines, workDuration: [entry(30, WORK_0)] },
    };
    const workStartMs = minutesAgo(10);
    const before = resolve({ iconRules: lateWork, workStartMs, leftForYouSinceMs: minutesAgo(40) });
    expect(before).toEqual({
      glyph: { kind: "image", reference: LEFT_30 },
      rule: "leftOnDelivered",
      nextChangeAtMs: workStartMs + 30 * MINUTE,
    });
    const after = resolve({
      iconRules: lateWork,
      nowMs: workStartMs + 30 * MINUTE,
      workStartMs,
      leftForYouSinceMs: minutesAgo(40),
    });
    expect(after.glyph).toEqual({ kind: "image", reference: WORK_0 });
  });

  it("skips an empty timeline", () => {
    const noWork: BotIconRules = {
      ...TIMELINES,
      timelines: { ...TIMELINES.timelines, workDuration: [] },
    };
    expect(
      resolve({ iconRules: noWork, workStartMs: minutesAgo(5), leftForYouSinceMs: minutesAgo(5) }),
    ).toEqual({
      glyph: { kind: "image", reference: LEFT_0 },
      rule: "leftOnDelivered",
      nextChangeAtMs: minutesAgo(5) + 30 * MINUTE,
    });
  });

  it("restarts workDuration at 0 when the Bot resumes after waiting (D16)", () => {
    const working = resolve({ workStartMs: minutesAgo(90) });
    expect(working.glyph).toEqual({ kind: "image", reference: WORK_60 });

    const waiting = resolve({ leftForYouSinceMs: minutesAgo(2) });
    expect(waiting.glyph).toEqual({ kind: "image", reference: LEFT_0 });

    const resumed = resolve({ workStartMs: NOW });
    expect(resumed).toEqual({
      glyph: { kind: "image", reference: WORK_0 },
      rule: "workDuration",
      nextChangeAtMs: NOW + 15 * MINUTE,
    });
  });

  it("shows lastCalled once its first entry is reached", () => {
    expect(resolve({ lastActionMs: minutesAgo(119) })).toEqual({
      glyph: "default",
      rule: null,
      nextChangeAtMs: minutesAgo(119) + 120 * MINUTE,
    });
    expect(resolve({ lastActionMs: minutesAgo(120) })).toEqual({
      glyph: { kind: "image", reference: CALLED_120 },
      rule: "lastCalled",
      nextChangeAtMs: null,
    });
  });

  it("works from an unsaved image upload as the Default Icon", () => {
    expect(
      resolve({ icon: "data:image/png;base64,iVBORw0KGgo=", workStartMs: minutesAgo(1) }).glyph,
    ).toEqual({ kind: "image", reference: WORK_0 });
  });
});

describe("resolveBotIcon nextChangeAtMs", () => {
  it("is the holder's next entry", () => {
    expect(resolve({ leftForYouSinceMs: minutesAgo(10) }).nextChangeAtMs).toBe(
      minutesAgo(10) + 30 * MINUTE,
    );
  });

  it("is an earlier rule's first entry when that comes before the holder's next entry", () => {
    const lateWork: BotIconRules = {
      ...TIMELINES,
      timelines: { ...TIMELINES.timelines, workDuration: [entry(5, WORK_0)] },
    };
    expect(
      resolve({
        iconRules: lateWork,
        workStartMs: minutesAgo(1),
        leftForYouSinceMs: minutesAgo(10),
      }).nextChangeAtMs,
    ).toBe(minutesAgo(1) + 5 * MINUTE);
  });

  it("ignores rules after the holder, which cannot take the slot", () => {
    expect(
      resolve({ workStartMs: minutesAgo(600), leftForYouSinceMs: minutesAgo(1) }).nextChangeAtMs,
    ).toBeNull();
  });

  it("is the earliest first entry across all applying rules while none holds", () => {
    const late: BotIconRules = {
      ...TIMELINES,
      timelines: {
        workDuration: [entry(45, WORK_0)],
        leftOnDelivered: [entry(30, LEFT_0)],
        lastCalled: [entry(120, CALLED_120)],
      },
    };
    const lastActionMs = minutesAgo(118);
    expect(
      resolve({
        iconRules: late,
        workStartMs: minutesAgo(1),
        leftForYouSinceMs: minutesAgo(1),
        lastActionMs,
      }),
    ).toEqual({ glyph: "default", rule: null, nextChangeAtMs: lastActionMs + 120 * MINUTE });
  });

  it("is the next first entry of any applying rule while none holds", () => {
    const late: BotIconRules = {
      ...TIMELINES,
      timelines: {
        workDuration: [entry(45, WORK_0)],
        leftOnDelivered: [entry(10, LEFT_0)],
        lastCalled: [entry(120, CALLED_120)],
      },
    };
    expect(
      resolve({
        iconRules: late,
        workStartMs: minutesAgo(1),
        leftForYouSinceMs: minutesAgo(1),
        lastActionMs: minutesAgo(1),
      }),
    ).toEqual({ glyph: "default", rule: null, nextChangeAtMs: minutesAgo(1) + 10 * MINUTE });
  });

  it("is null when no rule applies", () => {
    expect(resolve({}).nextChangeAtMs).toBeNull();
  });
});

describe("resolveBotIcon in shape mode", () => {
  const resolveShape = (overrides: Partial<BotIconInput>) =>
    resolve({ icon: "squircle", iconRules: SHAPES, ...overrides });

  it("shows a working or left-for-you shape at once", () => {
    expect(resolveShape({ workStartMs: NOW })).toEqual({
      glyph: { kind: "shape", shapeId: "star" },
      rule: "workDuration",
      nextChangeAtMs: null,
    });
    expect(resolveShape({ leftForYouSinceMs: NOW }).glyph).toEqual({
      kind: "shape",
      shapeId: "cloud",
    });
  });

  it("follows the Bot's order", () => {
    const both = { workStartMs: NOW, leftForYouSinceMs: NOW };
    expect(resolveShape(both).glyph).toEqual({ kind: "shape", shapeId: "star" });
    expect(
      resolveShape({
        ...both,
        iconRules: withOrder(SHAPES, ["leftOnDelivered", "workDuration", "lastCalled"]),
      }).glyph,
    ).toEqual({ kind: "shape", shapeId: "cloud" });
  });

  it("skips an unset rule", () => {
    const noWorkShape: BotIconRules = {
      ...SHAPES,
      ruleShapes: { ...SHAPES.ruleShapes, workDuration: null },
    };
    expect(
      resolveShape({ iconRules: noWorkShape, workStartMs: NOW, leftForYouSinceMs: NOW }).glyph,
    ).toEqual({ kind: "shape", shapeId: "cloud" });
    expect(resolveShape({ iconRules: EMPTY_RULES, workStartMs: NOW }).glyph).toBe("default");
  });

  it("treats a pick equal to the Default Icon's shape as unset (D32)", () => {
    const sameAsDefault: BotIconRules = {
      ...SHAPES,
      ruleShapes: { ...SHAPES.ruleShapes, workDuration: "squircle", leftOnDelivered: null },
    };
    expect(
      resolveShape({ iconRules: sameAsDefault, workStartMs: NOW, leftForYouSinceMs: NOW }),
    ).toEqual({ glyph: "default", rule: null, nextChangeAtMs: null });
  });

  it("shows the lastCalled shape only after its set time", () => {
    const lastActionMs = minutesAgo(119);
    expect(resolveShape({ lastActionMs })).toEqual({
      glyph: "default",
      rule: null,
      nextChangeAtMs: lastActionMs + 120 * MINUTE,
    });
    expect(resolveShape({ lastActionMs, nowMs: lastActionMs + 120 * MINUTE })).toEqual({
      glyph: { kind: "shape", shapeId: "cat" },
      rule: "lastCalled",
      nextChangeAtMs: null,
    });
    const after5m: BotIconRules = { ...SHAPES, lastCalledShapeAfterMinutes: 5 };
    expect(resolveShape({ iconRules: after5m, lastActionMs: minutesAgo(5) }).glyph).toEqual({
      kind: "shape",
      shapeId: "cat",
    });
  });

  it("lets a later rule hold while lastCalled first waits for its time", () => {
    const lastCalledFirst = withOrder(SHAPES, ["lastCalled", "workDuration", "leftOnDelivered"]);
    const lastActionMs = minutesAgo(30);
    expect(
      resolveShape({ iconRules: lastCalledFirst, lastActionMs, workStartMs: lastActionMs }),
    ).toEqual({
      glyph: { kind: "shape", shapeId: "star" },
      rule: "workDuration",
      nextChangeAtMs: lastActionMs + 120 * MINUTE,
    });
  });

  it("ignores timelines", () => {
    expect(resolve({ icon: "squircle", workStartMs: minutesAgo(30) })).toEqual({
      glyph: "default",
      rule: null,
      nextChangeAtMs: null,
    });
  });
});

describe("resolveBotIcon falls back to the Default Icon", () => {
  const busy = {
    workStartMs: minutesAgo(30),
    leftForYouSinceMs: NOW,
    lastActionMs: minutesAgo(500),
  };
  const both: BotIconRules = { ...TIMELINES, ruleShapes: SHAPES.ruleShapes };

  it("for an emoji or unreadable Default Icon", () => {
    for (const icon of ["🦊", "AI", "not an icon"]) {
      expect(resolve({ icon, iconRules: both, ...busy })).toEqual({
        glyph: "default",
        rule: null,
        nextChangeAtMs: null,
      });
    }
  });

  it("for a muted Bot (D29)", () => {
    for (const icon of [IMAGE_ICON, "squircle"]) {
      expect(resolve({ icon, iconRules: both, muted: true, ...busy })).toEqual({
        glyph: "default",
        rule: null,
        nextChangeAtMs: null,
      });
    }
  });
});

describe("resolveBotIcon with a short or empty stored order", () => {
  const lastCalledOnly = ["lastCalled"] as const;

  it("uses only the rules in the order, in image mode", () => {
    const iconRules = withOrder(TIMELINES, lastCalledOnly);
    const others = { workStartMs: minutesAgo(50), leftForYouSinceMs: minutesAgo(40) };
    const lastActionMs = minutesAgo(100);
    expect(resolve({ iconRules, ...others, lastActionMs })).toEqual({
      glyph: "default",
      rule: null,
      nextChangeAtMs: lastActionMs + 120 * MINUTE,
    });
    expect(resolve({ iconRules, ...others, lastActionMs: minutesAgo(130) })).toEqual({
      glyph: { kind: "image", reference: CALLED_120 },
      rule: "lastCalled",
      nextChangeAtMs: null,
    });
  });

  it("uses only the rules in the order, in shape mode", () => {
    const iconRules = withOrder(SHAPES, lastCalledOnly);
    const others = { workStartMs: NOW, leftForYouSinceMs: NOW };
    const lastActionMs = minutesAgo(100);
    expect(resolve({ icon: "squircle", iconRules, ...others, lastActionMs })).toEqual({
      glyph: "default",
      rule: null,
      nextChangeAtMs: lastActionMs + 120 * MINUTE,
    });
    expect(
      resolve({ icon: "squircle", iconRules, ...others, lastActionMs: minutesAgo(120) }),
    ).toEqual({
      glyph: { kind: "shape", shapeId: "cat" },
      rule: "lastCalled",
      nextChangeAtMs: null,
    });
  });

  it("shows the Default Icon for an empty order, in both modes", () => {
    const busy = {
      workStartMs: minutesAgo(30),
      leftForYouSinceMs: minutesAgo(30),
      lastActionMs: minutesAgo(500),
    };
    expect(resolve({ iconRules: withOrder(TIMELINES, []), ...busy })).toEqual({
      glyph: "default",
      rule: null,
      nextChangeAtMs: null,
    });
    expect(resolve({ icon: "squircle", iconRules: withOrder(SHAPES, []), ...busy })).toEqual({
      glyph: "default",
      rule: null,
      nextChangeAtMs: null,
    });
  });
});

describe("resolveBotIcon with a lastCalled shape time of 0", () => {
  it("holds the lastCalled shape the moment the Bot last acted", () => {
    const iconRules = withOrder({ ...SHAPES, lastCalledShapeAfterMinutes: 0 }, ["lastCalled"]);
    expect(resolve({ icon: "squircle", iconRules, lastActionMs: NOW })).toEqual({
      glyph: { kind: "shape", shapeId: "cat" },
      rule: "lastCalled",
      nextChangeAtMs: null,
    });
  });
});

describe("botLeftForYouSinceMs", () => {
  const visited = {
    oldestBlockingRequestMs: null,
    deliveredMs: null,
    erroredMs: null,
    lastVisitedMs: minutesAgo(60),
  };

  it("starts at a delivery or an error since the last visit, or a waiting request", () => {
    expect(botLeftForYouSinceMs({ ...visited, deliveredMs: minutesAgo(3) })).toBe(minutesAgo(3));
    expect(botLeftForYouSinceMs({ ...visited, erroredMs: minutesAgo(4) })).toBe(minutesAgo(4));
    expect(botLeftForYouSinceMs({ ...visited, oldestBlockingRequestMs: minutesAgo(5) })).toBe(
      minutesAgo(5),
    );
  });

  it("takes the earliest", () => {
    expect(
      botLeftForYouSinceMs({
        oldestBlockingRequestMs: minutesAgo(2),
        deliveredMs: minutesAgo(9),
        erroredMs: minutesAgo(4),
        lastVisitedMs: minutesAgo(20),
      }),
    ).toBe(minutesAgo(9));
  });

  it("clears a delivery or error once visited, but never a waiting request", () => {
    expect(
      botLeftForYouSinceMs({
        ...visited,
        deliveredMs: minutesAgo(9),
        erroredMs: minutesAgo(4),
        lastVisitedMs: minutesAgo(4),
      }),
    ).toBeNull();
    expect(
      botLeftForYouSinceMs({
        oldestBlockingRequestMs: minutesAgo(2),
        deliveredMs: minutesAgo(9),
        erroredMs: null,
        lastVisitedMs: NOW,
      }),
    ).toBe(minutesAgo(2));
  });

  it("treats a thread never visited as read, as the Bot list does", () => {
    expect(
      botLeftForYouSinceMs({
        ...visited,
        deliveredMs: minutesAgo(3),
        erroredMs: minutesAgo(4),
        lastVisitedMs: null,
      }),
    ).toBeNull();
    expect(
      botLeftForYouSinceMs({
        ...visited,
        oldestBlockingRequestMs: minutesAgo(5),
        lastVisitedMs: null,
      }),
    ).toBe(minutesAgo(5));
  });

  it("is null when nothing is left", () => {
    expect(botLeftForYouSinceMs(visited)).toBeNull();
  });

  it("feeds resolveBotIcon, which falls back once the result is read", () => {
    const delivered = { ...visited, deliveredMs: minutesAgo(31) };
    expect(resolve({ leftForYouSinceMs: botLeftForYouSinceMs(delivered) }).glyph).toEqual({
      kind: "image",
      reference: LEFT_30,
    });
    const read = { ...delivered, lastVisitedMs: NOW };
    expect(resolve({ leftForYouSinceMs: botLeftForYouSinceMs(read) })).toEqual({
      glyph: "default",
      rule: null,
      nextChangeAtMs: null,
    });
  });
});

describe("isUnreadSinceVisit", () => {
  it("is unread only after a visit and strictly later than it", () => {
    expect(isUnreadSinceVisit(minutesAgo(1), minutesAgo(2))).toBe(true);
    expect(isUnreadSinceVisit(minutesAgo(2), minutesAgo(2))).toBe(false);
    expect(isUnreadSinceVisit(minutesAgo(3), minutesAgo(2))).toBe(false);
    expect(isUnreadSinceVisit(minutesAgo(1), null)).toBe(false);
    expect(isUnreadSinceVisit(null, minutesAgo(2))).toBe(false);
  });
});

describe("upcomingBotIconImage", () => {
  const input = (overrides: Partial<BotIconInput>): BotIconInput => ({
    icon: IMAGE_ICON,
    iconRules: TIMELINES,
    muted: false,
    nowMs: NOW,
    workStartMs: null,
    leftForYouSinceMs: null,
    lastActionMs: null,
    ...overrides,
  });
  const upcoming = (overrides: Partial<BotIconInput>) =>
    upcomingBotIconImage(input(overrides), resolveBotIcon(input(overrides)));

  it("is the holder's next entry", () => {
    expect(upcoming({ workStartMs: minutesAgo(20) })).toBe(WORK_60);
  });

  it("is an earlier rule's first entry when that comes next", () => {
    const lateWork: BotIconRules = {
      ...TIMELINES,
      timelines: { ...TIMELINES.timelines, workDuration: [entry(5, WORK_0)] },
    };
    expect(
      upcoming({
        iconRules: lateWork,
        workStartMs: minutesAgo(1),
        leftForYouSinceMs: minutesAgo(10),
      }),
    ).toBe(WORK_0);
  });

  it("is null when nothing changes or the next change is a shape", () => {
    expect(upcoming({ workStartMs: minutesAgo(600) })).toBeNull();
    expect(
      upcoming({ icon: "squircle", iconRules: SHAPES, lastActionMs: minutesAgo(1) }),
    ).toBeNull();
  });

  it("is null for a draft's new upload, which needs no loading", () => {
    const draft: BotIconRulesInput = {
      ...TIMELINES,
      timelines: { ...TIMELINES.timelines, workDuration: [entry(0, WORK_0), DRAFT_AT_30] },
    };
    expect(upcoming({ iconRules: draft, workStartMs: minutesAgo(5) })).toBeNull();
  });
});

describe("resolveBotIcon rule", () => {
  it("names the rule holding the slot, in the Bot's order", () => {
    const both = { workStartMs: minutesAgo(5), leftForYouSinceMs: minutesAgo(5) };
    expect(resolve(both).rule).toBe("workDuration");
    const reordered = withOrder(TIMELINES, ["leftOnDelivered", "workDuration", "lastCalled"]);
    expect(resolve({ ...both, iconRules: reordered }).rule).toBe("leftOnDelivered");
    expect(resolve({ icon: "squircle", iconRules: SHAPES, ...both }).rule).toBe("workDuration");
  });

  it("is null while a rule applies but has not reached its first entry or time", () => {
    expect(resolve({ lastActionMs: minutesAgo(119) }).rule).toBeNull();
    expect(resolve({ icon: "squircle", iconRules: SHAPES, lastActionMs: NOW }).rule).toBeNull();
  });

  it("is null for a muted Bot or an emoji Default Icon", () => {
    const busy = { workStartMs: minutesAgo(30) };
    expect(resolve({ muted: true, ...busy }).rule).toBeNull();
    expect(resolve({ icon: "🦊", ...busy }).rule).toBeNull();
  });

  it("resolves a draft's new upload by its data URL", () => {
    const draft: BotIconRulesInput = {
      ...TIMELINES,
      timelines: { ...TIMELINES.timelines, workDuration: [entry(0, WORK_0), DRAFT_AT_30] },
    };
    expect(resolve({ iconRules: draft, workStartMs: minutesAgo(31) })).toEqual({
      glyph: { kind: "image", reference: DRAFT_AT_30.image },
      rule: "workDuration",
      nextChangeAtMs: null,
    });
  });
});

describe("botIconInputs", () => {
  const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
  const utc = (ms: number) => DateTime.makeUnsafe(ms);
  const request = (minutes: number, blocking: boolean) => ({
    id: RuntimeRequestId.make(`request-${minutes}`),
    kind: "user_input" as const,
    createdAt: utc(minutesAgo(minutes)),
    blocking,
  });
  const roster = { workingSince: null, deliveredAt: null, erroredAt: null };
  const shell = {
    pendingRequests: [],
    lastVisitedAt: utc(minutesAgo(60)),
    updatedAt: utc(minutesAgo(7)),
  };

  it("reads each rule's minute 0", () => {
    expect(
      botIconInputs(
        { ...roster, workingSince: iso(minutesAgo(3)), deliveredAt: iso(minutesAgo(30)) },
        shell,
      ),
    ).toEqual({
      workStartMs: minutesAgo(3),
      leftForYouSinceMs: minutesAgo(30),
      lastActionMs: minutesAgo(7),
    });
  });

  it("starts leftOnDelivered at the oldest blocking request, ignoring open cards", () => {
    expect(
      botIconInputs(roster, {
        ...shell,
        pendingRequests: [request(90, false), request(20, true), request(40, true)],
      }).leftForYouSinceMs,
    ).toBe(minutesAgo(40));
  });

  it("counts an error since the last visit, and nothing in a thread never visited", () => {
    const errored = { ...roster, erroredAt: iso(minutesAgo(5)) };
    expect(botIconInputs(errored, shell).leftForYouSinceMs).toBe(minutesAgo(5));
    expect(botIconInputs(errored, { ...shell, lastVisitedAt: null }).leftForYouSinceMs).toBeNull();
  });

  it("applies no rule before the server fills the timestamps and the shell loads", () => {
    expect(botIconInputs(roster, null)).toEqual({
      workStartMs: null,
      leftForYouSinceMs: null,
      lastActionMs: null,
    });
  });

  it("ignores an unreadable timestamp", () => {
    expect(botIconInputs({ ...roster, workingSince: "soon" }, null).workStartMs).toBeNull();
  });
});
