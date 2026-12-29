import { useAtomValue } from "@effect/atom-react";
import { showingPlaylist } from "@t3tools/shared/phoneBackground";
import { msg } from "gt-i18n";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  GestureRecognizerState,
  PanGestureRecognizer,
  TapGestureRecognizer,
  useRootContext,
  View,
} from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { SingleScreenStack } from "../../navigation/createSheetSplitNavigator.tsx";
import {
  PresentedGroup,
  useViewControllerSize,
} from "../../navigation/createSheetStackNavigator.tsx";
import { preferencesAtom, savePreferences } from "../../state/preferences.ts";
import { Icon } from "../../ui/Icon.tsx";
import { useSafeAreaEdges } from "../../ui/safeArea.ts";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ToggleRow } from "../settings/controls.tsx";
import { usePhoneBackground } from "./phoneBackground.ts";
import { PhoneBackgroundLook, PlaylistMenu } from "./PhoneBackgroundControls.tsx";

const BUTTON_SIZE = 44;
const EDGE_GAP = 12;
const between = (low: number, value: number, high: number) => Math.max(low, Math.min(value, high));

/** A button over every screen that opens the background's look controls. It stays where it's dragged. */
export function PhoneBackgroundQuickAdjust() {
  const m = useMessages();
  const background = usePhoneBackground();
  const quickAdjust = useAtomValue(preferencesAtom, (saved) => saved.phoneBackgroundQuickAdjust);
  const enabled = useAtomValue(preferencesAtom, (saved) => saved.phoneBackgroundEnabled);
  const [open, setOpen] = useState(false);
  if (!quickAdjust || background === null) return null;
  return (
    <>
      <QuickAdjustButton onPress={() => setOpen(true)} />
      {open ? (
        <PresentedGroup
          presentation="undimmedSheet"
          detents={[0.6]}
          onDismiss={() => setOpen(false)}
        >
          <SingleScreenStack
            title={m(msg({ context: "settings page title, phone wallpaper" })`Background`)}
            headerShown
          >
            <ScrollPage paddingHorizontal={16} paddingBottom={24}>
              <PhoneBackgroundLook playlist={showingPlaylist(background)}>
                <ToggleRow
                  title={m(msg("Show background"))}
                  value={enabled}
                  onChange={(value) => void savePreferences({ phoneBackgroundEnabled: value })}
                />
                <PlaylistMenu background={background} />
              </PhoneBackgroundLook>
            </ScrollPage>
          </SingleScreenStack>
        </PresentedGroup>
      ) : null}
    </>
  );
}

function QuickAdjustButton(props: { readonly onPress: () => void }) {
  const theme = useTheme();
  const saved = useAtomValue(preferencesAtom, (all) => all.phoneBackgroundQuickAdjustPosition);
  const window = useViewControllerSize(useRootContext());
  const insets = useSafeAreaEdges(["top", "bottom"]);
  const place = (x: number, y: number) => ({
    x: between(EDGE_GAP, x, window.width - BUTTON_SIZE - EDGE_GAP),
    y: between(insets.top + EDGE_GAP, y, window.height - insets.bottom - BUTTON_SIZE - EDGE_GAP),
  });
  const rest = place(saved.x * window.width, saved.y * window.height);
  const latest = useRef({ rest, place, window, onPress: props.onPress });
  useLayoutEffect(() => {
    latest.current = { rest, place, window, onPress: props.onPress };
  });
  const gestureRecognizers = useMemo(() => {
    const tap = new TapGestureRecognizer();
    tap.onTap = () => latest.current.onPress();
    const pan = new PanGestureRecognizer();
    let start = latest.current.rest;
    pan.onPan = (recognizer, view) => {
      const { rest: from, place: placed, window: size } = latest.current;
      if (recognizer.state === GestureRecognizerState.Began) start = from;
      const moved = recognizer.translation(view);
      const { x, y } = placed(start.x + moved.x, start.y + moved.y);
      view.setTranslation(x, y, 0);
      const { state } = recognizer;
      if (state === GestureRecognizerState.Ended || state === GestureRecognizerState.Cancelled) {
        void savePreferences({
          phoneBackgroundQuickAdjustPosition: { x: x / size.width, y: y / size.height },
        });
      }
    };
    return [tap, pan];
  }, []);
  if (window.width === 0) return null;
  return (
    <View
      gestureRecognizers={gestureRecognizers}
      layout={{
        position: "absolute",
        top: 0,
        left: 0,
        width: BUTTON_SIZE,
        height: BUTTON_SIZE,
        alignItems: "center",
        justifyContent: "center",
        borderWidth: 1,
      }}
      style={{
        background: theme.sheetSolid,
        borderColor: theme.placeholder,
        cornerRadius: BUTTON_SIZE / 2,
        translateX: rest.x,
        translateY: rest.y,
      }}
    >
      <Icon name="slider.horizontal.3" size={20} color={theme.icon} />
    </View>
  );
}
