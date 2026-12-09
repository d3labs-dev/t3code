import { describe, expect, it } from "vite-plus/test";
import {
  effectiveHiddenNavigationTabs,
  navigationCustomizationAvailable,
  resolveSelectedNavigationTab,
  selectedNavigationTab,
  toggleNavigationTabVisibility,
} from "./navigation-tab-order";

describe("navigation tab order", () => {
  it("enables customization once the sections fill a phone's four places, excluding Settings", () => {
    expect(navigationCustomizationAvailable()).toBe(true);
    expect(navigationCustomizationAvailable(3)).toBe(false);
    expect(navigationCustomizationAvailable(4)).toBe(true);
  });

  it("gives the shared slot to a list the user shows again", () => {
    const shown = {
      sharedSlotTab: "issues",
      ...toggleNavigationTabVisibility(["pullRequests"], "pullRequests"),
    };
    expect(
      effectiveHiddenNavigationTabs(shown.hiddenNavigationTabs, "threads", shown.sharedSlotTab),
    ).toEqual(["issues"]);
  });

  it("opens hidden pull requests from Threads, which the bar keeps selected", () => {
    const hidden = effectiveHiddenNavigationTabs(["pullRequests"], "pullRequests", "pullRequests");
    expect(resolveSelectedNavigationTab(undefined, hidden, "pullRequests")).toBe("pullRequests");
    expect(selectedNavigationTab(undefined, "pullRequests", false, hidden)).toBe("threads");
    expect(resolveSelectedNavigationTab(undefined, [...hidden, "threads"], "pullRequests")).toBe(
      "bots",
    );
  });
});
