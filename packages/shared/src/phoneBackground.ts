import {
  CUSTOM_BACKGROUND_NAME_MAX_LENGTH,
  type CustomBackgroundImageId,
  type CustomBackgroundImageSource,
  type CustomBackgroundRecord,
  type CustomBackgroundSource,
  DEFAULT_CUSTOM_BACKGROUND_BRIGHTNESS_ADAPT,
  DEFAULT_CUSTOM_BACKGROUND_ROTATION_MINUTES,
  type PhoneBackground,
} from "@t3tools/contracts/customBackground";

import {
  ADAPT_MAX_REDUCTION,
  adaptToBrightness,
  type PictureTone,
} from "./customBackgroundBrightness.ts";
import type { ThemeAppearance } from "./themePalettes.ts";

/** A picture just stored on the phone, with its Material seed when one scored. */
export interface AddedPicture {
  readonly imageId: CustomBackgroundImageId;
  readonly sourceColor: number | null;
}

/** Changes without a playlist ID apply to the playlist that is showing. */
export type PhoneBackgroundChange =
  | {
      readonly kind: "add-playlist";
      readonly id: string;
      readonly name: string;
      readonly createdAt: string;
      readonly pictures: ReadonlyArray<AddedPicture>;
      readonly albumIds: ReadonlyArray<string>;
    }
  | { readonly kind: "show-playlist"; readonly playlistId: string }
  | { readonly kind: "rename-playlist"; readonly playlistId: string; readonly name: string }
  | { readonly kind: "delete-playlist"; readonly playlistId: string }
  | { readonly kind: "add-pictures"; readonly pictures: ReadonlyArray<AddedPicture> }
  | { readonly kind: "remove-picture"; readonly imageId: CustomBackgroundImageId }
  | { readonly kind: "link-folder"; readonly albumId: string }
  | { readonly kind: "unlink-folder"; readonly albumId: string }
  | {
      readonly kind: "set-look";
      readonly look: Partial<
        Pick<
          CustomBackgroundRecord,
          "fade" | "fadeHeight" | "fadeSoftness" | "opacity" | "brightnessAdapt"
        >
      >;
    }
  | {
      readonly kind: "set-rotation";
      readonly rotation: Partial<
        Pick<CustomBackgroundImageSource, "rotationMinutes" | "order" | "transition">
      >;
    }
  | { readonly kind: "set-dynamic-theme"; readonly dynamicTheme: boolean };

// A phone screen is small and busy, so its picture starts faint behind the list.
const PHONE_BACKGROUND_LOOK = {
  fade: 55,
  fadeHeight: 100,
  fadeSoftness: 65,
  opacity: 20,
  blur: 0,
  brightnessAdapt: DEFAULT_CUSTOM_BACKGROUND_BRIGHTNESS_ADAPT,
} as const;

const NO_IMAGES: CustomBackgroundImageSource = {
  kind: "image",
  imageIds: [],
  rotationMinutes: DEFAULT_CUSTOM_BACKGROUND_ROTATION_MINUTES,
  order: "sequential",
  transition: "fade",
};

const NO_BACKGROUND: PhoneBackground = {
  playlists: [],
  activePlaylistId: "",
  dynamicTheme: true,
  sourceColors: {},
};

const unique = <T>(items: ReadonlyArray<T>): ReadonlyArray<T> => [...new Set(items)];

/** The playlist's own pictures, without its folders' photos. */
export function storedImageIds(
  playlist: CustomBackgroundRecord,
): ReadonlyArray<CustomBackgroundImageId> {
  return playlist.source.kind === "image" ? playlist.source.imageIds : [];
}

function withImageIds(
  playlist: CustomBackgroundRecord,
  imageIds: ReadonlyArray<CustomBackgroundImageId>,
): CustomBackgroundRecord {
  const source = playlist.source.kind === "image" ? playlist.source : NO_IMAGES;
  return { ...playlist, source: { ...source, imageIds: unique(imageIds) } };
}

/** The playlist showing now. */
export function showingPlaylist(background: PhoneBackground): CustomBackgroundRecord {
  // The schema rejects an active ID that names no playlist.
  return (
    background.playlists.find((playlist) => playlist.id === background.activePlaylistId) ??
    background.playlists[0]!
  );
}

function withSourceColors(
  background: PhoneBackground,
  pictures: ReadonlyArray<AddedPicture>,
): PhoneBackground["sourceColors"] {
  const scored = pictures.flatMap(({ imageId, sourceColor }) =>
    sourceColor === null ? [] : [[imageId, sourceColor] as const],
  );
  return { ...background.sourceColors, ...Object.fromEntries(scored) };
}

function uniquePlaylistName(background: PhoneBackground, base: string): string {
  const trimmed = base.trim().slice(0, CUSTOM_BACKGROUND_NAME_MAX_LENGTH - 4) || "Playlist";
  const taken = new Set(background.playlists.map((playlist) => playlist.name));
  let name = trimmed;
  for (let suffix = 2; taken.has(name); suffix += 1) name = `${trimmed} ${suffix}`;
  return name;
}

function apply(background: PhoneBackground, change: PhoneBackgroundChange): PhoneBackground {
  const withPlaylist = (
    playlistId: string,
    update: (playlist: CustomBackgroundRecord) => CustomBackgroundRecord,
  ): PhoneBackground => ({
    ...background,
    playlists: background.playlists.map((playlist) =>
      playlist.id === playlistId ? update(playlist) : playlist,
    ),
  });
  const withShowing = (update: (playlist: CustomBackgroundRecord) => CustomBackgroundRecord) =>
    withPlaylist(background.activePlaylistId, update);

  switch (change.kind) {
    case "add-playlist": {
      const playlist: CustomBackgroundRecord = {
        id: change.id,
        name: uniquePlaylistName(background, change.name),
        source: { ...NO_IMAGES, imageIds: unique(change.pictures.map(({ imageId }) => imageId)) },
        folders: unique(change.albumIds).map((path) => ({ path, imageIds: [] })),
        filter: { kind: "none" },
        ...PHONE_BACKGROUND_LOOK,
        createdAt: change.createdAt,
      };
      return {
        ...background,
        playlists: [...background.playlists, playlist],
        activePlaylistId: playlist.id,
        sourceColors: withSourceColors(background, change.pictures),
      };
    }
    case "show-playlist":
      return background.playlists.some(({ id }) => id === change.playlistId)
        ? { ...background, activePlaylistId: change.playlistId }
        : background;
    case "rename-playlist": {
      const name = change.name.trim().slice(0, CUSTOM_BACKGROUND_NAME_MAX_LENGTH);
      return name === ""
        ? background
        : withPlaylist(change.playlistId, (playlist) => ({ ...playlist, name }));
    }
    case "delete-playlist":
      return {
        ...background,
        playlists: background.playlists.filter(({ id }) => id !== change.playlistId),
      };
    case "add-pictures":
      return {
        ...withShowing((playlist) =>
          withImageIds(playlist, [
            ...storedImageIds(playlist),
            ...change.pictures.map(({ imageId }) => imageId),
          ]),
        ),
        sourceColors: withSourceColors(background, change.pictures),
      };
    case "remove-picture":
      return withShowing((playlist) =>
        withImageIds(
          playlist,
          storedImageIds(playlist).filter((id) => id !== change.imageId),
        ),
      );
    case "link-folder":
      return withShowing((playlist) =>
        playlist.folders.some(({ path }) => path === change.albumId)
          ? playlist
          : { ...playlist, folders: [...playlist.folders, { path: change.albumId, imageIds: [] }] },
      );
    case "unlink-folder":
      return withShowing((playlist) => ({
        ...playlist,
        folders: playlist.folders.filter(({ path }) => path !== change.albumId),
      }));
    case "set-look":
      return withShowing((playlist) => ({ ...playlist, ...change.look }));
    case "set-rotation":
      return withShowing((playlist) =>
        playlist.source.kind === "image"
          ? { ...playlist, source: { ...playlist.source, ...change.rotation } }
          : playlist,
      );
    case "set-dynamic-theme":
      return { ...background, dynamicTheme: change.dynamicTheme };
  }
}

/**
 * The background after a change, holding only playlists that still show
 * something and the seeds of pictures they use. Null once none are left.
 */
export function edit(
  background: PhoneBackground | null,
  change: PhoneBackgroundChange,
): PhoneBackground | null {
  const next = apply(background ?? NO_BACKGROUND, change);
  const playlists = next.playlists.filter(
    (playlist) => storedImageIds(playlist).length > 0 || playlist.folders.length > 0,
  );
  if (playlists.length === 0) return null;
  const used = new Set(playlists.flatMap(storedImageIds));
  return {
    ...next,
    playlists,
    activePlaylistId: showingPlaylist({ ...next, playlists }).id,
    sourceColors: Object.fromEntries(
      Object.entries(next.sourceColors).filter(([imageId]) => used.has(imageId)),
    ),
  };
}

/** Pictures an edit left in no playlist, so their files can go. */
export function droppedImageIds(
  before: PhoneBackground | null,
  after: PhoneBackground | null,
): ReadonlyArray<CustomBackgroundImageId> {
  const kept = new Set(after?.playlists.flatMap(storedImageIds));
  return unique(before?.playlists.flatMap(storedImageIds) ?? []).filter((id) => !kept.has(id));
}

export interface PhonePicture {
  readonly id: string;
  readonly uri: string;
}

/**
 * What a playlist rotates through: its own pictures, then each linked
 * folder's photos as last read. Folder photos are keyed by their media library ID.
 */
export function picturesOf(
  playlist: CustomBackgroundRecord,
  read: {
    readonly storedUri: (imageId: CustomBackgroundImageId) => string;
    readonly folder: (albumId: string) => ReadonlyArray<PhonePicture>;
  },
): {
  readonly source: CustomBackgroundSource;
  readonly pictures: ReadonlyMap<string, PhonePicture>;
} {
  const own = storedImageIds(playlist).map((id) => ({ id, uri: read.storedUri(id) }));
  const linked = playlist.folders.flatMap(({ path }) => read.folder(path));
  const pictures = new Map([...own, ...linked].map((picture) => [picture.id, picture]));
  const { source } = playlist;
  return {
    source: source.kind === "image" ? { ...source, imageIds: [...pictures.keys()] } : source,
    pictures,
  };
}

/** How a playlist draws the picture showing now, whose tone is null until it is measured. */
export function lookOf(
  playlist: CustomBackgroundRecord,
  tone: PictureTone | null,
  appearance: ThemeAppearance,
): Pick<CustomBackgroundRecord, "opacity" | "fade" | "fadeHeight" | "fadeSoftness"> {
  if (tone === null) return playlist;
  const maxReduction = ADAPT_MAX_REDUCTION.behindBubbles;
  return { ...playlist, ...adaptToBrightness({ ...playlist, tone, appearance, maxReduction }) };
}
