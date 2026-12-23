import type { CustomBackgroundImageId } from "@t3tools/contracts/customBackground";
import type { PictureTone } from "@t3tools/shared/customBackgroundBrightness";
import {
  opaquePixels,
  PICTURE_SAMPLE_EDGE,
  seedFromPixels,
  toneFromPixels,
} from "@t3tools/shared/customBackgroundColors";
import type { AddedPicture } from "@t3tools/shared/phoneBackground";
import { PhonePhotos, type PhotoFolder, T3UIKit } from "app-t3uikit";
import * as Hex from "effect/encoding/Hex";
import { msg, part, plural } from "gt-i18n";

import { m } from "../../i18n/messages.ts";
import { t3Platform } from "../../platform/native.ts";
import { alert, chooseOption, confirmAlert } from "../../ui/uikit.ts";

// Enough to cover a phone screen without keeping the camera original.
export const PICTURE_MAX_EDGE = 1920;

let native: PhonePhotos | undefined;
export const phonePhotos = () => (native ??= new PhonePhotos());

/** Where a picture lives among the app's files. Decoders go by its bytes: Nitro's picker saves JPEG. */
export const storedPicture = (imageId: CustomBackgroundImageId) =>
  `phone-background/${imageId}.webp`;

export interface PictureMeasure {
  readonly tone: PictureTone | null;
  readonly seed: number | null;
}

/** A picture's tone and Material seed; null when it can't be read. */
export async function measurePicture(uri: string): Promise<PictureMeasure | null> {
  try {
    const sample = await phonePhotos().decode(uri, PICTURE_SAMPLE_EDGE);
    const { buffer } = await sample.toRawPixelDataAsync();
    const pixels = opaquePixels(new Uint8Array(buffer));
    return { tone: toneFromPixels(pixels), seed: seedFromPixels(pixels) };
  } catch {
    return null;
  }
}

/** Opens the photo picker and stores what was picked; empty when it was cancelled. */
export async function pickPictures(): Promise<ReadonlyArray<AddedPicture>> {
  const files = t3Platform();
  const { attachments, failedNames } = await new T3UIKit().pickMedia({
    selectionLimit: 100,
    includeVideos: false,
    maxImageBytes: 8 * 1024 * 1024,
    maxImageEdge: PICTURE_MAX_EDGE,
    imageMimeTypes: ["image/jpeg", "image/png", "image/webp"],
    maxVideoBytes: 0,
    shutterLabel: "",
    recordingLabel: "",
    startVideoLabel: "",
    stopVideoLabel: "",
  });
  const pictures: AddedPicture[] = [];
  const unread = [...failedNames];
  for (const { path, thumbnailPath, kind, name } of attachments) {
    const bytes = await files.readCacheFileBytes(path);
    for (const picked of [path, thumbnailPath]) {
      if (picked !== "") await files.removeCacheFiles(picked);
    }
    // The picker hands over a picture it can't decode as a plain file.
    if (kind !== "image") {
      unread.push(name);
      continue;
    }
    const imageId = Hex.encode(new Uint8Array(files.digest("SHA-256", bytes)));
    await files.writeCacheFileBytes(storedPicture(imageId), bytes);
    const measure = await measurePicture(storedPicture(imageId));
    pictures.push({ imageId, sourceColor: measure?.seed ?? null });
  }
  if (unread.length > 0) alert(m(msg("Could not read your photos")), unread.join(", "));
  return pictures;
}

export const photoCount = (count: number) =>
  m(
    msg`${plural(
      { count },
      {
        one: part`${{ count }} photo`,
        other: part`${{ count }} photos`,
      },
    )}`,
  );

/**
 * Asks for photo access and then for one of the phone's folders. Null when either is refused.
 * Limited access can't follow a folder: Android shows only the photos picked for the app.
 */
export async function chooseFolder(exclude: ReadonlyArray<string>): Promise<PhotoFolder | null> {
  const access = await phonePhotos().requestAccess();
  if (access === undefined) return null;
  if (access === "granted") {
    const folders = ((await phonePhotos().folders()) ?? []).filter(
      ({ id }) => !exclude.includes(id),
    );
    const chosen = await chooseOption(
      m(msg("Choose a folder")),
      folders.map(({ title, photos }) => ({
        title: `${title} · ${photoCount(photos.length)}`,
        selected: false,
      })),
    );
    return folders[chosen] ?? null;
  }
  const again = access === "denied";
  const confirmed = await confirmAlert({
    title: access === "limited" ? m(msg("Allow all photos")) : m(msg("Photo access is off")),
    message: again
      ? m(msg("A synced folder is read from your photos. Allow access to choose one."))
      : access === "limited"
        ? m(
            msg(
              "The app can see only the photos you selected, so a folder would show just those and never pick up new ones. Allow all photos in system settings, then sync again.",
            ),
          )
        : m(
            msg(
              "Android won't ask again. Allow photos for this app in system settings to sync a folder.",
            ),
          ),
    confirmTitle: again ? m(msg("Ask again")) : m(msg("Open Settings")),
  });
  if (!confirmed) return null;
  if (again) return chooseFolder(exclude);
  t3Platform().openAppSettings();
  return null;
}
