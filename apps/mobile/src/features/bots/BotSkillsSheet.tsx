import { useAtom } from "@effect/atom-react";
import { type BotSkillRow, botSkillPicker, setBotSkills } from "@t3tools/client-runtime/bot-skills";
import { AuthSettingsWriteScope, BotId, EnvironmentId } from "@t3tools/contracts";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import * as Haptics from "expo-haptics";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";
import {
  Pressable,
  ScrollView,
  type ScrollViewInstance,
  type TextInputInstance,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { CollapsibleListSection, ListSection } from "../../components/ui/ListSection";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { SearchField } from "../../components/ui/SearchField";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useBarOverlap } from "../../components/ui/useBarInset";
import { useBotSkillLibrary } from "../../state/bots";
import { useServerConfigs } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { botSheetPicksFamily } from "./botFormHelpers";

const NO_SKILLS: ReadonlySet<string> = new Set();
const NO_SHARED_SKILLS: ReadonlyArray<string> = [];

export function BotSkillsSheet(
  props: StaticScreenProps<{
    readonly formKey: string;
    readonly environmentId: string;
    readonly botId: string;
    readonly botName: string;
    readonly skills: ReadonlyArray<string>;
    readonly editable: boolean;
  }>,
) {
  const { formKey, botName, editable } = props.route.params;
  const environmentId = EnvironmentId.make(props.route.params.environmentId);
  const [picks, setPicks] = useAtom(botSheetPicksFamily(formKey));
  const shared =
    useServerConfigs().get(environmentId)?.settings.botSharedSkills ?? NO_SHARED_SKILLS;
  return (
    <BotSkillsPicker
      owner={botName}
      environmentId={environmentId}
      botId={BotId.make(props.route.params.botId)}
      selected={picks.skills ?? props.route.params.skills}
      shared={shared}
      editable={editable}
      onChange={(skills) => setPicks((current) => ({ ...current, skills }))}
    />
  );
}

/** The skills every Bot on one environment shares, saved to its server settings on each switch. */
export function BotSharedSkillsSheet(props: StaticScreenProps<{ readonly environmentId: string }>) {
  const environmentId = EnvironmentId.make(props.route.params.environmentId);
  const { environments } = useEnvironments();
  const environment = environments.find((entry) => entry.environmentId === environmentId);
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "botSharedSkills update",
    reportFailure: true,
  });
  // Each switch builds on the one before it, which the server may not have answered yet.
  const [draft, setDraft] = useState<ReadonlyArray<string> | null>(null);
  const saved = environment?.serverConfig?.settings.botSharedSkills ?? NO_SHARED_SKILLS;
  return (
    <BotSkillsPicker
      owner={environment?.label ?? ""}
      environmentId={environmentId}
      selected={draft ?? saved}
      shared={NO_SHARED_SKILLS}
      editable={canWrite && environment?.connection.phase === "connected"}
      onChange={(botSharedSkills) => {
        setDraft(botSharedSkills);
        void updateSettings({ environmentId, input: { patch: { botSharedSkills } } }).then(
          (result) => {
            if (result._tag !== "Success") setDraft(null);
          },
        );
      }}
    />
  );
}

/** Without a Bot, the picker switches the skills every Bot shares. */
function BotSkillsPicker(props: {
  /** Whose skills these are: a Bot, or the environment whose Bots all share them. */
  readonly owner: string;
  readonly environmentId: EnvironmentId;
  readonly botId?: BotId;
  readonly selected: ReadonlyArray<string>;
  readonly shared: ReadonlyArray<string>;
  readonly editable: boolean;
  readonly onChange: (names: ReadonlyArray<string>) => void;
}) {
  const navigation = useNavigation();
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const barOverlap = useBarOverlap();
  const { owner, selected, shared, editable } = props;
  const library = useBotSkillLibrary(props.environmentId, props.botId);
  const [openedWith, setOpenedWith] = useState<ReadonlySet<string> | null>(null);
  if (openedWith === null && library.data !== null) {
    setOpenedWith(new Set([...shared, ...selected]));
  }
  const [query, setQuery] = useState("");
  const [toggledPacks, setToggledPacks] = useState<ReadonlySet<string | null>>(() => new Set());
  const searchRef = useRef<TextInputInstance | null>(null);
  const listRef = useRef<ScrollViewInstance | null>(null);
  const picker = botSkillPicker({
    library: library.data ?? null,
    enabled: selected,
    shared,
    openedWith: openedWith ?? NO_SKILLS,
    query,
  });
  const searching = query.trim() !== "";
  const localPack = gt("local", { $context: "pack name for skills added by hand" });
  const set = (names: ReadonlyArray<string>, on: boolean) => {
    void Haptics.selectionAsync();
    props.onChange(setBotSkills(selected, names, on));
  };
  const togglePack = (pack: string | null) =>
    setToggledPacks((current) => {
      const next = new Set(current);
      if (!next.delete(pack)) next.add(pack);
      return next;
    });
  const rowProps = (row: BotSkillRow) => ({
    label: row.name,
    description: row.skill?.description,
    descriptionLines: 2,
    meta:
      row.shared || row.userOnlyTag ? (
        <View className="flex-row flex-wrap gap-1">
          {row.shared ? (
            <SkillTag>{gt("All Bots", { $context: "tag on a skill every Bot has" })}</SkillTag>
          ) : null}
          {row.userOnlyTag ? (
            <SkillTag>
              {gt("user-only", {
                $context: "tag on a skill only a person can run, by typing its name",
              })}
            </SkillTag>
          ) : null}
        </View>
      ) : undefined,
    value: row.enabled,
    disabled: !editable || row.shared,
    onValueChange: (on: boolean) => set([row.name], on),
  });

  const status = {
    loading: library.error ?? gt("Loading skills…"),
    "empty-library": gt("No skills in {folder} on this environment.", {
      folder: library.data?.libraryPath,
    }),
    "no-match": gt("No skills match “{query}”.", { query: query.trim() }),
    ready: null,
  }[picker.status];

  return (
    <View className="flex-1 bg-sheet">
      <SheetHeader
        title={gt("Skills")}
        subtitle={gt("{name} · {count} on", { name: owner, count: picker.enabledCount })}
        onClose={() => navigation.goBack()}
      />
      <View className="flex-row px-5 pb-3" style={{ paddingTop: barOverlap + 8 }}>
        <SearchField
          inputRef={searchRef}
          autoFocus={false}
          accessibilityLabel={gt("Search skills")}
          clearAccessibilityLabel={gt("Clear search")}
          placeholder={gt("Search {count, plural, one {{count} skill} other {{count} skills}}", {
            count: picker.libraryCount,
          })}
          value={query}
          onChangeText={(next) => {
            setQuery(next);
            listRef.current?.scrollTo({ y: 0, animated: false });
          }}
        />
      </View>
      <ScrollView
        ref={listRef}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        className="flex-1"
        contentContainerClassName="gap-5 px-5 pt-2"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 24) + 24 }}
      >
        {status === null ? null : (
          <Text textRole="footnote" className="px-2 text-foreground-muted">
            {status}
          </Text>
        )}
        {picker.botOnly.length === 0 ? null : (
          <ListSection title={gt("Only {name}", { name: owner })}>
            {picker.botOnly.map((row, index) => (
              <View key={row.skill.name}>
                {index > 0 ? <View className="ms-4 h-px bg-border-subtle" /> : null}
                <ListRowLayout
                  label={row.skill.name}
                  description={
                    [row.replacesLibrary ? gt("Replaces shared") : undefined, row.skill.description]
                      .filter(Boolean)
                      .join(" · ") || undefined
                  }
                  descriptionLines={2}
                  meta={
                    <SkillTag>
                      {gt("Bot only", { $context: "tag on a skill in one Bot's own folder" })}
                    </SkillTag>
                  }
                />
              </View>
            ))}
          </ListSection>
        )}
        {picker.notInLibrary.length === 0 ? null : (
          <ListSection title={gt("Not in library")}>
            {picker.notInLibrary.map((row, index) => (
              <View key={row.name}>
                {index > 0 ? <View className="ms-4 h-px bg-border-subtle" /> : null}
                <ListToggleRow {...rowProps(row)} />
              </View>
            ))}
          </ListSection>
        )}
        {picker.packs.map((pack) => {
          const { turnAll } = pack;
          return (
            <CollapsibleListSection
              key={pack.pack ?? ""}
              title={pack.pack ?? localPack}
              count={gt("{on} of {total} on", { on: pack.enabledCount, total: pack.total })}
              expanded={searching || pack.startsOpen !== toggledPacks.has(pack.pack)}
              onToggle={() => togglePack(pack.pack)}
              trailing={
                turnAll === null ? undefined : (
                  <Pressable
                    accessibilityRole="button"
                    disabled={!editable}
                    onPress={() => set(turnAll.names, turnAll.on)}
                    className="rounded-full bg-grouped-card px-2.5 py-1 active:opacity-70 disabled:opacity-45"
                  >
                    <Text textRole="footnote" className="font-t3-medium text-foreground">
                      {turnAll.on ? gt("Turn all on") : gt("Turn all off")}
                    </Text>
                  </Pressable>
                )
              }
            >
              {pack.rows.map((row, index) => (
                <View key={row.name}>
                  {index > 0 ? <View className="ms-4 h-px bg-border-subtle" /> : null}
                  <ListToggleRow {...rowProps(row)} />
                </View>
              ))}
            </CollapsibleListSection>
          );
        })}
      </ScrollView>
    </View>
  );
}

function SkillTag(props: { readonly children: string }) {
  return (
    <View className="self-start rounded-md bg-subtle px-1.5 py-0.5">
      <Text textRole="caption" className="text-foreground-muted">
        {props.children}
      </Text>
    </View>
  );
}
