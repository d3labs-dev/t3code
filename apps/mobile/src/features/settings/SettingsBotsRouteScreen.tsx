import { AuthSettingsWriteScope } from "@t3tools/contracts";
import { BotSkillsLibraryFolder } from "@t3tools/contracts/settings";
import { useNavigation } from "@react-navigation/native";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { EmptyState } from "../../components/ui/EmptyState";
import { ListRow } from "../../components/ui/ListRow";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useBotsIndex } from "../../state/bots";
import { type EnvironmentPresentation, useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";

const isBotSkillsLibraryFolder = Schema.is(BotSkillsLibraryFolder);

/** The connected machines that run Bots; each one keeps its own Bots settings. */
export function useBotsSettingsEnvironments() {
  const { environments } = useEnvironments();
  return environments.filter(
    (environment) =>
      environment.connection.phase === "connected" &&
      environment.serverConfig?.environment.capabilities.botSkillsLibrary === true,
  );
}

export function SettingsBotsRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const supported = useBotsSettingsEnvironments();
  const writable = useEnvironmentsWithScope(supported, AuthSettingsWriteScope);

  return (
    <SettingsScreen title={gt`Bots`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {supported.length === 0 ? (
          <EmptyState
            variant="plain"
            title={gt`No environment with Bots`}
            detail={gt`Connect an environment that runs Bots to change their settings.`}
          />
        ) : (
          supported.map((environment) => {
            const settings = environment.serverConfig?.settings;
            return [
              <SettingsSection
                key={environment.environmentId}
                title={
                  supported.length === 1 ? gt`Skills` : gt`Skills · ${{ label: environment.label }}`
                }
              >
                <SkillsLibraryFolderField
                  environment={environment}
                  editable={writable.has(environment.environmentId)}
                />
                {environment.serverConfig?.environment.capabilities.botSharedSkills === true ? (
                  <>
                    <View className="ms-4 h-px bg-border-subtle" />
                    <ListRow
                      label={gt`Skills for all Bots`}
                      description={gt`Every Bot on this environment has these skills. Each Bot's own settings add more for that Bot.`}
                      detail={gt`${{ count: settings?.botSharedSkills.length ?? 0 }} on`}
                      onPress={() =>
                        navigation.navigate("BotSharedSkills", {
                          environmentId: String(environment.environmentId),
                        })
                      }
                    />
                  </>
                ) : null}
              </SettingsSection>,
              environment.serverConfig?.environment.capabilities.botSharedMcpServers === true ? (
                <SharedMcpServersSection
                  key={`${environment.environmentId}:mcp`}
                  environment={environment}
                  title={
                    supported.length === 1
                      ? gt`MCP servers`
                      : gt`MCP servers · ${{ label: environment.label }}`
                  }
                  editable={writable.has(environment.environmentId)}
                />
              ) : null,
            ];
          })
        )}
      </ScrollView>
    </SettingsScreen>
  );
}

function SkillsLibraryFolderField(props: {
  readonly environment: EnvironmentPresentation;
  readonly editable: boolean;
}) {
  const gt = useGT();
  const { environmentId } = props.environment;
  const saved = props.environment.serverConfig?.settings.botSkillsLibrary ?? "";
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "botSkillsLibrary update",
    reportFailure: true,
  });
  const draft = useRef<string | null>(null);
  const [invalid, setInvalid] = useState(false);
  const save = () => {
    const value = draft.current?.trim();
    draft.current = null;
    if (value === undefined) return;
    const valid = isBotSkillsLibraryFolder(value);
    setInvalid(!valid);
    if (valid && value !== saved)
      void updateSettings({ environmentId, input: { patch: { botSkillsLibrary: value } } });
  };
  // Android Back hides the keyboard without ending editing, so the draft is saved on exit too.
  const saveDraft = useEffectEvent(save);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- saves an unsent folder draft to server settings when the field unmounts
  useEffect(() => () => saveDraft(), []);

  return (
    <View className="gap-2 px-4 py-3">
      <Text className="text-base text-foreground">{gt`Skills library folder`}</Text>
      <Text className="text-sm text-foreground-muted">
        {gt`Folder whose skills/ folder Bots pick skills from, such as ~/.agents or ~/.claude. Leave empty to use ~/.agents.`}
      </Text>
      <AppTextInput
        key={saved}
        accessibilityLabel={gt`Skills library folder`}
        defaultValue={saved}
        placeholder="~/.agents"
        editable={props.editable}
        autoCapitalize="none"
        autoCorrect={false}
        className="min-h-10 rounded-xl px-3 py-2 text-base text-foreground"
        onChangeText={(text) => {
          draft.current = text;
        }}
        onEndEditing={save}
      />
      {invalid ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {gt`Use an absolute folder or one starting with ~/, such as ~/.claude.`}
        </Text>
      ) : null}
    </View>
  );
}

function SharedMcpServersSection(props: {
  readonly environment: EnvironmentPresentation;
  readonly title: string;
  readonly editable: boolean;
}) {
  const gt = useGT();
  const { environmentId } = props.environment;
  const saved = props.environment.serverConfig?.settings.botSharedMcpServers ?? [];
  const available = useBotsIndex().availableMcpServersByEnvironment.get(environmentId) ?? [];
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "botSharedMcpServers update",
    reportFailure: true,
  });
  const names = [...new Set([...available.map((server) => server.name), ...saved])];

  return (
    <SettingsSection
      title={props.title}
      footer={gt`Every Bot on this environment has the MCP servers on here, from Claude's global config. Each Bot's own settings add more for that Bot.`}
    >
      {names.length === 0 ? (
        <Text className="px-4 py-3 text-sm text-foreground-muted">
          {gt`No other MCP servers are configured on this environment.`}
        </Text>
      ) : (
        names.map((name, index) => (
          <View key={name}>
            {index > 0 ? <View className="ms-4 h-px bg-border-subtle" /> : null}
            <ListToggleRow
              label={name}
              value={saved.includes(name)}
              disabled={!props.editable}
              onValueChange={(on) =>
                void updateSettings({
                  environmentId,
                  input: {
                    patch: {
                      botSharedMcpServers: on
                        ? [...saved.filter((entry) => entry !== name), name]
                        : saved.filter((entry) => entry !== name),
                    },
                  },
                })
              }
            />
          </View>
        ))
      )}
    </SettingsSection>
  );
}
