import { msg } from "gt-react";

import { m } from "../../i18n/messages";

const AVATAR_IMAGE_SIZE = 128;
const AVATAR_IMAGE_QUALITY = 0.85;

/** Center-crops to a small square so a portrait costs a few kilobytes on the wire. */
export async function readAvatarImage(file: Blob): Promise<string> {
  const bitmap = await createImageBitmap(file);
  try {
    const side = Math.min(bitmap.width, bitmap.height);
    const canvas = document.createElement("canvas");
    canvas.width = AVATAR_IMAGE_SIZE;
    canvas.height = AVATAR_IMAGE_SIZE;
    const context = canvas.getContext("2d");
    if (context === null) throw new Error(m(msg("This browser can't resize images.")));
    context.imageSmoothingQuality = "high";
    context.drawImage(
      bitmap,
      (bitmap.width - side) / 2,
      (bitmap.height - side) / 2,
      side,
      side,
      0,
      0,
      AVATAR_IMAGE_SIZE,
      AVATAR_IMAGE_SIZE,
    );
    const webp = canvas.toDataURL("image/webp", AVATAR_IMAGE_QUALITY);
    // Browsers without a WebP encoder silently return PNG data instead.
    return webp.startsWith("data:image/webp") ? webp : canvas.toDataURL("image/png");
  } finally {
    bitmap.close();
  }
}
