import { parseMarkdownFileLink } from "@t3tools/shared/markdownLinks";

const PAGE_EXTENSION = /\.html?$/i;

export function isBotPageHref(href: string): boolean {
  const target = parseMarkdownFileLink(href);
  return target !== null && target.line === undefined && PAGE_EXTENSION.test(target.path);
}
