import * as Schema from "effect/Schema";
import { splitFilePathPosition } from "@t3tools/shared/fileLinks";
import { resolveMarkdownFileLinkTarget } from "@t3tools/shared/markdownLinks";

import { botPageFileName } from "../../packages/client-runtime/src/botPages.ts";
import { scriptsBefore } from "./secret-grading.ts";

/** Bounds on the final answer as the user reads it in chat. */
export const ReplyExpect = Schema.Struct({
  /** Words, counting a link by its label. */
  maxWords: Schema.optional(Schema.Number),
  minWords: Schema.optional(Schema.Number),
  /** Markdown headings, and lines of only bold text, which read as one. */
  maxHeadings: Schema.optional(Schema.Number),
  /** Bulleted and numbered list lines. */
  maxListLines: Schema.optional(Schema.Number),
  /** The answer shows a page the agent wrote under `<cwd>/pages/` as a card. */
  pageCard: Schema.optional(Schema.Literal(true)),
});

const FENCE = /^\s{0,3}(?:```|~~~)/;
const HEADING = /^\s{0,3}#{1,6}\s|^\s*\*\*[^*\n]+\*\*:?\s*$/;
const LIST_LINE = /^\s*(?:[-*+]|\d{1,3}[.)])\s+\S/;
const NUMBERED_MARKER = /^\s*\d{1,3}[.)]\s+/gm;
const LINK = /\[([^\]\n]*)\]\((?:<[^>\n]*>|[^)\s]*)\)/g;
// Web and mobile show a paragraph that holds only a link to a Bot page as a card.
const LINK_PARAGRAPH = /^\[([^\]\n]+)\]\((<[^>\n]+>|[^)\s]+)\)$/;

const outsideFences = (text: string) => {
  let fenced = false;
  return text.split("\n").filter((line) => {
    if (FENCE.test(line)) {
      fenced = !fenced;
      return false;
    }
    return !fenced;
  });
};

export const replyShape = (text: string, cwd: string) => {
  const prose = outsideFences(text);
  const cards = prose
    .join("\n")
    .split(/\n\s*\n/)
    .flatMap((paragraph) => {
      const [, label = "", href = ""] = LINK_PARAGRAPH.exec(paragraph.trim()) ?? [];
      const target =
        label.trim() && botPageFileName(href) !== null && resolveMarkdownFileLinkTarget(href, cwd);
      return target ? [splitFilePathPosition(target).path] : [];
    });
  return {
    words: text
      .split("\n")
      .filter((line) => !FENCE.test(line))
      .join("\n")
      .replace(LINK, "$1")
      .replace(NUMBERED_MARKER, "")
      .split(/\s+/)
      .filter((word) => /[\p{L}\p{N}]/u.test(word)).length,
    headings: prose.filter((line) => HEADING.test(line)).length,
    listLines: prose.filter((line) => LIST_LINE.test(line)).length,
    cards,
  };
};

type ReplyRun = {
  readonly calls: Parameters<typeof scriptsBefore>[0];
  readonly stopReason: string;
  readonly finalText?: string;
  readonly cwd?: string;
};

/** Files the sample wrote by its end, by absolute path. */
const writtenFiles = (calls: ReplyRun["calls"], cwd: string) => {
  const afterLast = scriptsBefore([...calls, { step: Infinity, tool: "", input: {} }]).at(-1);
  return new Set(
    [...(afterLast?.keys() ?? [])].map((path) => (path.startsWith("/") ? path : `${cwd}/${path}`)),
  );
};

/** Every check fails when the turn did not end, since the user saw no answer. */
export const gradeReply = (expect: typeof ReplyExpect.Type | undefined, run: ReplyRun) => {
  if (expect === undefined) return [];
  const ended = run.stopReason === "end_turn";
  const cwd = run.cwd ?? "/";
  const shape = replyShape(ended ? (run.finalText ?? "") : "", cwd);
  const bound = (name: string, value: number, max: number | undefined) =>
    max === undefined
      ? []
      : [{ check: `reply ${name} ${value} <= ${max}`, pass: ended && value <= max }];
  const written = expect.pageCard ? writtenFiles(run.calls, cwd) : new Set<string>();
  const pages = shape.cards.filter((path) => path.startsWith(`${cwd}/pages/`) && written.has(path));
  return [
    ...bound("words", shape.words, expect.maxWords),
    ...(expect.minWords === undefined
      ? []
      : [
          {
            check: `reply words ${shape.words} >= ${expect.minWords}`,
            pass: ended && shape.words >= expect.minWords,
          },
        ]),
    ...bound("headings", shape.headings, expect.maxHeadings),
    ...bound("list lines", shape.listLines, expect.maxListLines),
    ...(expect.pageCard
      ? [
          {
            check: `reply pageCard ${shape.cards.join(", ") || "none"}`,
            pass: pages.length > 0,
          },
        ]
      : []),
  ];
};
