import {
  BOT_AVATAR_COLORS,
  BOT_AVATAR_SHAPES,
  BOT_THEME_COLOR,
  type BotVisualStyle,
  DEFAULT_BOT_AVATAR_SHAPE,
  findBotAvatarShape,
  isBotImageIcon,
} from "@t3tools/client-runtime/bot-avatar";
import type { BotId, EnvironmentId } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { msg, type Msg } from "gt-i18n";
import { type ReactNode, useState } from "react";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { preferencesAtom, savePreferences } from "../../state/preferences.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ActionRow, SETTINGS_SECTION_GAP } from "../settings/controls.tsx";
import { BotAvatar } from "./BotAvatar.tsx";
import { pickBotPhoto } from "./botPhoto.ts";
import { MenuRow } from "./BotProfileFields.tsx";

const BOT_VISUAL_STYLES = ["flat", "glass", "minimal"] as const;
const FINISHES: Readonly<Record<BotVisualStyle, string | Msg>> = {
  flat: msg({ context: "Bot avatar finish" })`Flat`,
  glass: msg({ context: "Bot avatar finish" })`Glass`,
  minimal: msg({ context: "Bot avatar finish" })`Outline`,
};

const GRID = { flexDirection: "row", flexWrap: "wrap", gap: 6, padding: 12 } as const;

export interface BotIconChoiceProps {
  readonly environmentId: EnvironmentId;
  /** The Bot whose stored photos the icon may name; none for a new Bot. */
  readonly botId?: BotId;
  readonly icon: string;
  readonly color: string;
  readonly disabled: boolean;
  readonly onIconChange: (icon: string) => void;
}

function Tile(props: {
  readonly title: string;
  readonly selected: boolean;
  readonly disabled: boolean;
  readonly onPress: () => void;
  readonly children: ReactNode;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { title } = props;
  return (
    <View
      layout={{
        width: 48,
        height: 48,
        alignItems: "center",
        justifyContent: "center",
        borderWidth: 2,
      }}
      style={{ borderColor: props.selected ? theme.primary : "transparent", cornerRadius: 24 }}
    >
      {props.children}
      {props.disabled ? null : (
        <MenuOverlay
          items={[]}
          onSelect={() => {}}
          onPress={props.onPress}
          accessibilityTitle={
            props.selected ? m(msg`${{ title }} (selected)`) : m(msg`${{ title }} (not selected)`)
          }
        />
      )}
    </View>
  );
}

/** A shape, or a photo from the phone, as rows of a grouped card. */
export function BotIconChoice(props: BotIconChoiceProps) {
  const m = useMessages();
  const [reading, setReading] = useState(false);
  const { environmentId, icon, color, onIconChange } = props;
  const shown = findBotAvatarShape(icon);
  const hasPhoto = isBotImageIcon(icon);
  const pick = async () => {
    setReading(true);
    const photo = await pickBotPhoto();
    setReading(false);
    if (photo !== null) onIconChange(photo);
  };
  return (
    <View>
      <View layout={GRID}>
        {BOT_AVATAR_SHAPES.map((shape) => (
          <Tile
            key={shape.id}
            title={m(shape.label)}
            selected={shape === shown}
            disabled={props.disabled}
            onPress={() => onIconChange(shape.id)}
          >
            <BotAvatar environmentId={environmentId} bot={{ icon: shape.id, color }} size={34} />
          </Tile>
        ))}
      </View>
      <ActionRow
        icon="photo"
        title={hasPhoto ? m(msg("Replace image")) : m(msg("Choose an image"))}
        busyTitle={m(msg("Reading image…"))}
        busy={reading}
        disabled={props.disabled}
        onPress={() => void pick()}
      />
      {hasPhoto ? (
        <ActionRow
          icon="trash"
          title={m(msg("Remove image"))}
          disabled={props.disabled || reading}
          onPress={() => onIconChange(DEFAULT_BOT_AVATAR_SHAPE.id)}
        />
      ) : null}
    </View>
  );
}

/** Finish, shape and color. The finish is this phone's, for every Bot, so it saves at once. */
export function BotLook(
  props: BotIconChoiceProps & { readonly onColorChange: (color: string) => void },
) {
  const theme = useTheme();
  const m = useMessages();
  const finish = useAtomValue(preferencesAtom, (preferences) => preferences.botVisualStyle);
  const color = props.color.trim().toLowerCase();
  return (
    <View layout={{ gap: SETTINGS_SECTION_GAP }}>
      <GroupedSection title={m(msg("Shape"))}>
        <BotIconChoice {...props} />
      </GroupedSection>
      <GroupedSection title={m(msg("Color"))}>
        <View layout={GRID}>
          {BOT_AVATAR_COLORS.map((swatch) => (
            <Tile
              key={swatch.id}
              title={m(swatch.label)}
              selected={color === swatch.value}
              disabled={props.disabled}
              onPress={() => props.onColorChange(swatch.value)}
            >
              <View
                layout={{
                  width: 32,
                  height: 32,
                  alignItems: "center",
                  justifyContent: "center",
                  borderWidth: 1,
                }}
                style={{
                  borderColor: theme.border,
                  background: swatch.value === BOT_THEME_COLOR ? theme.primary : swatch.value,
                  cornerRadius: 16,
                }}
              >
                {swatch.value === BOT_THEME_COLOR ? (
                  <Icon name="paintbrush" size={14} color={theme.primaryForeground} />
                ) : null}
              </View>
            </Tile>
          ))}
        </View>
        <MenuRow
          title={m(msg("Finish"))}
          value={m(FINISHES[finish])}
          disabled={false}
          items={BOT_VISUAL_STYLES.map((style) => ({
            id: style,
            title: m(FINISHES[style]),
            group: "finish",
            on: style === finish,
          }))}
          onSelect={(id) => {
            const botVisualStyle = BOT_VISUAL_STYLES.find((style) => style === id);
            if (botVisualStyle !== undefined) void savePreferences({ botVisualStyle });
          }}
        />
      </GroupedSection>
    </View>
  );
}
