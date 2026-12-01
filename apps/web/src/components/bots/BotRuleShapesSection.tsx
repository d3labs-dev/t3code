import {
  BOT_AVATAR_SHAPES,
  type BotAvatarShape,
  type BotVisualStyle,
  DEFAULT_BOT_AVATAR_SHAPE,
  findBotAvatarShape,
} from "@t3tools/client-runtime/bot-avatar";
import type { BotIconRulesDraft } from "@t3tools/client-runtime/bot-form";
import { BOT_ICON_LAST_CALLED_SHAPE_DEFAULT_MINUTES, type BotIconRule } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { CheckIcon } from "lucide-react";
import { useId, useState } from "react";

import { cn } from "../../lib/utils";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SelectButton } from "../ui/select";
import { Separator } from "../ui/separator";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { BotAvatar, BotShapeSilhouette } from "./BotAvatar";
import {
  BOT_ICON_RULE_COPY,
  BotIconNowBadge,
  type BotIconRuleSectionProps,
  BotIconRuleOrderList,
  BotIconSlotStatus,
  BotIconTimeField,
} from "./BotIconRuleParts";

type RuleShapeId = BotIconRulesDraft["ruleShapes"][BotIconRule];

const SHAPE_TILE_CLASS =
  "group flex h-10 items-center justify-center rounded-lg text-muted-foreground/55 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring motion-reduce:transition-none";

/** The draft after a rule's shape changes; the first `lastCalled` pick starts at 2h. */
function withRuleShape(
  rules: BotIconRulesDraft,
  rule: BotIconRule,
  shapeId: RuleShapeId,
): BotIconRulesDraft {
  const next = { ...rules, ruleShapes: { ...rules.ruleShapes, [rule]: shapeId } };
  const firstLastCalledPick =
    rule === "lastCalled" && rules.ruleShapes.lastCalled === null && shapeId !== null;
  const timeUnusable =
    rules.lastCalledInvalidText !== null || rules.lastCalledShapeAfterMinutes < 1;
  return firstLastCalledPick && timeUnusable
    ? {
        ...next,
        lastCalledShapeAfterMinutes: BOT_ICON_LAST_CALLED_SHAPE_DEFAULT_MINUTES,
        lastCalledInvalidText: null,
      }
    : next;
}

function lastCalledTimeInvalid(rules: BotIconRulesDraft): boolean {
  return (
    rules.ruleShapes.lastCalled !== null &&
    (rules.lastCalledInvalidText !== null || rules.lastCalledShapeAfterMinutes < 1)
  );
}

/** One optional shape per rule, while the Default Icon is a built-in shape (spec §9). */
export function BotRuleShapesSection(props: BotIconRuleSectionProps) {
  const gt = useGT();
  const labelId = useId();
  const timeErrorId = useId();
  const { rules } = props;
  const defaultShape = findBotAvatarShape(props.icon) ?? DEFAULT_BOT_AVATAR_SHAPE;
  const holdingRule = props.muted ? null : props.resolution.rule;
  const timeInvalid = lastCalledTimeInvalid(rules);
  return (
    <section className="flex flex-col gap-1.5" aria-labelledby={labelId}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <span id={labelId} className="text-xs font-medium text-muted-foreground">
          <T>Shapes by rule</T>
        </span>
        <BotIconSlotStatus muted={props.muted} rule={holdingRule} />
      </div>
      <p className="text-2xs text-muted-foreground">
        <T>
          Optional. Use another shape while a rule applies. When more than one rule applies, the
          higher one wins. The face still follows the Bot's status.
        </T>
      </p>
      <BotIconRuleOrderList
        label={gt("Shapes by rule")}
        mode="shapes"
        order={rules.order}
        onOrderChange={(order) => props.onRulesChange({ ...rules, order })}
        disabled={props.disabled}
        renderHeaderAdornment={(rule) => (
          <>
            {holdingRule === rule ? <BotIconNowBadge /> : null}
            {rule === "lastCalled" ? (
              <span className="flex items-center gap-2">
                <span className="text-xs text-muted-foreground">
                  {gt("after", { $context: "Show a rule's shape after a quiet time" })}
                </span>
                <BotIconTimeField
                  minutes={rules.lastCalledShapeAfterMinutes}
                  invalidText={rules.lastCalledInvalidText}
                  invalid={timeInvalid}
                  min={1}
                  placeholder="2h"
                  disabled={props.disabled || rules.ruleShapes.lastCalled === null}
                  aria-label={gt("Show this shape after the Bot has been quiet for")}
                  {...(timeInvalid ? { "aria-describedby": timeErrorId } : {})}
                  onCommit={(minutes, text) =>
                    props.onRulesChange(
                      minutes === null
                        ? { ...rules, lastCalledInvalidText: text }
                        : {
                            ...rules,
                            lastCalledShapeAfterMinutes: minutes,
                            lastCalledInvalidText: null,
                          },
                    )
                  }
                />
              </span>
            ) : null}
            <RuleShapePicker
              rule={rule}
              value={rules.ruleShapes[rule]}
              defaultShape={defaultShape}
              color={props.color}
              visualStyle={props.visualStyle}
              disabled={props.disabled}
              onChange={(shapeId) => props.onRulesChange(withRuleShape(rules, rule, shapeId))}
            />
          </>
        )}
        renderBody={(rule) =>
          rule === "lastCalled" && timeInvalid ? (
            <p id={timeErrorId} className="-mt-1.5 ps-9 pe-3 pb-2.5 text-xs text-destructive">
              <T>Use at least 1m, in minutes, hours or days, like 15m, 16h or 2d.</T>
            </p>
          ) : null
        }
      />
    </section>
  );
}

function RuleShapeAvatar(props: {
  readonly shape: BotAvatarShape;
  readonly color: string;
  readonly visualStyle: BotVisualStyle | undefined;
}) {
  return (
    <BotAvatar
      icon={props.shape.id}
      color={props.color}
      size="md"
      {...(props.visualStyle ? { visualStyle: props.visualStyle } : {})}
    />
  );
}

function RuleShapePicker(props: {
  readonly rule: BotIconRule;
  readonly value: RuleShapeId;
  readonly defaultShape: BotAvatarShape;
  readonly color: string;
  readonly visualStyle: BotVisualStyle | undefined;
  readonly disabled: boolean;
  readonly onChange: (shapeId: RuleShapeId) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const [open, setOpen] = useState(false);
  const { defaultShape } = props;
  const picked = props.value === null ? null : findBotAvatarShape(props.value);
  const shape = picked ?? defaultShape;
  const shapeName = resolve(shape.label);
  const defaultName = resolve(defaultShape.label);
  const ruleTitle = resolve(BOT_ICON_RULE_COPY[props.rule].title);
  const choose = (shapeId: RuleShapeId) => {
    setOpen(false);
    if (shapeId !== props.value) props.onChange(shapeId);
  };
  const avatar = (face: BotAvatarShape) => (
    <RuleShapeAvatar shape={face} color={props.color} visualStyle={props.visualStyle} />
  );
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        disabled={props.disabled}
        aria-label={
          picked === null
            ? gt("Shape for {rule}: {shape} (Default)", { rule: ruleTitle, shape: shapeName })
            : gt("Shape for {rule}: {shape}", { rule: ruleTitle, shape: shapeName })
        }
        render={<SelectButton size="sm" className="w-50" />}
      >
        <span className="flex min-w-0 items-center gap-2">
          {avatar(shape)}
          <span className="truncate">
            {shapeName}
            {picked === null ? (
              <span className="text-muted-foreground">
                {" "}
                <T>(Default)</T>
              </span>
            ) : null}
          </span>
        </span>
      </PopoverTrigger>
      <PopoverPopup side="bottom" align="end" sideOffset={6} padding="compact" width="md">
        <div className="flex flex-col gap-2">
          <div className="flex flex-col gap-1">
            <button
              type="button"
              className="flex cursor-pointer items-center gap-2 rounded-lg px-1.5 py-1 text-start text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-pressed:bg-accent"
              aria-pressed={picked === null}
              onClick={() => choose(null)}
            >
              {avatar(defaultShape)}
              <span className="min-w-0 flex-1 truncate">
                {defaultName}{" "}
                <span className="text-muted-foreground">
                  <T>(Default)</T>
                </span>
              </span>
              {picked === null ? (
                <CheckIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
              ) : null}
            </button>
            <p className="px-1.5 text-2xs text-muted-foreground">
              <T>Off. Follows the Default Icon, even if it changes.</T>
            </p>
          </div>
          <Separator />
          <div className="grid grid-cols-7 gap-1" role="group" aria-label={gt("Bot shape")}>
            {BOT_AVATAR_SHAPES.map((option) => {
              const isDefault = option.id === defaultShape.id;
              const selected = picked?.id === option.id;
              const name = resolve(option.label);
              return (
                <Tooltip key={option.id}>
                  <TooltipTrigger
                    render={
                      <button
                        type="button"
                        className={cn(
                          SHAPE_TILE_CLASS,
                          isDefault
                            ? "cursor-not-allowed opacity-30"
                            : "cursor-pointer hover:text-muted-foreground aria-pressed:bg-accent",
                        )}
                        aria-label={name}
                        aria-pressed={selected}
                        aria-disabled={isDefault || undefined}
                        onClick={isDefault ? undefined : () => choose(option.id)}
                      />
                    }
                  >
                    {selected ? (
                      avatar(option)
                    ) : (
                      <>
                        <BotShapeSilhouette
                          shape={option}
                          className={cn(
                            "size-6",
                            !isDefault && "group-hover:hidden group-focus-visible:hidden",
                          )}
                        />
                        {isDefault ? null : (
                          <span className="hidden group-hover:contents group-focus-visible:contents">
                            {avatar(option)}
                          </span>
                        )}
                      </>
                    )}
                  </TooltipTrigger>
                  <TooltipPopup>{isDefault ? gt("This is the Default Icon") : name}</TooltipPopup>
                </Tooltip>
              );
            })}
          </div>
          <p className="px-1.5 text-2xs text-muted-foreground">
            {gt("{shape} is the Default Icon, so it can't be picked here.", {
              shape: defaultName,
            })}
          </p>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
