import type { BotAvatarOwner } from "@t3tools/client-runtime/bot-avatar";
import {
  BOT_ICON_STATES,
  BOT_ICON_STEP_UNITS,
  type BotIconStepUnit,
  canAddIconStep,
  duplicateIconSteps,
  iconStepAfter,
  iconStepDelay,
  nextIconStep,
  withIconSteps,
} from "@t3tools/client-runtime/bot-form";
import { BOT_ICON_STEPS_MAX, type BotIconRules, type BotIconStep } from "@t3tools/contracts";
import * as Haptics from "expo-haptics";
import { T, useGT, useMessages, Var } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { IconButton } from "../../components/ui/IconButton";
import { ListSection } from "../../components/ui/ListSection";
import { Menu } from "../../components/ui/Menu";
import { cn } from "../../lib/cn";
import { BotAvatar } from "./BotAvatar";
import { BotIconChoice } from "./BotIdentityPicker";

interface IconStepRowProps {
  readonly stateLabel: string;
  readonly step: BotIconStep;
  readonly color: string;
  readonly owner: BotAvatarOwner;
  readonly invalid: boolean;
  readonly expanded: boolean;
  readonly disabled: boolean;
  readonly onToggle: () => void;
  readonly onChange: (step: BotIconStep) => void;
  readonly onRemove: () => void;
}

function IconStepRow(props: IconStepRowProps) {
  const gt = useGT();
  const resolve = useMessages();
  const [draft, setDraft] = useState<{
    readonly text: string;
    readonly unit: BotIconStepUnit;
    readonly after: number;
  } | null>(null);
  const delay = iconStepDelay(props.step.after);
  // A draft only describes the step whose minutes it produced; rows are keyed by position.
  const shown =
    draft !== null && draft.after === props.step.after
      ? draft
      : { text: String(delay.value), unit: delay.unit };
  const unitLabel = BOT_ICON_STEP_UNITS.find(({ unit }) => unit === shown.unit)?.label;

  const editDelay = (text: string, unit: BotIconStepUnit) => {
    const value = Number.parseInt(text, 10);
    const after = Number.isNaN(value) ? props.step.after : iconStepAfter(value, unit);
    setDraft({ text, unit, after });
    if (after !== props.step.after) props.onChange({ ...props.step, after });
  };

  return (
    <View className="gap-2">
      <View className="flex-row items-center gap-2">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt("Change the {state} icon", { state: props.stateLabel })}
          accessibilityState={{ expanded: props.expanded, disabled: props.disabled }}
          disabled={props.disabled}
          onPress={() => {
            void Haptics.selectionAsync();
            props.onToggle();
          }}
          className={cn(
            "rounded-full border-2 p-0.5 active:opacity-75",
            props.expanded ? "border-primary" : "border-transparent",
          )}
        >
          <BotAvatar
            icon={props.step.icon}
            color={props.color}
            owner={props.owner}
            size="md"
            staticPreview
          />
        </Pressable>
        <Text className="text-sm text-foreground-muted">
          <T>after</T>
        </Text>
        <TextInput
          accessibilityLabel={gt("Time in the {state} state", { state: props.stateLabel })}
          keyboardType="number-pad"
          value={shown.text}
          editable={!props.disabled}
          maxLength={5}
          onChangeText={(text) => editDelay(text, shown.unit)}
          onBlur={() => setDraft(null)}
          className={cn(
            "min-h-9 w-16 rounded-lg px-2 py-1.5 text-center text-sm tabular-nums",
            props.invalid && "border-danger-foreground",
          )}
        />
        <Menu
          actions={BOT_ICON_STEP_UNITS.map(({ unit, label }) => ({
            id: unit,
            title: resolve(label),
            state: unit === shown.unit ? "on" : "off",
          }))}
          onPressAction={({ nativeEvent }) => {
            const picked = BOT_ICON_STEP_UNITS.find(({ unit }) => unit === nativeEvent.event);
            if (picked !== undefined && !props.disabled) editDelay(shown.text, picked.unit);
          }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt("Time unit")}
            disabled={props.disabled}
            className="min-h-9 flex-row items-center gap-1 rounded-lg bg-subtle px-2.5 active:opacity-75"
          >
            <Text className="text-sm text-foreground">
              {unitLabel === undefined ? shown.unit : resolve(unitLabel)}
            </Text>
            <SymbolView
              name="chevron.down"
              size={10}
              tintColorClassName="accent-foreground-muted"
            />
          </Pressable>
        </Menu>
        <View className="flex-1" />
        <IconButton
          accessibilityLabel={gt("Remove step")}
          icon="trash"
          variant="danger"
          disabled={props.disabled}
          onPress={props.onRemove}
        />
      </View>
      {props.invalid ? (
        <Text className="text-xs text-danger-foreground">
          <T>Another step starts at the same time.</T>
        </Text>
      ) : null}
      {props.expanded ? (
        <View className="rounded-xl border border-border-subtle p-3">
          <BotIconChoice
            icon={props.step.icon}
            color={props.color}
            owner={props.owner}
            disabled={props.disabled}
            onIconChange={(icon) => props.onChange({ ...props.step, icon })}
          />
        </View>
      ) : null}
    </View>
  );
}

/** Avatars a Bot shows by state and time in it; `rules` must be the loaded rules plus edits. */
export function BotIconRulesSection(props: {
  readonly rules: BotIconRules;
  readonly baseIcon: string;
  readonly color: string;
  readonly owner: BotAvatarOwner;
  readonly disabled: boolean;
  readonly onChange: (rules: BotIconRules) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const [editing, setEditing] = useState<{ readonly state: string; readonly index: number } | null>(
    null,
  );
  const underLimit = canAddIconStep(props.rules);

  return (
    <ListSection
      title={gt("Avatar by state")}
      footer={gt(
        "Show another icon while the Bot works, waits or rests. A step shows once the Bot has been in that state that long. Muted and archived Bots keep their main icon.",
      )}
    >
      {BOT_ICON_STATES.map(({ state, label }, stateIndex) => {
        const steps = props.rules[state] ?? [];
        const duplicates = duplicateIconSteps(steps);
        const setSteps = (next: ReadonlyArray<BotIconStep>) =>
          props.onChange(withIconSteps(props.rules, state, next));
        return (
          <View
            key={state}
            className={cn("gap-3 px-4 py-3", stateIndex > 0 && "border-t border-border-subtle")}
          >
            <View className="flex-row items-center justify-between gap-2">
              <Text className="min-w-0 flex-1 text-sm font-t3-medium text-foreground">
                {resolve(label)}
              </Text>
              <Button
                tone="text"
                size="compact"
                icon="plus"
                label={gt("Add step")}
                disabled={props.disabled || !underLimit}
                onPress={() => {
                  setSteps([...steps, nextIconStep(steps, props.baseIcon)]);
                  setEditing({ state, index: steps.length });
                }}
              />
            </View>
            {steps.length === 0 ? (
              <Text className="text-xs text-foreground-muted">
                <T>Shows the main icon.</T>
              </Text>
            ) : null}
            {steps.map((step, index) => (
              <IconStepRow
                // oxlint-disable-next-line react/no-array-index-key -- Steps have no identity; two may share an icon and a time.
                key={index}
                stateLabel={resolve(label)}
                step={step}
                color={props.color}
                owner={props.owner}
                invalid={duplicates.has(index)}
                expanded={editing?.state === state && editing.index === index}
                disabled={props.disabled}
                onToggle={() =>
                  setEditing((current) =>
                    current?.state === state && current.index === index ? null : { state, index },
                  )
                }
                onChange={(next) =>
                  setSteps(steps.map((candidate, at) => (at === index ? next : candidate)))
                }
                onRemove={() => {
                  setSteps(steps.filter((_, at) => at !== index));
                  setEditing(null);
                }}
              />
            ))}
          </View>
        );
      })}
      {underLimit ? null : (
        <Text className="border-t border-border-subtle px-4 py-3 text-xs text-foreground-muted">
          <T>
            A Bot has at most <Var>{BOT_ICON_STEPS_MAX}</Var> avatar steps.
          </T>
        </Text>
      )}
    </ListSection>
  );
}
