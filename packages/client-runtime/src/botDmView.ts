import type { OrchestrationV2TurnItem, RunId } from "@t3tools/contracts";
import { isBotNoReplyMessage } from "@t3tools/shared/botProactive";

import { type BotHandoffMessage, parseBotHandoffMessage } from "./botHandoffMessage.ts";

type TurnItemOf<Type extends OrchestrationV2TurnItem["type"]> = Extract<
  OrchestrationV2TurnItem,
  { readonly type: Type }
>;

/** The parts of a turn item that say what it touched; any full turn item fits. */
export type BotDmWorkItem =
  | Pick<TurnItemOf<"file_change">, "type" | "fileName" | "changes">
  | Pick<TurnItemOf<"command_execution">, "type" | "input">
  | {
      readonly type: Exclude<OrchestrationV2TurnItem["type"], "file_change" | "command_execution">;
    };

export type BotDmEntry =
  | {
      readonly kind: "message";
      readonly id: string;
      readonly message: {
        readonly role: string;
        readonly text: string;
        readonly runId: RunId | null;
        readonly streaming: boolean;
        readonly createdBy?: string | undefined;
      };
    }
  | {
      readonly kind: "work";
      readonly id: string;
      readonly runId: RunId | null;
      readonly item: BotDmWorkItem | null;
    };

/**
 * A settled turn the user started, or any turn a peer Bot or coding thread started, folded behind
 * one row of the Bot's DM. The Bot's final message stays outside the fold unless it is NO_REPLY.
 */
export type BotDmTurn = {
  readonly runId: RunId;
  readonly replyEntryId: string | null;
  /** Everything the row hides until it is expanded, own-folder edits included. */
  readonly foldedEntryIds: ReadonlySet<string>;
  /** Tool calls and in-between messages, leaving out thinking and own-folder edits. */
  readonly stepCount: number;
} & ({ readonly kind: "user" } | { readonly kind: "peer"; readonly handoff: BotHandoffMessage });

export interface BotDmView {
  /** Shown nowhere: own-folder edits and peer messages outside any folded turn. */
  readonly hiddenEntryIds: ReadonlySet<string>;
  readonly turns: ReadonlyMap<RunId, BotDmTurn>;
}

const STEP_ITEM_TYPES: ReadonlySet<OrchestrationV2TurnItem["type"]> = new Set([
  "command_execution",
  "file_change",
  "dynamic_tool",
  "web_search",
  "file_search",
  "subagent",
]);

/**
 * A Bot thread reads as a DM between the user and the Bot: the user's messages and the Bot's
 * replies, with each turn's other steps folded behind a row. A turn the user started folds once
 * it settles and only when it has something to hide; a peer's turn folds from its first message.
 */
export function deriveBotDmView(
  entries: Iterable<BotDmEntry>,
  options: { readonly folderPath: string; readonly isLiveRun: (runId: RunId) => boolean },
): BotDmView {
  const entriesByRun = new Map<RunId, Array<BotDmEntry>>();
  const handoffByRun = new Map<RunId, BotHandoffMessage>();
  const userRunIds = new Set<RunId>();
  const userMessageIds = new Set<string>();
  const folderEditIds = new Set<string>();
  const handoffIds = new Set<string>();

  for (const entry of entries) {
    const runId = entry.kind === "message" ? entry.message.runId : entry.runId;
    if (
      entry.kind === "work" &&
      entry.item !== null &&
      isBotFolderEdit(entry.item, options.folderPath)
    ) {
      folderEditIds.add(entry.id);
    }
    if (entry.kind === "message" && entry.message.role === "user") {
      const handoff = parseBotHandoffMessage(entry.message);
      if (handoff !== null) {
        handoffIds.add(entry.id);
        if (runId !== null && !handoffByRun.has(runId)) handoffByRun.set(runId, handoff);
      } else if (entry.message.createdBy === "user") {
        userMessageIds.add(entry.id);
        if (runId !== null) userRunIds.add(runId);
      }
    }
    if (runId === null) continue;
    const runEntries = entriesByRun.get(runId);
    if (runEntries === undefined) entriesByRun.set(runId, [entry]);
    else runEntries.push(entry);
  }

  const turns = new Map<RunId, BotDmTurn>();
  for (const [runId, runEntries] of entriesByRun) {
    const handoff = userRunIds.has(runId) ? undefined : handoffByRun.get(runId);
    if (handoff === undefined && (!userRunIds.has(runId) || options.isLiveRun(runId))) continue;
    const reply = runEntries.findLast(
      (entry) => entry.kind === "message" && entry.message.role === "assistant",
    );
    const replyEntryId =
      reply?.kind === "message" &&
      !reply.message.streaming &&
      !options.isLiveRun(runId) &&
      !isBotNoReplyMessage(reply.message.text)
        ? reply.id
        : null;
    const foldedEntryIds = new Set<string>();
    let stepCount = 0;
    for (const entry of runEntries) {
      if (entry.id === replyEntryId || userMessageIds.has(entry.id)) continue;
      foldedEntryIds.add(entry.id);
      if (
        entry.kind === "message"
          ? entry.message.role === "assistant" && !isBotNoReplyMessage(entry.message.text)
          : entry.item !== null &&
            STEP_ITEM_TYPES.has(entry.item.type) &&
            !folderEditIds.has(entry.id)
      ) {
        stepCount += 1;
      }
    }
    if (foldedEntryIds.size === 0) continue;
    const turn = { runId, replyEntryId, foldedEntryIds, stepCount };
    turns.set(
      runId,
      handoff === undefined ? { ...turn, kind: "user" } : { ...turn, kind: "peer", handoff },
    );
  }

  const hiddenEntryIds = new Set<string>();
  for (const id of [...folderEditIds, ...handoffIds]) hiddenEntryIds.add(id);
  for (const turn of turns.values()) {
    for (const id of turn.foldedEntryIds) hiddenEntryIds.delete(id);
  }
  return { hiddenEntryIds, turns };
}

export function botPeerTurnSource(handoff: BotHandoffMessage): string {
  return handoff.kind === "coding_thread_update" ? handoff.title : handoff.botName;
}

/** Whether a Write, Edit or shell command changes only files inside the Bot's own folder. */
function isBotFolderEdit(item: BotDmWorkItem, folderPath: string): boolean {
  const folder = normalizePath(folderPath);
  const targets =
    item.type === "file_change"
      ? [
          item.fileName,
          ...(item.changes ?? []).flatMap((change) =>
            change.oldPath === undefined ? [change.path] : [change.path, change.oldPath],
          ),
        ].map((path) => resolvePath(folder, path))
      : item.type === "command_execution"
        ? shellWriteTargets(item.input, folder)
        : [];
  return (
    targets.length > 0 &&
    targets.every(
      (target) => target !== null && (target === folder || target.startsWith(`${folder}/`)),
    )
  );
}

type ShellToken = { readonly op: string } | { readonly word: string };

const SHELL_OPERATORS = ["&&", "||", ">>", "&>", ">&", "<<", ";", "|", "&", ">", "<"];
const WRITE_REDIRECTS: ReadonlySet<string> = new Set([">", ">>", "&>"]);
const SEGMENT_SEPARATORS: ReadonlySet<string> = new Set(["&&", "||", ";", "|", "&"]);
const DEVICE_TARGETS: ReadonlySet<string> = new Set(["/dev/null", "/dev/stdout", "/dev/stderr"]);
const OPERAND_WRITERS: ReadonlySet<string> = new Set(["tee", "touch", "rm", "rmdir", "mkdir"]);
const DESTINATION_WRITERS: ReadonlySet<string> = new Set(["mv", "cp", "ln", "install"]);

/** Enough of POSIX sh to find where a command writes: quotes, operators, heredoc bodies. */
function shellTokens(command: string): ShellToken[] {
  const tokens: ShellToken[] = [];
  const heredocDelimiters: string[] = [];
  let word: string | null = null;
  const endWord = () => {
    if (word !== null) tokens.push({ word });
    word = null;
  };
  let index = 0;
  while (index < command.length) {
    const char = command[index]!;
    if (char === "\n") {
      endWord();
      tokens.push({ op: ";" });
      index += 1;
      for (const delimiter of heredocDelimiters.splice(0)) {
        while (index < command.length) {
          const lineEnd = command.indexOf("\n", index);
          const line = command.slice(index, lineEnd === -1 ? command.length : lineEnd);
          index = lineEnd === -1 ? command.length : lineEnd + 1;
          if (line.trim() === delimiter) break;
        }
      }
      continue;
    }
    if (char === "'" || char === '"') {
      const close = command.indexOf(char, index + 1);
      const end = close === -1 ? command.length : close;
      word = (word ?? "") + command.slice(index + 1, end);
      index = end + 1;
      continue;
    }
    if (char === "\\") {
      word = (word ?? "") + (command[index + 1] ?? "");
      index += 2;
      continue;
    }
    if (/\s/.test(char)) {
      endWord();
      index += 1;
      continue;
    }
    const op = SHELL_OPERATORS.find((candidate) => command.startsWith(candidate, index));
    if (op === undefined) {
      word = (word ?? "") + char;
      index += 1;
      continue;
    }
    // `2>file` redirects a file descriptor; the digits are not an argument.
    if (op.includes(">") && word !== null && /^\d+$/.test(word)) word = null;
    endWord();
    index += op.length;
    if (op === "<<") {
      const delimiter = /^-?\s*(['"]?)([^\s'"]+)\1/.exec(command.slice(index));
      if (delimiter !== null) {
        heredocDelimiters.push(delimiter[2]!);
        index += delimiter[0].length;
      }
      continue;
    }
    tokens.push({ op });
  }
  endWord();
  return tokens;
}

/** Where a shell command writes, resolved from the Bot's folder; null where it can't tell. */
function shellWriteTargets(command: string, folder: string): Array<string | null> {
  const targets: Array<string | null> = [];
  let cwd: string | null = folder;
  let segment: ShellToken[] = [];
  const endSegment = () => {
    const words: string[] = [];
    for (let index = 0; index < segment.length; index += 1) {
      const token = segment[index]!;
      if ("word" in token) {
        words.push(token.word);
        continue;
      }
      const next = segment[index + 1];
      if (next === undefined || !("word" in next)) continue;
      index += 1;
      if (WRITE_REDIRECTS.has(token.op) && !DEVICE_TARGETS.has(next.word)) {
        targets.push(resolvePath(cwd, next.word));
      }
    }
    segment = [];
    const [program, ...args] = words;
    if (program === undefined) return;
    const name = program.slice(program.lastIndexOf("/") + 1);
    const operands = args.filter((arg) => !arg.startsWith("-"));
    if (name === "cd") {
      cwd = operands[0] === undefined ? null : resolvePath(cwd, operands[0]);
      return;
    }
    const inPlace =
      (name === "sed" || name === "perl") &&
      args.some((arg) => arg === "--in-place" || /^-[a-zA-Z]*i/.test(arg));
    const written = inPlace
      ? operands.slice(1)
      : OPERAND_WRITERS.has(name)
        ? operands
        : DESTINATION_WRITERS.has(name)
          ? operands.slice(-1)
          : [];
    for (const operand of written) targets.push(resolvePath(cwd, operand));
  };
  for (const token of shellTokens(command)) {
    if ("op" in token && SEGMENT_SEPARATORS.has(token.op)) endSegment();
    else segment.push(token);
  }
  endSegment();
  return targets;
}

function normalizePath(path: string): string {
  const parts: string[] = [];
  for (const part of path.replaceAll("\\", "/").split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `/${parts.join("/")}`;
}

function resolvePath(cwd: string | null, path: string): string | null {
  if (path.startsWith("~") || path.includes("$") || path.includes("`")) return null;
  if (path.startsWith("/")) return normalizePath(path);
  return cwd === null ? null : normalizePath(`${cwd}/${path}`);
}
