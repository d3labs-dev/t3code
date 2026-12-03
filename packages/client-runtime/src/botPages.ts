import { parseMarkdownFileLink } from "@t3tools/shared/markdownLinks";
import { fileBasename } from "@t3tools/shared/path";

const PAGE_EXTENSION = /\.html?$/i;

/** The page's file name when `href` links a Bot page, else null. */
export function botPageFileName(href: string): string | null {
  const target = parseMarkdownFileLink(href);
  return target !== null && target.line === undefined && PAGE_EXTENSION.test(target.path)
    ? fileBasename(target.path)
    : null;
}
