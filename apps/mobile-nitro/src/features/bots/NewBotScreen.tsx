import { useAtomValue } from "@effect/atom-react";
import { BOT_THEME_COLOR, DEFAULT_BOT_AVATAR_SHAPE } from "@t3tools/client-runtime/bot-avatar";
import { shuffleBotIdentity } from "@t3tools/client-runtime/bot-form";
import {
  BOT_DOCUMENTS,
  type BotRecord,
  DEFAULT_RUNTIME_MODE,
  type EnvironmentId,
  type ModelSelection,
} from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { useState } from "react";
import { View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { botsEnvironment } from "../../state/bots.ts";
import { connectedEnvironmentIdsAtom, workspaceConnections } from "../../state/threadList.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { dismissKeyboard } from "../../ui/uikit.ts";
import { HomeEmptyState } from "../home/ThreadListParts.tsx";
import { SettingsPage } from "../settings/controls.tsx";
import { BotAvatar } from "./BotAvatar.tsx";
import { runBotCommand } from "./botCommands.ts";
import { BotLook } from "./BotLook.tsx";
import {
  BotGroupRow,
  BotModelRow,
  BotNameFields,
  MenuRow,
  TextRow,
  useBotModel,
} from "./BotProfileFields.tsx";
import { useLeaveGuard } from "./useLeaveGuard.ts";

type Draft = Pick<BotRecord, "name" | "role" | "groupName" | "icon" | "color" | "runtimeMode"> & {
  /** Null follows the environment's default. */
  readonly modelSelection: ModelSelection | null;
  readonly soul: string;
};

const EMPTY_DRAFT: Draft = {
  name: "",
  role: "",
  groupName: null,
  icon: DEFAULT_BOT_AVATAR_SHAPE.id,
  color: BOT_THEME_COLOR,
  runtimeMode: DEFAULT_RUNTIME_MODE,
  modelSelection: null,
  soul: "",
};

export function NewBotScreen() {
  const m = useMessages();
  // Kept here, so a dropped connection hides the form without losing what was typed.
  const [draft, setDraft] = useState(EMPTY_DRAFT);
  const [chosen, setChosen] = useState<EnvironmentId | null>(null);
  const connected = useAtomValue(connectedEnvironmentIdsAtom);
  const environmentId =
    chosen !== null && connected.includes(chosen) ? chosen : (connected[0] ?? null);
  return environmentId === null ? (
    <View layout={{ flex: 1 }}>
      <NavigationBar itemStyle="standard" title={{ text: m(msg("New Bot")) }} />
      <HomeEmptyState
        title={m(msg("No environment connected"))}
        detail={m(msg("Connect an environment before creating a Bot."))}
      />
    </View>
  ) : (
    <NewBotForm
      environmentId={environmentId}
      draft={draft}
      onChange={(patch) => setDraft((current) => ({ ...current, ...patch }))}
      onEnvironment={setChosen}
    />
  );
}

function NewBotForm(props: {
  readonly environmentId: EnvironmentId;
  readonly draft: Draft;
  readonly onChange: (patch: Partial<Draft>) => void;
  readonly onEnvironment: (environmentId: EnvironmentId) => void;
}) {
  const { environmentId, draft, onChange: change } = props;
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const environments = useAtomValue(workspaceConnections.environmentsAtom);
  const connected = useAtomValue(connectedEnvironmentIdsAtom);
  const canCreate = useAtomValue(botsEnvironment.createBot.permissionAtom(environmentId));
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [scrollTo, setScrollTo] = useState<{ readonly key: string } | null>(null);
  const model = useBotModel(environmentId, draft.modelSelection);
  const leave = useLeaveGuard(saving, () => Promise.resolve(false));
  const labelOf = (id: EnvironmentId) =>
    environments.find((environment) => environment.environmentId === id)?.environmentLabel ?? id;
  const name = draft.name.trim();

  const create = async () => {
    dismissKeyboard();
    if (saving) return;
    if (name === "" || model.selection === null) {
      setAttempted(true);
      setScrollTo({ key: name === "" ? "name" : "model" });
      return;
    }
    setSaving(true);
    const { soul, ...profile } = draft;
    const created = await runBotCommand(
      botsEnvironment.createBot,
      {
        environmentId,
        input: {
          ...profile,
          name,
          role: draft.role.trim(),
          modelSelection: model.selection,
          ...(soul.trim() === "" ? {} : { documents: { soul } }),
        },
      },
      mNow(msg("Could not create Bot")),
    );
    setSaving(false);
    if (created === null) return;
    const { bot } = created;
    leave(() =>
      navigation.replace("Thread", {
        environmentId,
        threadId: bot.threadId,
        title: bot.name,
        subtitle: bot.role,
      }),
    );
  };

  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        title={{ text: m(msg("New Bot")) }}
        confirm={{
          label: m(msg({ context: "verb, creates the Bot" })`Create`),
          disabled: !canCreate,
          busyLabel: saving ? m(msg("Creating…")) : undefined,
          onPress: () => void create(),
        }}
      />
      <SettingsPage lazy scrollTo={scrollTo}>
        <View key="face" layout={{ alignItems: "center", gap: 12 }}>
          <BotAvatar environmentId={environmentId} bot={draft} size={96} />
          <View>
            <Button
              compact
              icon="arrow.clockwise"
              label={m(msg("Randomize look"))}
              disabled={saving}
              onPress={() => change(shuffleBotIdentity(draft, Math.random))}
            />
          </View>
        </View>
        <BotNameFields
          key="name"
          saved={EMPTY_DRAFT}
          shown={draft}
          problem={attempted && name === "" ? m(msg("Give your Bot a name.")) : undefined}
          disabled={saving}
          onChange={change}
        />
        <BotLook
          key="look"
          environmentId={environmentId}
          icon={draft.icon}
          color={draft.color}
          disabled={saving}
          onIconChange={(icon) => change({ icon })}
          onColorChange={(color) => change({ color })}
        />
        <GroupedSection
          key="model"
          problem={
            attempted && model.selection === null
              ? m(msg("Set up a provider in this environment first."))
              : undefined
          }
        >
          {connected.length > 1 ? (
            <MenuRow
              title={m(msg("Environment"))}
              value={labelOf(environmentId)}
              disabled={saving}
              items={connected.map((id) => ({
                id,
                title: labelOf(id),
                group: "environment",
                on: id === environmentId,
              }))}
              onSelect={(selected) => {
                const next = connected.find((id) => id === selected);
                if (next === undefined) return;
                change({ modelSelection: null, runtimeMode: DEFAULT_RUNTIME_MODE });
                props.onEnvironment(next);
              }}
            />
          ) : null}
          <BotModelRow
            environmentId={environmentId}
            model={model}
            runtimeMode={draft.runtimeMode}
            disabled={saving}
            onChange={change}
          />
          <BotGroupRow
            environmentId={environmentId}
            groupName={draft.groupName}
            disabled={saving}
            onChange={(groupName) => change({ groupName })}
          />
        </GroupedSection>
        <GroupedSection
          key="soul"
          title={m(msg`Starter ${{ file: BOT_DOCUMENTS.soul.heading }}`)}
          footer={m(msg("Optional."))}
        >
          <TextRow
            multiline
            placeholder={m(msg("Who is this Bot? How should it think, talk and decide?"))}
            saved=""
            value={draft.soul}
            disabled={saving}
            onChange={(soul) => change({ soul })}
          />
        </GroupedSection>
      </SettingsPage>
    </View>
  );
}
