import { PhoneBackground } from "@t3tools/contracts/customBackground";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { droppedImageIds, edit, picturesOf, showingPlaylist } from "./phoneBackground.ts";

const decodePhoneBackground = Schema.decodeUnknownSync(PhoneBackground);

const background: PhoneBackground = {
  playlists: [
    {
      id: "phone",
      name: "Phone",
      source: {
        kind: "image",
        imageIds: ["a".repeat(64)],
        rotationMinutes: 10,
        order: "sequential",
        transition: "fade",
      },
      filter: { kind: "none" },
      fade: 83,
      fadeHeight: 76,
      fadeSoftness: 30,
      opacity: 75,
      blur: 0,
      brightnessAdapt: 0,
      folders: [],
      createdAt: "2026-09-22T00:00:00.000Z",
    },
  ],
  activePlaylistId: "phone",
  dynamicTheme: true,
  sourceColors: {},
};

describe("editing the phone's playlists", () => {
  const first = "1".repeat(64);
  const second = "2".repeat(64);
  const createdAt = "2026-09-23T00:00:00.000Z";

  it("starts the first playlist from photos and shows it", () => {
    const started = edit(null, {
      kind: "add-playlist",
      id: "photos",
      name: "Photos",
      pictures: [
        { imageId: first, sourceColor: 7 },
        { imageId: second, sourceColor: null },
      ],
      albumIds: [],
      createdAt,
    })!;
    expect(started.activePlaylistId).toBe("photos");
    expect(showingPlaylist(started).source).toMatchObject({ imageIds: [first, second] });
    expect(started.sourceColors).toEqual({ [first]: 7 });
    expect(showingPlaylist(started)).toMatchObject({ opacity: 20, brightnessAdapt: 100 });
  });

  it("adds folder playlists next to each other and switches between them", () => {
    const one = edit(background, {
      kind: "add-playlist",
      id: "w1",
      name: "Wallpapers",
      pictures: [],
      albumIds: ["11"],
      createdAt,
    })!;
    const two = edit(one, {
      kind: "add-playlist",
      id: "w2",
      name: "Wallpapers",
      pictures: [],
      albumIds: ["22"],
      createdAt,
    })!;
    expect(two.playlists.map((playlist) => playlist.name)).toEqual([
      "Phone",
      "Wallpapers",
      "Wallpapers 2",
    ]);
    expect(showingPlaylist(two).folders).toEqual([{ path: "22", imageIds: [] }]);
    expect(showingPlaylist(edit(two, { kind: "show-playlist", playlistId: "w1" })!).id).toBe("w1");
    expect(edit(two, { kind: "show-playlist", playlistId: "missing" })).toEqual(two);
    expect(decodePhoneBackground(two)).toEqual(two);
  });

  it("rejects a stored background whose active playlist is gone", () => {
    expect(() => decodePhoneBackground({ ...background, activePlaylistId: "gone" })).toThrow();
  });

  it("edits only the showing playlist", () => {
    const two = edit(background, {
      kind: "add-playlist",
      id: "w1",
      name: "Wallpapers",
      pictures: [],
      albumIds: ["11"],
      createdAt,
    })!;
    const added = edit(two, {
      kind: "add-pictures",
      pictures: [{ imageId: second, sourceColor: 2 }],
    })!;
    expect(showingPlaylist(added).source).toMatchObject({ imageIds: [second] });
    expect(added.playlists[0]?.source).toMatchObject({ imageIds: ["a".repeat(64)] });
    const linked = edit(added, { kind: "link-folder", albumId: "33" })!;
    expect(showingPlaylist(linked).folders.map((folder) => folder.path)).toEqual(["11", "33"]);
    expect(edit(linked, { kind: "link-folder", albumId: "33" })).toEqual(linked);
  });

  it("drops an emptied playlist, falls back to another, and clears with the last", () => {
    const two = edit(background, {
      kind: "add-playlist",
      id: "w1",
      name: "Wallpapers",
      pictures: [],
      albumIds: ["11"],
      createdAt,
    })!;
    const unlinked = edit(two, { kind: "unlink-folder", albumId: "11" });
    expect(unlinked?.playlists.map((playlist) => playlist.id)).toEqual(["phone"]);
    expect(unlinked?.activePlaylistId).toBe("phone");
    expect(edit(unlinked, { kind: "remove-picture", imageId: "a".repeat(64) })).toBeNull();
  });

  it("keeps a picture another playlist still shows", () => {
    const shared = edit(
      { ...background, sourceColors: { ["a".repeat(64)]: 5 } },
      { kind: "add-playlist", id: "copy", name: "Copy", pictures: [], albumIds: ["11"], createdAt },
    );
    const both = edit(shared, {
      kind: "add-pictures",
      pictures: [{ imageId: "a".repeat(64), sourceColor: 5 }],
    });
    const withoutCopy = edit(both, { kind: "delete-playlist", playlistId: "copy" });
    expect(droppedImageIds(both, withoutCopy)).toEqual([]);
    expect(withoutCopy?.sourceColors).toEqual({ ["a".repeat(64)]: 5 });
    const gone = edit(withoutCopy, { kind: "delete-playlist", playlistId: "phone" });
    expect(gone).toBeNull();
    expect(droppedImageIds(withoutCopy, gone)).toEqual(["a".repeat(64)]);
  });

  it("renames a playlist and ignores a blank name", () => {
    expect(
      edit(background, { kind: "rename-playlist", playlistId: "phone", name: "  Beach  " })
        ?.playlists[0]?.name,
    ).toBe("Beach");
    expect(edit(background, { kind: "rename-playlist", playlistId: "phone", name: "   " })).toEqual(
      background,
    );
  });

  it("rotates through a playlist's pictures, then each folder's photos as read", () => {
    const linked = edit(background, { kind: "link-folder", albumId: "camera" })!;
    const playlist = picturesOf(showingPlaylist(linked), {
      storedUri: (imageId) => `file:///stored/${imageId}.webp`,
      folder: (albumId) =>
        albumId === "camera" ? [{ id: "41", uri: "file:///DCIM/Camera/41.jpg" }] : [],
    });
    expect(playlist.source).toMatchObject({
      imageIds: ["a".repeat(64), "41"],
      rotationMinutes: 10,
    });
    expect(playlist.pictures.get("41")?.uri).toBe("file:///DCIM/Camera/41.jpg");
  });
});
