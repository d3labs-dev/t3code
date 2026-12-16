import { useAtom, useAtomValue } from "@effect/atom-react";
import {
  type BotDocumentDrafts,
  type BotSettingsPatch,
  BOT_DOCUMENT_FIELDS,
  botGroupSuggestions,
  botSettingsForm,
} from "@t3tools/client-runtime/bot-form";
import { type ScopedBotEntry, botKey } from "@t3tools/client-runtime/state/bots";
import { BotId, botDocumentChars, EnvironmentId } from "@t3tools/contracts";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import * as Haptics from "expo-haptics";
import { msg, T, useGT, useLocale, useMessages } from "gt-react-native";
import { useId, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { ListSection } from "../../components/ui/ListSection";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { cn } from "../../lib/cn";
import { botsEnvironment, useBotDetail, useBotIconRules, useBotsIndex } from "../../state/bots";
import { useServerConfigs } from "../../state/entities";
import { useAtomCommand } from "../../state/use-atom-command";
import { BotAvatar } from "./BotAvatar";
import {
  botSheetPicksFamily,
  reportBotCommandFailure,
  useBotModelChoice,
  useBotVisualStyle,
  useSetBotVisualStyle,
} from "./botFormHelpers";
import { BotCapabilitiesSection } from "./BotCapabilitiesSection";
import { BotIconRulesSection } from "./BotIconRulesSection";
import { BotIdentityPicker } from "./BotIdentityPicker";
import { BotWorkList } from "./BotWorkList";

type BotSettingsTab = "profile" | "soul" | "activity";

export function BotSettingsSheet(
  props: StaticScreenProps<{
    readonly environmentId: string;
    readonly botId: string;
    readonly initialTab?: BotSettingsTab;
  }>,
) {
  const navigation = useNavigation();
  const gt = useGT();
  const environmentId = EnvironmentId.make(props.route.params.environmentId);
  const botId = BotId.make(props.route.params.botId);
  const index = useBotsIndex();
  const entry =
    index.bots.find(
      (candidate) => candidate.environmentId === environmentId && candidate.bot.id === botId,
    ) ?? null;

  if (entry === null) {
    return (
      <View collapsable={false} className="flex-1 bg-sheet">
        <SheetHeader title={gt`Bot settings`} onClose={() => navigation.goBack()} />
        <ScreenContent>
          <View className="flex-1 items-center justify-center px-6">
            <EmptyState
              title={gt`Bot unavailable`}
              detail={gt`This Bot is not available in the current roster.`}
              variant="plain"
            />
          </View>
        </ScreenContent>
      </View>
    );
  }

  return (
    <BotSettingsSheetBody
      key={botKey(entry.environmentId, entry.bot.id)}
      entry={entry}
      initialTab={props.route.params.initialTab ?? "profile"}
    />
  );
}

function BotSettingsSheetBody(props: {
  readonly entry: ScopedBotEntry;
  readonly initialTab: BotSettingsTab;
}) {
  const { bot, status, environmentId } = props.entry;
  const navigation = useNavigation();
  const gt = useGT();
  const locale = useLocale();
  const resolve = useMessages();
  const insets = useSafeAreaInsets();
  const visualStyle = useBotVisualStyle();
  const setVisualStyle = useSetBotVisualStyle();
  const index = useBotsIndex();

  const canUpdate = useAtomValue(botsEnvironment.updateBot.permissionAtom(environmentId));
  const canDelete = useAtomValue(botsEnvironment.deleteBot.permissionAtom(environmentId));
  const updateBot = useAtomCommand(botsEnvironment.updateBot, {
    label: "update bot",
    reportFailure: false,
  });
  const deleteBot = useAtomCommand(botsEnvironment.deleteBot, {
    label: "delete bot",
    reportFailure: false,
  });

  const detail = useBotDetail(environmentId, bot.id);
  const savedIconRules = useBotIconRules(environmentId, bot.id);

  const [tab, setTab] = useState<BotSettingsTab>(props.initialTab);
  const [patch, setPatch] = useState<BotSettingsPatch>({});
  const [documentDrafts, setDocumentDrafts] = useState<BotDocumentDrafts>({});
  const formKey = useId();
  const [sheetPicks, setSheetPicks] = useAtom(botSheetPicksFamily(formKey));
  const [busy, setBusy] = useState(false);

  const savedDocuments = detail.data?.documents ?? null;
  const { shown, changeCount, dirtyDocuments, pendingDrafts, saveInput } = botSettingsForm(
    bot,
    { ...patch, ...sheetPicks },
    savedDocuments,
    documentDrafts,
    savedIconRules ?? {},
  );
  if (pendingDrafts !== documentDrafts) setDocumentDrafts(pendingDrafts);
  const editable = canUpdate && !busy;

  const model = useBotModelChoice(environmentId, shown.modelSelection);
  const sharedSkills = useServerConfigs().get(environmentId)?.settings.botSharedSkills ?? [];
  const skillsOn = [...new Set([...sharedSkills, ...shown.skills])];

  const groupSuggestions = botGroupSuggestions(index, environmentId);

  const setField = (next: BotSettingsPatch) => setPatch((current) => ({ ...current, ...next }));

  const handleRequestClose = () => {
    if (changeCount === 0) {
      navigation.goBack();
      return;
    }
    Dialog.confirm({
      title: resolve(msg`Discard unsaved changes to ${{ name: bot.name }}?`),
      message: resolve(msg("Your edits to this Bot have not been saved yet.")),
      confirmText: resolve(msg({ context: "verb, drops unsaved edits" })`Discard`),
      destructive: true,
      onConfirm: () => navigation.goBack(),
    });
  };

  const handleSave = async () => {
    if (saveInput === null || busy || !canUpdate) return;
    setBusy(true);
    const result = await updateBot({ environmentId, input: saveInput });
    setBusy(false);
    if (result._tag === "Failure") {
      reportBotCommandFailure(resolve(msg("Could not save Bot settings")), result);
      return;
    }
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    setPatch({});
    setSheetPicks({});
  };

  const handleToggleArchive = async () => {
    if (!canUpdate || busy) return;
    const nextArchived = bot.archivedAt === null;
    setBusy(true);
    const result = await updateBot({
      environmentId,
      input: { botId: bot.id, archived: nextArchived },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      reportBotCommandFailure(
        nextArchived
          ? resolve(msg("Could not archive Bot"))
          : resolve(msg("Could not restore Bot")),
        result,
      );
      return;
    }
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
  };

  const handleConfirmDelete = () => {
    if (!canDelete || busy) return;
    Dialog.confirm({
      title: resolve(msg`Delete ${{ name: bot.name }}?`),
      message: resolve(
        msg("This removes the Bot and deletes its chat. Its files on disk stay untouched."),
      ),
      confirmText: resolve(msg({ context: "verb, confirms deleting the Bot" })`Delete`),
      destructive: true,
      onConfirm: () => {
        void (async () => {
          setBusy(true);
          const result = await deleteBot({ environmentId, input: { botId: bot.id } });
          setBusy(false);
          if (result._tag === "Failure") {
            reportBotCommandFailure(resolve(msg("Could not delete Bot")), result);
            return;
          }
          navigation.dispatch(StackActions.popToTop());
        })();
      },
    });
  };

  const openThread = (targetEnvironmentId: EnvironmentId, targetThreadId: string) => {
    void Haptics.selectionAsync();
    navigation.dispatch(
      StackActions.replace("Thread", {
        environmentId: String(targetEnvironmentId),
        threadId: targetThreadId,
      }),
    );
  };

  return (
    <KeyboardAvoidingView
      automaticOffset
      behavior="padding"
      collapsable={false}
      className="flex-1 bg-sheet"
    >
      <SheetHeader
        title={shown.name.trim() || bot.name}
        subtitle={shown.role.trim() || gt`Bot settings`}
        onClose={handleRequestClose}
        dismissDisabled={busy}
        confirm={
          changeCount > 0
            ? {
                label: gt`Save`,
                loading: busy,
                disabled: saveInput === null || !canUpdate || busy,
                onPress: () => void handleSave(),
              }
            : undefined
        }
      />
      <ScreenContent>
        <View className="px-5 pt-2 pb-3">
          <SegmentedControl
            variant="card"
            size="compact"
            selected={tab}
            options={[
              { value: "profile", label: gt({ context: "Bot settings tab" })`Profile` },
              {
                value: "soul",
                label:
                  dirtyDocuments.length > 0
                    ? gt({ context: "Bot settings tab with unsaved document edits" })`Soul •`
                    : gt({ context: "Bot settings tab for its documents" })`Soul`,
              },
              { value: "activity", label: gt({ context: "Bot settings tab" })`Activity` },
            ]}
            onSelect={(next) => {
              void Haptics.selectionAsync();
              setTab(next);
            }}
          />
        </View>
        <ScrollView
          nestedScrollEnabled
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          contentInsetAdjustmentBehavior="automatic"
          className="flex-1"
          contentContainerClassName="gap-5 px-5 pt-2"
          contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 24) + 24 }}
        >
          {tab === "profile" ? (
            <>
              <View className="items-center gap-3 rounded-[22px] border border-border bg-grouped-card px-4 py-5">
                <BotAvatar
                  icon={shown.icon}
                  color={shown.color}
                  owner={props.entry}
                  staticPreview
                  size="xl"
                  visualStyle={visualStyle}
                  status={status}
                  muted={shown.muted}
                />
                {bot.archivedAt !== null ? (
                  <View className="rounded-full bg-subtle px-2.5 py-0.5">
                    <Text className="text-2xs font-t3-medium text-foreground-muted">
                      <T>Archived</T>
                    </Text>
                  </View>
                ) : null}
                <View className="w-full gap-2">
                  <TextInput
                    accessibilityLabel={gt`Bot name`}
                    placeholder={gt`Bot name`}
                    value={shown.name}
                    editable={editable}
                    onChangeText={(value) => setField({ name: value })}
                    className="min-h-12 text-center text-base font-t3-semibold"
                  />
                  <TextInput
                    accessibilityLabel={gt`Bot role`}
                    placeholder={gt({ context: "placeholder for the Bot's job title" })`Role`}
                    value={shown.role}
                    editable={editable}
                    onChangeText={(value) => setField({ role: value })}
                    className="min-h-11 text-center text-sm"
                  />
                </View>
              </View>

              <BotIdentityPicker
                icon={shown.icon}
                color={shown.color}
                owner={props.entry}
                visualStyle={visualStyle}
                disabled={!editable}
                onIconChange={(value) => setField({ icon: value })}
                onColorChange={(value) => setField({ color: value })}
                onVisualStyleChange={setVisualStyle}
              />

              {savedIconRules === null ? null : (
                <BotIconRulesSection
                  rules={shown.iconRules}
                  baseIcon={shown.icon}
                  color={shown.color}
                  owner={props.entry}
                  disabled={!editable}
                  onChange={(iconRules) => setField({ iconRules })}
                />
              )}

              <View className="gap-2">
                <Text textRole="footnote" className="px-1 font-t3-medium text-foreground-muted">
                  <T>Group</T>
                </Text>
                <TextInput
                  accessibilityLabel={gt({ context: "noun, Bot group name" })`Group`}
                  placeholder={gt`Ungrouped`}
                  value={shown.groupName ?? ""}
                  editable={editable}
                  onChangeText={(value) => setField({ groupName: value === "" ? null : value })}
                  className="min-h-11 text-sm"
                />
                <View className="flex-row flex-wrap gap-2">
                  {groupSuggestions.map((group) => {
                    const active = (shown.groupName ?? "").trim() === group;
                    return (
                      <Pressable
                        key={group}
                        accessibilityRole="button"
                        accessibilityState={{ selected: active }}
                        disabled={!editable}
                        onPress={() => {
                          void Haptics.selectionAsync();
                          setField({ groupName: active ? null : group });
                        }}
                        className={cn(
                          "rounded-full border px-3 py-1.5 active:opacity-75",
                          active ? "border-primary bg-primary/14" : "border-border bg-grouped-card",
                        )}
                      >
                        <Text
                          className={cn(
                            "text-xs font-t3-medium",
                            active ? "text-primary-text" : "text-foreground-muted",
                          )}
                        >
                          {group}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>

              <ListSection title={gt`Model`}>
                <Pressable
                  accessibilityRole="button"
                  disabled={!editable || model.options.length === 0}
                  onPress={() => {
                    void Haptics.selectionAsync();
                    navigation.navigate("BotModel", {
                      formKey,
                      environmentId: String(environmentId),
                      modelSelection: shown.modelSelection,
                      runtimeMode: shown.runtimeMode,
                    });
                  }}
                  className="flex-row items-center justify-between gap-2 px-4 py-3 active:opacity-75"
                >
                  <Text className="min-w-0 flex-1 text-sm text-foreground" numberOfLines={1}>
                    {model.label ?? shown.modelSelection.model}
                  </Text>
                  <SymbolView
                    name="chevron.right"
                    size={12}
                    tintColorClassName="accent-foreground-muted"
                  />
                </Pressable>
              </ListSection>

              <ListSection title={gt`Skills`}>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    void Haptics.selectionAsync();
                    navigation.navigate("BotSkills", {
                      formKey,
                      environmentId: String(environmentId),
                      botId: String(bot.id),
                      botName: shown.name.trim() || bot.name,
                      skills: shown.skills,
                      editable,
                    });
                  }}
                  className="flex-row items-center justify-between gap-2 px-4 py-3 active:opacity-75"
                >
                  <View className="min-w-0 flex-1 gap-1">
                    <Text className="text-sm text-foreground">
                      {gt`${{ count: skillsOn.length }} on`}
                    </Text>
                    {skillsOn.length > 0 ? (
                      <Text className="text-xs text-foreground-muted" numberOfLines={2}>
                        {skillsOn.join(" · ")}
                      </Text>
                    ) : null}
                  </View>
                  <SymbolView
                    name="chevron.right"
                    size={12}
                    tintColorClassName="accent-foreground-muted"
                  />
                </Pressable>
              </ListSection>

              <BotCapabilitiesSection
                tools={shown.tools}
                disabled={!editable}
                onChange={(tools) => setField({ tools })}
              />

              <ListSection title={gt`Behavior`}>
                <ListToggleRow
                  label={gt`Primary Bot`}
                  description={gt`Feature at the top of your Bots list.`}
                  value={shown.isPrimary}
                  disabled={!editable}
                  onValueChange={(value) => setField({ isPrimary: value })}
                />
                <View className="h-px bg-border-subtle" />
                <ListToggleRow
                  label={gt({ context: "Bot setting that pauses its notifications" })`Muted`}
                  description={gt`Pause notifications and sleep its avatar.`}
                  value={shown.muted}
                  disabled={!editable}
                  onValueChange={(value) => setField({ muted: value })}
                />
              </ListSection>

              <View className="gap-2.5 pt-2">
                <Button
                  fullWidth
                  tone="secondary"
                  icon="archivebox"
                  label={bot.archivedAt === null ? gt`Archive Bot` : gt`Restore Bot`}
                  disabled={!editable}
                  onPress={() => void handleToggleArchive()}
                />
                <Button
                  fullWidth
                  tone="danger"
                  icon="trash"
                  label={gt`Delete Bot`}
                  disabled={!canDelete || busy}
                  onPress={handleConfirmDelete}
                />
              </View>
            </>
          ) : tab === "soul" ? (
            <View className="gap-4">
              <View className="flex-row items-center gap-2 rounded-xl bg-grouped-card px-3.5 py-2.5">
                <SymbolView name="folder" size={15} tintColorClassName="accent-foreground-muted" />
                <Text
                  className="min-w-0 flex-1 font-mono text-xs text-foreground-muted"
                  numberOfLines={1}
                  ellipsizeMode="middle"
                >
                  {bot.folderPath}
                </Text>
              </View>

              {savedDocuments === null ? (
                detail.error ? (
                  <EmptyState
                    title={gt`Could not load Bot documents`}
                    detail={detail.error}
                    actionLabel={gt`Retry`}
                    onAction={detail.refresh}
                  />
                ) : (
                  <View className="items-center py-8">
                    <AppActivityIndicator colorClassName="accent-foreground-muted" />
                  </View>
                )
              ) : (
                BOT_DOCUMENT_FIELDS.map((doc) => {
                  const value = documentDrafts[doc.id] ?? savedDocuments[doc.id];
                  const isDirty = dirtyDocuments.includes(doc.id);
                  const chars = botDocumentChars(value);
                  return (
                    <View key={doc.id} className="gap-2">
                      <View className="flex-row items-center justify-between px-1">
                        <View className="flex-row items-baseline gap-2">
                          <Text
                            textRole="footnote"
                            className="font-mono font-t3-medium text-foreground-muted"
                          >
                            {doc.heading}
                          </Text>
                          {doc.shared ? (
                            <Text textRole="caption" className="text-foreground-muted">
                              <T>Shared by every Bot</T>
                            </Text>
                          ) : null}
                        </View>
                        <View className="flex-row items-center gap-2">
                          {doc.charBudget !== null && chars > doc.charBudget ? (
                            <Text textRole="caption" className="font-mono text-warning-foreground">
                              {gt`${{ used: chars.toLocaleString(locale) }} / ${{ limit: doc.charBudget.toLocaleString(locale) }} characters`}
                            </Text>
                          ) : null}
                          {isDirty ? (
                            <Text textRole="caption" className="text-warning-foreground">
                              <T>Unsaved</T>
                            </Text>
                          ) : null}
                        </View>
                      </View>
                      <TextInput
                        accessibilityLabel={doc.heading}
                        placeholder={resolve(doc.placeholder)}
                        value={value}
                        editable={editable}
                        onChangeText={(next) =>
                          setDocumentDrafts((current) => ({ ...current, [doc.id]: next }))
                        }
                        multiline
                        textAlignVertical="top"
                        className="min-h-36 font-mono text-sm"
                      />
                    </View>
                  );
                })
              )}
            </View>
          ) : (
            <BotWorkList
              entry={props.entry}
              onOpen={(targetEnvironmentId, threadId) =>
                openThread(targetEnvironmentId, String(threadId))
              }
            />
          )}
        </ScrollView>
      </ScreenContent>
    </KeyboardAvoidingView>
  );
}
