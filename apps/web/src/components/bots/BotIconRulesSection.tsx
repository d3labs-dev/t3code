import type { BotAvatarOwner } from "@t3tools/client-runtime/bot-avatar";
import {
  BOT_ICON_STATES,
  canAddIconStep,
  duplicateIconSteps,
  formatIconStepAfter,
  nextIconStep,
  parseIconStepAfter,
  withIconSteps,
} from "@t3tools/client-runtime/bot-form";
import { BOT_ICON_STEPS_MAX, type BotIconRules, type BotIconStep } from "@t3tools/contracts";
import { T, useGT, useMessages, Var, type Msg } from "gt-react";
import { ChevronRightIcon, PlusIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { BotAvatar } from "./BotAvatar";
import { BotIdentityPicker } from "./BotIdentityPicker";

const TILE_CLASS =
  "flex size-11 cursor-pointer items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:pointer-events-none disabled:opacity-64";

/** Per avatar state, the icons a Bot shows as time in that state passes. */
export function BotIconRulesSection(props: {
  readonly rules: BotIconRules | null;
  readonly baseIcon: string;
  readonly color: string;
  readonly owner: BotAvatarOwner;
  readonly editable: boolean;
  readonly onChange: (rules: BotIconRules) => void;
}) {
  const { rules } = props;
  const [expanded, setExpanded] = useState(() =>
    Object.values(rules ?? {}).some((steps) => steps.length > 0),
  );
  return (
    <section className="flex flex-col gap-3" aria-labelledby="bot-icon-rules-title">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
        className="flex cursor-pointer flex-col gap-0.5 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <h3
          id="bot-icon-rules-title"
          className="flex items-center gap-1 text-sm font-medium text-foreground"
        >
          <ChevronRightIcon
            aria-hidden
            className={cn("size-3.5 transition-transform", expanded && "rotate-90")}
          />
          <T>Avatar by state</T>
        </h3>
        <p className="ps-4.5 text-xs text-muted-foreground">
          <T>
            Swap the avatar as time passes in each state. Muted and archived Bots keep their main
            icon.
          </T>
        </p>
      </button>
      {!expanded ? null : rules === null ? (
        <p className="text-xs text-muted-foreground">
          <T>Loading avatar steps…</T>
        </p>
      ) : (
        <ul className="flex flex-col gap-2">
          {BOT_ICON_STATES.map((entry) => (
            <IconStateCard
              key={entry.state}
              {...entry}
              rules={rules}
              baseIcon={props.baseIcon}
              color={props.color}
              owner={props.owner}
              editable={props.editable}
              onChange={props.onChange}
            />
          ))}
        </ul>
      )}
      {expanded && rules !== null && !canAddIconStep(rules) ? (
        <p className="text-2xs text-muted-foreground">
          <T>
            A Bot has at most <Var>{BOT_ICON_STEPS_MAX}</Var> avatar steps.
          </T>
        </p>
      ) : null}
    </section>
  );
}

function IconStateCard(props: {
  readonly state: string;
  readonly label: string | Msg;
  readonly description: string;
  readonly rules: BotIconRules;
  readonly baseIcon: string;
  readonly color: string;
  readonly owner: BotAvatarOwner;
  readonly editable: boolean;
  readonly onChange: (rules: BotIconRules) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const [openIndex, setOpenIndex] = useState<number | null>(null);
  const steps = props.rules[props.state] ?? [];
  const duplicates = duplicateIconSteps(steps);
  const label = resolve(props.label);
  const setSteps = (next: ReadonlyArray<BotIconStep>) =>
    props.onChange(withIconSteps(props.rules, props.state, next));
  return (
    <li className="rounded-xl border border-border/60 bg-card/40">
      <div className="flex flex-col px-3 pt-2.5 pb-1">
        <span className="text-sm font-medium text-foreground">{label}</span>
        <span className="text-xs text-muted-foreground">{resolve(props.description)}</span>
      </div>
      <ul className="flex flex-wrap items-start gap-1 px-2 pt-2 pb-3">
        {steps.map((step, index) => (
          <IconStepTile
            // oxlint-disable-next-line react/no-array-index-key -- steps have no identity; two may share an icon and a time.
            key={index}
            step={step}
            color={props.color}
            owner={props.owner}
            editable={props.editable}
            invalid={duplicates.has(index)}
            stateLabel={label}
            open={openIndex === index}
            onOpenChange={(open) => setOpenIndex(open ? index : null)}
            onChange={(next) => setSteps(steps.with(index, next))}
            onRemove={() => {
              setOpenIndex(null);
              setSteps(steps.filter((_, other) => other !== index));
            }}
          />
        ))}
        {canAddIconStep(props.rules) ? (
          <li className="flex w-15 flex-col items-center gap-1.5">
            <button
              type="button"
              className={`${TILE_CLASS} border border-dashed border-border text-muted-foreground transition-colors hover:bg-accent/40 motion-reduce:transition-none`}
              aria-label={gt`Add a ${{ state: label }} step`}
              disabled={!props.editable}
              onClick={() => {
                setSteps([...steps, nextIconStep(steps, props.baseIcon)]);
                setOpenIndex(steps.length);
              }}
            >
              <PlusIcon className="size-4.5" aria-hidden />
            </button>
            <span className="text-xs text-muted-foreground">
              <T>Add</T>
            </span>
          </li>
        ) : null}
        {steps.length === 0 ? (
          <li className="flex h-11 items-center px-1 text-xs text-muted-foreground">
            <T>Shows the main icon.</T>
          </li>
        ) : null}
      </ul>
      {duplicates.size > 0 ? (
        <p className="px-3 pb-2.5 text-2xs text-destructive-foreground">
          <T>Two steps start at the same time.</T>
        </p>
      ) : null}
    </li>
  );
}

function IconStepTile(props: {
  readonly step: BotIconStep;
  readonly color: string;
  readonly owner: BotAvatarOwner;
  readonly editable: boolean;
  readonly invalid: boolean;
  readonly stateLabel: string;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onChange: (step: BotIconStep) => void;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  const { step } = props;
  const time = formatIconStepAfter(step.after);
  const [typed, setTyped] = useState<string | null>(null);
  const commit = () => {
    if (typed === null) return;
    setTyped(null);
    const after = parseIconStepAfter(typed);
    if (after !== null && after !== step.after) props.onChange({ ...step, after });
  };
  return (
    <li className="group/tile relative flex w-15 flex-col items-center gap-1.5">
      <Popover open={props.open} onOpenChange={props.onOpenChange}>
        <PopoverTrigger
          render={
            <button
              type="button"
              className={TILE_CLASS}
              disabled={!props.editable}
              aria-label={gt`Change the ${{ state: props.stateLabel }} icon at ${{ time }}`}
            />
          }
        >
          <BotAvatar
            icon={step.icon}
            color={props.color}
            owner={props.owner}
            size="lg"
            staticPreview
          />
        </PopoverTrigger>
        <PopoverPopup side="bottom" align="start" sideOffset={6}>
          <div className="w-80">
            <BotIdentityPicker
              icon={step.icon}
              color={props.color}
              owner={props.owner}
              disabled={!props.editable}
              onIconChange={(icon) => props.onChange({ ...step, icon })}
            />
          </div>
        </PopoverPopup>
      </Popover>
      {props.editable ? (
        <span className="absolute -top-1 right-0 flex rounded-full border border-input bg-popover opacity-0 transition-opacity group-focus-within/tile:opacity-100 group-hover/tile:opacity-100 pointer-coarse:opacity-100 motion-reduce:transition-none">
          <Button
            type="button"
            size="icon-tiny"
            variant="ghost-muted"
            aria-label={gt`Remove the ${{ state: props.stateLabel }} step at ${{ time }}`}
            onClick={props.onRemove}
          >
            <XIcon aria-hidden />
          </Button>
        </span>
      ) : null}
      <Input
        nativeInput
        size="sm"
        font="mono"
        className="w-14 *:text-center"
        spellCheck={false}
        autoComplete="off"
        placeholder="0m"
        disabled={!props.editable}
        aria-label={gt`Time in the ${{ state: props.stateLabel }} state`}
        aria-invalid={props.invalid || (typed !== null && parseIconStepAfter(typed) === null)}
        value={typed ?? time}
        onChange={(event) => setTyped(event.currentTarget.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Enter") {
            event.preventDefault();
            commit();
          } else if (event.key === "Escape" && typed !== null) {
            event.stopPropagation();
            setTyped(null);
          }
        }}
      />
    </li>
  );
}
