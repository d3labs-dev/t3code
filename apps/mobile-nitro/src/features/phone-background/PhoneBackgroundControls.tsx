import { useAtomValue } from "@effect/atom-react";
import {
  type CustomBackgroundRecord,
  MAX_CUSTOM_BACKGROUND_FADE,
  type PhoneBackground,
} from "@t3tools/contracts";
import { showingPlaylist } from "@t3tools/shared/phoneBackground";
import { msg } from "gt-i18n";
import { type ReactNode, useLayoutEffect, useMemo, useRef } from "react";
import { GestureRecognizerState, PanGestureRecognizer, Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { editBackground, playlistPicturesAtom, stepPicture } from "./phoneBackground.ts";

const LOOK_SLIDERS = [
  { key: "fade", label: msg({ context: "phone background slider" })`Bottom fade` },
  { key: "fadeHeight", label: msg({ context: "phone background slider" })`Fade height` },
  { key: "fadeSoftness", label: msg({ context: "phone background slider" })`Fade softness` },
  { key: "opacity", label: msg({ context: "phone background slider" })`Picture opacity` },
  { key: "brightnessAdapt", label: msg({ context: "phone background slider" })`Brightness adapt` },
] as const;

const PERCENT_STEP = 5;
const THUMB_SIZE = 20;

function PercentSlider(props: {
  readonly label: string;
  readonly value: number;
  readonly onChange: (value: number) => void;
}) {
  const theme = useTheme();
  const latest = useRef(props);
  useLayoutEffect(() => {
    latest.current = props;
  });
  const gestureRecognizers = useMemo(() => {
    let startValue = 0;
    const pan = new PanGestureRecognizer();
    pan.gestureRecognizerShouldBegin = (recognizer, view) => {
      const { x, y } = recognizer.translation(view);
      return Math.abs(x) > Math.abs(y);
    };
    pan.onPan = (recognizer, view) => {
      if (recognizer.state === GestureRecognizerState.Began) startValue = latest.current.value;
      const moved = recognizer.translation(view).x / (view.getFrame().width - THUMB_SIZE);
      const value = Math.round((startValue / 100 + moved) * (100 / PERCENT_STEP)) * PERCENT_STEP;
      const next = Math.min(MAX_CUSTOM_BACKGROUND_FADE, Math.max(0, value));
      if (next !== latest.current.value) latest.current.onChange(next);
    };
    return [pan];
  }, []);
  return (
    <View layout={{ paddingLeft: 18, paddingRight: 18, paddingTop: 8 }}>
      <View layout={{ flexDirection: "row", gap: 12 }}>
        <Text fontSize={16} color={theme.foreground} layout={{ flex: 1 }}>
          {props.label}
        </Text>
        <Text fontSize={15} color={theme.muted}>{`${props.value}%`}</Text>
      </View>
      <View
        gestureRecognizers={gestureRecognizers}
        layout={{ height: 36, justifyContent: "center", paddingRight: THUMB_SIZE }}
      >
        <View
          layout={{ position: "absolute", left: 0, right: 0, height: 6 }}
          style={{ background: theme.subtleStrong, cornerRadius: 3 }}
        />
        <View layout={{ height: THUMB_SIZE }}>
          <View
            layout={{
              position: "absolute",
              left: 0,
              top: (THUMB_SIZE - 6) / 2,
              width: `${props.value}%`,
              height: 6,
            }}
            style={{ background: theme.primary, cornerRadius: 3 }}
          />
          <View
            layout={{
              position: "absolute",
              left: `${props.value}%`,
              width: THUMB_SIZE,
              height: THUMB_SIZE,
            }}
            style={{ background: theme.primary, cornerRadius: THUMB_SIZE / 2 }}
          />
        </View>
      </View>
    </View>
  );
}

/** A row whose value opens a menu of choices. */
export function MenuRow<Value extends string | number>(props: {
  readonly title: string;
  readonly value: Value;
  readonly choices: ReadonlyArray<{ readonly value: Value; readonly label: string }>;
  readonly onSelect: (value: Value) => void;
}) {
  const theme = useTheme();
  return (
    <View>
      <GroupedRow
        title={props.title}
        detail={props.choices.find(({ value }) => value === props.value)?.label ?? ""}
        accessory={<Icon name="chevron.up.chevron.down" size={12} color={theme.chevron} />}
      />
      <MenuOverlay
        accessibilityTitle={props.title}
        items={props.choices.map(({ value, label }) => ({
          id: String(value),
          title: label,
          group: "",
          on: value === props.value,
        }))}
        onSelect={(id) => {
          const choice = props.choices.find(({ value }) => String(value) === id);
          if (choice !== undefined) props.onSelect(choice.value);
        }}
      />
    </View>
  );
}

function StepButton(props: { readonly icon: string; readonly delta: 1 | -1 }) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={() => stepPicture(props.delta)}
      layout={{ width: 44, height: 40, alignItems: "center", justifyContent: "center" }}
      style={{ background: theme.subtle, cornerRadius: 20 }}
    >
      <Icon name={props.icon} size={16} color={theme.icon} />
    </Pressable>
  );
}

/** How the showing playlist looks, for its settings and for the quick adjust sheet. */
export function PhoneBackgroundLook(props: {
  readonly playlist: CustomBackgroundRecord;
  readonly children?: ReactNode;
}) {
  const m = useMessages();
  const { playlist } = props;
  const pictures = useAtomValue(playlistPicturesAtom(playlist.id))?.pictures.size ?? 0;
  return (
    <GroupedSection title={m(msg({ context: "phone background section" })`Look`)}>
      {props.children}
      {pictures > 1 ? (
        <GroupedRow
          title={m(msg("Showing now"))}
          accessory={
            <View layout={{ flexDirection: "row", gap: 8 }}>
              <StepButton icon="chevron.left" delta={-1} />
              <StepButton icon="chevron.right" delta={1} />
            </View>
          }
        />
      ) : null}
      {LOOK_SLIDERS.map(({ key, label }) => (
        <PercentSlider
          key={key}
          label={m(label)}
          value={playlist[key]}
          onChange={(value) => editBackground({ kind: "set-look", look: { [key]: value } })}
        />
      ))}
    </GroupedSection>
  );
}

/** Switches playlists; nothing while there is only one. */
export function PlaylistMenu(props: { readonly background: PhoneBackground }) {
  const m = useMessages();
  const { playlists } = props.background;
  if (playlists.length < 2) return null;
  return (
    <MenuRow
      title={m(msg({ context: "phone background pictures" })`Playlist`)}
      value={showingPlaylist(props.background).id}
      choices={playlists.map(({ id, name }) => ({ value: id, label: name }))}
      onSelect={(playlistId) => editBackground({ kind: "show-playlist", playlistId })}
    />
  );
}
