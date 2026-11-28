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

/** A turn a peer Bot or coding thread started, folded into one row of the Bot's DM. */
export interface BotPeerTurn {
  readonly runId: RunId;
  /** The peer's message that started the turn; the folded row takes its place. */
  readonly anchorEntryId: string;
  readonly handoff: BotHandoffMessage;
  /** The Bot's last word in the turn, shown under the row because it reads as a DM. */
  readonly replyEntryId: string | null;
  /** Everything the row hides until it is expanded, the anchor included. */
  readonly foldedEntryIds: ReadonlySet<string>;
  readonly stepCount: number;
}

export interface BotDmView {
  /** Never shown in the DM: the Bot's edits to its own folder and peer messages inside your turns. */
  readonly hiddenEntryIds: ReadonlySet<string>;
  readonly peerTurns: ReadonlyMap<RunId, BotPeerTurn>;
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
 * A Bot thread reads as a DM between the user and the Bot. Turns the user started keep their
 * messages and replies; a turn a peer Bot or coding thread started folds behind one row, with the
 * Bot's final message below it unless that message is NO_REPLY. Nothing is removed from the thread.
 */
export function deriveBotDmView(
  entries: Iterable<BotDmEntry>,
  options: { readonly folderPath: string; readonly isLiveRun: (runId: RunId) => boolean },
): BotDmView {
  const hiddenEntryIds = new Set<string>();
  const entriesByRun = new Map<RunId, Array<BotDmEntry>>();
  const triggerByRun = new Map<RunId, { entryId: string; handoff: BotHandoffMessage }>();
  const userRunIds = new Set<RunId>();
  const handoffEntries: Array<{ readonly id: string; readonly runId: RunId | null }> = [];

  for (const entry of entries) {
    if (entry.kind === "work" && entry.item !== null) {
      if (isBotFolderEdit(entry.item, options.folderPath)) {
        hiddenEntryIds.add(entry.id);
        continue;
      }
    }
    const runId = entry.kind === "message" ? entry.message.runId : entry.runId;
    if (entry.kind === "message" && entry.message.role === "user") {
      const handoff = parseBotHandoffMessage(entry.message);
      if (handoff !== null) {
        handoffEntries.push({ id: entry.id, runId });
        if (runId !== null && !triggerByRun.has(runId)) {
          triggerByRun.set(runId, { entryId: entry.id, handoff });
        }
      } else if (runId !== null && entry.message.createdBy === "user") {
        userRunIds.add(runId);
      }
    }
    if (runId === null) continue;
    const runEntries = entriesByRun.get(runId);
    if (runEntries === undefined) entriesByRun.set(runId, [entry]);
    else runEntries.push(entry);
  }

  const peerTurns = new Map<RunId, BotPeerTurn>();
  for (const [runId, trigger] of triggerByRun) {
    if (userRunIds.has(runId)) continue;
    const runEntries = entriesByRun.get(runId) ?? [];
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
      if (entry.id === replyEntryId) continue;
      foldedEntryIds.add(entry.id);
      if (
        entry.kind === "message"
          ? entry.message.role === "assistant" && !isBotNoReplyMessage(entry.message.text)
          : entry.item !== null && STEP_ITEM_TYPES.has(entry.item.type)
      ) {
        stepCount += 1;
      }
    }
    peerTurns.set(runId, {
      runId,
      anchorEntryId: trigger.entryId,
      handoff: trigger.handoff,
      replyEntryId,
      foldedEntryIds,
      stepCount,
    });
  }
  for (const { id, runId } of handoffEntries) {
    if (runId === null || !peerTurns.has(runId)) hiddenEntryIds.add(id);
  }
  return { hiddenEntryIds, peerTurns };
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
