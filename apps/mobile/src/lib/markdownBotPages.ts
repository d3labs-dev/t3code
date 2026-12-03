import type { PhrasingContent } from "mdast";
import { unified } from "unified";
import remarkParse from "remark-parse";
import { botPageFileName } from "@t3tools/client-runtime/bot-pages";

import { splitLeadingBom } from "./markdownDocument";

export type BotPageMarkdownSegment =
  | { readonly kind: "markdown"; readonly markdown: string; readonly sourceOffset: number }
  | {
      readonly kind: "bot-page";
      readonly title: string;
      readonly href: string;
      readonly fileName: string;
      readonly sourceOffset: number;
    };

const parser = unified().use(remarkParse);

function plainText(node: PhrasingContent): string {
  if ("value" in node) return node.value;
  return "children" in node ? node.children.map(plainText).join("") : "";
}

/** Splits out each top-level paragraph that holds nothing but a link to a Bot page. */
export function splitBotPageMarkdown(markdown: string): ReadonlyArray<BotPageMarkdownSegment> {
  if (!/\.html?/i.test(markdown)) return [{ kind: "markdown", markdown, sourceOffset: 0 }];

  const [bom] = splitLeadingBom(markdown);
  const segments: BotPageMarkdownSegment[] = [];
  let cursor = 0;
  for (const node of parser.parse(markdown).children) {
    if (node.type !== "paragraph" || node.children.length !== 1) continue;
    const [link] = node.children;
    if (link?.type !== "link") continue;
    const fileName = botPageFileName(link.url);
    const title = plainText(link).trim();
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (!fileName || !title || start === undefined || end === undefined) continue;
    if (bom.length + start > cursor) {
      segments.push({
        kind: "markdown",
        markdown: markdown.slice(cursor, bom.length + start),
        sourceOffset: cursor,
      });
    }
    segments.push({
      kind: "bot-page",
      title,
      href: link.url,
      fileName,
      sourceOffset: bom.length + start,
    });
    cursor = bom.length + end;
  }
  if (segments.length === 0) return [{ kind: "markdown", markdown, sourceOffset: 0 }];
  if (cursor < markdown.length) {
    segments.push({ kind: "markdown", markdown: markdown.slice(cursor), sourceOffset: cursor });
  }
  return segments;
}
