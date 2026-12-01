import {
  BOT_ICON_RULE_DEFAULT_ORDER,
  type BotIconRule,
  type BotIconRules,
  type BotRecord,
} from "@t3tools/contracts";

const ruleRecord = <Value>(value: (rule: BotIconRule) => Value): Record<BotIconRule, Value> => ({
  workDuration: value("workDuration"),
  leftOnDelivered: value("leftOnDelivered"),
  lastCalled: value("lastCalled"),
});

/** A rule shape equal to the Default Icon's shape would show no change, so it reads as unset. */
export const withoutDefaultIconShape = (rules: BotIconRules, icon: string): BotIconRules => ({
  ...rules,
  ruleShapes: ruleRecord((rule) =>
    rules.ruleShapes[rule] === icon ? null : rules.ruleShapes[rule],
  ),
});

/** Every stored image the Bot shows: its Default Icon and each timeline entry. */
export const botImageReferences = (
  bot: Pick<BotRecord, "icon" | "iconRules">,
): ReadonlySet<string> =>
  new Set([
    bot.icon,
    ...BOT_ICON_RULE_DEFAULT_ORDER.flatMap((rule) =>
      bot.iconRules.timelines[rule].map((entry) => entry.image),
    ),
  ]);

export const mapTimelines = <Entry, Next>(
  timelines: Record<BotIconRule, ReadonlyArray<Entry>>,
  map: (entries: ReadonlyArray<Entry>) => Next,
): Record<BotIconRule, Next> => ruleRecord((rule) => map(timelines[rule]));
