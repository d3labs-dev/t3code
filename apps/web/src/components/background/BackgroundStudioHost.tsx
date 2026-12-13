import { useLocation, useRouterState, useNavigate } from "@tanstack/react-router";
import { useEffect, useRef } from "react";

import {
  backgroundStudioChatPath,
  backgroundStudioNavAction,
  isBackgroundStudioDismissPath,
} from "~/customBackground/backgroundStudioNavigation";
import {
  closeBackgroundStudio,
  useBackgroundStudioOpen,
} from "~/customBackground/backgroundStudioStore";
import { useThemeEditorStore } from "../settings/themeEditorStore";

/**
 * Mounted above the router because the background is only visible on chat
 * surfaces: opening the studio from Settings walks back to the last thread,
 * and navigating to a page that hides the background closes it.
 */
export function BackgroundStudioHost() {
  const open = useBackgroundStudioOpen();
  const themeSession = useThemeEditorStore((store) => store.session);
  const pathname = useLocation({ select: (location) => location.pathname });
  const navigate = useNavigate();
  const chatPath = useRouterState({
    select: (state) => backgroundStudioChatPath(state.matches),
  });
  const lastChat = useRef<string | null>(null);
  const wasOpen = useRef(false);
  const returning = useRef(false);
  const dismiss = isBackgroundStudioDismissPath(pathname);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the studio in step with the router: opening off a chat navigates back to one, leaving for a page that hides the background closes it
  useEffect(() => {
    if (chatPath !== null) lastChat.current = chatPath;
    const action = backgroundStudioNavAction({
      open,
      wasOpen: wasOpen.current,
      returning: returning.current,
      pathname,
    });
    if (action === "return-to-chat") {
      returning.current = true;
      void navigate({ to: lastChat.current ?? "/" });
    } else if (action === "close") {
      returning.current = false;
      closeBackgroundStudio();
    } else if (open && !dismiss) {
      returning.current = false;
    }
    wasOpen.current = open;
  }, [chatPath, dismiss, navigate, open, pathname]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- upstream's theme editor opens without knowing the studio shares its sidebar slot, so the studio closes itself when a theme session starts
  useEffect(() => {
    if (themeSession !== null) closeBackgroundStudio();
  }, [themeSession]);

  return null;
}
