import {
  type DynamicColor,
  DynamicScheme,
  Hct,
  MaterialDynamicColors as Material,
  QuantizerCelebi,
  SchemeTonalSpot,
  Score,
  TonalPalette,
  hexFromArgb,
} from "@material/material-color-utilities";

import { type PictureTone, summarizePictureTone } from "./customBackgroundBrightness.ts";
import type { ThemeAppearance } from "./themePalettes.ts";

/**
 * Android quantizes a downscaled wallpaper rather than the real one, and the
 * ranking only needs a representative pixel population. 112px keeps a whole
 * playlist's extraction well inside a frame.
 */
export const PICTURE_SAMPLE_EDGE = 112;
/** Material's own bucket count for wallpaper extraction. */
const QUANTIZE_BUCKETS = 128;

/** The fully opaque pixels of RGBA data, as ARGB. */
export function opaquePixels(rgba: ArrayLike<number>): number[] {
  const pixels: number[] = [];
  for (let offset = 0; offset + 3 < rgba.length; offset += 4) {
    if (rgba[offset + 3] !== 255) continue;
    pixels.push(
      ((255 << 24) | (rgba[offset]! << 16) | (rgba[offset + 1]! << 8) | rgba[offset + 2]!) >>> 0,
    );
  }
  return pixels;
}

/**
 * Score substitutes Google blue when no color clears its chroma cutoff, which
 * would paint a black-and-white picture's interface blue. Quantized colors are
 * always opaque, so a transparent fallback marks that case.
 */
const UNSCORED = 0;

/** The seed of a picture without color, such as a black-and-white one. */
export const COLORLESS_SEED = 0xff808080;

/** The chroma Score wants before it calls something a color; HCT gives pure grays about 2. */
const COLORLESS_CHROMA = 5;

/**
 * The ARGB seed Material builds a scheme from, seen through the same quantize
 * and score pass Android runs on a wallpaper. Null without pixels to score.
 */
export function seedFromPixels(pixels: number[]): number | null {
  if (pixels.length === 0) return null;
  const [seed] = Score.score(QuantizerCelebi.quantize(pixels, QUANTIZE_BUCKETS), {
    fallbackColorARGB: UNSCORED,
  });
  return seed === undefined || seed === UNSCORED ? COLORLESS_SEED : seed;
}

/**
 * Android's wallpaper scheme for a seed. Tonal spot gives every seed's hue the
 * same chroma, and a gray's hue is an arbitrary blue, so a colorless seed keeps
 * the scheme's tones in plain grays.
 */
export function seedScheme(sourceColor: number, appearance: ThemeAppearance): DynamicScheme {
  const source = Hct.fromInt(sourceColor);
  const scheme = new SchemeTonalSpot(source, appearance === "dark", 0);
  if (source.chroma >= COLORLESS_CHROMA) return scheme;
  const gray = TonalPalette.fromHueAndChroma(source.hue, 0);
  return new DynamicScheme({
    ...scheme,
    primaryPalette: gray,
    secondaryPalette: gray,
    tertiaryPalette: gray,
    neutralPalette: gray,
    neutralVariantPalette: gray,
  });
}

export function toneFromPixels(pixels: ReadonlyArray<number>): PictureTone | null {
  return summarizePictureTone(pixels.map((pixel) => Hct.fromInt(pixel)));
}

/** A seed's scheme in the roles both phone apps theme from. */
export function seedPalette(sourceColor: number, appearance: ThemeAppearance) {
  const scheme = seedScheme(sourceColor, appearance);
  const color = (role: DynamicColor) => hexFromArgb(role.getArgb(scheme)).toUpperCase();
  return {
    primary: color(Material.primary),
    onPrimary: color(Material.onPrimary),
    primaryContainer: color(Material.primaryContainer),
    onPrimaryContainer: color(Material.onPrimaryContainer),
    inversePrimary: color(Material.inversePrimary),
    secondaryContainer: color(Material.secondaryContainer),
    onSecondaryContainer: color(Material.onSecondaryContainer),
    tertiary: color(Material.tertiary),
    tertiaryContainer: color(Material.tertiaryContainer),
    onTertiaryContainer: color(Material.onTertiaryContainer),
    surface: color(Material.surface),
    onSurface: color(Material.onSurface),
    onSurfaceVariant: color(Material.onSurfaceVariant),
    surfaceContainer: color(Material.surfaceContainer),
    surfaceContainerHigh: color(Material.surfaceContainerHigh),
    surfaceContainerHighest: color(Material.surfaceContainerHighest),
    surfaceContainerLow: color(Material.surfaceContainerLow),
    surfaceContainerLowest: color(Material.surfaceContainerLowest),
    errorContainer: color(Material.errorContainer),
    onErrorContainer: color(Material.onErrorContainer),
    outline: color(Material.outline),
    outlineVariant: color(Material.outlineVariant),
    scrim: color(Material.scrim),
  };
}
