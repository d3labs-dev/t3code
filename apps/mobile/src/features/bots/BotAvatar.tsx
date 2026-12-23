import { useAtomValue } from "@effect/atom-react";
import {
  type BotAvatarExpression,
  type BotAvatarEyes,
  type BotAvatarGlyph,
  type BotAvatarOwner,
  type BotAvatarShape,
  type BotVisualStyle,
  botAvatarExpression,
  botAvatarFace,
  DEFAULT_BOT_AVATAR_SHAPE,
  resolveBotAvatarGlyph,
} from "@t3tools/client-runtime/bot-avatar";
import { botAvatarPaint } from "@t3tools/client-runtime/bot-avatar-paint";
import type { BotAvatarReference, BotStatus } from "@t3tools/contracts";
import { Image } from "expo-image";
import { type ReactNode, useState } from "react";
import { View } from "react-native";
import Svg, { Path } from "react-native-svg";

import { AppText as Text } from "../../components/ui/AppText";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { assetImageSource } from "../../lib/assetImageSource";
import { botAvatarUrlAtom } from "../../state/assets";
import { botsEnvironment } from "../../state/bots";
import { useBotVisualStyle } from "./botFormHelpers";

export type BotAvatarSize = "xs" | "sm" | "md" | "lg" | "xl";

const SIZE_PX: Record<BotAvatarSize, number> = {
  xs: 16,
  sm: 22,
  md: 32,
  lg: 44,
  xl: 76,
};

const EMOJI_FONT_SIZE: Record<BotAvatarSize, number> = {
  xs: 10,
  sm: 12,
  md: 17,
  lg: 22,
  xl: 38,
};

const STATUS_DOT_PX: Record<BotAvatarSize, number> = {
  xs: 6,
  sm: 8,
  md: 10,
  lg: 12,
  xl: 16,
};

function BotFace(props: {
  readonly eyes: BotAvatarEyes;
  readonly expression: BotAvatarExpression;
  readonly color: string;
}) {
  const { path, strokeWidth } = botAvatarFace(props.eyes, props.expression);
  return strokeWidth === null ? (
    <Path d={path} fill={props.color} />
  ) : (
    <Path
      d={path}
      fill="none"
      stroke={props.color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  );
}

/** A bare silhouette for shape pickers. */
export function BotShapeSilhouette(props: {
  readonly shape: BotAvatarShape;
  readonly size?: number;
  readonly color: string;
}) {
  const dimension = props.size ?? 24;
  return (
    <Svg width={dimension} height={dimension} viewBox="0 0 24 24">
      <Path d={props.shape.path} fill={props.color} />
    </Svg>
  );
}

/** Keyed by Bot, so the image it keeps while the next one loads is always this Bot's. */
function StoredBotImage(props: {
  readonly owner: BotAvatarOwner;
  readonly reference: BotAvatarReference;
  readonly dimension: number;
  readonly fallback: ReactNode;
}) {
  const url = useAtomValue(
    botAvatarUrlAtom({
      environmentId: props.owner.environmentId,
      botId: props.owner.bot.id,
      reference: props.reference,
    }),
  );
  const [brokenUrl, setBrokenUrl] = useState<string | null>(null);
  const [loaded, setLoaded] = useState<{
    readonly url: string;
    readonly reference: BotAvatarReference;
  } | null>(null);
  if (url !== null && url !== brokenUrl && url !== loaded?.url) {
    setLoaded({ url, reference: props.reference });
  }
  const shown = url === null ? loaded : { url, reference: props.reference };
  if (shown === null || shown.url === brokenUrl) return props.fallback;
  const resource = {
    _tag: "bot-avatar" as const,
    botId: props.owner.bot.id,
    avatar: shown.reference,
  };
  return (
    <Image
      source={assetImageSource(props.owner.environmentId, resource, shown.url)}
      contentFit="cover"
      style={{ width: props.dimension, height: props.dimension, borderRadius: props.dimension / 2 }}
      onError={() => setBrokenUrl(shown.url)}
    />
  );
}

export function BotAvatar({
  icon,
  color,
  owner = null,
  staticPreview = false,
  size = "md",
  visualStyle,
  status = null,
  muted = false,
  label,
}: {
  readonly icon: string;
  readonly color: string;
  /** Without it, an icon naming a stored image shows the default shape. */
  readonly owner?: BotAvatarOwner | null;
  /** Shows `icon` as given, without the Bot's state and time rules; for editors. */
  readonly staticPreview?: boolean;
  readonly size?: BotAvatarSize;
  readonly visualStyle?: BotVisualStyle;
  readonly status?: BotStatus | null;
  readonly muted?: boolean;
  readonly label?: string;
}) {
  const preferredStyle = useBotVisualStyle();
  const { colors } = useControlTheme();
  const ruleIcon = useAtomValue(botsEnvironment.resolvedBotIconAtom(staticPreview ? null : owner));
  const dimension = SIZE_PX[size];
  const paint = botAvatarPaint(color, visualStyle ?? preferredStyle, colors);
  const dotSize = STATUS_DOT_PX[size];
  const dotColor =
    status === "working"
      ? colors["--color-primary"]
      : status === "waiting"
        ? colors["--color-warning-foreground"]
        : status === "error"
          ? colors["--color-danger"]
          : null;
  const shapeBody = (shape: BotAvatarShape) => (
    <Svg width={dimension} height={dimension} viewBox="0 0 24 24">
      <Path
        d={shape.path}
        fill={paint.fill}
        stroke={paint.stroke}
        strokeWidth={paint.strokeWidth}
        vectorEffect="non-scaling-stroke"
      />
      <BotFace
        eyes={shape.eyes}
        expression={botAvatarExpression(status, muted)}
        color={paint.eyes}
      />
    </Svg>
  );

  const defaultBody = shapeBody(DEFAULT_BOT_AVATAR_SHAPE);
  const glyphBody = (glyph: BotAvatarGlyph, fallback: ReactNode) =>
    glyph.kind === "shape" ? (
      shapeBody(glyph.shape)
    ) : glyph.kind === "emoji" ? (
      <View
        style={{
          width: dimension,
          height: dimension,
          borderRadius: dimension / 2,
          backgroundColor: paint.discBackground,
          borderColor: paint.discBorderColor,
          borderWidth: paint.discBorderWidth,
        }}
        className="items-center justify-center"
      >
        <Text style={{ fontSize: EMOJI_FONT_SIZE[size], lineHeight: EMOJI_FONT_SIZE[size] * 1.15 }}>
          {glyph.emoji}
        </Text>
      </View>
    ) : glyph.kind === "image" ? (
      <Image
        source={{ uri: glyph.src }}
        contentFit="cover"
        style={{ width: dimension, height: dimension, borderRadius: dimension / 2 }}
      />
    ) : owner === null ? (
      fallback
    ) : (
      <StoredBotImage
        key={`${owner.environmentId}:${owner.bot.id}`}
        owner={owner}
        reference={glyph.reference}
        dimension={dimension}
        fallback={fallback}
      />
    );

  return (
    <View
      accessible={label !== undefined}
      accessibilityRole={label !== undefined ? "image" : undefined}
      accessibilityLabel={label}
      style={{
        width: dimension,
        height: dimension,
        opacity: muted ? 0.68 : 1,
      }}
      className="relative shrink-0 items-center justify-center"
    >
      {ruleIcon === null
        ? glyphBody(resolveBotAvatarGlyph(icon), defaultBody)
        : glyphBody(
            resolveBotAvatarGlyph(ruleIcon),
            glyphBody(resolveBotAvatarGlyph(icon), defaultBody),
          )}
      {dotColor !== null ? (
        <View
          style={{
            position: "absolute",
            right: -1,
            bottom: -1,
            width: dotSize,
            height: dotSize,
            borderRadius: dotSize / 2,
            backgroundColor: dotColor,
            borderWidth: size === "xs" ? 1.5 : 2,
            borderColor: colors["--color-card"],
          }}
        />
      ) : null}
    </View>
  );
}
