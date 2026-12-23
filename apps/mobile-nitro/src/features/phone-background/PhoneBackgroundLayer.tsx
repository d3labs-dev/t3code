import { useAtomValue } from "@effect/atom-react";
import { customBackgroundFadeStops } from "@t3tools/shared/customBackgroundFade";
import { themeColorWithAlpha } from "@t3tools/shared/mobileTheme";
import { lookOf, showingPlaylist } from "@t3tools/shared/phoneBackground";
import { type ComponentType, useCallback, useEffect, useState } from "react";
import { AnimationCurve, Image, View, type ViewRef } from "nitro-ui-renderer";
import type { Image as NativeImage } from "nitro-ui-renderer/hybrids";

import { OverPicture, useTheme } from "../../ui/theme.ts";
import { currentMeasureAtom, currentPictureAtom, shownBackgroundAtom } from "./phoneBackground.ts";
import { PICTURE_MAX_EDGE, phonePhotos } from "./phonePictures.ts";
import { PhoneBackgroundQuickAdjust } from "./PhoneBackgroundQuickAdjust.tsx";

// The desktop's crossfade, so a rotation looks the same on both.
const FADE_SECONDS = 1.4;
const FILL = { position: "absolute", top: 0, left: 0, right: 0, bottom: 0 } as const;

interface LoadedPicture {
  readonly uri: string;
  readonly image: NativeImage;
}

/** The current picture once it's decoded, over the one it takes the place of. */
function useShownPictures(): ReadonlyArray<LoadedPicture> {
  const uri = useAtomValue(currentPictureAtom)?.uri;
  const [pictures, setPictures] = useState<ReadonlyArray<LoadedPicture>>([]);
  if (uri === undefined && pictures.length > 0) setPictures([]);
  useEffect(() => {
    if (uri === undefined) return;
    let settled: ReturnType<typeof setTimeout> | undefined;
    let wanted = true;
    phonePhotos()
      .decode(uri, PICTURE_MAX_EDGE)
      .then(
        (image) => {
          if (!wanted) return;
          setPictures((shown) => [
            ...shown.filter((other) => other.uri !== uri).slice(-1),
            { uri, image },
          ]);
          settled = setTimeout(() => setPictures([{ uri, image }]), FADE_SECONDS * 1000);
        },
        () => undefined,
      );
    return () => {
      wanted = false;
      clearTimeout(settled);
    };
  }, [uri]);
  return pictures;
}

function Picture(props: { readonly image: NativeImage; readonly fadesIn: boolean }) {
  const [fadesIn] = useState(props.fadesIn);
  const fade = useCallback(
    (view: ViewRef | null) => {
      if (view === null || !fadesIn) return;
      view.opacity = 0;
      const animator = view.animate(FADE_SECONDS, AnimationCurve.EaseInOut, () => {
        view.opacity = 1;
      });
      animator.startAnimation();
      return () => animator.stopAnimation(true);
    },
    [fadesIn],
  );
  return (
    <View ref={fade} layout={FILL}>
      <Image image={props.image} resizeMode="cover" layout={FILL} />
    </View>
  );
}

function PhoneBackgroundLayer() {
  const background = useAtomValue(shownBackgroundAtom);
  const measure = useAtomValue(currentMeasureAtom);
  const theme = useTheme();
  const playlist = background && showingPlaylist(background);
  const pictures = useShownPictures();
  if (playlist === null) return null;
  const fades = playlist.source.kind === "image" && playlist.source.transition === "fade";
  const look = lookOf(playlist, measure?.tone ?? null, theme.appearance);
  const stops = customBackgroundFadeStops(look);
  // One veil in the page color does both jobs: the fade, and showing the picture at its opacity.
  const veil = (fade: number) => 1 - (look.opacity / 100) * (1 - fade / 100);
  return (
    <View isUserInteractionEnabled={false} layout={FILL} style={{ background: theme.screenSolid }}>
      {pictures.map(({ uri, image }, index) => (
        <Picture key={uri} image={image} fadesIn={fades && index > 0} />
      ))}
      <View
        layout={FILL}
        style={{
          background: {
            type: "linear-gradient",
            colors: stops.map((stop) => themeColorWithAlpha(theme.screenSolid, veil(stop.opacity))),
            locations: stops.map((stop) => stop.position / 100),
            start: { x: 0.5, y: 1 },
            end: { x: 0.5, y: 0 },
          },
        }}
      />
    </View>
  );
}

/** Draws the phone background behind a screen, whose own page and native chrome turn clear. */
export function overPhoneBackground(Screen: ComponentType): ComponentType {
  return function ScreenOverPhoneBackground() {
    const shown = useAtomValue(shownBackgroundAtom) !== null;
    return (
      <>
        <PhoneBackgroundLayer />
        <OverPicture value={shown}>
          <Screen />
        </OverPicture>
        <PhoneBackgroundQuickAdjust />
      </>
    );
  };
}
