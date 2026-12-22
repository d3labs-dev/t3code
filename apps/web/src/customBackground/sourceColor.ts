import type { PictureTone } from "@t3tools/shared/customBackgroundBrightness";
import {
  opaquePixels,
  PICTURE_SAMPLE_EDGE,
  seedFromPixels,
  toneFromPixels,
} from "@t3tools/shared/customBackgroundColors";

import { createCanvas } from "~/lib/imageCanvas";

/** The picture's opaque pixels as ARGB, downscaled; null when it cannot be decoded. */
async function samplePixels(blob: Blob): Promise<number[] | null> {
  if (typeof createImageBitmap !== "function") return null;
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(blob);
  } catch {
    return null;
  }

  try {
    const scale = Math.min(1, PICTURE_SAMPLE_EDGE / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const target = createCanvas(width, height, "srgb");
    if (!target) return null;
    target.context.drawImage(bitmap, 0, 0, width, height);
    const pixels = opaquePixels(target.context.getImageData(0, 0, width, height).data);
    return pixels.length === 0 ? null : pixels;
  } catch {
    return null;
  } finally {
    bitmap.close();
  }
}

/**
 * The ARGB seed Material builds a scheme from, seen through the same quantize
 * and score pass Android runs on a wallpaper. Returns null when the picture
 * cannot be decoded or scores nothing, which leaves the selected theme alone.
 */
export async function sourceColorFromImage(blob: Blob): Promise<number | null> {
  const pixels = await samplePixels(blob);
  return pixels && seedFromPixels(pixels);
}

/** The picture's tone measures; null when it cannot be decoded. */
export async function toneFromImage(blob: Blob): Promise<PictureTone | null> {
  const pixels = await samplePixels(blob);
  return pixels && toneFromPixels(pixels);
}
