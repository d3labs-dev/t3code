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
import * as Haptics from "expo-haptics";
import { T, useGT, useMessages, Var } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListSection } from "../../components/ui/ListSection";
import { cn } from "../../lib/cn";
import { BotAvatar } from "./BotAvatar";
import { BotIconChoice } from "./BotIdentityPicker";

function IconStepTile(props: {
  readonly stateLabel: string;
  readonly step: BotIconStep;
  readonly color: string;
  readonly owner: BotAvatarOwner;
  readonly invalid: boolean;
  readonly selected: boolean;
  readonly disabled: boolean;
  readonly onSelect: () => void;
  readonly onChange: (step: BotIconStep) => void;
}) {
  const gt = useGT();
  const time = formatIconStepAfter(props.step.after);
  const [typed, setTyped] = useState<string | null>(null);
  const commit = () => {
    if (typed === null) return;
    setTyped(null);
    const after = parseIconStepAfter(typed);
    if (after !== null && after !== props.step.after) props.onChange({ ...props.step, after });
  };
  return (
    <View className="w-16 items-center gap-1.5">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt("Change the {state} icon at {time}", {
          state: props.stateLabel,
          time,
        })}
        accessibilityState={{ selected: props.selected, disabled: props.disabled }}
        disabled={props.disabled}
        onPress={() => {
          void Haptics.selectionAsync();
          props.onSelect();
        }}
        className={cn(
          "rounded-full border-2 p-0.5 active:opacity-75",
          props.selected ? "border-primary" : "border-transparent",
        )}
      >
        <BotAvatar
          icon={props.step.icon}
          color={props.color}
          owner={props.owner}
          size="lg"
          staticPreview
        />
      </Pressable>
      <TextInput
        accessibilityLabel={gt("Time in the {state} state", { state: props.stateLabel })}
        autoCapitalize="none"
        autoCorrect={false}
        value={typed ?? time}
        placeholder="0m"
        editable={!props.disabled}
        maxLength={6}
        onChangeText={setTyped}
        onBlur={commit}
        onSubmitEditing={commit}
        className={cn(
          "min-h-8 w-14 rounded-lg px-1 py-1 text-center font-mono text-xs tabular-nums",
          (props.invalid || (typed !== null && parseIconStepAfter(typed) === null)) &&
            "border-danger-foreground",
        )}
      />
    </View>
  );
}

function IconStateCard(props: {
  readonly state: string;
  readonly label: string;
  readonly description: string;
  readonly first: boolean;
  readonly rules: BotIconRules;
  readonly baseIcon: string;
  readonly color: string;
  readonly owner: BotAvatarOwner;
  readonly disabled: boolean;
  readonly onChange: (rules: BotIconRules) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const [selected, setSelected] = useState<number | null>(null);
  const steps = props.rules[props.state] ?? [];
  const duplicates = duplicateIconSteps(steps);
  const label = resolve(props.label);
  const setSteps = (next: ReadonlyArray<BotIconStep>) =>
    props.onChange(withIconSteps(props.rules, props.state, next));
  const selectedStep = selected === null ? undefined : steps[selected];
  return (
    <View className={cn("gap-3 px-4 py-3", !props.first && "border-t border-border-subtle")}>
      <View className="gap-0.5">
        <Text className="text-sm font-t3-medium text-foreground">{label}</Text>
        <Text className="text-xs text-foreground-muted">{resolve(props.description)}</Text>
      </View>
      <View className="flex-row flex-wrap items-start gap-1">
        {steps.map((step, index) => (
          <IconStepTile
            // oxlint-disable-next-line react/no-array-index-key -- Steps have no identity; two may share an icon and a time.
            key={index}
            stateLabel={label}
            step={step}
            color={props.color}
            owner={props.owner}
            invalid={duplicates.has(index)}
            selected={selected === index}
            disabled={props.disabled}
            onSelect={() => setSelected((current) => (current === index ? null : index))}
            onChange={(next) => setSteps(steps.with(index, next))}
          />
        ))}
        {canAddIconStep(props.rules) ? (
          <View className="w-16 items-center gap-1.5">
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt("Add a {state} step", { state: label })}
              disabled={props.disabled}
              onPress={() => {
                void Haptics.selectionAsync();
                setSteps([...steps, nextIconStep(steps, props.baseIcon)]);
                setSelected(steps.length);
              }}
              className="size-13 items-center justify-center rounded-full border border-dashed border-border active:opacity-75"
            >
              <SymbolView name="plus" size={16} tintColorClassName="accent-foreground-muted" />
            </Pressable>
            <Text className="text-xs text-foreground-muted">
              <T>Add</T>
            </Text>
          </View>
        ) : null}
        {steps.length === 0 ? (
          <View className="h-13 justify-center px-1">
            <Text className="text-xs text-foreground-muted">
              <T>Shows the main icon.</T>
            </Text>
          </View>
        ) : null}
      </View>
      {duplicates.size > 0 ? (
        <Text className="text-xs text-danger-foreground">
          <T>Two steps start at the same time.</T>
        </Text>
      ) : null}
      {selected !== null && selectedStep !== undefined ? (
        <View className="gap-3 rounded-xl border border-border-subtle p-3">
          <BotIconChoice
            icon={selectedStep.icon}
            color={props.color}
            owner={props.owner}
            disabled={props.disabled}
            onIconChange={(icon) => setSteps(steps.with(selected, { ...selectedStep, icon }))}
          />
          <Button
            tone="text"
            size="compact"
            icon="trash"
            label={gt("Remove step")}
            disabled={props.disabled}
            onPress={() => {
              setSelected(null);
              setSteps(steps.filter((_, at) => at !== selected));
            }}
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
  return (
    <ListSection
      title={gt("Avatar by state")}
      footer={gt(
        "Swap the avatar as time passes in each state. Muted and archived Bots keep their main icon.",
      )}
    >
      {BOT_ICON_STATES.map((entry, index) => (
        <IconStateCard
          key={entry.state}
          {...entry}
          first={index === 0}
          rules={props.rules}
          baseIcon={props.baseIcon}
          color={props.color}
          owner={props.owner}
          disabled={props.disabled}
          onChange={props.onChange}
        />
      ))}
      {canAddIconStep(props.rules) ? null : (
        <Text className="border-t border-border-subtle px-4 py-3 text-xs text-foreground-muted">
          <T>
            A Bot has at most <Var>{BOT_ICON_STEPS_MAX}</Var> avatar steps.
          </T>
        </Text>
      )}
    </ListSection>
  );
}
