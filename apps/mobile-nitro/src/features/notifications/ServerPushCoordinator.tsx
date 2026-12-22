import { useAtomMount, useAtomValue } from "@effect/atom-react";
import { botAvatarFace, resolveBotAvatarGlyph } from "@t3tools/client-runtime/bot-avatar";
import { botAvatarPaint } from "@t3tools/client-runtime/bot-avatar-paint";
import type { ServerPush } from "app-t3platform";
import { type ColorValue, processColor } from "nitro-ui-renderer";
import { useEffect } from "react";

import { botsEnvironment } from "../../state/bots.ts";
import { preferencesAtom } from "../../state/preferences.ts";
import { useTheme } from "../../ui/theme.ts";
import { serverPushAtom } from "./serverPush.ts";
import { serverPush } from "./serverPushNative.ts";

/** D3 Code fork: registers for pushes from the user's own servers while the app runs. */
export function ServerPushCoordinator() {
  return serverPush === null ? null : <ActiveServerPush native={serverPush} />;
}

function ActiveServerPush({ native }: { readonly native: ServerPush }) {
  useAtomMount(serverPushAtom);
  return <DrawnFaces native={native} />;
}

/** Android's packed 0xAARRGGBB, so native code never parses a CSS color. */
function argb(color: ColorValue): number {
  const rgba = processColor(color);
  return (((rgba & 0xff) << 24) | (rgba >>> 8)) >>> 0;
}

function DrawnFaces({ native }: { readonly native: ServerPush }) {
  const { bots } = useAtomValue(botsEnvironment.indexAtom);
  const rosterPending = useAtomValue(botsEnvironment.rosterPendingAtom);
  const { botVisualStyle } = useAtomValue(preferencesAtom);
  const { variables } = useTheme();
  const faces = Object.fromEntries(
    bots.flatMap(({ bot }) => {
      const glyph = resolveBotAvatarGlyph(bot.icon);
      if (glyph.kind !== "shape") return [];
      const paint = botAvatarPaint(bot.color, botVisualStyle, variables);
      const face = {
        body: glyph.shape.path,
        eyes: botAvatarFace(glyph.shape.eyes, "calm").path,
        fill: argb(paint.fill),
        stroke: paint.stroke === undefined ? null : argb(paint.stroke),
        strokeWidth: paint.strokeWidth,
        eyeColor: argb(paint.eyes),
        disc: argb(paint.discBackground),
      };
      return [[bot.id, face]];
    }),
  );
  // An empty roster before it loads would erase the faces a cold push still needs.
  const facesJson = rosterPending ? null : JSON.stringify(faces);
  // A push can start the native handler without JS, so it keeps the last faces the app handed it.
  useEffect(() => {
    if (facesJson !== null) native.saveBotFaces(facesJson);
  }, [native, facesJson]);
  return null;
}
