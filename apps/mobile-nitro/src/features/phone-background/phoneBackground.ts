import { useAtomValue } from "@effect/atom-react";
import {
  currentBackgroundImageId,
  upcomingBackgroundImageId,
} from "@t3tools/shared/customBackgroundRotation";
import {
  droppedImageIds,
  edit,
  type PhoneBackgroundChange,
  type PhonePicture,
  picturesOf,
  showingPlaylist,
} from "@t3tools/shared/phoneBackground";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { Platform } from "nitro-ui-core";

import { onAppStateChange } from "../../platform/deviceSignals.ts";
import { t3Platform } from "../../platform/native.ts";
import { preferencesAtom, readPreferences, savePreferences } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { measurePicture, phonePhotos, storedPicture } from "./phonePictures.ts";

const backgroundAtom = Atom.map(preferencesAtom, (saved) => saved.phoneBackground);
const enabledAtom = Atom.map(preferencesAtom, (saved) => saved.phoneBackgroundEnabled);

/** The background to draw; null while there is none or it's hidden. Only Android can read pictures. */
export const shownBackgroundAtom = Atom.make((get) =>
  Platform.OS === "android" && get(enabledAtom) ? get(backgroundAtom) : null,
);

/** The phone's background, whether or not it's showing. */
export const usePhoneBackground = () => useAtomValue(backgroundAtom);

/** Saves a change and deletes the files of pictures no playlist holds anymore. */
export function editBackground(change: PhoneBackgroundChange): void {
  const before = readPreferences().phoneBackground;
  const phoneBackground = edit(before, change);
  void savePreferences({ phoneBackground });
  for (const imageId of droppedImageIds(before, phoneBackground)) {
    void t3Platform().removeCacheFiles(storedPicture(imageId));
  }
}

const rotationMinutesAtom = Atom.make((get) => {
  const background = get(backgroundAtom);
  const source = background === null ? null : showingPlaylist(background).source;
  return source?.kind === "image" ? source.rotationMinutes : null;
});

/** The time, moved forward at each rotation and when the app comes back to the foreground. */
const clockAtom = Atom.make((get) => {
  const minutes = get(rotationMinutesAtom);
  if (minutes === null) return 0;
  const interval = minutes * 60_000;
  let timer: ReturnType<typeof setTimeout>;
  const schedule = () => {
    timer = setTimeout(tick, interval - (Date.now() % interval));
  };
  const tick = () => {
    clearTimeout(timer);
    get.setSelf(Date.now());
    schedule();
  };
  schedule();
  const stop = onAppStateChange((state) => {
    if (state === "active") tick();
    else clearTimeout(timer);
  });
  get.addFinalizer(() => {
    clearTimeout(timer);
    stop();
  });
  return Date.now();
});

/** Reads the synced folders again, for when access to photos may have changed. */
export const rereadFolders = () => appAtomRegistry.refresh(clockAtom);

const folderReadAtom = Atom.family((folderId: string) =>
  Atom.make((get) => {
    get(clockAtom);
    return Effect.promise(async () => {
      const read = await phonePhotos().folders(folderId);
      return read && { title: read[0]?.title ?? "", photos: read[0]?.photos ?? [] };
    });
  }),
);

/** A synced folder as last read, `undefined` without access to photos; null until the first read. */
export const folderAtom = Atom.family((folderId: string) =>
  Atom.make((get) => Option.getOrNull(AsyncResult.value(get(folderReadAtom(folderId))))),
);

/** What a playlist rotates through, reading its folders as needed. */
export const playlistPicturesAtom = Atom.family((playlistId: string) =>
  Atom.make((get) => {
    const playlist = get(backgroundAtom)?.playlists.find(({ id }) => id === playlistId);
    if (playlist === undefined) return null;
    return picturesOf(playlist, {
      storedUri: storedPicture,
      folder: (folderId) =>
        (get(folderAtom(folderId))?.photos ?? []).map((uri): PhonePicture => ({ id: uri, uri })),
    });
  }),
);

/** Previous and next steps, forgotten on a restart, so every client lands back on the same clock. */
const stepsAtom = Atom.make(0).pipe(Atom.keepAlive);

export const stepPicture = (delta: 1 | -1) =>
  appAtomRegistry.set(stepsAtom, appAtomRegistry.get(stepsAtom) + delta);

const pictureAt = (pick: typeof currentBackgroundImageId) =>
  Atom.make((get): PhonePicture | null => {
    const background = get(shownBackgroundAtom);
    if (background === null) return null;
    const playlist = get(playlistPicturesAtom(showingPlaylist(background).id));
    const id = playlist && pick(playlist.source, get(clockAtom), get(stepsAtom));
    return (id && playlist?.pictures.get(id)) || null;
  });
export const currentPictureAtom = pictureAt(currentBackgroundImageId);
const upcomingPictureAtom = pictureAt(upcomingBackgroundImageId);

const measureAtom = Atom.family((uri: string) =>
  Atom.make(Effect.promise(() => measurePicture(uri))).pipe(Atom.keepAlive),
);

/** The current picture's tone and seed; null while it's measured. */
export const currentMeasureAtom = Atom.make((get) => {
  // Measured ahead, so the next picture arrives with its look and colors known.
  const upcoming = get(upcomingPictureAtom);
  if (upcoming !== null) get(measureAtom(upcoming.uri));
  const current = get(currentPictureAtom);
  return current && Option.getOrNull(AsyncResult.value(get(measureAtom(current.uri))));
});

/** The Material seed to theme the app from; null when its colors don't come from a picture. */
export const pictureSeedAtom = Atom.make((get) => {
  const background = get(shownBackgroundAtom);
  const current = get(currentPictureAtom);
  if (background === null || !background.dynamicTheme || current === null) return null;
  return background.sourceColors[current.id] ?? get(currentMeasureAtom)?.seed ?? null;
});
