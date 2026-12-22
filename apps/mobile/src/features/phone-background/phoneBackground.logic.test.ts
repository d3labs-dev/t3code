import { describe, expect, it } from "vite-plus/test";

import { getMobileThemeRuntimeVariables } from "../../lib/mobileThemeVariables";
import { fadeOverlayGradient, phoneBackgroundThemeVariables } from "./phoneBackground.logic";

describe("phoneBackgroundThemeVariables", () => {
  const base = getMobileThemeRuntimeVariables("t3-code", "dark", "android");

  it("clears the home and thread backdrops and keeps their color for the picture", () => {
    const result = phoneBackgroundThemeVariables({
      variables: base,
      appearance: "dark",
      sourceColor: null,
    });
    expect(result.backdropColor).toBe(base["--color-screen"]);
    expect(result.variables["--color-screen"]).toBe("#00000000");
    expect(result.variables["--color-header"]).toBe("#00000000");
    expect(result.variables["--color-thread-canvas"]).toBe("#00000000");
    expect(result.variables["--color-sheet"]).toBe(base["--color-sheet"]);
  });

  it("recolors the theme from the picture's seed", () => {
    const seeded = phoneBackgroundThemeVariables({
      variables: base,
      appearance: "dark",
      sourceColor: 0xff3366cc,
    });
    expect(seeded.variables["--color-primary"]).not.toBe(base["--color-primary"]);
    expect(seeded.backdropColor).not.toBe(base["--color-screen"]);
    expect(seeded.variables["--color-screen"]).toBe("#00000000");
  });
});

describe("fadeOverlayGradient", () => {
  it("runs from the fade at the bottom to clear at the fade height", () => {
    const gradient = fadeOverlayGradient("#112233FF", {
      fade: 100,
      fadeHeight: 60,
      fadeSoftness: 30,
    });
    expect(gradient.startsWith("linear-gradient(to top, #112233ff 0%")).toBe(true);
    expect(gradient).toContain("#11223300 60%");
    expect(gradient.endsWith("#11223300 100%)")).toBe(true);
  });

  it("follows the desktop's intensity curve", () => {
    const gradient = fadeOverlayGradient("#112233FF", {
      fade: 50,
      fadeHeight: 100,
      fadeSoftness: 100,
    });
    expect(gradient.startsWith("linear-gradient(to top, #112233bf 0%")).toBe(true);
  });
});
