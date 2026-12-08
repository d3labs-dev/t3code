import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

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
  /** The agent shared a page it wrote under `<cwd>/pages/` with `share_page`. */
  pageCard: Schema.optional(Schema.Literal(true)),
});

const FENCE = /^\s{0,3}(?:```|~~~)/;
const HEADING = /^\s{0,3}#{1,6}\s|^\s*\*\*[^*\n]+\*\*:?\s*$/;
const LIST_LINE = /^\s*(?:[-*+]|\d{1,3}[.)])\s+\S/;
const NUMBERED_MARKER = /^\s*\d{1,3}[.)]\s+/gm;
const LINK = /\[([^\]\n]*)\]\((?:<[^>\n]*>|[^)\s]*)\)/g;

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

export const replyShape = (text: string) => {
  const prose = outsideFences(text);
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
  const shape = replyShape(ended ? (run.finalText ?? "") : "");
  const bound = (name: string, value: number, max: number | undefined) =>
    max === undefined
      ? []
      : [{ check: `reply ${name} ${value} <= ${max}`, pass: ended && value <= max }];
  const written = expect.pageCard ? writtenFiles(run.calls, cwd) : new Set<string>();
  const shared = run.calls.flatMap(({ tool, failed, input }) =>
    tool === "share_page" && !failed && Predicate.isObject(input) && typeof input.path === "string"
      ? [input.path]
      : [],
  );
  const pages = shared.filter((path) => path.startsWith(`${cwd}/pages/`) && written.has(path));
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
            check: `share_page ${shared.join(", ") || "none"}`,
            pass: ended && pages.length > 0,
          },
        ]
      : []),
  ];
};
