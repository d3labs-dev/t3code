import type { ImageRef } from "expo-image-manipulator";
import { getMessages, msg } from "gt-react-native";

import { beginForegroundHandoff } from "../../lib/foreground-handoff";

const AVATAR_IMAGE_SIZE = 128;
const AVATAR_IMAGE_QUALITY = 0.85;
const AVATAR_IMAGE_MAX_BYTES = 512 * 1024;

type ImageManipulatorModule = typeof import("expo-image-manipulator");

const base64ByteLength = (base64: string) =>
  Math.floor((base64.length * 3) / 4) - (base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0);

async function encodeDataUrl({ SaveFormat }: ImageManipulatorModule, image: ImageRef) {
  const webp = await image
    .saveAsync({ format: SaveFormat.WEBP, compress: AVATAR_IMAGE_QUALITY, base64: true })
    .catch(() => null);
  if (webp?.base64) return { type: "webp", base64: webp.base64 };
  const png = await image.saveAsync({ format: SaveFormat.PNG, base64: true });
  if (!png.base64) throw new Error((await getMessages())(msg("Could not read image data.")));
  return { type: "png", base64: png.base64 };
}

async function squareAvatarImage(uri: string): Promise<string> {
  const manipulator = await import("expo-image-manipulator");
  const { ImageManipulator } = manipulator;
  const source = await ImageManipulator.manipulate(uri).renderAsync();
  try {
    const side = Math.min(source.width, source.height);
    const square = await ImageManipulator.manipulate(source)
      .crop({
        originX: Math.floor((source.width - side) / 2),
        originY: Math.floor((source.height - side) / 2),
        width: side,
        height: side,
      })
      .resize({ width: AVATAR_IMAGE_SIZE, height: AVATAR_IMAGE_SIZE })
      .renderAsync();
    try {
      const { type, base64 } = await encodeDataUrl(manipulator, square);
      if (base64ByteLength(base64) > AVATAR_IMAGE_MAX_BYTES) {
        throw new Error(
          (await getMessages())(
            msg("This image is over 512 KB even after resizing. Choose another."),
          ),
        );
      }
      return `data:image/${type};base64,${base64}`;
    } finally {
      square.release();
    }
  } finally {
    source.release();
  }
}

/**
 * Picks one photo and center-crops it to the 128px square the web upload makes, as a data URL
 * the server stores on save. Null when the picker was cancelled.
 */
export async function pickBotAvatarImage(): Promise<string | null> {
  const imagePicker = await import("expo-image-picker");
  // The picker covers the Android activity, which reports the app as backgrounded.
  const endHandoff = beginForegroundHandoff();
  let picked: Awaited<ReturnType<typeof imagePicker.launchImageLibraryAsync>>;
  try {
    picked = await imagePicker.launchImageLibraryAsync({
      mediaTypes: ["images"],
      allowsMultipleSelection: false,
      // Base64 makes iOS decode the full-size photo into a JS string; the manipulator reads the file.
      base64: false,
      quality: 1,
      shouldDownloadFromNetwork: true,
    });
  } finally {
    endHandoff();
  }
  const asset = picked.canceled ? undefined : picked.assets[0];
  return asset === undefined ? null : squareAvatarImage(asset.uri);
}
