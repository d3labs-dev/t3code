import { T3UIKit } from "app-t3uikit";
import * as Base64 from "effect/encoding/Base64";
import { msg } from "gt-i18n";

import { m } from "../../i18n/messages.ts";
import { t3Platform } from "../../platform/native.ts";
import { discardAttachmentFiles } from "../../state/attachmentCache.ts";
import { alert, rasterizeSvg } from "../../ui/uikit.ts";
import { photoSquareSvg } from "./botFace.ts";

const PHOTO_EDGE = 128;

/**
 * Picks one photo and center-crops it to the 128px square the web upload makes, as a data URL the
 * server stores on save. Null when nothing was picked.
 */
export async function pickBotPhoto(): Promise<string | null> {
  try {
    const { attachments, failedNames } = await new T3UIKit().pickMedia({
      selectionLimit: 1,
      includeVideos: false,
      maxImageBytes: 2 * 1024 * 1024,
      maxImageEdge: PHOTO_EDGE * 8,
      imageMimeTypes: ["image/jpeg", "image/png", "image/webp"],
      maxVideoBytes: 0,
      shutterLabel: "",
      recordingLabel: "",
      startVideoLabel: "",
      stopVideoLabel: "",
    });
    const photo = attachments[0];
    if (photo === undefined) {
      if (failedNames.length > 0) throw new Error("The photo could not be copied");
      return null;
    }
    const bytes = new Uint8Array(await t3Platform().readCacheFileBytes(photo.path));
    discardAttachmentFiles(attachments);
    const dataUrl = `data:${photo.mimeType};base64,${Base64.encode(bytes)}`;
    const square = await rasterizeSvg(photoSquareSvg(dataUrl), PHOTO_EDGE);
    return `data:image/png;base64,${Base64.encode(new Uint8Array(square))}`;
  } catch {
    alert(m(msg("Could not read image")), m(msg("Try again.")));
    return null;
  }
}
