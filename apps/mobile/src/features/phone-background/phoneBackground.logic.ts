import { seedPalette } from "@t3tools/shared/customBackgroundColors";
import {
  type CustomBackgroundFadeLevels,
  customBackgroundFadeStops,
} from "@t3tools/shared/customBackgroundFade";

import type { MobileThemeAppearance, MobileThemeVariables } from "../../lib/mobileTheme";
// The Android file holds the palette-to-variables mapping every platform can
// run; the unsuffixed module is a no-op because system colors are Android-only.
import { materialYouPaletteToMobileThemeVariables } from "../../lib/materialYouTheme.android";

const TRANSPARENT = "#00000000";

/**
 * Clears the surfaces home and threads paint their backdrop with so the
 * picture drawn behind navigation shows through, and hands that backdrop
 * color to the picture's own base and fade. Sheets and cards stay opaque.
 */
export function phoneBackgroundThemeVariables(input: {
  readonly variables: MobileThemeVariables;
  readonly appearance: MobileThemeAppearance;
  /** The current picture's seed when image-colors is on. */
  readonly sourceColor: number | null;
}): { readonly variables: MobileThemeVariables; readonly backdropColor: string } {
  const themed =
    input.sourceColor === null
      ? input.variables
      : materialYouPaletteToMobileThemeVariables(
          seedPalette(input.sourceColor, input.appearance),
          input.appearance,
          input.variables,
        );
  return {
    backdropColor: themed["--color-screen"],
    variables: {
      ...themed,
      "--color-screen": TRANSPARENT,
      "--color-header": TRANSPARENT,
      "--color-thread-canvas": TRANSPARENT,
    },
  };
}

function withOpacity(color: string, percent: number): string {
  const rgb = /^#([\da-f]{6})/iu.exec(color)?.[1] ?? "000000";
  const alpha = Math.round((Math.min(100, Math.max(0, percent)) / 100) * 255);
  return `#${rgb}${alpha.toString(16).padStart(2, "0")}`;
}

/** The desktop's bottom fade, painted in the backdrop color. */
export function fadeOverlayGradient(color: string, levels: CustomBackgroundFadeLevels): string {
  const stops = customBackgroundFadeStops(levels).map(
    ({ opacity, position }) => `${withOpacity(color, opacity)} ${Math.round(position)}%`,
  );
  return `linear-gradient(to top, ${stops.join(", ")})`;
}
