import { describe, expect, it } from "vite-plus/test";

import { isBotPageHref } from "./botPages.ts";

describe("isBotPageHref", () => {
  it.each([
    ["/home/user/.t3/userdata/bots/b1/pages/vendor-comparison.html", true],
    ["pages/vendor-comparison.html", true],
    ["C:\\Users\\me\\bots\\b1\\pages\\report.HTM", true],
    ["file:///home/user/bots/b1/pages/report.html", true],
    ["https://example.com/pages/report.html", false],
    ["/home/user/.t3/userdata/bots/b1/pages/notes.md", false],
    ["/home/user/.t3/userdata/bots/b1/pages/report.html:12", false],
    ["/home/user/.t3/userdata/bots/b1/pages/report.html#L12", false],
  ])("%s is a page: %s", (href, page) => {
    expect(isBotPageHref(href)).toBe(page);
  });
});
