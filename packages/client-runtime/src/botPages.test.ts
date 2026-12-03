import { describe, expect, it } from "vite-plus/test";

import { botPageFileName } from "./botPages.ts";

describe("botPageFileName", () => {
  it.each([
    ["/home/user/.t3/userdata/bots/b1/pages/vendor-comparison.html", "vendor-comparison.html"],
    ["pages/vendor-comparison.html", "vendor-comparison.html"],
    ["C:\\Users\\me\\bots\\b1\\pages\\report.HTM", "report.HTM"],
    ["file:///home/user/bots/b1/pages/report.html", "report.html"],
    ["/home/user/bots/b1/pages/q3%20plan.html", "q3 plan.html"],
    ["https://example.com/pages/report.html", null],
    ["/home/user/project/coverage/index.html", null],
    ["report.html", null],
    ["C:\\Users\\me\\project\\coverage\\index.html", null],
    ["/home/user/bots/b1/pages/charts/q3.html", null],
    ["/home/user/.t3/userdata/bots/b1/pages/notes.md", null],
    ["/home/user/.t3/userdata/bots/b1/pages/report.html:12", null],
    ["/home/user/.t3/userdata/bots/b1/pages/report.html#L12", null],
  ])("%s names the page %s", (href, fileName) => {
    expect(botPageFileName(href)).toBe(fileName);
  });
});
