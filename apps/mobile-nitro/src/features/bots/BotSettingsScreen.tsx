import { useAtomValue } from "@effect/atom-react";
import {
  BOT_DOCUMENT_FIELDS,
  type BotDocumentDrafts,
  botSettingsForm,
  type BotSettingsPatch,
} from "@t3tools/client-runtime/bot-form";
import { activityOf, botKey, type ScopedBotEntry } from "@t3tools/client-runtime/state/bots";
import { botDocumentChars } from "@t3tools/contracts/bot";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { botsEnvironment } from "../../state/bots.ts";
import { formatQueryError } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { useTheme } from "../../ui/theme.ts";
import { confirmAlert, dismissKeyboard } from "../../ui/uikit.ts";
import { HomeEmptyState } from "../home/ThreadListParts.tsx";
import { ActionRow, Note, SettingsPage, TextBlock, ToggleRow } from "../settings/controls.tsx";
import { openThreadLink } from "../thread/MessageMarkdown.tsx";
import { activityAtom } from "./botActivity.ts";
import { BotAvatar } from "./BotAvatar.tsx";
import { runBotCommand } from "./botCommands.ts";
import { BotIconRulesFields } from "./BotIconRules.tsx";
import { BotLook } from "./BotLook.tsx";
import { BotNoteReviews } from "./BotNoteReviews.tsx";
import {
  BotGroupRow,
  BotModelRow,
  BotNameFields,
  TextRow,
  useBotModel,
} from "./BotProfileFields.tsx";
import { BotWorkList } from "./BotWorkList.tsx";
import { useLeaveGuard } from "./useLeaveGuard.ts";

type Tab = "profile" | "soul" | "activity";

export function BotSettingsScreen() {
  const { environmentId, botId } = useRoute().params as DetailRoutes["BotSettings"];
  const m = useMessages();
  const entry = useAtomValue(botsEnvironment.indexAtom).bots.find(
    (candidate) => candidate.environmentId === environmentId && candidate.bot.id === botId,
  );
  if (entry !== undefined) return <BotSettings key={botKey(environmentId, botId)} entry={entry} />;
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar itemStyle="standard" title={{ text: m(msg("Bot settings")) }} />
      <HomeEmptyState
        title={m(msg("Bot unavailable"))}
        detail={m(msg("This Bot is not available in the current roster."))}
      />
    </View>
  );
}

function BotSettings({ entry }: { readonly entry: ScopedBotEntry }) {
  const { bot, environmentId } = entry;
  const { status } = useAtomValue(activityAtom, (activity) => activityOf(activity, entry));
  const theme = useTheme();
  const m = useMessages();
  const locale = useFormattingLocale();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const canUpdate = useAtomValue(botsEnvironment.updateBot.permissionAtom(environmentId));
  const canDelete = useAtomValue(botsEnvironment.deleteBot.permissionAtom(environmentId));
  const detailAtom = botsEnvironment.botDetail({ environmentId, input: { botId: bot.id } });
  const detail = useAtomValue(detailAtom);
  const { documents: savedDocuments = null, noteReviews = [] } =
    AsyncResult.getOrElse(detail, () => null) ?? {};
  const allIconRules = AsyncResult.getOrElse(
    useAtomValue(botsEnvironment.iconRulesOf(environmentId)),
    () => null,
  );
  const [tab, setTab] = useState<Tab>("profile");
  const [patch, setPatch] = useState<BotSettingsPatch>({});
  const [drafts, setDrafts] = useState<BotDocumentDrafts>({});
  const [busy, setBusy] = useState(false);
  const [scrollTo, setScrollTo] = useState<{ readonly key: string } | null>(null);

  const form = botSettingsForm(bot, patch, savedDocuments, drafts, allIconRules?.[bot.id]);
  const { shown } = form;
  if (form.pendingDrafts !== drafts) setDrafts(form.pendingDrafts);
  const unsaved = form.changeCount > 0;
  const disabled = !canUpdate || busy;
  const archived = bot.archivedAt !== null;
  const model = useBotModel(environmentId, shown.modelSelection);
  const change = (next: BotSettingsPatch) => setPatch((current) => ({ ...current, ...next }));

  const leave = useLeaveGuard(unsaved || busy, () =>
    busy
      ? Promise.resolve(false)
      : confirmAlert({
          title: mNow(msg`Discard unsaved changes to ${{ name: bot.name }}?`),
          message: mNow(msg("Your edits to this Bot have not been saved yet.")),
          confirmTitle: mNow(msg({ context: "verb, drops unsaved edits" })`Discard`),
          destructive: true,
        }),
  );

  const save = async () => {
    dismissKeyboard();
    if (disabled) return;
    if (form.saveInput === null) {
      setTab(form.nameMissing || form.iconRulesInvalid ? "profile" : "soul");
      setScrollTo({
        key: form.nameMissing
          ? "name"
          : form.iconRulesInvalid
            ? "rules"
            : (form.overBudgetDocument ?? "name"),
      });
      return;
    }
    setBusy(true);
    const saved = await runBotCommand(
      botsEnvironment.updateBot,
      { environmentId, input: form.saveInput },
      mNow(msg("Could not save Bot settings")),
    );
    setBusy(false);
    if (saved !== null) setPatch({});
  };
  const setArchived = async () => {
    setBusy(true);
    await runBotCommand(
      botsEnvironment.updateBot,
      { environmentId, input: { botId: bot.id, archived: !archived } },
      archived ? mNow(msg("Could not restore Bot")) : mNow(msg("Could not archive Bot")),
    );
    setBusy(false);
  };
  const remove = async () => {
    const confirmed = await confirmAlert({
      title: mNow(msg`Delete ${{ name: bot.name }}?`),
      message: mNow(
        msg("This removes the Bot and deletes its chat. Its files on disk stay untouched."),
      ),
      confirmTitle: mNow(msg({ context: "verb, confirms deleting the Bot" })`Delete`),
      destructive: true,
    });
    if (!confirmed) return;
    setBusy(true);
    const deleted = await runBotCommand(
      botsEnvironment.deleteBot,
      { environmentId, input: { botId: bot.id } },
      mNow(msg("Could not delete Bot")),
    );
    setBusy(false);
    if (deleted === null) return;
    leave(() => navigation.popToTop());
  };

  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        title={{
          text: shown.name.trim() || bot.name,
          subtitle: shown.role.trim() || m(msg("Bot settings")),
        }}
        {...(unsaved
          ? {
              confirm: {
                label: m(msg("Save")),
                disabled: !canUpdate,
                busyLabel: busy ? m(msg("Saving…")) : undefined,
                onPress: () => void save(),
              },
            }
          : {})}
      />
      <SettingsPage lazy scrollTo={scrollTo}>
        {/* One flat array: `scrollTo` cannot name a block inside a fragment. */}
        {[
          <SegmentedControl
            key="tabs"
            options={[
              { value: "profile", label: m(msg({ context: "Bot settings tab" })`Profile`) },
              {
                value: "soul",
                label:
                  form.dirtyDocuments.length > 0
                    ? m(msg({ context: "Bot settings tab with unsaved document edits" })`Soul •`)
                    : m(msg({ context: "Bot settings tab for its documents" })`Soul`),
              },
              { value: "activity", label: m(msg({ context: "Bot settings tab" })`Activity`) },
            ]}
            selected={tab}
            onSelect={setTab}
          />,
          ...(tab === "profile"
            ? [
                <View key="face" layout={{ alignItems: "center", gap: 8 }}>
                  <BotAvatar
                    environmentId={environmentId}
                    bot={shown}
                    size={96}
                    preview
                    status={archived ? null : status}
                    muted={shown.muted || archived}
                  />
                  {archived ? (
                    <Text fontSize={13} fontWeight="medium" color={theme.muted}>
                      {m(msg("Archived"))}
                    </Text>
                  ) : null}
                </View>,
                <BotNameFields
                  key="name"
                  saved={bot}
                  shown={shown}
                  problem={form.nameMissing ? m(msg("Give your Bot a name.")) : undefined}
                  disabled={disabled}
                  onChange={change}
                />,
                <GroupedSection key="model">
                  <BotModelRow
                    environmentId={environmentId}
                    model={model}
                    runtimeMode={shown.runtimeMode}
                    disabled={disabled}
                    onChange={change}
                  />
                  <BotGroupRow
                    environmentId={environmentId}
                    groupName={shown.groupName}
                    disabled={disabled}
                    onChange={(groupName) => change({ groupName })}
                  />
                </GroupedSection>,
                <GroupedSection key="behavior" title={m(msg("Behavior"))} separated>
                  <ToggleRow
                    title={m(msg("Primary Bot"))}
                    description={m(msg("Feature at the top of your Bots list."))}
                    value={shown.isPrimary}
                    disabled={disabled}
                    onChange={(isPrimary) => change({ isPrimary })}
                  />
                  <ToggleRow
                    title={m(msg({ context: "Bot setting that pauses its notifications" })`Muted`)}
                    description={m(msg("Pause notifications and sleep its avatar."))}
                    value={shown.muted}
                    disabled={disabled}
                    onChange={(muted) => change({ muted })}
                  />
                </GroupedSection>,
                <BotLook
                  key="look"
                  environmentId={environmentId}
                  botId={bot.id}
                  icon={shown.icon}
                  color={shown.color}
                  disabled={disabled}
                  onIconChange={(icon) => change({ icon })}
                  onColorChange={(color) => change({ color })}
                />,
                allIconRules === null ? null : (
                  <BotIconRulesFields
                    key="rules"
                    environmentId={environmentId}
                    botId={bot.id}
                    rules={shown.iconRules}
                    baseIcon={shown.icon}
                    color={shown.color}
                    disabled={disabled}
                    onChange={(iconRules) => change({ iconRules })}
                  />
                ),
                <GroupedSection key="remove">
                  <ActionRow
                    icon="archivebox"
                    title={archived ? m(msg("Restore Bot")) : m(msg("Archive Bot"))}
                    disabled={disabled}
                    onPress={() => void setArchived()}
                  />
                  <ActionRow
                    icon="trash"
                    destructive
                    title={m(msg("Delete Bot"))}
                    disabled={!canDelete || busy}
                    onPress={() => void remove()}
                  />
                </GroupedSection>,
              ]
            : tab === "activity"
              ? [
                  <BotWorkList
                    key="work"
                    entry={entry}
                    onOpen={(targetId, threadId) =>
                      openThreadLink(
                        navigation,
                        { environmentId, threadId: bot.threadId },
                        { environmentId: targetId, threadId },
                      )
                    }
                  />,
                ]
              : savedDocuments === null
                ? [
                    <GroupedSection key="documents">
                      {AsyncResult.isFailure(detail) ? (
                        <>
                          <TextBlock
                            title={m(msg("Could not load Bot documents"))}
                            lines={[formatQueryError(detail.cause, m)]}
                            tone="danger"
                          />
                          <ActionRow
                            icon="arrow.clockwise"
                            title={m(msg("Retry"))}
                            onPress={() => appAtomRegistry.refresh(detailAtom)}
                          />
                        </>
                      ) : (
                        <TextBlock lines={[m(msg("Loading…"))]} />
                      )}
                    </GroupedSection>,
                  ]
                : [
                    <Note key="folder">{bot.folderPath}</Note>,
                    ...BOT_DOCUMENT_FIELDS.flatMap((document) => {
                      const saved = savedDocuments[document.id];
                      const text = drafts[document.id] ?? saved;
                      const used = botDocumentChars(text);
                      const limit = document.charBudget;
                      const section = (
                        <GroupedSection
                          key={document.id}
                          title={[
                            document.heading,
                            ...(document.shared ? [m(msg("Shared by every Bot"))] : []),
                            ...(form.dirtyDocuments.includes(document.id)
                              ? [m(msg("Unsaved"))]
                              : []),
                          ].join(" · ")}
                          problem={
                            limit !== null && used > limit
                              ? m(
                                  msg`${{ used: used.toLocaleString(locale) }} / ${{ limit: limit.toLocaleString(locale) }} characters`,
                                )
                              : undefined
                          }
                        >
                          <TextRow
                            multiline
                            placeholder={m(document.placeholder)}
                            saved={saved}
                            value={text}
                            disabled={disabled}
                            onChange={(next) =>
                              setDrafts((current) => ({ ...current, [document.id]: next }))
                            }
                          />
                        </GroupedSection>
                      );
                      return document.id === "memory" && noteReviews.length > 0
                        ? [
                            section,
                            <BotNoteReviews
                              key="note-reviews"
                              environmentId={environmentId}
                              reviews={noteReviews}
                            />,
                          ]
                        : [section];
                    }),
                  ]),
        ]}
      </SettingsPage>
    </View>
  );
}
