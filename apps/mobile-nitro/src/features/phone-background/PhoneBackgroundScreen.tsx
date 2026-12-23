import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  CUSTOM_BACKGROUND_ROTATION_MINUTE_OPTIONS,
  type CustomBackgroundImageId,
  type CustomBackgroundImageSource,
  type PhoneBackground,
} from "@t3tools/contracts/customBackground";
import {
  type AddedPicture,
  type PhoneBackgroundChange,
  showingPlaylist,
  storedImageIds,
} from "@t3tools/shared/phoneBackground";
import type { PhotoFolder } from "app-t3uikit";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Platform } from "nitro-ui-core";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Image, View } from "nitro-ui-renderer";
import { ImageLoader } from "nitro-ui-renderer/hybrids";

import { useMessages } from "../../i18n/messages.ts";
import { randomUUID } from "../../platform/native.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { preferencesAtom, savePreferences } from "../../state/preferences.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { MenuRow } from "../../ui/MenuRow.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, confirm, prompt } from "../../ui/uikit.ts";
import { ActionRow, Note, SettingsPage, ToggleRow } from "../settings/controls.tsx";
import {
  editBackground,
  folderAtom,
  rereadFolders,
  shownBackgroundAtom,
  usePhoneBackground,
} from "./phoneBackground.ts";
import { PhoneBackgroundLook, PlaylistMenu } from "./PhoneBackgroundControls.tsx";
import {
  chooseFolder,
  phonePhotos,
  photoCount,
  pickPictures,
  storedPicture,
} from "./phonePictures.ts";

const TILE = { width: 72, height: 128 } as const;

async function confirmEdit(
  change: PhoneBackgroundChange,
  text: { readonly title: string; readonly message: string; readonly confirmText: string },
) {
  if (await confirm({ ...text, destructive: true })) editBackground(change);
}

/** The rows that add photos or a synced folder, to a new playlist or the showing one. */
function AddRows(props: {
  readonly photosTitle: string;
  readonly folderTitle: string;
  readonly synced: ReadonlyArray<string>;
  readonly onPictures: (pictures: ReadonlyArray<AddedPicture>) => void;
  readonly onFolder: (folder: PhotoFolder) => void;
}) {
  const m = useMessages();
  const [busy, setBusy] = useState<"photos" | "folder" | null>(null);
  const run = async (picker: "photos" | "folder", pick: () => Promise<void>) => {
    setBusy(picker);
    await pick().catch((error: unknown) =>
      alert(m(msg("Could not read your photos")), errorDisplayMessage(error) ?? ""),
    );
    setBusy(null);
  };
  const addPhotos = async () => {
    const pictures = await pickPictures();
    if (pictures.length > 0) props.onPictures(pictures);
  };
  const addFolder = async () => {
    const folder = await chooseFolder(props.synced);
    rereadFolders();
    if (folder !== null) props.onFolder(folder);
  };
  // Rows stay tappable while busy: a picker's answer is lost when Android recreates the Activity under it.
  return (
    <>
      <ActionRow
        icon="plus"
        title={busy === "photos" ? m(msg("Adding photos…")) : props.photosTitle}
        onPress={() => void run("photos", addPhotos)}
      />
      <ActionRow
        icon="folder.badge.plus"
        title={busy === "folder" ? m(msg("Opening folders…")) : props.folderTitle}
        onPress={() => void run("folder", addFolder)}
      />
    </>
  );
}

function NewPlaylistSection() {
  const m = useMessages();
  const add = (name: string, pictures: ReadonlyArray<AddedPicture>, albumIds: string[]) =>
    editBackground({
      kind: "add-playlist",
      id: randomUUID(),
      createdAt: new Date().toISOString(),
      name,
      pictures,
      albumIds,
    });
  const photos = m(msg({ context: "default phone background playlist name" })`Photos`);
  return (
    <GroupedSection title={m(msg("New playlist"))}>
      <AddRows
        photosTitle={m(msg({ context: "new phone background playlist" })`From photos`)}
        folderTitle={m(msg({ context: "new phone background playlist" })`From a folder`)}
        synced={[]}
        onPictures={(pictures) => add(photos, pictures, [])}
        onFolder={({ id, title }) => add(title, [], [id])}
      />
    </GroupedSection>
  );
}

function PictureTile(props: { readonly imageId: CustomBackgroundImageId }) {
  const theme = useTheme();
  const m = useMessages();
  const { imageId } = props;
  const [picture] = useState(
    () => new ImageLoader(() => phonePhotos().decode(storedPicture(imageId), 2 * TILE.height)),
  );
  return (
    <Pressable
      onPress={() =>
        void confirmEdit(
          { kind: "remove-picture", imageId },
          {
            title: m(msg("Remove this picture?")),
            message: m(msg("It is removed from this playlist.")),
            confirmText: m(msg("Remove")),
          },
        )
      }
      layout={{ ...TILE, overflow: "hidden" }}
      style={{ background: theme.subtle, cornerRadius: 16 }}
    >
      <Image image={picture} resizeMode="cover" layout={TILE} />
    </Pressable>
  );
}

function FolderRow(props: { readonly folderId: string }) {
  const m = useMessages();
  const folder = useAtomValue(folderAtom(props.folderId));
  return (
    <GroupedRow
      icon="folder.fill"
      title={folder?.title || m(msg({ context: "a phone photo folder without a name" })`Folder`)}
      detail={
        folder === null
          ? ""
          : folder === undefined
            ? m(msg("Needs photo access"))
            : photoCount(folder.photos.length)
      }
      onPress={() =>
        void confirmEdit(
          { kind: "unlink-folder", albumId: props.folderId },
          {
            title: m(msg("Stop syncing this folder?")),
            message: m(msg("Its photos leave this playlist and stay on the phone.")),
            confirmText: m(msg("Stop syncing")),
          },
        )
      }
    />
  );
}

/** The showing playlist's own pictures and synced folders, and a menu to show another. */
function PlaylistSection(props: { readonly background: PhoneBackground }) {
  const m = useMessages();
  const playlist = showingPlaylist(props.background);
  const { id: playlistId, name, folders } = playlist;
  const imageIds = storedImageIds(playlist);
  const synced = folders.map(({ path }) => path);
  const rename = async () => {
    const next = await prompt({
      title: m(msg("Rename playlist")),
      initialValue: name,
      confirmText: m(msg("Rename")),
    });
    if (next !== undefined) editBackground({ kind: "rename-playlist", playlistId, name: next });
  };
  return (
    <GroupedSection title={name}>
      <PlaylistMenu background={props.background} />
      {imageIds.length === 0 ? null : (
        <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8, padding: 16 }}>
          {imageIds.map((imageId) => (
            <PictureTile key={imageId} imageId={imageId} />
          ))}
        </View>
      )}
      {synced.map((folderId) => (
        <FolderRow key={folderId} folderId={folderId} />
      ))}
      <AddRows
        photosTitle={m(msg("Add photos"))}
        folderTitle={m(msg("Sync a folder"))}
        synced={synced}
        onPictures={(pictures) => editBackground({ kind: "add-pictures", pictures })}
        onFolder={({ id }) => editBackground({ kind: "link-folder", albumId: id })}
      />
      <ActionRow icon="pencil" title={m(msg("Rename playlist"))} onPress={() => void rename()} />
      <ActionRow
        icon="trash"
        title={m(msg("Delete playlist"))}
        destructive
        onPress={() =>
          void confirmEdit(
            { kind: "delete-playlist", playlistId },
            {
              title: m(msg`Delete ${{ name }}?`),
              message: m(msg("Its pictures leave the app. Synced folders stay untouched.")),
              confirmText: m(msg("Delete")),
            },
          )
        }
      />
    </GroupedSection>
  );
}

function RotationSection(props: { readonly source: CustomBackgroundImageSource }) {
  const m = useMessages();
  const { source } = props;
  const set = (rotation: Partial<CustomBackgroundImageSource>) =>
    editBackground({ kind: "set-rotation", rotation });
  return (
    <GroupedSection
      title={m(msg({ context: "phone background section" })`Rotation`)}
      footer={m(msg("Applies once a playlist has two pictures or more."))}
    >
      <MenuRow
        title={m(msg({ context: "how often the phone background changes" })`Change every`)}
        value={source.rotationMinutes}
        choices={CUSTOM_BACKGROUND_ROTATION_MINUTE_OPTIONS.map((minutes) => ({
          value: minutes,
          label:
            minutes < 60
              ? m(msg({ context: "short duration in minutes" })`${{ minutes }} min`)
              : minutes < 1440
                ? m(msg({ context: "short duration in hours" })`${{ hours: minutes / 60 }} h`)
                : m(msg("1 day")),
        }))}
        onSelect={(rotationMinutes) => set({ rotationMinutes })}
      />
      <MenuRow
        title={m(msg({ context: "the order pictures rotate in" })`Order`)}
        value={source.order}
        choices={[
          { value: "sequential", label: m(msg({ context: "picture order" })`In order`) },
          { value: "shuffle", label: m(msg({ context: "picture order" })`Shuffle`) },
        ]}
        onSelect={(order) => set({ order })}
      />
      <MenuRow
        title={m(msg({ context: "how one picture gives way to the next" })`Transition`)}
        value={source.transition}
        choices={[
          { value: "fade", label: m(msg({ context: "picture transition" })`Fade`) },
          { value: "cut", label: m(msg({ context: "picture transition" })`Cut`) },
        ]}
        onSelect={(transition) => set({ transition })}
      />
    </GroupedSection>
  );
}

/** Everything about the phone background, opened from Appearance. */
export function PhoneBackgroundScreen() {
  const m = useMessages();
  const background = usePhoneBackground();
  const enabled = useAtomValue(preferencesAtom, (saved) => saved.phoneBackgroundEnabled);
  const quickAdjust = useAtomValue(preferencesAtom, (saved) => saved.phoneBackgroundQuickAdjust);
  const playlist = background && showingPlaylist(background);
  return (
    <SettingsPage>
      {background === null ? null : (
        <GroupedSection>
          <ToggleRow
            title={m(msg("Show background"))}
            value={enabled}
            onChange={(value) => void savePreferences({ phoneBackgroundEnabled: value })}
          />
          <ToggleRow
            title={m(msg("Colors from pictures"))}
            description={m(msg("Themes the app from the picture showing."))}
            value={background.dynamicTheme}
            onChange={(dynamicTheme) => editBackground({ kind: "set-dynamic-theme", dynamicTheme })}
          />
          <ToggleRow
            title={m(msg("Quick adjust button"))}
            description={m(msg("Tune the look and switch playlists from any screen."))}
            value={quickAdjust}
            onChange={(value) => void savePreferences({ phoneBackgroundQuickAdjust: value })}
          />
        </GroupedSection>
      )}
      {background && playlist ? (
        <>
          <PlaylistSection key={playlist.id} background={background} />
          {playlist.source.kind === "image" ? <RotationSection source={playlist.source} /> : null}
          <PhoneBackgroundLook playlist={playlist} />
        </>
      ) : null}
      <NewPlaylistSection />
    </SettingsPage>
  );
}

/** Opens the page from Appearance. */
export function PhoneBackgroundRow() {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const background = usePhoneBackground();
  const shown = useAtomValue(shownBackgroundAtom) !== null;
  if (Platform.OS !== "android") return null;
  return (
    <GroupedSection>
      <GroupedRow
        icon="photo"
        title={m(msg({ context: "settings page title, phone wallpaper" })`Background`)}
        detail={
          background === null
            ? m(msg("No pictures"))
            : shown
              ? showingPlaylist(background).name
              : m(msg({ context: "the phone background is turned off" })`Hidden`)
        }
        chevron
        onPress={() => navigation.navigate("PhoneBackground")}
      />
    </GroupedSection>
  );
}

/** Says why the theme cards change nothing while the app takes its colors from the picture. */
export function PictureThemeNote() {
  const m = useMessages();
  if (useAtomValue(shownBackgroundAtom)?.dynamicTheme !== true) return null;
  return (
    <Note>
      {m(
        msg(
          "Colors come from your background. Turn off Colors from pictures under Background to pick a theme.",
        ),
      )}
    </Note>
  );
}
