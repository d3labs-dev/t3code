import { useAtomValue } from "@effect/atom-react";
import { msg } from "gt-react-native";
import { AsyncResult } from "effect/reactivity";
import { Platform } from "react-native";
import {
  NAVIGATION_TAB_LABELS,
  effectiveHiddenNavigationTabs,
  enabledNavigationTabs,
  resolveHiddenNavigationTabs,
  type NavigationTab,
} from "./navigation-tab-order";
import type { AppSymbolName } from "../../../components/ui/AppSymbol";
import { mobilePreferencesAtom } from "../../../state/preferences";
import { PullRequestGlyph } from "../../pull-requests/pullRequestGlyphs";
import { useSelectWorkspaceTab } from "./useSelectWorkspaceTab";
import { useWorkspaceTabsSelector } from "./WorkspaceTabsContext";
import { resolveWorkspaceTabOrder } from "./workspace-tabs-state";

export const WORKSPACE_TAB_LABELS = {
  ...NAVIGATION_TAB_LABELS,
  ...(Platform.OS === "ios"
    ? {
        threads: msg({ context: "navigation tab, list of chat threads" })`Chats`,
        pullRequests: msg({ context: "navigation tab, pull requests" })`PRs`,
      }
    : {}),
};

export const NAVIGATION_TAB_ICONS = {
  bots: "robot",
  threads: "text.bubble",
  pullRequests: PullRequestGlyph.pullRequest,
  issues: "git.issue",
  workflows: "point.3.connected.trianglepath.dotted",
  usage: "chart.bar.xaxis",
} as const satisfies Readonly<Record<NavigationTab, AppSymbolName>>;

export function useNavigationTabOrder() {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const saved = AsyncResult.isSuccess(preferences)
    ? preferences.value.navigationTabOrder
    : undefined;
  return resolveWorkspaceTabOrder(saved);
}

export function useHiddenNavigationTabs() {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const selected = useWorkspaceTabsSelector((state) => state.selectedTab) ?? "threads";
  const saved = AsyncResult.isSuccess(preferences) ? preferences.value : undefined;
  return effectiveHiddenNavigationTabs(saved?.hiddenNavigationTabs, selected, saved?.sharedSlotTab);
}

export function useUserHiddenNavigationTabs() {
  const preferences = useAtomValue(mobilePreferencesAtom);
  return resolveHiddenNavigationTabs(
    AsyncResult.isSuccess(preferences) ? preferences.value.hiddenNavigationTabs : undefined,
  );
}

/** Opens pull requests from the Threads header while the user keeps them out of the bar. */
export function useOpenHiddenPullRequests() {
  const selectTab = useSelectWorkspaceTab();
  return useUserHiddenNavigationTabs().includes("pullRequests")
    ? () => selectTab("pullRequests")
    : null;
}

export function useEnabledNavigationTabs() {
  const order = useNavigationTabOrder();
  const hidden = useHiddenNavigationTabs();
  return enabledNavigationTabs(order, hidden);
}
