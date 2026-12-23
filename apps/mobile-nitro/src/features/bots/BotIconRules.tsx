import {
  BOT_ICON_STATES,
  canAddIconStep,
  duplicateIconSteps,
  formatIconStepAfter,
  nextIconStep,
  parseIconStepAfter,
  withIconSteps,
} from "@t3tools/client-runtime/bot-form";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  BOT_ICON_STEPS_MAX,
  type BotIconRules,
  type BotIconStep,
  type BotId,
} from "@t3tools/contracts/bot";
import { msg } from "gt-i18n";
import { useState } from "react";
import { View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, prompt } from "../../ui/uikit.ts";
import { ActionRow, Note, SETTINGS_SECTION_GAP } from "../settings/controls.tsx";
import { BotAvatar } from "./BotAvatar.tsx";
import { BotIconChoice } from "./BotLook.tsx";

interface BotIconRulesProps {
  readonly environmentId: EnvironmentId;
  readonly botId: BotId;
  /** The loaded rules with the unsaved edits applied. */
  readonly rules: BotIconRules;
  readonly baseIcon: string;
  readonly color: string;
  readonly disabled: boolean;
  readonly onChange: (rules: BotIconRules) => void;
}

/** The icons a Bot shows by state and time in it. */
export function BotIconRulesFields(props: BotIconRulesProps) {
  const m = useMessages();
  return (
    <View layout={{ gap: SETTINGS_SECTION_GAP }}>
      <Note>
        {m(
          msg(
            "Swap the avatar as time passes in each state. Muted and archived Bots keep their main icon.",
          ),
        )}
      </Note>
      {BOT_ICON_STATES.map((entry) => (
        <IconStateSection
          key={entry.state}
          {...props}
          state={entry.state}
          label={m(entry.label)}
          description={m(entry.description)}
        />
      ))}
      {canAddIconStep(props.rules) ? null : (
        <Note>{m(msg`A Bot has at most ${{ count: BOT_ICON_STEPS_MAX }} avatar steps.`)}</Note>
      )}
    </View>
  );
}

function IconStateSection(
  props: BotIconRulesProps & {
    readonly state: string;
    readonly label: string;
    readonly description: string;
  },
) {
  const m = useMessages();
  const [opened, setOpened] = useState<number | null>(null);
  const { rules, state, disabled } = props;
  const steps = rules[state] ?? [];
  const setSteps = (next: ReadonlyArray<BotIconStep>) =>
    props.onChange(withIconSteps(rules, state, next));
  return (
    <GroupedSection
      title={props.label}
      footer={props.description}
      problem={
        duplicateIconSteps(steps).size > 0 ? m(msg("Two steps start at the same time.")) : undefined
      }
    >
      {steps.length === 0 ? <GroupedRow title={m(msg("Shows the main icon."))} disabled /> : null}
      {steps.map((step, index) => (
        <IconStepRow
          // oxlint-disable-next-line react/no-array-index-key -- Steps have no identity; two may share an icon and a time.
          key={index}
          {...props}
          step={step}
          open={opened === index}
          onToggle={() => setOpened(opened === index ? null : index)}
          onStep={(next) => setSteps(steps.with(index, next))}
          onRemove={() => {
            setOpened(null);
            setSteps(steps.filter((_, at) => at !== index));
          }}
        />
      ))}
      {canAddIconStep(rules) ? (
        <ActionRow
          icon="plus"
          title={m(msg("Add step"))}
          disabled={disabled}
          onPress={() => {
            setSteps([...steps, nextIconStep(steps, props.baseIcon)]);
            setOpened(steps.length);
          }}
        />
      ) : null}
    </GroupedSection>
  );
}

function IconStepRow(props: {
  readonly environmentId: EnvironmentId;
  readonly botId: BotId;
  readonly color: string;
  readonly disabled: boolean;
  readonly step: BotIconStep;
  readonly open: boolean;
  readonly onToggle: () => void;
  readonly onStep: (step: BotIconStep) => void;
  readonly onRemove: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { step, environmentId, botId, color, disabled } = props;
  const time = formatIconStepAfter(step.after);
  const editTime = async () => {
    const typed = await prompt({
      title: mNow(msg("Time in this state")),
      message: mNow(msg("A time such as 45m, 2h or 1d.")),
      initialValue: time,
      confirmText: mNow(msg("Done")),
    });
    if (typed === undefined) return;
    const after = parseIconStepAfter(typed);
    if (after !== null) props.onStep({ ...step, after });
    else alert(mNow(msg("That is not a time")), mNow(msg("A time such as 45m, 2h or 1d.")));
  };
  return (
    <View>
      <GroupedRow
        title={step.after === 0 ? m(msg("Right away")) : m(msg`After ${{ time }}`)}
        accessory={
          <>
            <BotAvatar
              environmentId={environmentId}
              bot={{ id: botId, icon: step.icon, color }}
              size={32}
              preview
            />
            <Icon
              name={props.open ? "chevron.down" : "chevron.right"}
              size={14}
              color={theme.chevron}
            />
          </>
        }
        onPress={props.onToggle}
      />
      {props.open ? (
        <View>
          <ActionRow
            icon="clock"
            title={m(msg("Change time"))}
            disabled={disabled}
            onPress={() => void editTime()}
          />
          <BotIconChoice
            environmentId={environmentId}
            botId={botId}
            icon={step.icon}
            color={color}
            disabled={disabled}
            onIconChange={(icon) => props.onStep({ ...step, icon })}
          />
          <ActionRow
            icon="trash"
            destructive
            title={m(msg("Remove step"))}
            disabled={disabled}
            onPress={props.onRemove}
          />
        </View>
      ) : null}
    </View>
  );
}
