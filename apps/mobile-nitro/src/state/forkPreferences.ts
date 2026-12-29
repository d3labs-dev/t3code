import { DEFAULT_BOT_VISUAL_STYLE } from "@t3tools/client-runtime/bot-avatar";
import { PhoneBackground } from "@t3tools/contracts/customBackground";
import { DEFAULT_READ_ALOUD_SETTINGS, ReadAloudSettings } from "@t3tools/contracts/readAloud";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const ScreenFraction = Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 }));

/** The settings only this fork has, under the names its React Native app saved them. */
export const ForkPreferences = Schema.Struct({
  threadListBotsShelfExpanded: Schema.Boolean,
  /** Avatar finish for every Bot on this device. */
  botVisualStyle: Schema.Literals(["flat", "glass", "minimal"]),
  /** The wallpaper behind home and threads; its pictures are `phone-background/<id>.webp`. */
  phoneBackground: Schema.NullOr(PhoneBackground),
  /** False hides the background without discarding it. */
  phoneBackgroundEnabled: Schema.Boolean,
  /** Shows a button that opens the background's look controls. */
  phoneBackgroundQuickAdjust: Schema.Boolean,
  /** Where that button was dragged, as fractions of the screen's width and height. */
  phoneBackgroundQuickAdjustPosition: Schema.Struct({ x: ScreenFraction, y: ScreenFraction }),
  readAloud: ReadAloudSettings,
  /** Who ends a sentence in voice mode: the finger that lets go, or a moment of silence. */
  voiceMicMode: Schema.Literals(["hold", "open"]),
});
export type ForkPreferences = typeof ForkPreferences.Type;

export const DEFAULT_FORK_PREFERENCES: ForkPreferences = {
  threadListBotsShelfExpanded: false,
  botVisualStyle: DEFAULT_BOT_VISUAL_STYLE,
  phoneBackground: null,
  phoneBackgroundEnabled: true,
  phoneBackgroundQuickAdjust: false,
  phoneBackgroundQuickAdjustPosition: { x: 0, y: 0.45 },
  readAloud: DEFAULT_READ_ALOUD_SETTINGS,
  voiceMicMode: "hold",
};

const decode = Schema.decodeUnknownOption(ForkPreferences);

/** Keeps each valid field and defaults the rest. */
export function decodeForkPreferences(saved: Readonly<Record<string, unknown>>): ForkPreferences {
  let preferences = DEFAULT_FORK_PREFERENCES;
  for (const key of Object.keys(DEFAULT_FORK_PREFERENCES)) {
    preferences = Option.getOrElse(
      decode({ ...preferences, [key]: saved[key] }),
      () => preferences,
    );
  }
  return preferences;
}
