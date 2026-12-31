import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type BotId,
  type BotNotes,
  type BotRecord,
  type BotTask,
  botDocumentFits,
  type NoteEdit,
} from "@t3tools/contracts/bot";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  cardChoices,
  isCompactionCommandMessage,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  isProviderAvailable,
  isProviderTextGenerationCapable,
  type ServerProvider,
} from "@t3tools/contracts/server";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { isHumanInput } from "@t3tools/shared/botPrompts";
import { sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import {
  ACTIVE_RUN_STATUSES,
  isTerminalRunStatus,
} from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { noteReviewEvidence, noteReviewPrompt } from "./BotNoteReviewPrompt.ts";
import * as BotStore from "./BotStore.ts";

const TURNS_BETWEEN_REVIEWS = 12;
const FIRST_REVIEW_RUNS = 20;
const MAX_REVIEW_RUNS = 60;
const MAX_MESSAGE_CHARS = 4_000;
const MAX_REPORT_CHARS = 1_500;
const MAX_BRIEF_CHARS = 160;
const MAX_CHAT_CHARS = 80_000;

/** Tested on real notes. A Codex model at the same price deleted lines that were still true. */
const NOTE_REVIEW_MODELS: Readonly<
  Record<string, Pick<ModelSelection, "model" | "options"> | undefined>
> = {
  claudeAgent: { model: "claude-sonnet-5-6", options: [{ id: "effort", value: "high" }] },
  antigravity: { model: "gemini-4-neon", options: [{ id: "thought_level", value: "low" }] },
};

/** The tested model of the Bot's own provider, else of another that can run now, else null. */
export const noteReviewModel = (input: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly ownInstanceId: ProviderInstanceId;
  readonly nowMs: number;
}): ModelSelection | null => {
  const { providers, ownInstanceId, nowMs } = input;
  const choices = providers.flatMap((provider): ReadonlyArray<ModelSelection> => {
    const tested = NOTE_REVIEW_MODELS[provider.driver];
    const usable =
      tested !== undefined &&
      provider.enabled &&
      provider.installed &&
      provider.status !== "error" &&
      provider.auth.status !== "unauthenticated" &&
      isProviderAvailable(provider) &&
      isProviderTextGenerationCapable(provider) &&
      provider.models.some(({ slug }) => slug === tested.model) &&
      exhaustedUsageWindow(provider, nowMs, tested.model) === undefined;
    return usable ? [{ instanceId: provider.instanceId, ...tested }] : [];
  });
  return choices.find(({ instanceId }) => instanceId === ownInstanceId) ?? choices[0] ?? null;
};

/** Quoted reports carry "> " marks and wrapped lines, which a model's copy of them often drops. */
const comparable = (text: string) =>
  text
    .replace(/[\s>]+/g, " ")
    .trim()
    .toLowerCase();

const editedNote = (text: string, edit: NoteEdit) => {
  if (edit.old === "") return edit.new === "" ? null : `${text.trimEnd()}\n${edit.new}`.trimStart();
  const at = text.indexOf(edit.old);
  if (at === -1 || edit.old === edit.new || text.includes(edit.old, at + 1)) return null;
  const before = text.slice(0, at);
  const after = text.slice(at + edit.old.length);
  const leavesBlankLine =
    edit.new === "" && (before === "" || before.endsWith("\n")) && after.startsWith("\n");
  return before + edit.new + (leavesBlankLine ? after.slice(1) : after);
};

/** Applies the edits that hold against the notes as they read now, and drops the rest. */
export const applyNoteEdits = (
  notes: BotNotes,
  edits: ReadonlyArray<NoteEdit>,
  evidence: string,
): { readonly notes: BotNotes; readonly applied: ReadonlyArray<NoteEdit> } => {
  const source = comparable(evidence);
  const applied: Array<NoteEdit> = [];
  const current = { ...notes };
  for (const edit of edits) {
    const proof = comparable(edit.proof);
    const saved = current[edit.note];
    const next = editedNote(saved, edit);
    if (proof === "" || !source.includes(proof)) continue;
    if (next === null || !botDocumentFits(edit.note, saved, next)) continue;
    current[edit.note] = next;
    applied.push(edit);
  }
  return { notes: current, applied };
};

const isCardAnswer = (message: OrchestrationV2ConversationMessage) =>
  message.id.startsWith("card-answer:");

const minute = (time: DateTime.Utc) => `${DateTime.formatIso(time).slice(0, 16)}Z`;

const cut = (text: string, limit: number) =>
  text.length <= limit ? text : `${text.slice(0, limit).trimEnd()} [cut]`;

interface ChatEntry {
  readonly at: DateTime.Utc;
  readonly who: string;
  readonly text: string;
}

/** What a lead writes itself is hidden, so its side of the chat is what it sent and asked. */
const sentEntries = (
  name: string,
  items: ReadonlyArray<OrchestrationV2TurnItem>,
): ReadonlyArray<ChatEntry> =>
  items.flatMap((item) => {
    const at = item.startedAt ?? item.updatedAt;
    if (item.type === "user_input_request") {
      return item.questions.map(({ question }) => ({
        at,
        who: `${name} (question)`,
        text: question,
      }));
    }
    const text = item.type === "dynamic_tool" ? sentMessageFromToolItem(item) : undefined;
    return text === undefined ? [] : [{ at, who: name, text }];
  });

const messageEntries = (
  name: string,
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
  leadSinceMs: number,
): ReadonlyArray<ChatEntry> =>
  messages.flatMap((message) =>
    message.text.trim() === "" ||
    isCompactionCommandMessage(message) ||
    (message.role === "assistant" && DateTime.toEpochMillis(message.createdAt) >= leadSinceMs)
      ? []
      : [
          {
            at: message.createdAt,
            who:
              message.role === "assistant"
                ? name
                : isHumanInput(message)
                  ? "USER"
                  : isCardAnswer(message)
                    ? "USER (answer to the card)"
                    : "T3 OR ANOTHER BOT",
            text: message.text.trim(),
          },
        ],
  );

type Card = Extract<OrchestrationV2TurnItem, { readonly type: "card_request" }>;

const cardAnswer = (card: Card, answer: OrchestrationV2RuntimeRequest["card"]) => {
  if (answer === undefined) return null;
  if ("reply" in answer) return answer.reply;
  if (!("actionId" in answer)) return "(attached files)";
  const label = card.actions.find(({ id }) => id === answer.actionId)?.label ?? answer.actionId;
  const chosen = card.field === undefined ? [] : cardChoices(answer.values[card.field.name]);
  return [label, ...chosen].join(": ");
};

const cardEntries = (
  name: string,
  cards: ReadonlyArray<Card>,
  requests: ReadonlyArray<OrchestrationV2RuntimeRequest>,
): ReadonlyArray<ChatEntry> =>
  cards.flatMap((card) => {
    const request = requests.find(({ id }) => id === card.requestId);
    const answer = cardAnswer(card, request?.card);
    return [
      { at: card.startedAt ?? card.updatedAt, who: `${name} (card)`, text: card.title ?? "" },
      ...(answer === null
        ? []
        : [
            {
              at: request?.resolvedAt ?? card.updatedAt,
              who: "USER (answer to the card)",
              text: answer,
            },
          ]),
    ];
  });

/** The entries in order, without the oldest ones past the limit. */
const chatText = (entries: ReadonlyArray<ChatEntry>) => {
  const kept: Array<string> = [];
  let chars = 0;
  for (const { at, who, text } of entries.toSorted((a, b) => DateTime.Order(b.at, a.at))) {
    const line = `[${minute(at)}] ${who}: ${cut(text, MAX_MESSAGE_CHARS)}`;
    chars += line.length;
    if (chars > MAX_CHAT_CHARS) break;
    kept.push(line);
  }
  return kept.toReversed().join("\n\n");
};

const pullRequestLine = ({ url, snapshot }: ThreadPullRequestLink) =>
  snapshot === null
    ? `  PR ${url}`
    : `  PR ${url}: ${[
        snapshot.state,
        snapshot.isDraft ? "draft" : null,
        snapshot.checksState == null ? null : `checks ${snapshot.checksState}`,
        snapshot.mergeability === "mergeable"
          ? "no conflicts"
          : snapshot.mergeability === "conflicting"
            ? "conflicts"
            : null,
        snapshot.updatedAt === null ? null : `updated ${snapshot.updatedAt.slice(0, 16)}Z`,
      ]
        .filter((part) => part !== null)
        .join(", ")}`;

const taskText = (input: {
  readonly task: Pick<BotTask, "createdAt" | "closedAt"> & { readonly status: string };
  readonly target: string;
  readonly report: { readonly heading: string; readonly text: string } | null;
  readonly pullRequests: ReadonlyArray<ThreadPullRequestLink>;
}) => {
  const { task, target, report, pullRequests } = input;
  const state =
    task.closedAt === null
      ? `${task.status} since ${task.createdAt.slice(0, 16)}Z.`
      : `closed ${task.closedAt.slice(0, 16)}Z.`;
  const quoted =
    report === null
      ? ""
      : ` ${report.heading}:\n${cut(report.text, MAX_REPORT_CHARS)
          .split("\n")
          .map((line) => `  > ${line}`)
          .join("\n")}`;
  return [`- Task to ${target}: ${state}${quoted}`, ...pullRequests.map(pullRequestLine)].join(
    "\n",
  );
};

/**
 * Checks a Bot's NOW and MEMORY after every `TURNS_BETWEEN_REVIEWS` turns the user started, with
 * a small model that proposes edits. It runs outside the Bot's chat, and the Bot gets a changed
 * note with its next turn, as after any other save.
 */
export const make = Effect.gen(function* () {
  const store = yield* BotStore.BotStore;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const textGeneration = yield* TextGeneration.TextGeneration;

  const isInTurn = (threadId: ThreadId) =>
    projections
      .getThreadRecords(threadId, ["runs"], { runStatuses: [...ACTIVE_RUN_STATUSES, "queued"] })
      .pipe(Effect.map(({ runs }) => runs.length > 0));

  const readChat = Effect.fn("BotNoteReviews.readChat")(function* (
    bot: BotRecord,
    runs: ReadonlyArray<OrchestrationV2Run>,
  ) {
    const runIds = runs.map(({ id }) => id);
    const { thread, messages, turnItems } = yield* projections.getThreadRecords(
      bot.threadId,
      ["messages", "turnItems"],
      {
        messageRunIds: runIds,
        turnItemRunIds: runIds,
        turnItemTypes: ["card_request", "dynamic_tool", "user_input_request"],
      },
    );
    const cards = turnItems.filter((item) => item.type === "card_request");
    const { runtimeRequests } = yield* projections.getThreadRecords(
      bot.threadId,
      ["runtimeRequests"],
      { runtimeRequestIds: cards.map(({ requestId }) => requestId) },
    );
    const name = bot.name.toUpperCase();
    return chatText([
      ...messageEntries(
        name,
        messages,
        thread.lead == null ? Infinity : Date.parse(thread.lead.promotedAt),
      ),
      ...sentEntries(name, turnItems),
      ...cardEntries(name, cards, runtimeRequests),
    ]);
  });

  const readThread = Effect.fn("BotNoteReviews.readThread")(function* (
    task: OrchestrationV2Subagent & { readonly childThreadId: ThreadId },
  ) {
    const { thread, messages } = yield* projections.getThreadRecords(
      task.childThreadId,
      ["messages"],
      { messageRoles: ["assistant"], recentMessageLimit: 1 },
    );
    const newest = messages.at(-1);
    return taskText({
      task: {
        status: task.status,
        createdAt: DateTime.formatIso(task.startedAt ?? task.updatedAt),
        closedAt: task.completedAt === null ? null : DateTime.formatIso(task.completedAt),
      },
      target: `thread "${thread.title}" (${thread.id})`,
      report:
        newest === undefined || newest.text.trim() === ""
          ? null
          : {
              heading: `Its newest report (${minute(newest.createdAt)})`,
              text: newest.text.trim(),
            },
      pullRequests: thread.pullRequests ?? [],
    });
  });

  const readTasks = Effect.fn("BotNoteReviews.readTasks")(function* (
    bot: BotRecord,
    notes: BotNotes,
    since: string,
  ) {
    const noteText = `${notes.now}\n${notes.memory}`;
    const tasks = (yield* store.listTasksForBot(bot.id)).filter(
      (task) =>
        task.requesterBotId === bot.id &&
        (task.closedAt === null ||
          task.closedAt >= since ||
          noteText.includes(task.targetThreadId) ||
          noteText.includes(task.id)),
    );
    const botNames = new Map(
      (yield* store.list({ includeArchived: true })).map(({ id, name }) => [id, name]),
    );
    const peerTexts = tasks.map((task) =>
      taskText({
        task,
        target: `${botNames.get(task.targetBotId) ?? "a deleted Bot"} ("${cut(task.brief.trim().split("\n", 1)[0] ?? "", MAX_BRIEF_CHARS)}")`,
        report: task.result === null ? null : { heading: "Result", text: task.result },
        pullRequests: [],
      }),
    );
    const { subagents } = yield* projections.getThreadRecords(bot.threadId, ["subagents"]);
    // Follow-ups are tasks of their own, and a thread's latest one says where it stands.
    const latestByThread = new Map(
      subagents.flatMap((task) =>
        task.origin === "app_owned" && task.childThreadId !== null
          ? [[task.childThreadId, { ...task, childThreadId: task.childThreadId }] as const]
          : [],
      ),
    );
    const threadTexts = yield* Effect.forEach(
      [...latestByThread.values()].filter(
        (task) =>
          task.completedAt === null ||
          DateTime.formatIso(task.completedAt) >= since ||
          noteText.includes(task.childThreadId),
      ),
      (task) => readThread(task).pipe(Effect.option),
    );
    const texts = [...peerTexts, ...threadTexts.flatMap(Option.toArray)];
    return texts.length === 0 ? "(none)" : texts.join("\n");
  });

  const review = Effect.fn("BotNoteReviews.review")(
    function* (bot: BotRecord) {
      if (yield* isInTurn(bot.threadId)) return;
      const now = yield* DateTime.now;
      const at = DateTime.formatIso(now);
      const lastAt = (yield* store.listNoteReviews(bot.id))[0]?.at;
      const { runs, thread } = yield* projections.getThreadRecords(bot.threadId, ["runs"], {
        latestRunLimit: lastAt === undefined ? FIRST_REVIEW_RUNS : MAX_REVIEW_RUNS,
      });
      const modelSelection = noteReviewModel({
        providers: yield* providers.getProviders,
        ownInstanceId: thread.providerInstanceId,
        nowMs: DateTime.toEpochMillis(now),
      });
      if (modelSelection === null) return;
      const unread = runs.filter(
        (run) => lastAt === undefined || DateTime.formatIso(run.requestedAt) > lastAt,
      );
      const read = yield* store.readDocuments(bot.id);
      const since = lastAt ?? (unread[0] ? DateTime.formatIso(unread[0].requestedAt) : at);
      const evidence = {
        name: bot.name,
        tasks: yield* readTasks(bot, read, since),
        chat: yield* readChat(bot, unread),
      };
      const { edits } = yield* textGeneration.generateNoteEdits({
        cwd: bot.folderPath,
        modelSelection,
        prompt: noteReviewPrompt({
          ...evidence,
          notes: read,
          utcTime: minute(now),
          localTime: DateTime.formatIsoOffset(DateTime.setZone(now, DateTime.zoneMakeLocal())),
        }),
      });
      // A turn's end marks the notes as the Bot's own text, so one saved during it never reaches
      // the Bot. The next turn's end checks again.
      if (yield* isInTurn(bot.threadId)) return;
      const { now: savedNow, memory } = yield* store.readDocuments(bot.id);
      const before = { now: savedNow, memory };
      const { notes: after, applied } = applyNoteEdits(before, edits, noteReviewEvidence(evidence));
      yield* store.saveNoteReview({
        botId: bot.id,
        at,
        before,
        after,
        edits: applied,
        undoneAt: null,
      });
    },
    (effect, bot) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Couldn't check a Bot's notes.", { botId: bot.id, cause }),
        ),
      ),
  );

  const start = Effect.fn("BotNoteReviews.start")(function* () {
    const reviews = yield* FiberMap.make<BotId>();
    const onRunEnded = Effect.fnUntraced(
      function* (run: OrchestrationV2Run) {
        const bot = Option.getOrUndefined(yield* store.findByThreadId(run.threadId));
        if (bot === undefined) return;
        const message = (yield* projections.getMessagesById(run.threadId, [run.userMessageId])).get(
          run.userMessageId,
        );
        if (message !== undefined && (isHumanInput(message) || isCardAnswer(message))) {
          yield* store.recordNoteTurn({
            botId: bot.id,
            messageId: message.id,
            requestedAt: DateTime.formatIso(run.requestedAt),
          });
        }
        if ((yield* store.countNoteTurns(bot.id)) < TURNS_BETWEEN_REVIEWS) return;
        yield* FiberMap.run(reviews, bot.id, review(bot), { onlyIfMissing: true });
      },
      (effect, run) =>
        effect.pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Couldn't count a Bot's turn.", { threadId: run.threadId, cause }),
          ),
        ),
    );
    yield* forkParked(
      Stream.runForEach(orchestrator.streamReactorEvents("lifecycle"), (event) =>
        event.type === "run.updated" &&
        isTerminalRunStatus(event.payload.status) &&
        event.payload.startedAt !== null
          ? onRunEnded(event.payload)
          : Effect.void,
      ),
    );
  });

  return { start };
});
