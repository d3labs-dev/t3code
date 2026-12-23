import { useAtomValue } from "@effect/atom-react";
import {
  attentionOf,
  type BotAttention,
  botKey,
  botSubtitle,
  groupBotsForSidebar,
  matchesBotSearch,
  type ScopedBotEntry,
} from "@t3tools/client-runtime/state/bots";
import { msg } from "gt-i18n";
import { useState } from "react";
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
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { useTextRoles } from "../../ui/typography.ts";
import { HomeEmptyState, SHELF_MIN_HEIGHT } from "../home/ThreadListParts.tsx";
import { attentionAtom } from "./botActivity.ts";
import { BotAvatar } from "./BotAvatar.tsx";
import { runBotCommand } from "./botCommands.ts";

const NEW_BOT_SIZE = 56;

const keyOf = ({ environmentId, bot }: ScopedBotEntry) => botKey(environmentId, bot.id);

export function BotsScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const splitRole = useSplitRole();
  const splitExpanded = useIsSplitExpanded();
  const inSidebar = splitRole === "sidebar" && splitExpanded;
  const openChat = useSelectedSplitDetail("Bots")?.params.threadId;
  const newBotBottom = useFloatingBottom(16);
  const bottomPadding = useListBottomPadding(16, newBotBottom + NEW_BOT_SIZE + 16);
  const environments = useAtomValue(workspaceConnections.environmentsAtom);
  const index = useAtomValue(botsEnvironment.indexAtom);
  const pending = useAtomValue(botsEnvironment.rosterPendingAtom);
  const attention = useAtomValue(attentionAtom);
  const [query, setQuery] = useState("");
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  const [showsArchived, setShowsArchived] = useState(false);

  const search = query.trim();
  const matches = index.bots.filter((entry) => matchesBotSearch(entry, search));
  const archived = matches.filter(({ bot }) => bot.archivedAt !== null);
  const { waiting, primary, groups } = groupBotsForSidebar(
    matches,
    attention,
    search === "" ? index.groups : [],
  );
  const named = groups.some((group) => group.name !== null);
  const background = inSidebar ? theme.drawer : theme.screen;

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
      attention={attentionOf(attention, entry)}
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
          gap={16}
          paddingTop={12}
          paddingBottom={bottomPadding}
          paddingHorizontal={16}
          background={background}
        >
          {waiting.length === 0 ? null : (
            <GroupedSection title={m(msg("Waiting on you"))}>{waiting.map(row)}</GroupedSection>
          )}
          {primary === null ? null : <GroupedSection>{row(primary)}</GroupedSection>}
          {groups.map((group) => {
            const key = group.name ?? "";
            const open = !named || !folded.has(key);
            return (
              <View key={key} layout={{ gap: 8 }}>
                {named ? (
                  <FoldHeader
                    title={group.name ?? m(msg("Ungrouped"))}
                    count={group.bots.length}
                    open={open}
                    onPress={() => toggle(key)}
                  />
                ) : null}
                {open && group.bots.length > 0 ? (
                  <GroupedSection>{group.bots.map(row)}</GroupedSection>
                ) : null}
              </View>
            );
          })}
          {archived.length === 0 ? null : (
            <View layout={{ gap: 8 }}>
              <FoldHeader
                title={m(msg({ context: "Bots put away" })`Archived`)}
                count={archived.length}
                open={showsArchived}
                onPress={() => setShowsArchived((shown) => !shown)}
              />
              {showsArchived ? <GroupedSection>{archived.map(row)}</GroupedSection> : null}
            </View>
          )}
        </ScrollPage>
      )}
      {environments.length === 0 ? null : (
        <NewBotButton
          bottom={newBotBottom}
          onPress={() => selectSplitDetail(navigation, splitRole, "NewBot", undefined)}
        />
      )}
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

/** Folds a section, drawn like the Chats list's ShelfHeader. */
function FoldHeader(props: {
  readonly title: string;
  readonly count: number;
  readonly open: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={props.onPress}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        minHeight: SHELF_MIN_HEIGHT,
        paddingLeft: 16,
        paddingRight: 16,
      }}
    >
      <Text
        fontSize={13}
        fontWeight="medium"
        color={theme.muted}
        numberOfLines={1}
        layout={{ flex: 1 }}
      >
        {props.title}
      </Text>
      <Text fontSize={13} color={theme.muted}>
        {String(props.count)}
      </Text>
      <Icon name={props.open ? "chevron.down" : "chevron.right"} size={12} color={theme.muted} />
    </Pressable>
  );
}

function BotRow(props: {
  readonly entry: ScopedBotEntry;
  readonly attention: BotAttention;
  readonly selected: boolean;
  readonly onPress: () => void;
  readonly onSettings: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const size = useTextRoles();
  const { bot, status } = props.entry;
  const archived = bot.archivedAt !== null;
  const subtitle = botSubtitle(props.entry, props.attention, m);
  return (
    <Pressable
      onPress={props.onPress}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        minHeight: 64,
        paddingLeft: 16,
        paddingRight: 16,
        paddingTop: 10,
        paddingBottom: 10,
      }}
      {...(props.selected ? { style: { background: theme.splitSelection } } : {})}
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
            color={archived ? theme.muted : theme.foreground}
            numberOfLines={1}
            layout={{ flexShrink: 1 }}
          >
            {bot.name}
          </Text>
          {bot.muted ? <Icon name="eye.slash" size={13} color={theme.iconMuted} /> : null}
        </View>
        {archived || subtitle === null ? null : (
          <Text fontSize={size("footnote")} color={theme.muted} numberOfLines={1}>
            {subtitle}
          </Text>
        )}
      </View>
      {archived ? (
        <RestoreButton entry={props.entry} />
      ) : (
        <>
          <AttentionMark {...props} />
          <View layout={{ width: 36, height: 44, alignItems: "center", justifyContent: "center" }}>
            <Icon name="slider.horizontal.3" size={18} color={theme.iconMuted} />
            <MenuOverlay
              items={[]}
              onSelect={() => {}}
              onPress={props.onSettings}
              accessibilityTitle={m(msg`${{ name: bot.name }} settings`)}
            />
          </View>
        </>
      )}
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
