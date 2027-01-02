import { useAtomValue } from "@effect/atom-react";
import {
  activityOf,
  type BotActivity,
  type BotAttention,
  botKey,
  botSubtitle,
  groupBotsForSidebar,
  matchesBotSearch,
  type ScopedBotEntry,
} from "@t3tools/client-runtime/state/bots";
import {
  flattenThemeColor,
  themeColorContrastRatio,
  themeColorWithAlpha,
} from "@t3tools/shared/mobileTheme";
import { lookOf, showingPlaylist } from "@t3tools/shared/phoneBackground";
import { msg } from "gt-i18n";
import { type ReactNode, useState } from "react";
import { Platform } from "nitro-ui-core";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { openAppLink, useSelectedSplitDetail } from "../../navigation/rootNavigation.ts";
import { selectSplitDetail, useIsSplitExpanded, useSplitRole } from "../../navigation/splitView.ts";
import type { DetailRoutes } from "../../routes.ts";
import { botsEnvironment } from "../../state/bots.ts";
import { workspaceConnections } from "../../state/threadList.ts";
import { useFloatingBottom, useListBottomPadding } from "../../ui/bottomInsets.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { type Theme, useTheme } from "../../ui/theme.ts";
import { useTextRoles } from "../../ui/typography.ts";
import { impactHaptic, setLongPressAction } from "../../ui/uikit.ts";
import { FoldHeader, HomeEmptyState } from "../home/ThreadListParts.tsx";
import { currentMeasureAtom, shownBackgroundAtom } from "../phone-background/phoneBackground.ts";
import { activityAtom } from "./botActivity.ts";
import { BotAvatar } from "./BotAvatar.tsx";
import { runBotCommand } from "./botCommands.ts";

const NEW_BOT_SIZE = 56;
/** Puts the avatar 20 from the edge, past the page inset and the panel border. */
const ROW_INSET = 11;
/** Lines a label up with the avatars, which also sit inside the panel's border. */
const LABEL_INSET = ROW_INSET + 1;
const PANEL_ROWS = { paddingTop: 6, paddingBottom: 6 } as const;
/** Android's compose button makes a Bot here instead. */
const DRAWS_NEW_BOT = Platform.OS === "ios";

const keyOf = ({ environmentId, bot }: ScopedBotEntry) => botKey(environmentId, bot.id);

export function BotsScreen() {
  const theme = useTheme();
  const m = useMessages();
  const size = useTextRoles();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const splitRole = useSplitRole();
  const splitExpanded = useIsSplitExpanded();
  const inSidebar = splitRole === "sidebar" && splitExpanded;
  const openChat = useSelectedSplitDetail("Bots")?.params.threadId;
  const newBotBottom = useFloatingBottom(16);
  const bottomPadding = useListBottomPadding(
    16,
    DRAWS_NEW_BOT ? newBotBottom + NEW_BOT_SIZE + 16 : 0,
  );
  const environments = useAtomValue(workspaceConnections.environmentsAtom);
  const index = useAtomValue(botsEnvironment.indexAtom);
  const pending = useAtomValue(botsEnvironment.rosterPendingAtom);
  const activity = useAtomValue(activityAtom);
  const [query, setQuery] = useState("");
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  const [showsArchived, setShowsArchived] = useState(false);

  const search = query.trim();
  const matches = index.bots.filter((entry) => matchesBotSearch(entry, search));
  const archived = matches.filter(({ bot }) => bot.archivedAt !== null);
  const { waiting, primary, groups } = groupBotsForSidebar(
    matches,
    activity,
    search === "" ? index.groups : [],
  );
  const named = groups.some((group) => group.name !== null);
  const background = inSidebar ? theme.drawer : theme.screen;
  const look = usePanelLook();

  const toggle = (group: string) =>
    setFolded((current) => {
      const next = new Set(current);
      if (!next.delete(group)) next.add(group);
      return next;
    });
  const row = (entry: ScopedBotEntry) => (
    <BotRow
      key={keyOf(entry)}
      entry={entry}
      activity={activityOf(activity, entry)}
      featured={entry === primary}
      selected={inSidebar && openChat === entry.bot.threadId}
      onPress={() =>
        selectSplitDetail(navigation, splitRole, "Thread", {
          environmentId: entry.environmentId,
          threadId: entry.bot.threadId,
          title: entry.bot.name,
          subtitle: entry.bot.role,
        })
      }
      onSettings={() =>
        selectSplitDetail(navigation, splitRole, "BotSettings", {
          environmentId: entry.environmentId,
          botId: entry.bot.id,
        })
      }
    />
  );

  return (
    <View layout={{ flex: 1 }} style={{ background }}>
      <NavigationBar
        title={{ text: "T3 Code", brand: true }}
        search={{ placeholder: m(msg("Search bots")), onChange: setQuery }}
      />
      {matches.length === 0 ? (
        <NoBots
          search={search}
          pending={pending}
          connected={environments.length > 0}
          inSidebar={inSidebar}
        />
      ) : (
        <ScrollPage
          gap={10}
          paddingTop={12}
          paddingBottom={bottomPadding}
          paddingHorizontal={8}
          background={background}
        >
          {waiting.length === 0 ? null : (
            <LabelledPanel
              look={look}
              label={
                <Text
                  fontSize={size("footnote")}
                  fontWeight="medium"
                  color={theme.foreground}
                  layout={{ paddingLeft: LABEL_INSET, paddingTop: 12, paddingBottom: 10 }}
                >
                  {m(msg("Waiting on you"))}
                </Text>
              }
              rows={waiting.map(row)}
            />
          )}
          {primary === null ? null : <Panel look={look}>{row(primary)}</Panel>}
          {groups.map((group) => {
            const key = group.name ?? "";
            const open = !named || !folded.has(key);
            return (
              <LabelledPanel
                key={key}
                look={look}
                label={
                  named ? (
                    <FoldHeader
                      title={group.name ?? m(msg("Ungrouped"))}
                      count={group.bots.length}
                      expanded={open}
                      onToggle={() => toggle(key)}
                      color={theme.foreground}
                      inset={LABEL_INSET}
                      minHeight={48}
                    />
                  ) : null
                }
                rows={open ? group.bots.map(row) : []}
              />
            );
          })}
          {archived.length === 0 ? null : (
            <LabelledPanel
              look={look}
              label={
                <FoldHeader
                  title={m(msg({ context: "Bots put away" })`Archived`)}
                  count={archived.length}
                  expanded={showsArchived}
                  onToggle={() => setShowsArchived((shown) => !shown)}
                  color={theme.foreground}
                  inset={LABEL_INSET}
                  minHeight={48}
                />
              }
              rows={showsArchived ? archived.map(row) : []}
            />
          )}
        </ScrollPage>
      )}
      {!DRAWS_NEW_BOT || environments.length === 0 ? null : (
        <NewBotButton
          bottom={newBotBottom}
          onPress={() => selectSplitDetail(navigation, splitRole, "NewBot", undefined)}
        />
      )}
    </View>
  );
}

/** Roles: quieter than names, and readable on a panel over a picture. */
const roleColor = (theme: Theme) => themeColorWithAlpha(theme.foreground, 0.9);

/**
 * A see-through tint of the page. It gets stronger only as far as roles need on the patches of the
 * picture nearest their own color, checked on a lighter tint to leave room for brighter patches.
 */
function usePanelLook() {
  const theme = useTheme();
  const shown = useAtomValue(shownBackgroundAtom);
  const tone = useAtomValue(currentMeasureAtom)?.tone;
  const page = theme.screenSolid;
  let patch = page;
  if (shown && tone) {
    const gray = Math.round(255 * (theme.appearance === "dark" ? tone.highlights : tone.shadows));
    const { opacity } = lookOf(showingPlaylist(shown), tone, theme.appearance);
    patch = flattenThemeColor(`rgba(${gray}, ${gray}, ${gray}, ${opacity / 100})`, page);
  }
  const readable = [
    { strength: 0.48, lift: 1 },
    { strength: 0.58, lift: 0.7 },
  ].find(({ strength, lift }) => {
    const lighter = flattenThemeColor(themeColorWithAlpha(theme.secondaryFill, lift), page);
    const surface = flattenThemeColor(themeColorWithAlpha(lighter, strength), patch);
    return themeColorContrastRatio(flattenThemeColor(roleColor(theme), surface), surface) >= 4.5;
  });
  return {
    background: themeColorWithAlpha(page, readable?.strength ?? 0.7),
    borderColor: themeColorWithAlpha(theme.foreground, 0.1),
  };
}

type PanelLook = ReturnType<typeof usePanelLook>;

/** A label on the page itself, over a panel of rows. With no rows, it is the label alone. */
function LabelledPanel(props: {
  readonly look: PanelLook;
  readonly label: ReactNode;
  readonly rows: ReadonlyArray<ReactNode>;
}) {
  return (
    <View>
      {props.label}
      {props.rows.length === 0 ? null : (
        <Panel look={props.look}>
          <View layout={PANEL_ROWS}>{props.rows}</View>
        </Panel>
      )}
    </View>
  );
}

function Panel(props: { readonly look: PanelLook; readonly children: ReactNode }) {
  return (
    <View
      layout={{ borderWidth: 1, overflow: "hidden" }}
      style={{ ...props.look, cornerRadius: 24 }}
    >
      {props.children}
    </View>
  );
}

/** Floats where the other tabs have New chat, and looks like it. */
function NewBotButton(props: { readonly bottom: number; readonly onPress: () => void }) {
  const theme = useTheme();
  const m = useMessages();
  return (
    <View
      layout={{
        position: "absolute",
        right: 16,
        bottom: props.bottom,
        width: NEW_BOT_SIZE,
        height: NEW_BOT_SIZE,
        alignItems: "center",
        justifyContent: "center",
      }}
      style={{ background: theme.primary, cornerRadius: 16 }}
    >
      <Icon name="plus" size={24} color={theme.primaryForeground} />
      <MenuOverlay
        items={[]}
        onSelect={() => {}}
        onPress={props.onPress}
        accessibilityTitle={m(msg("New Bot"))}
      />
    </View>
  );
}

function NoBots(props: {
  readonly search: string;
  readonly pending: boolean;
  readonly connected: boolean;
  readonly inSidebar: boolean;
}) {
  const m = useMessages();
  if (!props.connected) {
    return (
      <HomeEmptyState
        title={m(msg("No environments connected"))}
        detail={m(msg("Connect an environment to create and chat with your Bots."))}
        action={{
          label: m(msg("Add environment")),
          onPress: () => openAppLink({ kind: "settings", screen: { name: "AddEnvironment" } }),
        }}
        sidebarPane={props.inSidebar}
      />
    );
  }
  if (props.search !== "") {
    return (
      <HomeEmptyState
        title={m(msg("No matching Bots"))}
        detail={m(msg`No Bots match "${{ query: props.search }}".`)}
        sidebarPane={props.inSidebar}
      />
    );
  }
  return (
    <HomeEmptyState
      title={props.pending ? "" : m(msg("Meet your Bots"))}
      detail={
        props.pending
          ? ""
          : m(
              msg(
                "Bots are agents with a soul, a memory and their own folder. They take on work, start coding threads and keep watch while those run.",
              ),
            )
      }
      loading={props.pending}
      sidebarPane={props.inSidebar}
    />
  );
}

function BotRow(props: {
  readonly entry: ScopedBotEntry;
  readonly activity: BotActivity;
  readonly featured: boolean;
  readonly selected: boolean;
  readonly onPress: () => void;
  readonly onSettings: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const size = useTextRoles();
  const { bot } = props.entry;
  const { status, attention } = props.activity;
  const archived = bot.archivedAt !== null;
  const subtitle = botSubtitle(props.entry, props.activity, m);
  return (
    <Pressable
      ref={(row) => {
        if (row !== null) setLongPressAction(row, m(msg("Open settings")), props.onSettings);
      }}
      onPress={props.onPress}
      onLongPress={() => {
        impactHaptic();
        props.onSettings();
      }}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        minHeight: props.featured ? 70 : 64,
        paddingLeft: ROW_INSET,
        paddingRight: 13,
        paddingTop: 10,
        paddingBottom: 10,
      }}
      style={{
        cornerRadius: 16,
        background: props.selected ? theme.splitSelection : theme.screenClear,
      }}
    >
      <BotAvatar
        environmentId={props.entry.environmentId}
        bot={bot}
        size={40}
        status={archived ? null : status}
        muted={bot.muted || archived}
      />
      <View layout={{ flex: 1, gap: 2 }}>
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Text
            fontSize={size("body")}
            fontWeight={bot.isPrimary ? "bold" : "medium"}
            color={archived ? roleColor(theme) : theme.foreground}
            numberOfLines={1}
            layout={{ flexShrink: 1 }}
          >
            {bot.name}
          </Text>
          {bot.muted ? <Icon name="eye.slash" size={13} color={theme.iconMuted} /> : null}
        </View>
        {archived || subtitle === null ? null : (
          <Text fontSize={size("footnote")} color={roleColor(theme)} numberOfLines={1}>
            {subtitle}
          </Text>
        )}
      </View>
      {archived ? <RestoreButton entry={props.entry} /> : <AttentionMark attention={attention} />}
    </Pressable>
  );
}

function AttentionMark({ attention }: { readonly attention: BotAttention }) {
  const theme = useTheme();
  if (attention.kind === "none") return null;
  if (attention.kind === "unread") {
    return (
      <View
        layout={{ width: 8, height: 8 }}
        style={{ background: theme.primary, cornerRadius: 4 }}
      />
    );
  }
  return (
    <View
      layout={{ minWidth: 22, alignItems: "center", padding: 2, paddingLeft: 7, paddingRight: 7 }}
      style={{ background: theme.warningBackground, cornerRadius: 11 }}
    >
      <Text fontSize={12} fontWeight="semibold" color={theme.warningForeground}>
        {String(attention.count)}
      </Text>
    </View>
  );
}

function RestoreButton({ entry }: { readonly entry: ScopedBotEntry }) {
  const m = useMessages();
  const { environmentId, bot } = entry;
  const canUpdate = useAtomValue(botsEnvironment.updateBot.permissionAtom(environmentId));
  const [restoring, setRestoring] = useState(false);
  const restore = async () => {
    setRestoring(true);
    await runBotCommand(
      botsEnvironment.updateBot,
      { environmentId, input: { botId: bot.id, archived: false } },
      mNow(msg("Could not restore Bot")),
    );
    setRestoring(false);
  };
  return (
    <Button
      label={m(msg({ context: "verb, unarchives the Bot" })`Restore`)}
      tone="text"
      compact
      disabled={!canUpdate || restoring}
      onPress={() => void restore()}
    />
  );
}
