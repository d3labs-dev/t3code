import { useAtomValue } from "@effect/atom-react";
import {
  botAvatarExpression,
  BOT_THEME_COLOR,
  DEFAULT_BOT_AVATAR_SHAPE,
  resolveBotAvatarGlyph,
} from "@t3tools/client-runtime/bot-avatar";
import { botAvatarPaint } from "@t3tools/client-runtime/bot-avatar-paint";
import { assetUrlStateFromResult } from "@t3tools/client-runtime/state/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  BOT_DEFAULT_ICON,
  type BotAvatarReference,
  type BotId,
  type BotRecord,
  type BotStatus,
} from "@t3tools/contracts/bot";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Base64 from "effect/encoding/Base64";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { Image } from "nitro-ui-renderer";

import { imageStore } from "../../connection/cache.ts";
import { assetEnvironment } from "../../state/assets.ts";
import { botsEnvironment } from "../../state/bots.ts";
import { environmentCatalog } from "../../state/environments.ts";
import { preferencesAtom } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentSession } from "../../state/server.ts";
import { downloadImage, svgImageLoaderFor } from "../../ui/RemoteImage.tsx";
import { type Theme, useTheme } from "../../ui/theme.ts";
import { serverPush } from "../notifications/serverPushNative.ts";
import { type BotPicture, botFaceSvg } from "./botFace.ts";

const PIXELS_PER_POINT = 3;
/** Keeps a photo between rows and screens, which would otherwise start at the default face. */
const PHOTO_IDLE_TTL_MS = 60 * 60_000;
const NO_PHOTO = Atom.make(null);

/** A Bot's own photo as a data URL, from the phone once it has loaded there. */
const botPhotoAtom = Atom.family(
  (target: {
    readonly environmentId: EnvironmentId;
    readonly botId: BotId;
    readonly avatar: BotAvatarReference;
  }) => {
    const { environmentId, botId, avatar } = target;
    const signedUrl = assetEnvironment.createUrl({
      environmentId,
      input: { resource: { _tag: "bot-avatar", botId, avatar } },
    });
    const photo = Atom.make((get) => {
      const connection = get(environmentSession.preparedConnectionValueAtom(environmentId));
      const state = assetUrlStateFromResult(
        get(signedUrl),
        Option.isSome(connection) ? connection.value.httpBaseUrl : null,
      );
      const download = () =>
        state._tag === "Success"
          ? downloadImage(state.url)
          : Promise.reject(new Error("The photo has no URL yet"));
      const registered = () =>
        appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.has(environmentId);
      return Effect.promise(() =>
        imageStore.load(environmentId, avatar, download, registered).then(
          (buffer) => {
            const bytes = new Uint8Array(buffer);
            const dataUrl = `data:${imageMimeTypeFromBytes(bytes)};base64,${Base64.encode(bytes)}`;
            void serverPush?.saveBotAvatar(avatar, dataUrl).catch(() => undefined);
            return dataUrl;
          },
          () => null,
        ),
      );
    }).pipe(Atom.setIdleTTL(PHOTO_IDLE_TTL_MS));
    return Atom.make((get): string | null => AsyncResult.getOrElse(get(photo), () => null)).pipe(
      Atom.setIdleTTL(PHOTO_IDLE_TTL_MS),
    );
  },
);

interface BotFaceProps {
  readonly environmentId: EnvironmentId;
  /** Null draws the default face, for a Bot this phone does not know. One without an id is new. */
  readonly bot: (Pick<BotRecord, "icon" | "color"> & { readonly id?: BotId }) | null;
  readonly size: number;
  /** Draws `icon` as given, not the one the Bot's rules show now; for editors. */
  readonly preview?: boolean;
  readonly status?: BotStatus | null;
  readonly muted?: boolean;
}

function statusColor(theme: Theme, status: BotStatus): string | null {
  switch (status) {
    case "working":
      return theme.primary;
    case "waiting":
      return theme.warningForeground;
    case "error":
      return theme.danger;
    case "idle":
      return null;
  }
}

/** The Bot's face now, with its icon rules applied, as SVG source. */
export function useBotFaceSvg(props: BotFaceProps): string {
  const theme = useTheme();
  const { environmentId, bot, status = null, muted = false } = props;
  const botId = bot?.id;
  const visualStyle = useAtomValue(preferencesAtom, (preferences) => preferences.botVisualStyle);
  const ruleIcon = useAtomValue(
    botsEnvironment.resolvedBotIconAtom(
      botId === undefined || props.preview === true ? null : { environmentId, bot: { id: botId } },
    ),
  );
  const glyph = resolveBotAvatarGlyph(ruleIcon ?? bot?.icon ?? BOT_DEFAULT_ICON);
  const photo = useAtomValue(
    botId !== undefined && glyph.kind === "stored-image"
      ? botPhotoAtom({ environmentId, botId, avatar: glyph.reference })
      : NO_PHOTO,
  );
  const shape = {
    kind: "shape",
    shape: glyph.kind === "shape" ? glyph.shape : DEFAULT_BOT_AVATAR_SHAPE,
    expression: botAvatarExpression(status, muted),
  } as const;
  const dataUrl = glyph.kind === "image" ? glyph.src : photo;
  const picture: BotPicture =
    glyph.kind === "emoji" ? glyph : dataUrl === null ? shape : { kind: "photo", dataUrl };
  const color = status === null ? null : statusColor(theme, status);
  return botFaceSvg({
    picture,
    paint: botAvatarPaint(bot?.color ?? BOT_THEME_COLOR, visualStyle, theme.variables),
    size: props.size,
    muted,
    dot: color === null ? null : { color, ring: theme.groupedCard },
  });
}

export function BotAvatar(props: BotFaceProps) {
  const svg = useBotFaceSvg(props);
  return (
    <Image
      image={svgImageLoaderFor(
        `data:image/svg+xml,${encodeURIComponent(svg)}`,
        props.size * PIXELS_PER_POINT,
      )}
      layout={{ width: props.size, height: props.size }}
    />
  );
}
