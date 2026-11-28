import { msg } from "gt-react-native";

export const NAVIGATION_TAB_ORDER = ["bots", "threads", "pullRequests", "issues", "usage"] as const;
/** Built, but left out of the tab bar while workflows are a soft launch on web. */
type UnlistedTab = "workflows";
export type NavigationTab = (typeof NAVIGATION_TAB_ORDER)[number] | UnlistedTab;

const SHARED_SLOT_TABS = ["pullRequests", "issues"] as const;
export type SharedSlotTab = (typeof SHARED_SLOT_TABS)[number];

export function isSharedSlotTab(value: unknown): value is SharedSlotTab {
  return SHARED_SLOT_TABS.some((tab) => tab === value);
}

/**
 * Pull requests and issues share one slot in the tab bar. The open one holds it, or else the one
 * opened last, unless the user hid it; this returns the other, which the bar leaves out.
 */
export function sharedSlotAbsentee(
  selected: NavigationTab,
  last: unknown,
  hidden: readonly NavigationTab[] = [],
): SharedSlotTab {
  const holder = isSharedSlotTab(selected) ? selected : last === "issues" ? last : "pullRequests";
  const other = holder === "issues" ? "pullRequests" : "issues";
  return hidden.includes(holder) ? holder : other;
}

export function navigationCustomizationAvailable(
  registeredSections: number = NAVIGATION_TAB_ORDER.length - 1,
) {
  return registeredSections > 3;
}

/** The sections the user hid, which apply once customization is available. */
export function userHiddenNavigationTabs(saved?: readonly unknown[]) {
  return navigationCustomizationAvailable() ? resolveHiddenNavigationTabs(saved) : [];
}

/** The sections the bar leaves out: the user's hidden ones and the shared slot's absentee. */
export function hiddenFromNavigationBar(
  saved: readonly unknown[] | undefined,
  selected: NavigationTab,
  sharedSlotTab: unknown,
): readonly NavigationTab[] {
  const hidden = userHiddenNavigationTabs(saved);
  return [...hidden, sharedSlotAbsentee(selected, sharedSlotTab, hidden)];
}

/** Hidden pull requests open from a button in the Threads header, so Threads stands in for them. */
function hiddenTabHost(tab: NavigationTab): NavigationTab | undefined {
  return tab === "pullRequests" ? "threads" : undefined;
}

export const NAVIGATION_TAB_LABELS: Readonly<Record<NavigationTab, string>> = {
  bots: msg("Bots", { $context: "navigation tab, persistent named agents" }),
  threads: msg("Threads", { $context: "navigation tab, list of chat threads" }),
  pullRequests: msg("Pulls", { $context: "navigation tab, pull requests" }),
  issues: msg("Issues", { $context: "navigation tab, issues from an issue tracker" }),
  workflows: msg("Workflows", { $context: "navigation tab, durable workflow runs" }),
  usage: msg("Usage", { $context: "navigation tab, provider usage limits" }),
};

function isNavigationTab(value: unknown): value is NavigationTab {
  return NAVIGATION_TAB_ORDER.some((tab) => tab === value);
}

/** Complete older preferences without losing their order or retaining removed sections. */
export function resolveNavigationTabOrder(saved?: readonly unknown[]): readonly NavigationTab[] {
  if (!saved?.length) return NAVIGATION_TAB_ORDER;
  return [...new Set([...saved.filter(isNavigationTab), ...NAVIGATION_TAB_ORDER])];
}

export function moveNavigationTab(
  saved: readonly unknown[] | undefined,
  tab: NavigationTab,
  position: number,
): readonly NavigationTab[] {
  const order = [...resolveNavigationTabOrder(saved)];
  const from = order.indexOf(tab);
  const to = Math.max(0, Math.min(order.length - 1, position));
  order.splice(from, 1);
  order.splice(to, 0, tab);
  return order;
}

export function resolveHiddenNavigationTabs(saved?: readonly unknown[]): readonly NavigationTab[] {
  return [...new Set(saved?.filter(isNavigationTab) ?? [])];
}

/** Showing a list of the shared slot again puts it in the slot, so the bar shows what came back. */
export function toggleNavigationTabVisibility(
  saved: readonly unknown[] | undefined,
  tab: NavigationTab,
) {
  const hidden = resolveHiddenNavigationTabs(saved);
  if (!hidden.includes(tab)) return { hiddenNavigationTabs: [...hidden, tab] };
  const hiddenNavigationTabs = hidden.filter((candidate) => candidate !== tab);
  return isSharedSlotTab(tab)
    ? { hiddenNavigationTabs, sharedSlotTab: tab }
    : { hiddenNavigationTabs };
}

export function enabledNavigationTabs(saved?: readonly unknown[], hidden?: readonly unknown[]) {
  const excluded = resolveHiddenNavigationTabs(hidden);
  return resolveNavigationTabOrder(saved).filter((tab) => !excluded.includes(tab));
}

export function visibleNavigationTabs(
  saved?: readonly unknown[],
  hidden?: readonly unknown[],
  capacity = 4,
) {
  return enabledNavigationTabs(saved, hidden).slice(0, capacity);
}

export function overflowNavigationTabs(saved?: readonly unknown[], hidden?: readonly unknown[]) {
  return enabledNavigationTabs(saved, hidden).slice(4);
}

export function selectedNavigationTab(
  saved: readonly unknown[] | undefined,
  selected: NavigationTab,
  settingsOpen: boolean,
  hidden?: readonly unknown[],
  capacity = 4,
): NavigationTab | "settings" {
  if (settingsOpen) return "settings";
  const visible = visibleNavigationTabs(saved, hidden, capacity);
  if (visible.includes(selected)) return selected;
  const host = hidden?.includes(selected) ? hiddenTabHost(selected) : undefined;
  return host && visible.includes(host) ? host : "settings";
}

export function resolveSelectedNavigationTab(
  saved: readonly unknown[] | undefined,
  hidden: readonly unknown[] | undefined,
  selected: NavigationTab,
) {
  const enabled = enabledNavigationTabs(saved, hidden);
  const host = hiddenTabHost(selected);
  return enabled.includes(selected) || (host && enabled.includes(host)) ? selected : enabled[0];
}
