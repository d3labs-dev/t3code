import {
  BOT_AVATAR_COLORS,
  BOT_AVATAR_SHAPES,
  BOT_THEME_COLOR,
  type BotAvatarOwner,
  type BotVisualStyle,
  DEFAULT_BOT_AVATAR_SHAPE,
  findBotAvatarShape,
  isBotImageIcon,
  isCustomBotEmoji,
} from "@t3tools/client-runtime/bot-avatar";
import * as Haptics from "expo-haptics";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { IconButton } from "../../components/ui/IconButton";
import * as Dialog from "../../components/ui/Dialog";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { cn } from "../../lib/cn";
import { pickBotAvatarImage } from "./botAvatarImage";
import { BOT_VISUAL_STYLES } from "./botAvatarPaint";
import { BotAvatar, BotShapeSilhouette } from "./BotAvatar";

interface BotIconChoiceProps {
  readonly icon: string;
  readonly color: string;
  /** The Bot whose stored images the icon may name. */
  readonly owner?: BotAvatarOwner | null;
  readonly disabled?: boolean;
  readonly onIconChange: (icon: string) => void;
}

function BotImageChoice(props: BotIconChoiceProps) {
  const gt = useGT();
  const [reading, setReading] = useState(false);
  const hasImage = isBotImageIcon(props.icon);
  const disabled = Boolean(props.disabled) || reading;
  const choose = () => {
    setReading(true);
    pickBotAvatarImage()
      .then((icon) => {
        if (icon !== null) props.onIconChange(icon);
      })
      .catch((error: unknown) =>
        Dialog.alert(
          gt("Could not read image"),
          error instanceof Error ? error.message : gt("Try again."),
        ),
      )
      .finally(() => setReading(false));
  };
  return (
    <View className="flex-row items-center gap-2">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ disabled }}
        disabled={disabled}
        onPress={choose}
        className="min-h-12 flex-1 flex-row items-center gap-3 rounded-xl border border-dashed border-border px-3 py-2 active:opacity-75"
      >
        {hasImage ? (
          <BotAvatar
            icon={props.icon}
            color={props.color}
            owner={props.owner}
            size="md"
            staticPreview
          />
        ) : (
          <SymbolView name="photo" size={18} tintColorClassName="accent-foreground-muted" />
        )}
        <Text className="min-w-0 flex-1 text-sm text-foreground" numberOfLines={1}>
          {reading ? gt("Reading image…") : hasImage ? gt("Replace image") : gt("Choose an image")}
        </Text>
      </Pressable>
      {hasImage ? (
        <IconButton
          accessibilityLabel={gt("Remove image")}
          icon="trash"
          disabled={disabled}
          onPress={() => props.onIconChange(DEFAULT_BOT_AVATAR_SHAPE.id)}
        />
      ) : null}
    </View>
  );
}

/** A shape, an emoji or initials, or an image from the photo library. */
export function BotIconChoice(props: BotIconChoiceProps) {
  const { colors } = useControlTheme();
  const gt = useGT();
  const resolve = useMessages();
  const activeShape = findBotAvatarShape(props.icon);
  const customEmoji = isCustomBotEmoji(props.icon) ? props.icon : "";

  return (
    <View className="gap-2">
      <View className="flex-row items-center justify-between px-1">
        <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
          <T>Shape</T>
        </Text>
        <Text textRole="caption" className="text-foreground-muted">
          {activeShape
            ? resolve(activeShape.label)
            : customEmoji
              ? gt("Custom", { $context: "Bot avatar made from an emoji or initials" })
              : gt("Portrait", { $context: "Bot avatar made from an uploaded image" })}
        </Text>
      </View>
      <View className="flex-row flex-wrap gap-2">
        {BOT_AVATAR_SHAPES.map((shape) => {
          const selected = activeShape?.id === shape.id;
          return (
            <Pressable
              key={shape.id}
              accessibilityRole="button"
              accessibilityLabel={resolve(shape.label)}
              accessibilityState={{ selected, disabled: Boolean(props.disabled) }}
              disabled={props.disabled}
              onPress={() => {
                void Haptics.selectionAsync();
                props.onIconChange(shape.id);
              }}
              className={cn(
                "size-11 items-center justify-center rounded-xl border active:opacity-75",
                selected ? "border-primary bg-primary/14" : "border-border bg-grouped-card",
              )}
            >
              <BotShapeSilhouette
                shape={shape}
                size={22}
                color={selected ? colors["--color-primary"] : colors["--color-foreground-muted"]}
              />
            </Pressable>
          );
        })}
      </View>
      <View className="mt-1 flex-row items-center gap-2">
        <TextInput
          accessibilityLabel={gt("Custom emoji or initials")}
          placeholder={gt("Or type an emoji / 2 chars (e.g. 🦊)")}
          value={customEmoji}
          editable={!props.disabled}
          maxLength={8}
          onChangeText={(text) => {
            const trimmed = text.trim();
            if (trimmed === "") {
              props.onIconChange(BOT_AVATAR_SHAPES[2].id);
            } else {
              props.onIconChange(trimmed);
            }
          }}
          className="min-h-10 flex-1 rounded-xl px-3 py-2 text-sm"
        />
      </View>
      <BotImageChoice {...props} />
    </View>
  );
}

export function BotIdentityPicker(props: {
  readonly icon: string;
  readonly color: string;
  readonly owner?: BotAvatarOwner | null;
  readonly visualStyle: BotVisualStyle;
  readonly disabled?: boolean;
  readonly onIconChange: (icon: string) => void;
  readonly onColorChange: (color: string) => void;
  readonly onVisualStyleChange: (style: BotVisualStyle) => void;
}) {
  const { colors } = useControlTheme();
  const resolve = useMessages();

  return (
    <View className="gap-4">
      <View className="gap-2">
        <Text textRole="footnote" className="px-1 font-t3-medium text-foreground-muted">
          <T>Finish</T>
        </Text>
        <SegmentedControl
          variant="card"
          size="compact"
          selected={props.visualStyle}
          options={BOT_VISUAL_STYLES.map((style) => ({
            value: style.id,
            label: resolve(style.label),
          }))}
          onSelect={(value) => {
            if (props.disabled) return;
            void Haptics.selectionAsync();
            props.onVisualStyleChange(value);
          }}
        />
      </View>

      <BotIconChoice
        icon={props.icon}
        color={props.color}
        owner={props.owner}
        disabled={props.disabled}
        onIconChange={props.onIconChange}
      />

      <View className="gap-2">
        <Text textRole="footnote" className="px-1 font-t3-medium text-foreground-muted">
          <T>Color</T>
        </Text>
        <View className="flex-row flex-wrap gap-2.5">
          {BOT_AVATAR_COLORS.map((swatch) => {
            const selected = props.color.trim().toLowerCase() === swatch.value.toLowerCase();
            const isTheme = swatch.value === BOT_THEME_COLOR;
            const swatchFill = isTheme ? colors["--color-primary"] : swatch.value;
            return (
              <Pressable
                key={swatch.id}
                accessibilityRole="button"
                accessibilityLabel={resolve(swatch.label)}
                accessibilityState={{ selected, disabled: Boolean(props.disabled) }}
                disabled={props.disabled}
                onPress={() => {
                  void Haptics.selectionAsync();
                  props.onColorChange(swatch.value);
                }}
                style={{
                  width: 34,
                  height: 34,
                  borderRadius: 17,
                  borderWidth: selected ? 2.5 : 1,
                  borderColor: selected ? colors["--color-foreground"] : colors["--color-border"],
                  padding: 3,
                }}
                className="items-center justify-center active:opacity-75"
              >
                <View
                  style={{
                    width: "100%",
                    height: "100%",
                    borderRadius: 14,
                    backgroundColor: swatchFill,
                  }}
                  className="items-center justify-center"
                >
                  {isTheme ? (
                    <SymbolView
                      name="paintbrush"
                      size={12}
                      tintColor={colors["--color-primary-foreground"]}
                    />
                  ) : selected ? (
                    <SymbolView
                      name="checkmark"
                      size={12}
                      tintColor={swatch.id === "cream" ? "#18181b" : "#fafafa"}
                    />
                  ) : null}
                </View>
              </Pressable>
            );
          })}
        </View>
      </View>
    </View>
  );
}
