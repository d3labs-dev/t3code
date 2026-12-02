import { useAtom } from "@effect/atom-react";
import { type BotSkillRow, botSkillPicker, setBotSkills } from "@t3tools/client-runtime/bot-skills";
import { BotId, EnvironmentId } from "@t3tools/contracts";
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
import { botSheetPicksFamily } from "./botFormHelpers";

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
  const navigation = useNavigation();
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const barOverlap = useBarOverlap();
  const { formKey, botName, editable } = props.route.params;
  const environmentId = EnvironmentId.make(props.route.params.environmentId);
  const [picks, setPicks] = useAtom(botSheetPicksFamily(formKey));
  const selected = picks.skills ?? props.route.params.skills;
  const library = useBotSkillLibrary(environmentId, BotId.make(props.route.params.botId));
  const [pinned] = useState(() => new Set(selected));
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState<ReadonlySet<string | null>>(() => new Set());
  const searchRef = useRef<TextInputInstance | null>(null);
  const listRef = useRef<ScrollViewInstance | null>(null);
  const picker = botSkillPicker({
    library: library.data ?? null,
    enabled: selected,
    pinned,
    query,
  });
  const searching = query.trim() !== "";
  const localPack = gt("local", { $context: "pack name for skills added by hand" });
  const set = (names: ReadonlyArray<string>, on: boolean) => {
    void Haptics.selectionAsync();
    setPicks((current) => ({ ...current, skills: setBotSkills(selected, names, on) }));
  };
  const toggleExpanded = (pack: string | null) =>
    setExpanded((current) => {
      const next = new Set(current);
      if (!next.delete(pack)) next.add(pack);
      return next;
    });
  const rowProps = (row: BotSkillRow, showPack: boolean) => ({
    label: row.name,
    description:
      row.listing.kind === "listed"
        ? [
            showPack ? (row.listing.skill.pack ?? localPack) : undefined,
            row.listing.skill.description,
          ]
            .filter(Boolean)
            .join(" · ")
        : row.listing.kind === "not-in-library"
          ? gt("Not in library")
          : undefined,
    descriptionLines: 2,
    meta: row.userOnlyTag ? (
      <SkillTag>
        {gt("user-only", { $context: "tag on a skill only a person can run, by typing its name" })}
      </SkillTag>
    ) : undefined,
    value: row.enabled,
    disabled: !editable,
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
        subtitle={gt("{name} · {count} on", { name: botName, count: selected.length })}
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
          <ListSection title={gt("Only {name}", { name: botName })}>
            {picker.botOnly.map((row, index) => (
              <View key={row.skill.name}>
                {index > 0 ? <View className="ms-4 h-px bg-border-subtle" /> : null}
                <ListRowLayout
                  label={row.skill.name}
                  description={
                    [row.replacesShared ? gt("Replaces shared") : undefined, row.skill.description]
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
        {picker.pinned.length === 0 ? null : (
          <ListSection
            title={gt("On for {name} · {count}", {
              name: botName,
              count: picker.pinned.filter((row) => row.enabled).length,
            })}
          >
            {picker.pinned.map((row, index) => (
              <View key={row.name}>
                {index > 0 ? <View className="ms-4 h-px bg-border-subtle" /> : null}
                <ListToggleRow {...rowProps(row, true)} />
              </View>
            ))}
          </ListSection>
        )}
        {picker.packs.map((pack) => {
          return (
            <CollapsibleListSection
              key={pack.pack ?? ""}
              title={pack.pack ?? localPack}
              count={gt("{on} of {total} on", { on: pack.enabledCount, total: pack.total })}
              expanded={searching || expanded.has(pack.pack)}
              onToggle={() => toggleExpanded(pack.pack)}
              trailing={
                <Pressable
                  accessibilityRole="button"
                  disabled={!editable}
                  onPress={() => set(pack.turnAll.names, pack.turnAll.on)}
                  className="rounded-full bg-grouped-card px-2.5 py-1 active:opacity-70 disabled:opacity-45"
                >
                  <Text textRole="footnote" className="font-t3-medium text-foreground">
                    {pack.turnAll.on ? gt("Turn all on") : gt("Turn all off")}
                  </Text>
                </Pressable>
              }
            >
              {pack.rows.map((row, index) => (
                <View key={row.name}>
                  {index > 0 ? <View className="ms-4 h-px bg-border-subtle" /> : null}
                  <ListToggleRow {...rowProps(row, false)} />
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
