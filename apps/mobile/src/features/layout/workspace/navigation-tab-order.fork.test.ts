import { describe, expect, it } from "vite-plus/test";
import {
  effectiveHiddenNavigationTabs,
  resolveSelectedNavigationTab,
} from "./navigation-tab-order";

describe("navigation tab order", () => {
  it("moves off Pull requests once the user hides them", () => {
    const hidden = effectiveHiddenNavigationTabs(["pullRequests"], "pullRequests", "pullRequests");
    expect(resolveSelectedNavigationTab(undefined, hidden, "pullRequests")).toBe("bots");
  });
});
