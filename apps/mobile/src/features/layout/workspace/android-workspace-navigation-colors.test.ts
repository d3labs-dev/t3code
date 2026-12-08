import { describe, expect, it } from "vite-plus/test";

import { getMobileThemeRuntimeVariables } from "../../../lib/mobileThemeVariables";
import { phoneBackgroundThemeVariables } from "../../phone-background/phoneBackground.logic";
import { androidWorkspaceNavigationColors } from "./android-workspace-navigation-colors";

function luminance(hex: string) {
  const channels = hex
    .slice(1, 7)
    .match(/.{2}/g)!
    .map((channel) => Number.parseInt(channel, 16) / 255)
    .map((channel) => (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4));
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}

function contrast(first: string, second: string) {
  const firstLuminance = luminance(first);
  const secondLuminance = luminance(second);
  return (
    (Math.max(firstLuminance, secondLuminance) + 0.05) /
    (Math.min(firstLuminance, secondLuminance) + 0.05)
  );
}

describe("Android workspace navigation colors", () => {
  it("stays clear over a phone background with selection visible against its backdrop", () => {
    const variables = getMobileThemeRuntimeVariables("t3-chat", "dark", "android");
    const { backdropColor, variables: phoneVariables } = phoneBackgroundThemeVariables({
      variables,
      appearance: "dark",
      sourceColor: null,
    });
    const colors = androidWorkspaceNavigationColors({
      colors: phoneVariables,
      phoneBackdropColor: backdropColor,
      rail: false,
    });
    expect(colors.containerColor).toBe("transparent");
    expect(contrast(colors.indicatorColor, backdropColor)).toBeGreaterThanOrEqual(1.5);
    for (const surface of [backdropColor, colors.indicatorColor]) {
      expect(contrast(colors.selectedColor, surface)).toBeGreaterThanOrEqual(4.5);
    }
    expect(contrast(colors.unselectedColor, backdropColor)).toBeGreaterThanOrEqual(4.5);
  });
});
