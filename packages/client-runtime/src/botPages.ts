import { parseMarkdownFileLink } from "@t3tools/shared/markdownLinks";

const PAGE_EXTENSION = /\.html?$/i;
const PAGES_FOLDER = "pages";

/** The page's file name when `href` links a Bot page, else null. */
export function botPageFileName(href: string): string | null {
  const target = parseMarkdownFileLink(href);
  if (target === null || target.line !== undefined) return null;
  const [folder, fileName = ""] = target.path.split(/[\\/]/).slice(-2);
  return folder === PAGES_FOLDER && PAGE_EXTENSION.test(fileName) ? fileName : null;
}
