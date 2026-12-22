import { Hct, argbFromHex } from "@material/material-color-utilities";
import { expect, it } from "vite-plus/test";

import { opaquePixels, seedFromPixels, toneFromPixels } from "./customBackgroundColors.ts";

function picture(colors: Record<string, number>): number[] {
  return Object.entries(colors).flatMap(([hex, count]) =>
    Array.from({ length: count }, () => argbFromHex(hex)),
  );
}

it("seeds from a picture's dominant color", () => {
  const seed = seedFromPixels(picture({ "#000000": 600, "#2f8f93": 400 }));
  expect(seed).not.toBeNull();
  expect(Math.abs(Hct.fromInt(seed!).hue - Hct.fromInt(argbFromHex("#2f8f93")).hue)).toBeLessThan(
    10,
  );
});

it("leaves a black-and-white picture without a seed instead of Google blue", () => {
  expect(seedFromPixels(picture({ "#000000": 700, "#ffffff": 200, "#808080": 100 }))).toBeNull();
});

it("scores a seed only from opaque pixels", () => {
  const orange = [255, 120, 0, 255];
  expect(seedFromPixels(opaquePixels([...orange, ...orange]))).not.toBeNull();
  expect(seedFromPixels(opaquePixels([255, 120, 0, 0]))).toBeNull();
});

it("measures a white picture as light and a vivid one as colorful", () => {
  const white = toneFromPixels(opaquePixels([255, 255, 255, 255]))!;
  const orange = toneFromPixels(opaquePixels([255, 120, 0, 255]))!;
  expect(white.lightness).toBeCloseTo(1);
  expect(orange.colorfulness).toBeGreaterThan(white.colorfulness + 0.5);
  expect(toneFromPixels(opaquePixels([255, 255, 255, 0]))).toBeNull();
});
