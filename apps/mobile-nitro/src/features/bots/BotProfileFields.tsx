import { useAtomValue } from "@effect/atom-react";
import { botGroupSuggestions, defaultBotModel } from "@t3tools/client-runtime/bot-form";
import { isReasoningSelect } from "@t3tools/client-runtime/model-traits";
import type { BotRecord, EnvironmentId, ModelSelection, RuntimeMode } from "@t3tools/contracts";
import { getProviderOptionCurrentLabel } from "@t3tools/shared/model";
import { msg } from "gt-i18n";
import { useState } from "react";
import { View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { botsEnvironment } from "../../state/bots.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { type MenuItem, MenuOverlay } from "../../ui/MenuButton.tsx";
import { useTheme } from "../../ui/theme.ts";
import { dismissKeyboard, prompt } from "../../ui/uikit.ts";
import { openModelPickerForDraft, RUNTIME_MODE_CHOICES } from "../modelPicker/ModelPicker.tsx";
import {
  buildModelOptions,
  findModelOption,
  optionDescriptors,
} from "../modelPicker/modelOptions.ts";
import { FieldRow } from "../settings/controls.tsx";
import { GrowingText } from "./GrowingText.tsx";

type Profile = Pick<BotRecord, "name" | "role" | "groupName" | "modelSelection" | "runtimeMode">;

/**
 * A text field that starts over when `saved` changes elsewhere, unless it was typed in. It cannot
 * compare with `value`, which a List hands back after the next key is already down.
 */
export function TextRow(props: {
  readonly saved: string;
  readonly value: string;
  readonly placeholder: string;
  readonly multiline?: boolean;
  readonly disabled: boolean;
  readonly onChange: (text: string) => void;
}) {
  const { saved, value, multiline, onChange, ...row } = props;
  const [field, setField] = useState({ saved, text: value, version: 0 });
  if (field.saved !== saved) {
    const typed = field.text !== field.saved;
    setField({
      saved,
      text: typed ? field.text : saved,
      version: typed ? field.version : field.version + 1,
    });
  }
  const Field = multiline === true ? GrowingText : FieldRow;
  return (
    <Field
      {...row}
      key={field.version}
      defaultValue={value}
      onChange={(text) => {
        setField((current) => ({ ...current, text }));
        onChange(text);
      }}
    />
  );
}

export function BotNameFields(props: {
  readonly saved: Pick<Profile, "name" | "role">;
  readonly shown: Pick<Profile, "name" | "role">;
  readonly problem: string | undefined;
  readonly disabled: boolean;
  readonly onChange: (patch: Partial<Pick<Profile, "name" | "role">>) => void;
}) {
  const m = useMessages();
  const { saved, shown, disabled, onChange } = props;
  return (
    <GroupedSection separated problem={props.problem}>
      <TextRow
        placeholder={m(msg("Name your Bot"))}
        saved={saved.name}
        value={shown.name}
        disabled={disabled}
        onChange={(name) => onChange({ name })}
      />
      <TextRow
        placeholder={m(msg("Role (e.g. Chief of Staff, Designer)"))}
        saved={saved.role}
        value={shown.role}
        disabled={disabled}
        onChange={(role) => onChange({ role })}
      />
    </GroupedSection>
  );
}

/** A row whose value is chosen from a native menu. */
export function MenuRow(props: {
  readonly title: string;
  readonly value: string;
  readonly items: ReadonlyArray<MenuItem>;
  readonly disabled: boolean;
  readonly onSelect: (id: string) => void;
}) {
  const theme = useTheme();
  return (
    <View>
      <GroupedRow
        title={props.title}
        detail={props.value}
        disabled={props.disabled}
        accessory={<Icon name="chevron.down" size={14} color={theme.chevron} />}
      />
      {props.disabled ? null : (
        <MenuOverlay
          items={props.items}
          onSelect={props.onSelect}
          accessibilityTitle={`${props.title}, ${props.value}`}
        />
      )}
    </View>
  );
}

const UNGROUPED = "ungrouped";
const NEW_GROUP = "new-group";
const GROUP = "group:";

export function BotGroupRow(props: {
  readonly environmentId: EnvironmentId;
  readonly groupName: string | null;
  readonly disabled: boolean;
  readonly onChange: (groupName: string | null) => void;
}) {
  const m = useMessages();
  const index = useAtomValue(botsEnvironment.indexAtom);
  const { groupName, onChange } = props;
  const names = new Set(botGroupSuggestions(index, props.environmentId));
  if (groupName !== null) names.add(groupName);
  const select = async (id: string) => {
    if (id === UNGROUPED) return onChange(null);
    if (id !== NEW_GROUP) return onChange(id.slice(GROUP.length));
    const typed = await prompt({
      title: mNow(msg("New group")),
      placeholder: mNow(msg("Group name")),
      initialValue: "",
      confirmText: mNow(msg("Done")),
    });
    if (typed !== undefined && typed.trim() !== "") onChange(typed.trim());
  };
  return (
    <MenuRow
      title={m(msg({ context: "noun, Bot group name" })`Group`)}
      value={groupName ?? m(msg("Ungrouped"))}
      disabled={props.disabled}
      items={[
        { id: UNGROUPED, title: m(msg("Ungrouped")), group: "group", on: groupName === null },
        ...[...names].map((name) => ({
          id: GROUP + name,
          title: name,
          group: "group",
          on: name === groupName,
        })),
        { id: NEW_GROUP, title: m(msg("New group…")), group: "group", on: false },
      ]}
      onSelect={(id) => void select(id)}
    />
  );
}

/** The model a Bot runs on, or would start on while none is chosen; null when none can run. */
export function useBotModel(environmentId: EnvironmentId, chosen: ModelSelection | null) {
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const options = buildModelOptions(config, chosen, null);
  const selection = chosen ?? defaultBotModel(options);
  const option = findModelOption(config, options, selection);
  if (option === null) return { selection, label: selection?.model ?? null };
  const effort = getProviderOptionCurrentLabel(
    optionDescriptors(option, selection).find(isReasoningSelect),
    selection,
  );
  return {
    selection,
    label: [option.providerLabel, option.label, effort].filter(Boolean).join(" · "),
  };
}

/** Opens the composer's own model sheet, which holds the access choice too. */
export function BotModelRow(props: {
  readonly environmentId: EnvironmentId;
  readonly model: ReturnType<typeof useBotModel>;
  readonly runtimeMode: RuntimeMode;
  readonly disabled: boolean;
  readonly onChange: (patch: Partial<Pick<Profile, "modelSelection" | "runtimeMode">>) => void;
}) {
  const m = useMessages();
  const { environmentId, model, runtimeMode, onChange } = props;
  const access = RUNTIME_MODE_CHOICES.find((choice) => choice.mode === runtimeMode);
  return (
    <GroupedRow
      title={m(msg("Model and access"))}
      subtitle={[
        model.label ?? m(msg("No models available")),
        access === undefined ? runtimeMode : m(access.label),
      ].join(" · ")}
      chevron
      disabled={props.disabled || model.selection === null}
      onPress={() => {
        dismissKeyboard();
        openModelPickerForDraft({
          environmentId,
          projectId: null,
          selection: model.selection,
          runtimeMode,
          onSelectModel: (modelSelection) => onChange({ modelSelection }),
          onUpdateRuntimeMode: (mode) => onChange({ runtimeMode: mode }),
        });
      }}
    />
  );
}
