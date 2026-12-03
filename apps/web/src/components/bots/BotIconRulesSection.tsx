import type { BotAvatarOwner } from "@t3tools/client-runtime/bot-avatar";
import {
  BOT_ICON_STATES,
  BOT_ICON_STEP_UNITS,
  canAddIconStep,
  duplicateIconSteps,
  iconStepAfter,
  iconStepDelay,
  nextIconStep,
  withIconSteps,
} from "@t3tools/client-runtime/bot-form";
import { BOT_ICON_STEPS_MAX, type BotIconRules, type BotIconStep } from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import { PlusIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { BotAvatar } from "./BotAvatar";
import { BotIdentityPicker } from "./BotIdentityPicker";

/** Per avatar state, the icons a Bot shows as time in that state passes. */
export function BotIconRulesSection(props: {
  readonly rules: BotIconRules | null;
  readonly baseIcon: string;
  readonly color: string;
  readonly owner: BotAvatarOwner;
  readonly editable: boolean;
  readonly onChange: (rules: BotIconRules) => void;
}) {
  const resolve = useMessages();
  const { rules } = props;
  const editable = props.editable && rules !== null;
  return (
    <section className="flex flex-col gap-3" aria-labelledby="bot-icon-rules-title">
      <div className="flex flex-col gap-0.5">
        <h3 id="bot-icon-rules-title" className="text-sm font-medium text-foreground">
          <T>Avatar by state</T>
        </h3>
        <p className="text-xs text-muted-foreground">
          <T>
            Show another icon while the Bot works, waits or rests. A step shows once the Bot has
            been in that state that long. Muted and archived Bots keep their main icon.
          </T>
        </p>
      </div>
      {rules === null ? (
        <p className="text-xs text-muted-foreground">
          <T>Loading avatar steps…</T>
        </p>
      ) : (
        <div className="flex flex-col divide-y divide-border rounded-xl border border-border">
          {BOT_ICON_STATES.map(({ state, label }) => {
            const steps = rules[state] ?? [];
            const duplicates = duplicateIconSteps(steps);
            const setSteps = (next: ReadonlyArray<BotIconStep>) =>
              props.onChange(withIconSteps(rules, state, next));
            return (
              <div key={state} className="flex flex-col gap-2 px-3 py-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm text-foreground">{resolve(label)}</span>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost-muted"
                    disabled={!editable || !canAddIconStep(rules)}
                    onClick={() => setSteps([...steps, nextIconStep(steps, props.baseIcon)])}
                  >
                    <PlusIcon aria-hidden />
                    <T>Add step</T>
                  </Button>
                </div>
                {steps.length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    <T>Shows the main icon.</T>
                  </p>
                ) : (
                  <ul className="flex flex-col gap-2">
                    {steps.map((step, index) => (
                      <IconStepRow
                        // oxlint-disable-next-line react/no-array-index-key -- steps have no identity, and a key on `after` would drop focus while its minutes change.
                        key={index}
                        step={step}
                        color={props.color}
                        owner={props.owner}
                        editable={editable}
                        invalid={duplicates.has(index)}
                        stateLabel={resolve(label)}
                        onChange={(next) => setSteps(steps.with(index, next))}
                        onRemove={() => setSteps(steps.filter((_, other) => other !== index))}
                      />
                    ))}
                  </ul>
                )}
              </div>
            );
          })}
        </div>
      )}
      {rules !== null && !canAddIconStep(rules) ? (
        <p className="text-2xs text-muted-foreground">
          <T>
            A Bot has at most <Var>{BOT_ICON_STEPS_MAX}</Var> avatar steps.
          </T>
        </p>
      ) : null}
    </section>
  );
}

function IconStepRow(props: {
  readonly step: BotIconStep;
  readonly color: string;
  readonly owner: BotAvatarOwner;
  readonly editable: boolean;
  readonly invalid: boolean;
  readonly stateLabel: string;
  readonly onChange: (step: BotIconStep) => void;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const { step } = props;
  const [typing, setTyping] = useState<{
    readonly text: string;
    readonly unit: ReturnType<typeof iconStepDelay>["unit"];
  } | null>(null);
  const saved = iconStepDelay(step.after);
  const delay = typing === null ? saved : { value: typing.text, unit: typing.unit };
  const unitLabel = BOT_ICON_STEP_UNITS.find((option) => option.unit === delay.unit)?.label;
  return (
    <li className="flex flex-wrap items-center gap-2">
      <Popover>
        <PopoverTrigger
          render={
            <Button
              type="button"
              size="icon"
              variant="outline"
              disabled={!props.editable}
              aria-label={gt("Change the {state} icon", { state: props.stateLabel })}
            />
          }
        >
          <BotAvatar icon={step.icon} color={props.color} owner={props.owner} staticPreview />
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
      <span className="text-xs text-muted-foreground">
        <T>after</T>
      </span>
      <div className="w-20">
        <Input
          type="number"
          size="sm"
          min={0}
          inputMode="numeric"
          aria-label={gt("Time in the {state} state", { state: props.stateLabel })}
          aria-invalid={props.invalid || undefined}
          disabled={!props.editable}
          value={delay.value}
          onChange={(event) => {
            setTyping({ text: event.currentTarget.value, unit: delay.unit });
            props.onChange({
              ...step,
              after: iconStepAfter(event.currentTarget.valueAsNumber, delay.unit),
            });
          }}
          onBlur={() => setTyping(null)}
        />
      </div>
      <div className="w-36">
        <Select
          value={delay.unit}
          disabled={!props.editable}
          onValueChange={(value) => {
            const unit = BOT_ICON_STEP_UNITS.find((option) => option.unit === value)?.unit;
            if (unit) props.onChange({ ...step, after: iconStepAfter(saved.value, unit) });
          }}
        >
          <SelectTrigger size="sm" aria-label={gt("Time unit")}>
            <SelectValue>{unitLabel === undefined ? null : resolve(unitLabel)}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {BOT_ICON_STEP_UNITS.map((option) => (
              <SelectItem key={option.unit} value={option.unit}>
                {resolve(option.label)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>
      <Button
        type="button"
        size="icon-sm"
        variant="ghost-muted"
        disabled={!props.editable}
        aria-label={gt("Remove step")}
        onClick={props.onRemove}
      >
        <XIcon aria-hidden />
      </Button>
      {props.invalid ? (
        <span className="text-2xs text-destructive-foreground">
          <T>Another step starts at the same time.</T>
        </span>
      ) : null}
    </li>
  );
}
