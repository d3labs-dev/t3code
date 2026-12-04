import { describe, expect, it } from "vite-plus/test";

import { splitBotPageMarkdown } from "./markdownBotPages";

const PAGE = "/home/user/.t3/userdata/bots/b1/pages/vendor-comparison.html";

describe("splitBotPageMarkdown", () => {
  it("splits a paragraph that only links a page out of the reply", () => {
    const markdown = `Done.\n\n[Vendor comparison](${PAGE})\n\nAcme wins on price.`;
    expect(splitBotPageMarkdown(markdown)).toEqual([
      { kind: "markdown", markdown: "Done.\n\n", sourceOffset: 0 },
      {
        kind: "bot-page",
        title: "Vendor comparison",
        href: PAGE,
        fileName: "vendor-comparison.html",
        sourceOffset: 7,
      },
      {
        kind: "markdown",
        markdown: "\n\nAcme wins on price.",
        sourceOffset: markdown.indexOf("\n\nAcme"),
      },
    ]);
  });

  it.each([
    ["a link inside a sentence", `See [Vendor comparison](${PAGE}) for details.`],
    ["two links in one paragraph", `[One](${PAGE}) [Two](${PAGE})`],
    ["a link in a list item", `- [Vendor comparison](${PAGE})`],
    ["a link in a code fence", "```\n[Vendor comparison](" + PAGE + ")\n```"],
    ["a web page", "[Vendor comparison](https://example.com/vendor-comparison.html)"],
  ])("keeps %s as markdown", (_, markdown) => {
    expect(splitBotPageMarkdown(markdown)).toEqual([
      { kind: "markdown", markdown, sourceOffset: 0 },
    ]);
  });
});
