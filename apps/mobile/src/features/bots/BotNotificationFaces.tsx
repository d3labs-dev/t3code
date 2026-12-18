import { botAvatarEyesPath, resolveBotAvatarGlyph } from "@t3tools/client-runtime/bot-avatar";
import type { BotId } from "@t3tools/contracts";
import { useEffect } from "react";
import { processColor } from "react-native";

import { useControlTheme } from "../../components/ui/useControlTheme";
import { useBotsIndex, useBotsRosterPending } from "../../state/bots";
import { saveAndroidBotFaces } from "../agent-awareness/androidNotifications";
import { botAvatarPaint, botAvatarThemeColors } from "./botAvatarPaint";
import { useBotVisualStyle } from "./botFormHelpers";

/** Android's packed 0xAARRGGBB, so native code never parses a CSS color. */
type ArgbColor = number;

/** A shape Bot's calm face as its Android alerts draw it, in the shapes' 24-unit box. */
interface BotNotificationFace {
  readonly body: string;
  readonly eyes: string;
  readonly fill: ArgbColor;
  readonly stroke: ArgbColor | null;
  readonly strokeWidth: number;
  readonly eyeColor: ArgbColor;
  /** The round backdrop the face sits on, like an emoji avatar's. */
  readonly disc: ArgbColor;
}

function argb(color: string): ArgbColor {
  const processed = processColor(color);
  return typeof processed === "number" ? processed : 0;
}

/** Hands Android the face of every shape Bot, which it draws on alerts that name no portrait. */
export function BotNotificationFaces() {
  const { bots } = useBotsIndex();
  const rosterPending = useBotsRosterPending();
  const visualStyle = useBotVisualStyle();
  const theme = botAvatarThemeColors(useControlTheme().colors);
  const faces: Record<BotId, BotNotificationFace> = {};
  for (const { bot } of bots) {
    const glyph = resolveBotAvatarGlyph(bot.icon);
    if (glyph.kind !== "shape") continue;
    const paint = botAvatarPaint(bot.color, visualStyle, theme);
    faces[bot.id] = {
      body: glyph.shape.path,
      eyes: botAvatarEyesPath(glyph.shape.eyes, "calm"),
      fill: argb(paint.fill),
      stroke: paint.stroke === undefined ? null : argb(paint.stroke),
      strokeWidth: paint.strokeWidth,
      eyeColor: argb(paint.eyes),
      disc: argb(paint.discBackground),
    };
  }
  // An empty roster before it loads would erase the faces a cold push still needs.
  const facesJson = rosterPending ? null : JSON.stringify(faces);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a push can start the native handler without JS, so it keeps the last faces the app handed it
  useEffect(() => {
    if (facesJson !== null) saveAndroidBotFaces(facesJson);
  }, [facesJson]);

  return null;
}
