import {
  type EnvironmentId,
  IsoDateTime,
  type MessageId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  BOT_TASK_DEFAULT_STALE_AFTER_MINUTES,
  type BotArrangeInput,
  BotCodingThreadLink,
  type BotDocuments,
  type BotDocumentsPatch,
  BotIconRules,
  type BotIconRulesResult,
  BotId,
  BotRecord,
  BotSlug,
  BotTask,
  BotTaskId,
  type BotTaskStatus,
  BotNoteReview,
  BotNotes,
  type BotUndoNoteReviewInput,
} from "@t3tools/contracts/bot";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as SqlSchema from "effect/sql/SqlSchema";

import * as ServerConfig from "../config.ts";

export class BotStoreError extends Schema.TaggedError<BotStoreError>()("BotStoreError", {
  operation: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Bot store operation '${this.operation}' failed.`;
  }
}

const BotSetupDigestsJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Number));
export type BotSetupDigests = typeof BotSetupDigestsJson.Type;
const decodeSetupDigests = Schema.decodeEffect(BotSetupDigestsJson);
const encodeSetupDigests = Schema.encodeEffect(BotSetupDigestsJson);

export interface BotSeenSetup {
  readonly digests: BotSetupDigests;
  /** How many compactions the thread had finished when the session last received its setup. */
  readonly compactions: number;
}

/** Undo restores `before`, so the notes on both sides of a check are kept with it. */
const NoteReview = Schema.Struct({
  ...Struct.omit(BotNoteReview.fields, ["canUndo"]),
  before: BotNotes,
  after: BotNotes,
});
export type NoteReview = typeof NoteReview.Type;

export const canUndoNoteReview = (review: NoteReview, notes: BotNotes) =>
  review.undoneAt === null &&
  review.edits.length > 0 &&
  (["now", "memory"] as const).every(
    (note) => review.before[note] === review.after[note] || notes[note] === review.after[note],
  );

const NoteReviewRow = Schema.Struct({ review: Schema.fromJsonString(NoteReview) });
const encodeNoteReview = Schema.encodeEffect(Schema.fromJsonString(NoteReview));
const NOTE_REVIEWS_KEPT = 20;

const BotIconRulesJson = Schema.fromJsonString(BotIconRules);
const encodeIconRules = Schema.encodeEffect(BotIconRulesJson);

/** A record as stored; omitting `iconRules` on update keeps the saved ones. */
export type StoredBot = BotRecord & { readonly iconRules?: BotIconRules };

const BotDbRow = Schema.Struct({
  ...Struct.omit(BotRecord.fields, ["tools", "skills"]),
  isPrimary: Schema.BooleanFromBit,
  muted: Schema.BooleanFromBit,
  modelSelection: Schema.fromJsonString(ModelSelection),
});

const ModelSelectionJson = Schema.fromJsonString(ModelSelection);
const encodeModelSelection = Schema.encodeEffect(ModelSelectionJson);

/** The model a Bot moves to once its thread has no turn running. */
const NextModel = Schema.Struct({ threadId: ThreadId, modelSelection: ModelSelectionJson });
export type NextModel = typeof NextModel.Type;

export type BotOwnDocuments = Omit<BotDocuments, "team">;
const EMPTY_DOCUMENTS: BotOwnDocuments = { soul: "", now: "", memory: "" };

/** A message one Bot sent another without waking it, kept for the target's next turn. */
export interface QueuedPeerMessage {
  readonly id: string;
  readonly fromBotId: BotId;
  readonly toBotId: BotId;
  readonly text: string;
  readonly createdAt: IsoDateTime;
}

const [BotPeerTask, BotThreadTask] = BotTask.members;

/** A task as the reactor reads it: a coding-thread task also names the latest run it was sent. */
const StoredThreadTask = Schema.Struct({
  ...BotThreadTask.fields,
  watchedRunId: RunId,
  /** The help task the Bot was serving when it sent the thread work, if any. */
  parentTaskId: Schema.NullOr(BotTaskId),
});
const StoredTask = Schema.Union([BotPeerTask, StoredThreadTask]);
export type StoredTask = typeof StoredTask.Type;
export type ThreadTask = typeof StoredThreadTask.Type;

/**
 * An outcome the user hasn't heard about: `owedRunId` is the run in the owner Bot's thread that
 * must text them, and `reasked` is true once the server asked that Bot a second time.
 */
export interface OwedOutcome {
  readonly task: StoredTask;
  readonly outcomeKey: string;
  readonly reasked: boolean;
}

/** A coding-thread task watching a run in a linked environment. */
export type LinkedThreadTask = ThreadTask & {
  readonly watchedEnvironmentId: EnvironmentId;
};

const QuietMessageRow = Schema.Struct({
  fromBotId: BotId,
  text: Schema.String,
  createdAt: IsoDateTime,
});

/** The latest report of a coding thread that went on after its task closed. */
const LateReportRow = Schema.Struct({
  threadId: ThreadId,
  text: Schema.String,
  at: IsoDateTime,
});

/** What reached a Bot without waking it: a peer's message, or a coding thread's late report. */
export type BotInboxItem =
  | {
      readonly kind: "message";
      readonly at: IsoDateTime;
      readonly fromBotId: BotId;
      readonly text: string;
    }
  | ({ readonly kind: "lateReport" } & typeof LateReportRow.Type);

const BOT_COLUMNS = `
  bot_id AS "id",
  slug,
  name,
  role,
  group_name AS "groupName",
  icon,
  color,
  is_primary AS "isPrimary",
  model_selection_json AS "modelSelection",
  runtime_mode AS "runtimeMode",
  system_prompt_mode AS "systemPromptMode",
  muted,
  thread_id AS "threadId",
  folder_path AS "folderPath",
  archived_at AS "archivedAt",
  created_at AS "createdAt",
  updated_at AS "updatedAt"
`;

const TASK_COLUMNS = `
  task_id AS "id",
  kind,
  requester_bot_id AS "requesterBotId",
  target_bot_id AS "targetBotId",
  target_thread_id AS "targetThreadId",
  parent_task_id AS "parentTaskId",
  brief,
  status,
  result,
  watched_environment_id AS "watchedEnvironmentId",
  created_at AS "createdAt",
  closed_at AS "closedAt"
`;

// A blocked Bot task still waits on its target's `bot_done`; a blocked coding-thread task is final.
const UNFINISHED_TASK = "(status IN ('held', 'open') OR (status = 'blocked' AND kind = 'bot'))";

/** Leaves out a task whose result its target is still telling the user. */
const AWAITS_RESULT =
  "((status = 'open' AND result IS NULL) OR (status = 'blocked' AND kind = 'bot'))";

const STORED_TASK_COLUMNS = `${TASK_COLUMNS}, watched_run_id AS "watchedRunId"`;

const staleAtFor = (createdAt: IsoDateTime, staleAfterMinutes: number) =>
  DateTime.formatIso(DateTime.add(DateTime.makeUnsafe(createdAt), { minutes: staleAfterMinutes }));

// Bots the sidebar never arranged have no sort order and follow the arranged ones in creation order.
const ROSTER_ORDER = "sort_order IS NULL, sort_order, created_at, rowid";
/** Groups a sidebar Bot names. The primary Bot lists apart. */
const GROUPS_IN_USE = `
  SELECT group_name FROM bots
  WHERE group_name IS NOT NULL AND archived_at IS NULL AND is_primary = 0
`;
const UNLISTED_GROUPS = `
  SELECT DISTINCT group_name AS name FROM (${GROUPS_IN_USE})
  WHERE group_name NOT IN (SELECT name FROM bot_groups)
`;

const RECENT_TASK_LIMIT = 50;
const INBOX_LIMIT = 20;
const OPEN_TASK_LIMIT = 30;

export class BotStore extends Context.Service<
  BotStore,
  {
    /** `createdByThreadId` records the thread that made the Bot, listed by `listCreatedBy`. */
    readonly insert: (
      bot: StoredBot,
      createdByThreadId?: ThreadId,
      documents?: BotOwnDocuments,
    ) => Effect.Effect<void, BotStoreError>;
    /** The Bot's own documents and the TEAM every Bot shares. */
    readonly readDocuments: (botId: BotId) => Effect.Effect<BotDocuments, BotStoreError>;
    /** Replaces the documents the patch names; `team` replaces the one every Bot shares. */
    readonly writeDocuments: (
      botId: BotId,
      documents: typeof BotDocumentsPatch.Type,
    ) => Effect.Effect<void, BotStoreError>;
    /** Bots this thread has made, including ones deleted since. */
    readonly listCreatedBy: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<BotId>, BotStoreError>;
    /** Replaces every record column; a primary bot clears the others in the same write. */
    readonly update: (bot: StoredBot) => Effect.Effect<void, BotStoreError>;
    /** Replaces the model the Bot moves to once its running turn ends. */
    readonly setNextModel: (
      botId: BotId,
      modelSelection: ModelSelection,
    ) => Effect.Effect<void, BotStoreError>;
    readonly listNextModels: () => Effect.Effect<ReadonlyArray<NextModel>, BotStoreError>;
    readonly clearNextModel: (threadId: ThreadId) => Effect.Effect<void, BotStoreError>;
    /** Moves the bot to another thread, with the unfinished tasks its old thread received. */
    readonly moveThread: (input: {
      readonly botId: BotId;
      readonly fromThreadId: ThreadId;
      readonly toThreadId: ThreadId;
      readonly updatedAt: IsoDateTime;
    }) => Effect.Effect<void, BotStoreError>;
    /** Empty when the Bot has none. */
    readonly getIconRules: (botId: BotId) => Effect.Effect<BotIconRules, BotStoreError>;
    readonly listIconRules: (options: {
      readonly includeArchived: boolean;
    }) => Effect.Effect<BotIconRulesResult, BotStoreError>;
    /** Cancels the unfinished tasks sent to the bot, then removes it with the tasks it sent. */
    readonly delete: (botId: BotId, closedAt: IsoDateTime) => Effect.Effect<void, BotStoreError>;
    readonly get: (botId: BotId) => Effect.Effect<Option.Option<BotRecord>, BotStoreError>;
    readonly findBySlug: (slug: BotSlug) => Effect.Effect<Option.Option<BotRecord>, BotStoreError>;
    readonly findByThreadId: (
      threadId: ThreadId,
    ) => Effect.Effect<Option.Option<BotRecord>, BotStoreError>;
    readonly list: (options: {
      readonly includeArchived: boolean;
    }) => Effect.Effect<ReadonlyArray<BotRecord>, BotStoreError>;
    /** Changing a Bot's group moves its `updatedAt`; changing only its place does not. */
    readonly arrange: (
      input: BotArrangeInput,
      updatedAt: IsoDateTime,
    ) => Effect.Effect<void, BotStoreError>;
    /** Every group in use or added in the sidebar, in the sidebar's order. */
    readonly listGroups: () => Effect.Effect<ReadonlyArray<string>, BotStoreError>;
    /**
     * False when a task with the same id, or a coding-thread task for the same Bot and thread,
     * exists. The task goes stale `staleAfterMinutes` after it was created.
     */
    readonly insertTask: (
      task: StoredTask,
      staleAfterMinutes?: number,
    ) => Effect.Effect<boolean, BotStoreError>;
    /**
     * Open tasks, and Bot tasks still blocked on their target, that went stale by `now` and have not
     * woken anyone yet.
     */
    readonly listStaleTasks: (
      now: IsoDateTime,
    ) => Effect.Effect<ReadonlyArray<BotTask>, BotStoreError>;
    /**
     * Opens a held task as `task`, a new round from its `createdAt`. False when it isn't held, so
     * it starts once.
     */
    readonly startHeldTask: (
      task: Extract<StoredTask, { readonly kind: "bot" }>,
      staleAfterMinutes?: number,
    ) => Effect.Effect<boolean, BotStoreError>;
    /** Records that a stale task woke its Bots; false when an earlier pass already did. */
    readonly markStaleWoken: (input: {
      readonly taskId: BotTaskId;
      readonly at: IsoDateTime;
    }) => Effect.Effect<boolean, BotStoreError>;
    /**
     * Opens the Bot's one task on the thread, or reopens it for a run it doesn't watch yet, as a
     * new round from `createdAt`. None when the task already watches that run.
     */
    readonly openThreadTask: (
      task: ThreadTask,
    ) => Effect.Effect<Option.Option<ThreadTask>, BotStoreError>;
    /**
     * Closes an open coding-thread task with the outcome `outcomeKey` names. False when the task
     * isn't open, already closed with that outcome this round, or, given `watchedRunId`, watches another run, so
     * each outcome closes it once however often it is seen.
     */
    readonly claimThreadOutcome: (input: {
      readonly taskId: BotTaskId;
      readonly outcomeKey: string;
      readonly watchedRunId: RunId | null;
      readonly status: Extract<BotTaskStatus, "done" | "blocked">;
      readonly result: string | null;
      readonly closedAt: IsoDateTime;
    }) => Effect.Effect<boolean, BotStoreError>;
    /**
     * Keeps what a coding thread reported after its task closed, for the Bot's inbox. False when
     * the task is open, `runId` already closed it or reported late, or no recorded outcome closed
     * it, so what its thread last said may be old news.
     */
    readonly recordLateReport: (input: {
      readonly taskId: BotTaskId;
      readonly outcomeKey: string;
      readonly runId: RunId;
      readonly status: Extract<BotTaskStatus, "done" | "blocked">;
      readonly report: string;
      readonly at: IsoDateTime;
    }) => Effect.Effect<boolean, BotStoreError>;
    /** Records the run in the Bot's thread that now owes the user a text about the task's outcome. */
    readonly recordOwedRun: (input: {
      readonly taskId: BotTaskId;
      readonly outcomeKey: string;
      readonly runId: RunId;
    }) => Effect.Effect<void, BotStoreError>;
    /** Tasks whose outcome the run owes the user a text about. */
    readonly findOwedByRun: (
      runId: RunId,
    ) => Effect.Effect<ReadonlyArray<OwedOutcome>, BotStoreError>;
    /**
     * Moves an owed outcome from `fromRunId` to `toRunId`, the run re-asking for it, once per
     * outcome. False when the outcome was already re-asked or another run owes it.
     */
    readonly moveOwedToReask: (input: {
      readonly taskId: BotTaskId;
      readonly fromRunId: RunId;
      readonly toRunId: RunId;
    }) => Effect.Effect<boolean, BotStoreError>;
    /** Nothing is owed once the run texted the user, or stayed quiet after the re-ask. */
    readonly settleOwed: (input: {
      readonly taskId: BotTaskId;
      readonly runId: RunId;
    }) => Effect.Effect<void, BotStoreError>;
    readonly getTask: (taskId: BotTaskId) => Effect.Effect<Option.Option<BotTask>, BotStoreError>;
    /**
     * Returns the task only when it moved from one of `from`, so each close acts once. A Bot task
     * closed as `open` has its result and stays held until its target has told the user.
     */
    readonly closeTask: (input: {
      readonly taskId: BotTaskId;
      readonly from: ReadonlyArray<BotTaskStatus>;
      readonly status: BotTaskStatus;
      readonly result: string | null;
      readonly closedAt: IsoDateTime | null;
    }) => Effect.Effect<Option.Option<BotTask>, BotStoreError>;
    /** Tasks the Bot requested or received, newest first. */
    readonly listTasksForBot: (
      botId: BotId,
    ) => Effect.Effect<ReadonlyArray<BotTask>, BotStoreError>;
    /** Tasks between any two Bots, newest first. */
    readonly listPeerTasks: () => Effect.Effect<ReadonlyArray<BotTask>, BotStoreError>;
    /** Open coding-thread tasks watching runs in linked environments, which no run here ends. */
    readonly listOpenLinkedThreadTasks: () => Effect.Effect<
      ReadonlyArray<LinkedThreadTask>,
      BotStoreError
    >;
    /** Open tasks on a thread here; a linked environment's runs end there. */
    readonly findOpenTasksByTargetThread: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<StoredTask>, BotStoreError>;
    /** Every Bot's task on a coding thread here, open or closed. */
    readonly listThreadTasks: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<ThreadTask>, BotStoreError>;
    /** Open tasks whose runs end here. */
    readonly listOpenTasks: () => Effect.Effect<ReadonlyArray<StoredTask>, BotStoreError>;
    /**
     * Open tasks whose outcome the Bot still owes the user, oldest first: help it asked a peer for
     * and coding threads it set working. A blocked task already woke the Bot to report it, and a
     * stale one woke it to say so.
     */
    readonly listAwaitedTasks: (
      requesterBotId: BotId,
    ) => Effect.Effect<ReadonlyArray<BotTask>, BotStoreError>;
    /**
     * The newest open and held tasks the Bot requested or received, oldest first, and how many
     * older ones.
     * A blocked Bot task still waits on its target's `bot_done`; a blocked coding-thread task is
     * final.
     */
    readonly listOpenTasksForBot: (botId: BotId) => Effect.Effect<
      {
        readonly tasks: ReadonlyArray<BotTask>;
        readonly olderCount: number;
      },
      BotStoreError
    >;
    /** The newest items since the Bot last saw its inbox, oldest first, and how many older ones. */
    readonly readInbox: (botId: BotId) => Effect.Effect<
      {
        readonly items: ReadonlyArray<BotInboxItem>;
        readonly olderCount: number;
      },
      BotStoreError
    >;
    /** Never moves the mark back. */
    readonly markInboxSeen: (input: {
      readonly botId: BotId;
      readonly seenAt: IsoDateTime;
    }) => Effect.Effect<void, BotStoreError>;
    readonly insertPeerMessage: (message: QueuedPeerMessage) => Effect.Effect<void, BotStoreError>;
    /** Each Bot's coding-thread task per thread, newest round first. */
    readonly listCodingThreadLinks: (options: {
      readonly includeArchived: boolean;
    }) => Effect.Effect<ReadonlyArray<BotCodingThreadLink>, BotStoreError>;
    /** The setup a provider's native session last saw; none before its first prompt. */
    readonly getSeenSetup: (
      nativeThreadId: string,
    ) => Effect.Effect<Option.Option<BotSeenSetup>, BotStoreError>;
    readonly recordSeenSetup: (
      input: BotSeenSetup & { readonly botId: BotId; readonly nativeThreadId: string },
    ) => Effect.Effect<void, BotStoreError>;
    /** Counts a turn the user started, once however often it is seen, toward the next notes check. */
    readonly recordNoteTurn: (input: {
      readonly botId: BotId;
      readonly messageId: MessageId;
      readonly requestedAt: IsoDateTime;
    }) => Effect.Effect<void, BotStoreError>;
    /** Turns the user started since the Bot's last notes check. */
    readonly countNoteTurns: (botId: BotId) => Effect.Effect<number, BotStoreError>;
    /** The Bot's latest notes checks, newest first. */
    readonly listNoteReviews: (
      botId: BotId,
    ) => Effect.Effect<ReadonlyArray<NoteReview>, BotStoreError>;
    /** Saves a check with the notes it leaves. False when the notes no longer read as `before`. */
    readonly saveNoteReview: (review: NoteReview) => Effect.Effect<boolean, BotStoreError>;
    /** Puts back the notes from before a check. False when they changed since, or it was undone. */
    readonly undoNoteReview: (
      input: BotUndoNoteReviewInput & { readonly undoneAt: IsoDateTime },
    ) => Effect.Effect<boolean, BotStoreError>;
  }
>()("t3/bots/BotStore") {}

const hasColumn = (sql: SqlClient.SqlClient, table: string, column: string) =>
  sql`SELECT 1 FROM pragma_table_info(${table}) WHERE name = ${column}`.pipe(
    Effect.map((rows) => rows.length > 0),
  );

// `CREATE TABLE IF NOT EXISTS` leaves an older database's columns as they were.
const migrateColumns = Effect.fn("BotStore.migrateColumns")(function* (sql: SqlClient.SqlClient) {
  yield* sql.withTransaction(
    Effect.gen(function* () {
      if (yield* hasColumn(sql, "bots", "hop_count")) {
        yield* sql`ALTER TABLE bots DROP COLUMN hop_count`;
      }
      if (yield* hasColumn(sql, "bots", "chain_started_at")) {
        yield* sql`ALTER TABLE bots DROP COLUMN chain_started_at`;
      }
      if (!(yield* hasColumn(sql, "bots", "inbox_seen_at"))) {
        yield* sql`ALTER TABLE bots ADD COLUMN inbox_seen_at TEXT`;
      }
      if (!(yield* hasColumn(sql, "bot_tasks", "watched_environment_id"))) {
        yield* sql`ALTER TABLE bot_tasks ADD COLUMN watched_environment_id TEXT`;
      }
      // The check-in is retired: its scout thread and settings go with it.
      if (yield* hasColumn(sql, "bots", "heartbeat_thread_id")) {
        yield* sql`DROP INDEX IF EXISTS bots_heartbeat_thread_id`;
        yield* sql`ALTER TABLE bots DROP COLUMN heartbeat_thread_id`;
      }
      if (yield* hasColumn(sql, "bots", "proactive_json")) {
        yield* sql`ALTER TABLE bots DROP COLUMN proactive_json`;
      }
      if (!(yield* hasColumn(sql, "bot_tasks", "stale_at"))) {
        yield* sql`ALTER TABLE bot_tasks ADD COLUMN stale_at TEXT`;
        yield* sql`ALTER TABLE bot_tasks ADD COLUMN stale_woken_at TEXT`;
      }
      if (!(yield* hasColumn(sql, "bots", "icon_rules_json"))) {
        yield* sql`ALTER TABLE bots ADD COLUMN icon_rules_json TEXT`;
      }
      if (!(yield* hasColumn(sql, "bots", "sort_order"))) {
        yield* sql`ALTER TABLE bots ADD COLUMN sort_order INTEGER`;
      }
      if (!(yield* hasColumn(sql, "bot_tasks", "outcome_key"))) {
        yield* sql`ALTER TABLE bot_tasks ADD COLUMN outcome_key TEXT`;
      }
      if (!(yield* hasColumn(sql, "bot_tasks", "late_report_at"))) {
        yield* sql`ALTER TABLE bot_tasks ADD COLUMN late_report_at TEXT`;
        yield* sql`ALTER TABLE bot_tasks ADD COLUMN late_run_id TEXT`;
      }
      if (!(yield* hasColumn(sql, "bot_tasks", "outcome_run_id"))) {
        yield* sql`ALTER TABLE bot_tasks ADD COLUMN outcome_run_id TEXT`;
        yield* sql`ALTER TABLE bot_tasks ADD COLUMN reasked_key TEXT`;
      }
      yield* collapseThreadRuns(sql);
      // MCP servers come from Settings → Tools; a Bot's own lists are dropped.
      if (yield* hasColumn(sql, "bots", "mcp_server_names_json")) {
        yield* sql`ALTER TABLE bots DROP COLUMN mcp_server_names_json`;
      }
      if (yield* hasColumn(sql, "bots", "custom_mcp_servers_json")) {
        yield* sql`ALTER TABLE bots DROP COLUMN custom_mcp_servers_json`;
      }
    }),
  );
});

/**
 * Coding-thread tasks were one per run. Each Bot keeps one per thread: an open one if any, else
 * the newest. Its outcome stays unset, so no outcome that already closed it wakes the Bot again.
 */
const collapseThreadRuns = Effect.fn("BotStore.collapseThreadRuns")(function* (
  sql: SqlClient.SqlClient,
) {
  const perRun =
    yield* sql`SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'bot_tasks_thread_run'`;
  if (perRun.length === 0) return;
  yield* sql`
    DELETE FROM bot_tasks
    WHERE kind = 'thread' AND rowid NOT IN (
      SELECT rowid FROM (
        SELECT rowid, ROW_NUMBER() OVER (
          PARTITION BY requester_bot_id, target_thread_id
          ORDER BY status = 'open' DESC, created_at DESC, rowid DESC
        ) AS rank
        FROM bot_tasks
        WHERE kind = 'thread'
      )
      WHERE rank = 1
    )
  `;
  yield* sql`DROP INDEX bot_tasks_thread_run`;
});

/** Exchanges become tasks once. Mentions were notices, so they are dropped. */
const migrateExchanges = Effect.fn("BotStore.migrateExchanges")(function* (
  sql: SqlClient.SqlClient,
) {
  const legacy =
    yield* sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bot_exchanges'`;
  if (legacy.length === 0) return;
  const watchedEnvironmentId = (yield* hasColumn(sql, "bot_exchanges", "watched_environment_id"))
    ? "watched_environment_id"
    : "NULL";
  yield* sql.withTransaction(
    Effect.all([
      sql`
        INSERT OR IGNORE INTO bot_tasks (
          task_id, kind, requester_bot_id, target_bot_id, target_thread_id, parent_task_id,
          brief, status, result, watched_run_id, watched_environment_id, created_at, closed_at
        )
        SELECT
          exchange_id,
          CASE kind WHEN 'bot_message' THEN 'bot' ELSE 'thread' END,
          from_bot_id,
          CASE kind WHEN 'bot_message' THEN to_bot_id END,
          watched_thread_id,
          NULL,
          '(sent before tasks)',
          CASE status WHEN 'pending' THEN 'open' WHEN 'cancelled' THEN 'cancelled' ELSE 'done' END,
          summary,
          CASE kind WHEN 'bot_message' THEN NULL ELSE target_run_id END,
          CASE kind WHEN 'bot_message' THEN NULL ELSE ${sql.literal(watchedEnvironmentId)} END,
          created_at,
          resolved_at
        FROM bot_exchanges
        WHERE kind = 'coding_thread' OR (kind = 'bot_message' AND to_bot_id IS NOT NULL)
      `,
      // What closed before tasks is old news, so no Bot's next prompt lists it.
      sql`UPDATE bots SET inbox_seen_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
      sql`DROP TABLE bot_exchanges`,
    ]),
  );
});

const setup = Effect.fn("BotStore.setup")(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The server and the CLI can open this file from separate processes.
  yield* sql`PRAGMA busy_timeout = 5000;`;
  yield* sql`PRAGMA foreign_keys = ON;`;
  yield* sql`PRAGMA journal_mode = WAL;`;
  yield* sql`PRAGMA synchronous = NORMAL;`;
  yield* sql`
    CREATE TABLE IF NOT EXISTS bots (
      bot_id TEXT PRIMARY KEY,
      slug TEXT NOT NULL,
      name TEXT NOT NULL,
      role TEXT NOT NULL,
      group_name TEXT,
      sort_order INTEGER,
      icon TEXT NOT NULL,
      color TEXT NOT NULL,
      is_primary INTEGER NOT NULL DEFAULT 0,
      model_selection_json TEXT NOT NULL,
      runtime_mode TEXT NOT NULL,
      tools_json TEXT NOT NULL,
      skills_json TEXT NOT NULL,
      system_prompt_mode TEXT NOT NULL,
      icon_rules_json TEXT,
      inbox_seen_at TEXT,
      muted INTEGER NOT NULL DEFAULT 0,
      thread_id TEXT NOT NULL,
      folder_path TEXT NOT NULL,
      archived_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS bots_slug ON bots (slug)`;
  yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS bots_thread_id ON bots (thread_id)`;
  // Deleting a target Bot cancels its open and blocked tasks, which outlive it for their requester.
  yield* sql`
    CREATE TABLE IF NOT EXISTS bot_tasks (
      task_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      requester_bot_id TEXT NOT NULL REFERENCES bots (bot_id) ON DELETE CASCADE,
      target_bot_id TEXT,
      target_thread_id TEXT NOT NULL,
      parent_task_id TEXT,
      brief TEXT NOT NULL,
      status TEXT NOT NULL,
      result TEXT,
      watched_run_id TEXT,
      watched_environment_id TEXT,
      outcome_key TEXT,
      outcome_run_id TEXT,
      reasked_key TEXT,
      late_report_at TEXT,
      late_run_id TEXT,
      created_at TEXT NOT NULL,
      closed_at TEXT,
      stale_at TEXT,
      stale_woken_at TEXT
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS bot_tasks_target_thread ON bot_tasks (target_thread_id, status)
  `;
  yield* sql`CREATE INDEX IF NOT EXISTS bot_tasks_requester ON bot_tasks (requester_bot_id)`;
  yield* sql`CREATE INDEX IF NOT EXISTS bot_tasks_target_bot ON bot_tasks (target_bot_id)`;
  yield* migrateColumns(sql);
  // A Bot follows a coding thread through one task, reopened each round it sends more work.
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS bot_tasks_thread
    ON bot_tasks (requester_bot_id, target_thread_id)
    WHERE kind = 'thread'
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS bot_tasks_stale ON bot_tasks (stale_at) WHERE stale_woken_at IS NULL
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS bot_messages (
      message_id TEXT PRIMARY KEY,
      from_bot_id TEXT NOT NULL REFERENCES bots (bot_id) ON DELETE CASCADE,
      to_bot_id TEXT NOT NULL REFERENCES bots (bot_id) ON DELETE CASCADE,
      text TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS bot_messages_to_bot ON bot_messages (to_bot_id, created_at)
  `;
  yield* sql`CREATE INDEX IF NOT EXISTS bot_messages_from_bot ON bot_messages (from_bot_id)`;
  yield* migrateExchanges(sql);
  // Tasks from before stale wakes, exchanges included, get the default from now, so an upgrade
  // wakes no one at once.
  yield* sql`
    UPDATE bot_tasks
    SET stale_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ${`+${BOT_TASK_DEFAULT_STALE_AFTER_MINUTES} minutes`})
    WHERE stale_at IS NULL
  `;
  // Its own table, so existing databases need no new column on bots.
  yield* sql`
    CREATE TABLE IF NOT EXISTS bot_creations (
      bot_id TEXT PRIMARY KEY,
      created_by_thread_id TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS bot_creations_thread ON bot_creations (created_by_thread_id)
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS bot_documents (
      bot_id TEXT PRIMARY KEY REFERENCES bots (bot_id) ON DELETE CASCADE,
      soul TEXT NOT NULL,
      now TEXT NOT NULL,
      memory TEXT NOT NULL
    )
  `;
  // `added` marks a group added in the sidebar, which stays listed while no Bot is in it.
  yield* sql`
    CREATE TABLE IF NOT EXISTS bot_groups (
      name TEXT PRIMARY KEY,
      position INTEGER NOT NULL DEFAULT 0,
      added INTEGER NOT NULL DEFAULT 1
    )
  `;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      if (yield* hasColumn(sql, "bot_groups", "position")) return;
      // Groups sorted by name before they had a place, so that order becomes their place.
      yield* sql`ALTER TABLE bot_groups ADD COLUMN position INTEGER NOT NULL DEFAULT 0`;
      yield* sql`ALTER TABLE bot_groups ADD COLUMN added INTEGER NOT NULL DEFAULT 1`;
      yield* sql`
        INSERT INTO bot_groups (name, added) SELECT name, 0 FROM (${sql.literal(UNLISTED_GROUPS)})
      `;
      yield* sql`
        UPDATE bot_groups SET position = ranked.position
        FROM (
          SELECT name, ROW_NUMBER() OVER (ORDER BY name COLLATE NOCASE, name) - 1 AS position
          FROM bot_groups
        ) AS ranked
        WHERE ranked.name = bot_groups.name
      `;
    }),
  );
  yield* sql`
    CREATE TABLE IF NOT EXISTS bot_team (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      team TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS bot_next_models (
      bot_id TEXT PRIMARY KEY REFERENCES bots (bot_id) ON DELETE CASCADE,
      model_selection_json TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS bot_session_setup (
      native_thread_id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL REFERENCES bots (bot_id) ON DELETE CASCADE,
      digests_json TEXT NOT NULL,
      compactions INTEGER NOT NULL DEFAULT 0
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS bot_note_turns (
      message_id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL REFERENCES bots (bot_id) ON DELETE CASCADE,
      requested_at TEXT NOT NULL
    )
  `;
  yield* sql`CREATE INDEX IF NOT EXISTS bot_note_turns_bot ON bot_note_turns (bot_id)`;
  yield* sql`
    CREATE TABLE IF NOT EXISTS bot_note_reviews (
      bot_id TEXT NOT NULL REFERENCES bots (bot_id) ON DELETE CASCADE,
      at TEXT NOT NULL,
      review_json TEXT NOT NULL,
      PRIMARY KEY (bot_id, at)
    )
  `;
  if (!(yield* hasColumn(sql, "bot_session_setup", "compactions"))) {
    yield* sql`ALTER TABLE bot_session_setup ADD COLUMN compactions INTEGER NOT NULL DEFAULT 0`;
  }
});

interface DocumentFiles {
  readonly botsRoot: string;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}

/**
 * Documents were files before they lived here: each Bot's `SOUL.md`, `NOW.md` and `MEMORY.md` in
 * its folder, and the crew's rules in `_shared/`. A Bot without a documents row has not been
 * imported yet. Its files are renamed after, so neither it nor its user mistakes them for live ones.
 */
const importDocumentFiles = Effect.fn("BotStore.importDocumentFiles")(function* (
  sql: SqlClient.SqlClient,
  { botsRoot, fileSystem, path }: DocumentFiles,
) {
  const readIfPresent = (filePath: string) =>
    fileSystem.readFileString(filePath).pipe(
      Effect.asSome,
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(Option.none<string>()),
      ),
    );
  const pending = yield* sql<{ readonly botId: string; readonly folderPath: string }>`
    SELECT bot_id AS "botId", folder_path AS "folderPath" FROM bots
    WHERE bot_id NOT IN (SELECT bot_id FROM bot_documents)
  `;
  for (const { botId, folderPath } of pending) {
    const files = {
      soul: path.join(folderPath, "SOUL.md"),
      now: path.join(folderPath, "NOW.md"),
      memory: path.join(folderPath, "MEMORY.md"),
    };
    const read = yield* Effect.all({
      soul: readIfPresent(files.soul),
      now: readIfPresent(files.now),
      memory: readIfPresent(files.memory),
    }).pipe(Effect.option);
    if (Option.isNone(read)) {
      yield* Effect.logWarning("Couldn't import a Bot's documents; will retry next start.", {
        botId,
        folderPath,
      });
      continue;
    }
    const contents = read.value;
    yield* sql`
      INSERT OR IGNORE INTO bot_documents ${sql.insert({
        bot_id: botId,
        soul: Option.getOrElse(contents.soul, () => ""),
        now: Option.getOrElse(contents.now, () => ""),
        memory: Option.getOrElse(contents.memory, () => ""),
      })}
    `;
    for (const name of ["soul", "now", "memory"] as const) {
      if (Option.isSome(contents[name])) {
        yield* fileSystem
          .rename(files[name], `${files[name]}.imported`)
          .pipe(Effect.ignore({ log: true }));
      }
    }
  }
  if ((yield* sql`SELECT 1 FROM bot_team`).length > 0) return;
  const sharedDir = path.join(botsRoot, "_shared");
  const team = yield* Effect.all([
    readIfPresent(path.join(sharedDir, "TEAM.md")),
    readIfPresent(path.join(sharedDir, "crew-rules.md")),
  ]).pipe(Effect.map(Option.firstSomeOf), Effect.option);
  if (Option.isNone(team)) {
    yield* Effect.logWarning("Couldn't import the Bots' TEAM; will retry next start.", {
      sharedDir,
    });
    return;
  }
  yield* sql`
    INSERT OR IGNORE INTO bot_team (id, team)
    VALUES (1, ${Option.getOrElse(team.value, () => "")})
  `;
});

const make = Effect.fn("BotStore.make")(function* (documentFiles: DocumentFiles | null) {
  const sql = yield* SqlClient.SqlClient;
  yield* setup();
  if (documentFiles !== null) yield* importDocumentFiles(sql, documentFiles);
  const encodeBot = Schema.encodeEffect(BotDbRow);

  const mapError =
    (operation: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(Effect.mapError((cause) => new BotStoreError({ operation, cause })));

  const selectBots = SqlSchema.findAll({
    Request: Schema.Struct({
      botId: Schema.optional(BotId),
      slug: Schema.optional(BotSlug),
      threadId: Schema.optional(ThreadId),
      includeArchived: Schema.Boolean,
    }),
    Result: BotDbRow,
    execute: (request) => sql`
      SELECT ${sql.literal(BOT_COLUMNS)}
      FROM bots
      WHERE ${sql.and([
        ...(request.includeArchived ? [] : [sql`archived_at IS NULL`]),
        ...(request.botId === undefined ? [] : [sql`bot_id = ${request.botId}`]),
        ...(request.slug === undefined ? [] : [sql`slug = ${request.slug}`]),
        ...(request.threadId === undefined ? [] : [sql`thread_id = ${request.threadId}`]),
      ])}
      ORDER BY ${sql.literal(ROSTER_ORDER)}
    `,
  });

  const selectTask = SqlSchema.findAll({
    Request: Schema.String,
    Result: BotTask,
    execute: (taskId) => sql`
      SELECT ${sql.literal(TASK_COLUMNS)} FROM bot_tasks WHERE task_id = ${taskId}
    `,
  });

  const selectRecentTasks = SqlSchema.findAll({
    Request: BotId,
    Result: BotTask,
    execute: (botId) => sql`
      SELECT ${sql.literal(TASK_COLUMNS)}
      FROM bot_tasks
      WHERE requester_bot_id = ${botId} OR target_bot_id = ${botId}
      ORDER BY created_at DESC, rowid DESC
      LIMIT ${RECENT_TASK_LIMIT}
    `,
  });

  const selectRecentPeerTasks = SqlSchema.findAll({
    Request: Schema.Void,
    Result: BotTask,
    execute: () => sql`
      SELECT ${sql.literal(TASK_COLUMNS)}
      FROM bot_tasks
      WHERE kind = 'bot'
      ORDER BY created_at DESC, rowid DESC
      LIMIT ${RECENT_TASK_LIMIT}
    `,
  });

  const selectOpenTasksByTargetThread = SqlSchema.findAll({
    Request: ThreadId,
    Result: StoredTask,
    execute: (threadId) => sql`
      SELECT ${sql.literal(STORED_TASK_COLUMNS)}
      FROM bot_tasks
      WHERE target_thread_id = ${threadId} AND status = 'open' AND watched_environment_id IS NULL
      ORDER BY created_at ASC, rowid ASC
    `,
  });

  const selectThreadTasks = SqlSchema.findAll({
    Request: ThreadId,
    Result: StoredThreadTask,
    execute: (threadId) => sql`
      SELECT ${sql.literal(STORED_TASK_COLUMNS)}
      FROM bot_tasks
      WHERE target_thread_id = ${threadId} AND kind = 'thread' AND watched_environment_id IS NULL
      ORDER BY created_at ASC, rowid ASC
    `,
  });

  const selectOpenTasks = SqlSchema.findAll({
    Request: Schema.Void,
    Result: StoredTask,
    execute: () => sql`
      SELECT ${sql.literal(STORED_TASK_COLUMNS)}
      FROM bot_tasks
      WHERE status = 'open' AND watched_environment_id IS NULL
      ORDER BY created_at ASC, rowid ASC
    `,
  });

  const openForBot = (botId: string) => sql`
    (requester_bot_id = ${botId} OR target_bot_id = ${botId})
    AND (status = 'held' OR ${sql.literal(AWAITS_RESULT)})
  `;

  const selectOpenLinkedThreadTasks = SqlSchema.findAll({
    Request: Schema.Void,
    Result: StoredTask,
    execute: () => sql`
      SELECT ${sql.literal(STORED_TASK_COLUMNS)}
      FROM bot_tasks
      WHERE kind = 'thread' AND status = 'open' AND watched_environment_id IS NOT NULL
      ORDER BY created_at ASC, rowid ASC
    `,
  });

  const selectOpenTasksForBot = SqlSchema.findAll({
    Request: BotId,
    Result: BotTask,
    execute: (botId) => sql`
      SELECT ${sql.literal(TASK_COLUMNS)}
      FROM bot_tasks
      WHERE ${openForBot(botId)}
      ORDER BY created_at DESC, rowid DESC
      LIMIT ${OPEN_TASK_LIMIT}
    `,
  });

  const selectAwaitedTasks = SqlSchema.findAll({
    Request: BotId,
    Result: BotTask,
    execute: (botId) => sql`
      SELECT ${sql.literal(TASK_COLUMNS)}
      FROM bot_tasks
      WHERE requester_bot_id = ${botId} AND status = 'open'
        AND stale_woken_at IS NULL
      ORDER BY created_at ASC, rowid ASC
    `,
  });

  const selectOpenTaskCount = SqlSchema.findOne({
    Request: BotId,
    Result: Schema.Struct({ count: Schema.Number }),
    execute: (botId) => sql`SELECT COUNT(*) AS "count" FROM bot_tasks WHERE ${openForBot(botId)}`,
  });

  const selectQuietMessages = SqlSchema.findAll({
    Request: Schema.Struct({ botId: BotId, seenAt: Schema.String }),
    Result: QuietMessageRow,
    execute: ({ botId, seenAt }) => sql`
      SELECT from_bot_id AS "fromBotId", text, created_at AS "createdAt"
      FROM bot_messages
      WHERE to_bot_id = ${botId} AND created_at > ${seenAt}
      ORDER BY created_at DESC, rowid DESC
      LIMIT ${INBOX_LIMIT}
    `,
  });

  const selectLateReports = SqlSchema.findAll({
    Request: Schema.Struct({ botId: BotId, seenAt: Schema.String }),
    Result: LateReportRow,
    execute: ({ botId, seenAt }) => sql`
      SELECT target_thread_id AS "threadId", result AS "text", late_report_at AS "at"
      FROM bot_tasks
      WHERE requester_bot_id = ${botId} AND late_report_at > ${seenAt}
      ORDER BY late_report_at DESC, rowid DESC
      LIMIT ${INBOX_LIMIT}
    `,
  });

  const selectInboxCount = SqlSchema.findOne({
    Request: Schema.Struct({ botId: BotId, seenAt: Schema.String }),
    Result: Schema.Struct({ count: Schema.Number }),
    execute: ({ botId, seenAt }) => sql`
      SELECT (
        SELECT COUNT(*) FROM bot_messages WHERE to_bot_id = ${botId} AND created_at > ${seenAt}
      ) + (
        SELECT COUNT(*) FROM bot_tasks
        WHERE requester_bot_id = ${botId} AND late_report_at > ${seenAt}
      ) AS "count"
    `,
  });

  const selectCodingThreadLinks = SqlSchema.findAll({
    Request: Schema.Struct({ includeArchived: Schema.Boolean }),
    Result: BotCodingThreadLink,
    execute: (request) => sql`
      SELECT
        task.requester_bot_id AS "botId",
        task.target_thread_id AS "threadId",
        task.watched_environment_id AS "environmentId",
        task.status,
        task.created_at AS "createdAt",
        task.closed_at AS "closedAt"
      FROM bot_tasks AS task
      JOIN bots ON bots.bot_id = task.requester_bot_id
      WHERE ${sql.and([
        sql`task.kind = 'thread'`,
        ...(request.includeArchived ? [] : [sql`bots.archived_at IS NULL`]),
      ])}
      ORDER BY task.created_at DESC, task.rowid DESC
    `,
  });

  const findOne = (request: Parameters<typeof selectBots>[0]) =>
    selectBots(request).pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => Option.fromUndefinedOr(rows[0])),
    );

  const clearOtherPrimaries = (bot: BotRecord) =>
    bot.isPrimary
      ? sql`UPDATE bots SET is_primary = 0 WHERE bot_id != ${bot.id} AND is_primary = 1`
      : Effect.void;

  const botColumns = (encoded: typeof BotDbRow.Encoded) => ({
    slug: encoded.slug,
    name: encoded.name,
    role: encoded.role,
    group_name: encoded.groupName,
    icon: encoded.icon,
    color: encoded.color,
    is_primary: encoded.isPrimary,
    model_selection_json: encoded.modelSelection,
    runtime_mode: encoded.runtimeMode,
    system_prompt_mode: encoded.systemPromptMode,
    muted: encoded.muted,
    thread_id: encoded.threadId,
    folder_path: encoded.folderPath,
    archived_at: encoded.archivedAt,
    created_at: encoded.createdAt,
    updated_at: encoded.updatedAt,
  });

  const iconRulesColumn = (iconRules: BotIconRules | undefined) =>
    iconRules === undefined
      ? Effect.succeed({})
      : Object.keys(iconRules).length === 0
        ? Effect.succeed({ icon_rules_json: null })
        : encodeIconRules(iconRules).pipe(Effect.map((json) => ({ icon_rules_json: json })));

  const insert: BotStore["Service"]["insert"] = Effect.fn("BotStore.insert")(function* (
    bot,
    createdByThreadId,
    documents = EMPTY_DOCUMENTS,
  ) {
    const encoded = yield* encodeBot(bot);
    const rules = yield* iconRulesColumn(bot.iconRules);
    yield* sql.withTransaction(
      clearOtherPrimaries(bot).pipe(
        Effect.andThen(
          sql`INSERT INTO bots ${sql.insert({ bot_id: encoded.id, ...botColumns(encoded), ...rules, tools_json: "[]", skills_json: "[]" })}`,
        ),
        Effect.andThen(
          sql`INSERT INTO bot_documents ${sql.insert({ bot_id: bot.id, ...documents })}`,
        ),
        Effect.andThen(
          createdByThreadId === undefined
            ? Effect.void
            : sql`INSERT INTO bot_creations ${sql.insert({
                bot_id: encoded.id,
                created_by_thread_id: createdByThreadId,
              })}`,
        ),
      ),
    );
  }, mapError("insert"));

  const readDocuments: BotStore["Service"]["readDocuments"] = Effect.fn("BotStore.readDocuments")(
    function* (botId) {
      const [own] = yield* sql<BotOwnDocuments>`
        SELECT soul, now, memory FROM bot_documents WHERE bot_id = ${botId}
      `.pipe(NodeSqliteClient.readOnly);
      const [shared] = yield* sql<{ readonly team: string }>`SELECT team FROM bot_team`.pipe(
        NodeSqliteClient.readOnly,
      );
      return { ...(own ?? EMPTY_DOCUMENTS), team: shared?.team ?? "" };
    },
    mapError("readDocuments"),
  );

  const writeDocuments: BotStore["Service"]["writeDocuments"] = Effect.fn(
    "BotStore.writeDocuments",
  )(function* (botId, { team, ...own }) {
    yield* sql.withTransaction(
      Effect.all([
        Object.keys(own).length === 0
          ? Effect.void
          : sql`
              INSERT INTO bot_documents ${sql.insert({ bot_id: botId, ...EMPTY_DOCUMENTS, ...own })}
              ON CONFLICT (bot_id) DO UPDATE SET ${sql.update(own)}
            `,
        team === undefined
          ? Effect.void
          : sql`
              INSERT INTO bot_team (id, team) VALUES (1, ${team})
              ON CONFLICT (id) DO UPDATE SET team = excluded.team
            `,
      ]),
    );
  }, mapError("writeDocuments"));

  const selectCreations = SqlSchema.findAll({
    Request: ThreadId,
    Result: Schema.Struct({ botId: BotId }),
    execute: (threadId) => sql`
      SELECT bot_id AS "botId" FROM bot_creations WHERE created_by_thread_id = ${threadId}
    `,
  });

  const listCreatedBy: BotStore["Service"]["listCreatedBy"] = Effect.fn("BotStore.listCreatedBy")(
    function* (threadId) {
      const rows = yield* selectCreations(threadId).pipe(NodeSqliteClient.readOnly);
      return rows.map((row) => row.botId);
    },
    mapError("listCreatedBy"),
  );

  const update: BotStore["Service"]["update"] = Effect.fn("BotStore.update")(function* (bot) {
    const encoded = yield* encodeBot(bot);
    const rules = yield* iconRulesColumn(bot.iconRules);
    yield* sql.withTransaction(
      clearOtherPrimaries(bot).pipe(
        // SET reads the row as it was, so a Bot that changes group loses its place in the old one.
        Effect.andThen(
          sql`
            UPDATE bots SET ${sql.update({ ...botColumns(encoded), ...rules })},
              sort_order = CASE WHEN group_name IS ${encoded.groupName} THEN sort_order END
            WHERE bot_id = ${encoded.id}
          `,
        ),
      ),
    );
  }, mapError("update"));

  const setNextModel: BotStore["Service"]["setNextModel"] = Effect.fn("BotStore.setNextModel")(
    function* (botId, modelSelection) {
      const json = yield* encodeModelSelection(modelSelection);
      yield* sql`
        INSERT INTO bot_next_models (bot_id, model_selection_json) VALUES (${botId}, ${json})
        ON CONFLICT (bot_id) DO UPDATE SET model_selection_json = excluded.model_selection_json
      `;
    },
    mapError("setNextModel"),
  );

  const selectNextModels = SqlSchema.findAll({
    Request: Schema.Void,
    Result: NextModel,
    execute: () => sql`
      SELECT bots.thread_id AS "threadId", next.model_selection_json AS "modelSelection"
      FROM bot_next_models AS next JOIN bots ON bots.bot_id = next.bot_id
    `,
  });

  const listNextModels: BotStore["Service"]["listNextModels"] = Effect.fn(
    "BotStore.listNextModels",
  )(function* () {
    return yield* selectNextModels().pipe(NodeSqliteClient.readOnly);
  }, mapError("listNextModels"));

  const clearNextModel: BotStore["Service"]["clearNextModel"] = Effect.fn(
    "BotStore.clearNextModel",
  )(function* (threadId) {
    yield* sql`
      DELETE FROM bot_next_models
      WHERE bot_id IN (SELECT bot_id FROM bots WHERE thread_id = ${threadId})
    `;
  }, mapError("clearNextModel"));

  const moveThread: BotStore["Service"]["moveThread"] = Effect.fn("BotStore.moveThread")(function* (
    input,
  ) {
    yield* sql.withTransaction(
      Effect.all([
        sql`
            UPDATE bots SET thread_id = ${input.toThreadId}, updated_at = ${input.updatedAt}
            WHERE bot_id = ${input.botId}
          `,
        sql`
            UPDATE bot_tasks SET target_thread_id = ${input.toThreadId}
            WHERE target_thread_id = ${input.fromThreadId} AND ${sql.literal(UNFINISHED_TASK)}
          `,
      ]),
    );
  }, mapError("moveThread"));
  const selectIconRules = SqlSchema.findAll({
    Request: Schema.Struct({ botId: Schema.optional(BotId), includeArchived: Schema.Boolean }),
    Result: Schema.Struct({ botId: BotId, rules: BotIconRulesJson }),
    execute: (request) => sql`
      SELECT bot_id AS "botId", icon_rules_json AS "rules"
      FROM bots
      WHERE ${sql.and([
        sql`icon_rules_json IS NOT NULL`,
        ...(request.includeArchived ? [] : [sql`archived_at IS NULL`]),
        ...(request.botId === undefined ? [] : [sql`bot_id = ${request.botId}`]),
      ])}
    `,
  });

  const getIconRules: BotStore["Service"]["getIconRules"] = Effect.fn("BotStore.getIconRules")(
    function* (botId) {
      const [row] = yield* selectIconRules({ botId, includeArchived: true }).pipe(
        NodeSqliteClient.readOnly,
      );
      return row?.rules ?? {};
    },
    mapError("getIconRules"),
  );

  const listIconRules: BotStore["Service"]["listIconRules"] = Effect.fn("BotStore.listIconRules")(
    function* (options) {
      const rows = yield* selectIconRules({ includeArchived: options.includeArchived }).pipe(
        NodeSqliteClient.readOnly,
      );
      return Object.fromEntries(rows.map((row) => [row.botId, row.rules]));
    },
    mapError("listIconRules"),
  );

  const deleteBot: BotStore["Service"]["delete"] = Effect.fn("BotStore.delete")(function* (
    botId,
    closedAt,
  ) {
    yield* sql.withTransaction(
      Effect.all([
        sql`
          UPDATE bot_tasks
          SET status = 'cancelled', closed_at = ${closedAt}
          WHERE status IN ('held', 'open', 'blocked') AND target_bot_id = ${botId}
        `,
        sql`DELETE FROM bots WHERE bot_id = ${botId}`,
      ]),
    );
  }, mapError("delete"));

  const insertTask: BotStore["Service"]["insertTask"] = Effect.fn("BotStore.insertTask")(function* (
    task,
    staleAfterMinutes = BOT_TASK_DEFAULT_STALE_AFTER_MINUTES,
  ) {
    const staleAt = staleAtFor(task.createdAt, staleAfterMinutes);
    const inserted = yield* sql`
        INSERT INTO bot_tasks ${sql.insert({
          task_id: task.id,
          kind: task.kind,
          requester_bot_id: task.requesterBotId,
          target_bot_id: task.kind === "bot" ? task.targetBotId : null,
          target_thread_id: task.targetThreadId,
          parent_task_id: task.kind === "bot" ? task.parentTaskId : null,
          brief: task.brief,
          status: task.status,
          result: task.result,
          watched_run_id: task.kind === "thread" ? task.watchedRunId : null,
          watched_environment_id: task.kind === "thread" ? task.watchedEnvironmentId : null,
          created_at: task.createdAt,
          closed_at: task.closedAt,
          stale_at: staleAt,
        })}
        ON CONFLICT DO NOTHING
        RETURNING task_id
      `;
    return inserted.length > 0;
  }, mapError("insertTask"));

  const startHeldTask: BotStore["Service"]["startHeldTask"] = Effect.fn("BotStore.startHeldTask")(
    function* (task, staleAfterMinutes = BOT_TASK_DEFAULT_STALE_AFTER_MINUTES) {
      const started = yield* sql`
        UPDATE bot_tasks
        SET status = 'open', parent_task_id = ${task.parentTaskId}, brief = ${task.brief},
          created_at = ${task.createdAt}, stale_at = ${staleAtFor(task.createdAt, staleAfterMinutes)}
        WHERE task_id = ${task.id} AND status = 'held'
        RETURNING task_id
      `;
      return started.length > 0;
    },
    mapError("startHeldTask"),
  );

  const decodeStoredTasks = Schema.decodeUnknownEffect(Schema.Array(StoredTask));

  const openThreadTask: BotStore["Service"]["openThreadTask"] = Effect.fn(
    "BotStore.openThreadTask",
  )(function* (task) {
    const rows = yield* sql`
      INSERT INTO bot_tasks ${sql.insert({
        task_id: task.id,
        kind: "thread",
        requester_bot_id: task.requesterBotId,
        target_thread_id: task.targetThreadId,
        parent_task_id: task.parentTaskId,
        brief: task.brief,
        status: "open",
        watched_run_id: task.watchedRunId,
        watched_environment_id: task.watchedEnvironmentId,
        created_at: task.createdAt,
        stale_at: staleAtFor(task.createdAt, BOT_TASK_DEFAULT_STALE_AFTER_MINUTES),
      })}
      ON CONFLICT (requester_bot_id, target_thread_id) WHERE kind = 'thread' DO UPDATE SET
        status = 'open',
        parent_task_id = excluded.parent_task_id,
        brief = excluded.brief,
        result = NULL,
        watched_run_id = excluded.watched_run_id,
        watched_environment_id = excluded.watched_environment_id,
        created_at = excluded.created_at,
        closed_at = NULL,
        outcome_key = NULL,
        outcome_run_id = NULL,
        late_report_at = NULL,
        late_run_id = NULL,
        stale_at = excluded.stale_at,
        stale_woken_at = NULL
      WHERE bot_tasks.watched_run_id IS NOT excluded.watched_run_id
      RETURNING ${sql.literal(STORED_TASK_COLUMNS)}
    `;
    const [row] = yield* decodeStoredTasks(rows);
    return row?.kind === "thread" ? Option.some(row) : Option.none();
  }, mapError("openThreadTask"));

  const claimThreadOutcome: BotStore["Service"]["claimThreadOutcome"] = Effect.fn(
    "BotStore.claimThreadOutcome",
  )(function* (input) {
    const claimed = yield* sql`
      UPDATE bot_tasks
      SET outcome_key = ${input.outcomeKey}, status = ${input.status}, result = ${input.result},
        closed_at = ${input.closedAt}
      WHERE ${sql.and([
        sql`task_id = ${input.taskId}`,
        sql`kind = 'thread'`,
        sql`status = 'open'`,
        sql`outcome_key IS NOT ${input.outcomeKey}`,
        ...(input.watchedRunId === null ? [] : [sql`watched_run_id = ${input.watchedRunId}`]),
      ])}
      RETURNING task_id
    `;
    return claimed.length > 0;
  }, mapError("claimThreadOutcome"));

  const recordLateReport: BotStore["Service"]["recordLateReport"] = Effect.fn(
    "BotStore.recordLateReport",
  )(function* (input) {
    const recorded = yield* sql`
      UPDATE bot_tasks
      SET status = ${input.status}, result = ${input.report}, late_report_at = ${input.at},
        late_run_id = ${input.runId}
      WHERE task_id = ${input.taskId} AND kind = 'thread' AND status <> 'open'
        AND outcome_key <> ${input.outcomeKey} AND late_run_id IS NOT ${input.runId}
      RETURNING task_id
    `;
    return recorded.length > 0;
  }, mapError("recordLateReport"));

  const recordOwedRun: BotStore["Service"]["recordOwedRun"] = Effect.fn("BotStore.recordOwedRun")(
    function* (input) {
      yield* sql`
        UPDATE bot_tasks SET outcome_key = ${input.outcomeKey}, outcome_run_id = ${input.runId}
        WHERE task_id = ${input.taskId}
          AND (kind = 'bot' OR coalesce(outcome_key, ${input.outcomeKey}) = ${input.outcomeKey})
      `;
    },
    mapError("recordOwedRun"),
  );

  const decodeOwed = Schema.decodeUnknownEffect(
    Schema.Array(
      Schema.Struct({ task: StoredTask, outcomeKey: Schema.String, reasked: Schema.Boolean }),
    ),
  );

  const findOwedByRun: BotStore["Service"]["findOwedByRun"] = Effect.fn("BotStore.findOwedByRun")(
    function* (runId) {
      const rows = yield* sql<Record<string, unknown>>`
        SELECT ${sql.literal(STORED_TASK_COLUMNS)}, outcome_key AS "outcomeKey",
          reasked_key IS outcome_key AS "reasked"
        FROM bot_tasks
        WHERE outcome_run_id = ${runId} AND outcome_key IS NOT NULL
      `;
      return yield* decodeOwed(
        rows.map(({ outcomeKey, reasked, ...task }) => ({
          task,
          outcomeKey,
          reasked: reasked === 1,
        })),
      );
    },
    mapError("findOwedByRun"),
  );

  const moveOwedToReask: BotStore["Service"]["moveOwedToReask"] = Effect.fn(
    "BotStore.moveOwedToReask",
  )(function* (input) {
    const moved = yield* sql`
      UPDATE bot_tasks SET outcome_run_id = ${input.toRunId}, reasked_key = outcome_key
      WHERE task_id = ${input.taskId} AND outcome_run_id = ${input.fromRunId}
        AND reasked_key IS NOT outcome_key
      RETURNING task_id
    `;
    return moved.length > 0;
  }, mapError("moveOwedToReask"));

  const settleOwed: BotStore["Service"]["settleOwed"] = Effect.fn("BotStore.settleOwed")(function* (
    input,
  ) {
    yield* sql`
        UPDATE bot_tasks SET outcome_run_id = NULL
        WHERE task_id = ${input.taskId} AND outcome_run_id = ${input.runId}
      `;
  }, mapError("settleOwed"));

  const selectStaleTasks = SqlSchema.findAll({
    Request: Schema.String,
    Result: BotTask,
    execute: (now) => sql`
      SELECT ${sql.literal(TASK_COLUMNS)} FROM bot_tasks
      WHERE stale_woken_at IS NULL AND stale_at <= ${now}
        AND ${sql.literal(AWAITS_RESULT)}
      ORDER BY stale_at ASC
    `,
  });

  const listStaleTasks: BotStore["Service"]["listStaleTasks"] = Effect.fn(
    "BotStore.listStaleTasks",
  )(function* (now) {
    return yield* selectStaleTasks(now).pipe(NodeSqliteClient.readOnly);
  }, mapError("listStaleTasks"));

  const markStaleWoken: BotStore["Service"]["markStaleWoken"] = Effect.fn(
    "BotStore.markStaleWoken",
  )(function* (input) {
    const marked = yield* sql`
      UPDATE bot_tasks SET stale_woken_at = ${input.at}
      WHERE task_id = ${input.taskId} AND stale_woken_at IS NULL
      RETURNING task_id
    `;
    return marked.length > 0;
  }, mapError("markStaleWoken"));

  const getTask: BotStore["Service"]["getTask"] = Effect.fn("BotStore.getTask")(function* (taskId) {
    const [task] = yield* selectTask(taskId).pipe(NodeSqliteClient.readOnly);
    return Option.fromUndefinedOr(task);
  }, mapError("getTask"));

  const closeTask: BotStore["Service"]["closeTask"] = Effect.fn("BotStore.closeTask")(function* (
    input,
  ) {
    const moved = yield* sql`
        UPDATE bot_tasks
        SET status = ${input.status}, result = ${input.result}, closed_at = ${input.closedAt}
        WHERE task_id = ${input.taskId} AND ${sql.in("status", input.from)}
        RETURNING task_id
      `;
    return moved.length === 0 ? Option.none() : yield* getTask(input.taskId);
  }, mapError("closeTask"));

  const listTasksForBot: BotStore["Service"]["listTasksForBot"] = Effect.fn(
    "BotStore.listTasksForBot",
  )(function* (botId) {
    return yield* selectRecentTasks(botId).pipe(NodeSqliteClient.readOnly);
  }, mapError("listTasksForBot"));

  const listPeerTasks: BotStore["Service"]["listPeerTasks"] = Effect.fn("BotStore.listPeerTasks")(
    function* () {
      return yield* selectRecentPeerTasks(undefined).pipe(NodeSqliteClient.readOnly);
    },
    mapError("listPeerTasks"),
  );

  const findOpenTasksByTargetThread: BotStore["Service"]["findOpenTasksByTargetThread"] = Effect.fn(
    "BotStore.findOpenTasksByTargetThread",
  )(function* (threadId) {
    return yield* selectOpenTasksByTargetThread(threadId).pipe(NodeSqliteClient.readOnly);
  }, mapError("findOpenTasksByTargetThread"));

  const listThreadTasks: BotStore["Service"]["listThreadTasks"] = Effect.fn(
    "BotStore.listThreadTasks",
  )(function* (threadId) {
    return yield* selectThreadTasks(threadId).pipe(NodeSqliteClient.readOnly);
  }, mapError("listThreadTasks"));

  const listOpenTasks: BotStore["Service"]["listOpenTasks"] = Effect.fn("BotStore.listOpenTasks")(
    function* () {
      return yield* selectOpenTasks(undefined).pipe(NodeSqliteClient.readOnly);
    },
    mapError("listOpenTasks"),
  );

  const listAwaitedTasks: BotStore["Service"]["listAwaitedTasks"] = Effect.fn(
    "BotStore.listAwaitedTasks",
  )(function* (botId) {
    return yield* selectAwaitedTasks(botId).pipe(NodeSqliteClient.readOnly);
  }, mapError("listAwaitedTasks"));

  const listOpenTasksForBot: BotStore["Service"]["listOpenTasksForBot"] = Effect.fn(
    "BotStore.listOpenTasksForBot",
  )(function* (botId) {
    const [tasks, total] = yield* Effect.all([
      selectOpenTasksForBot(botId),
      selectOpenTaskCount(botId),
    ]).pipe(NodeSqliteClient.readOnly);
    return { tasks: tasks.toReversed(), olderCount: total.count - tasks.length };
  }, mapError("listOpenTasksForBot"));

  const readInbox: BotStore["Service"]["readInbox"] = Effect.fn("BotStore.readInbox")(function* (
    botId,
  ) {
    const [row] = yield* sql<{ readonly seenAt: string | null }>`
        SELECT inbox_seen_at AS "seenAt" FROM bots WHERE bot_id = ${botId}
      `.pipe(NodeSqliteClient.readOnly);
    const request = { botId, seenAt: row?.seenAt ?? "" };
    const [messages, lateReports, total] = yield* Effect.all([
      selectQuietMessages(request),
      selectLateReports(request),
      selectInboxCount(request),
    ]).pipe(NodeSqliteClient.readOnly);
    const items = [
      ...messages.map(({ createdAt, ...message }): BotInboxItem => ({
        kind: "message",
        at: createdAt,
        ...message,
      })),
      ...lateReports.map((report): BotInboxItem => ({ kind: "lateReport", ...report })),
    ]
      .sort((left, right) => right.at.localeCompare(left.at))
      .slice(0, INBOX_LIMIT)
      .toReversed();
    return { items, olderCount: total.count - items.length };
  }, mapError("readInbox"));

  const markInboxSeen: BotStore["Service"]["markInboxSeen"] = Effect.fn("BotStore.markInboxSeen")(
    function* (input) {
      yield* sql`
        UPDATE bots SET inbox_seen_at = ${input.seenAt}
        WHERE bot_id = ${input.botId}
          AND (inbox_seen_at IS NULL OR inbox_seen_at < ${input.seenAt})
      `;
    },
    mapError("markInboxSeen"),
  );

  const insertPeerMessage: BotStore["Service"]["insertPeerMessage"] = Effect.fn(
    "BotStore.insertPeerMessage",
  )(function* (message) {
    yield* sql`
      INSERT INTO bot_messages ${sql.insert({
        message_id: message.id,
        from_bot_id: message.fromBotId,
        to_bot_id: message.toBotId,
        text: message.text,
        created_at: message.createdAt,
      })}
    `;
  }, mapError("insertPeerMessage"));

  const get: BotStore["Service"]["get"] = Effect.fn("BotStore.get")(function* (botId) {
    return yield* findOne({ botId, includeArchived: true });
  }, mapError("get"));

  const findBySlug: BotStore["Service"]["findBySlug"] = Effect.fn("BotStore.findBySlug")(function* (
    slug,
  ) {
    return yield* findOne({ slug, includeArchived: true });
  }, mapError("findBySlug"));

  const findByThreadId: BotStore["Service"]["findByThreadId"] = Effect.fn(
    "BotStore.findByThreadId",
  )(function* (threadId) {
    return yield* findOne({ threadId, includeArchived: true });
  }, mapError("findByThreadId"));

  const list: BotStore["Service"]["list"] = Effect.fn("BotStore.list")(function* (options) {
    return yield* selectBots({ includeArchived: options.includeArchived }).pipe(
      NodeSqliteClient.readOnly,
    );
  }, mapError("list"));

  const moveBot = Effect.fn("BotStore.moveBot")(function* (
    input: Extract<BotArrangeInput, { readonly _tag: "moveBot" }>,
    updatedAt: IsoDateTime,
  ) {
    yield* sql`
      UPDATE bots SET group_name = ${input.groupName}, updated_at = ${updatedAt}
      WHERE bot_id = ${input.botId} AND group_name IS NOT ${input.groupName}
    `;
    const others = yield* sql<{ readonly botId: string }>`
      SELECT bot_id AS "botId" FROM bots
      WHERE group_name IS ${input.groupName} AND bot_id != ${input.botId}
      ORDER BY ${sql.literal(ROSTER_ORDER)}
    `;
    const order = others.map(({ botId }) => botId);
    const before = input.beforeBotId === null ? -1 : order.indexOf(input.beforeBotId);
    order.splice(before === -1 ? order.length : before, 0, input.botId);
    yield* Effect.forEach(
      order,
      (botId, index) => sql`UPDATE bots SET sort_order = ${index} WHERE bot_id = ${botId}`,
      { discard: true },
    );
  });

  const moveGroup = Effect.fn("BotStore.moveGroup")(function* (
    input: Extract<BotArrangeInput, { readonly _tag: "moveGroup" }>,
  ) {
    const rows = yield* sql<{ readonly name: string }>`
      SELECT name FROM bot_groups ORDER BY position, name
    `;
    const order = rows.map(({ name }) => name);
    if (!order.includes(input.name)) return;
    order.splice(order.indexOf(input.name), 1);
    const before = input.beforeName === null ? -1 : order.indexOf(input.beforeName);
    order.splice(before === -1 ? order.length : before, 0, input.name);
    yield* Effect.forEach(
      order,
      (name, position) => sql`UPDATE bot_groups SET position = ${position} WHERE name = ${name}`,
      { discard: true },
    );
  });

  // Each change first gives a place, after the others, to groups that only a Bot names.
  // They stay unadded, so each still leaves the list with its last Bot.
  const adoptUnlistedGroups = sql`
    INSERT INTO bot_groups (name, position, added)
    SELECT name, (SELECT COALESCE(MAX(position), -1) FROM bot_groups)
      + ROW_NUMBER() OVER (ORDER BY name COLLATE NOCASE, name), 0
    FROM (${sql.literal(UNLISTED_GROUPS)})
  `;

  const arrangeAdopted = (input: BotArrangeInput, updatedAt: IsoDateTime) => {
    switch (input._tag) {
      case "moveBot":
        return moveBot(input, updatedAt);
      case "moveGroup":
        return moveGroup(input);
      case "addGroup":
        // SQLite parses ON CONFLICT after a SELECT only when a WHERE comes first.
        return sql`
          INSERT INTO bot_groups (name, position, added)
          SELECT ${input.name}, COALESCE(MAX(position) + 1, 0), 1 FROM bot_groups
          WHERE true
          ON CONFLICT (name) DO UPDATE SET added = 1
        `;
      case "renameGroup":
        return Effect.all([
          sql`
            UPDATE bots SET group_name = ${input.to}, updated_at = ${updatedAt}
            WHERE group_name = ${input.from}
          `,
          sql`UPDATE OR IGNORE bot_groups SET name = ${input.to} WHERE name = ${input.from}`,
          sql`DELETE FROM bot_groups WHERE name = ${input.from} AND name != ${input.to}`,
        ]);
      case "removeGroup":
        return Effect.all([
          sql`
            UPDATE bots SET group_name = NULL, sort_order = NULL, updated_at = ${updatedAt}
            WHERE group_name = ${input.name}
          `,
          sql`DELETE FROM bot_groups WHERE name = ${input.name}`,
        ]);
    }
  };

  const arrange: BotStore["Service"]["arrange"] = Effect.fn("BotStore.arrange")(function* (
    input,
    updatedAt,
  ) {
    yield* sql.withTransaction(
      adoptUnlistedGroups.pipe(Effect.andThen(arrangeAdopted(input, updatedAt))),
    );
  }, mapError("arrange"));

  const listGroups: BotStore["Service"]["listGroups"] = Effect.fn("BotStore.listGroups")(
    function* () {
      const rows = yield* sql<{ readonly name: string }>`
        SELECT name FROM (
          SELECT name, position FROM bot_groups
          WHERE added = 1 OR name IN (${sql.literal(GROUPS_IN_USE)})
          UNION ALL
          SELECT name, NULL FROM (${sql.literal(UNLISTED_GROUPS)})
        )
        ORDER BY position IS NULL, position, name COLLATE NOCASE, name
      `.pipe(NodeSqliteClient.readOnly);
      return rows.map(({ name }) => name);
    },
    mapError("listGroups"),
  );

  const listOpenLinkedThreadTasks: BotStore["Service"]["listOpenLinkedThreadTasks"] = Effect.fn(
    "BotStore.listOpenLinkedThreadTasks",
  )(function* () {
    const tasks = yield* selectOpenLinkedThreadTasks(undefined).pipe(NodeSqliteClient.readOnly);
    return tasks.flatMap((task) =>
      task.kind === "thread" && task.watchedEnvironmentId !== null
        ? [{ ...task, watchedEnvironmentId: task.watchedEnvironmentId }]
        : [],
    );
  }, mapError("listOpenLinkedThreadTasks"));

  const listCodingThreadLinks: BotStore["Service"]["listCodingThreadLinks"] = Effect.fn(
    "BotStore.listCodingThreadLinks",
  )(function* (options) {
    return yield* selectCodingThreadLinks(options).pipe(NodeSqliteClient.readOnly);
  }, mapError("listCodingThreadLinks"));

  const getSeenSetup: BotStore["Service"]["getSeenSetup"] = Effect.fn("BotStore.getSeenSetup")(
    function* (nativeThreadId) {
      const [row] = yield* sql<{ readonly digests: string; readonly compactions: number }>`
        SELECT digests_json AS "digests", compactions FROM bot_session_setup
        WHERE native_thread_id = ${nativeThreadId}
      `.pipe(NodeSqliteClient.readOnly);
      if (row === undefined) return Option.none();
      return Option.some({
        digests: yield* decodeSetupDigests(row.digests),
        compactions: row.compactions,
      });
    },
    mapError("getSeenSetup"),
  );

  const recordSeenSetup: BotStore["Service"]["recordSeenSetup"] = Effect.fn(
    "BotStore.recordSeenSetup",
  )(function* (input) {
    const digestsJson = yield* encodeSetupDigests(input.digests);
    yield* sql`
      INSERT INTO bot_session_setup (native_thread_id, bot_id, digests_json, compactions)
      VALUES (${input.nativeThreadId}, ${input.botId}, ${digestsJson}, ${input.compactions})
      ON CONFLICT (native_thread_id) DO UPDATE SET
        digests_json = excluded.digests_json,
        compactions = excluded.compactions
    `;
  }, mapError("recordSeenSetup"));

  const recordNoteTurn: BotStore["Service"]["recordNoteTurn"] = Effect.fn(
    "BotStore.recordNoteTurn",
  )(function* (input) {
    yield* sql`
      INSERT OR IGNORE INTO bot_note_turns ${sql.insert({
        message_id: input.messageId,
        bot_id: input.botId,
        requested_at: input.requestedAt,
      })}
    `;
  }, mapError("recordNoteTurn"));

  // A turn's late updates can record it again after the check that covered it.
  const countNoteTurns: BotStore["Service"]["countNoteTurns"] = Effect.fn(
    "BotStore.countNoteTurns",
  )(function* (botId) {
    const [row] = yield* sql<{ readonly turns: number }>`
      SELECT COUNT(*) AS "turns" FROM bot_note_turns
      WHERE bot_id = ${botId} AND requested_at > COALESCE(
        (SELECT MAX(at) FROM bot_note_reviews WHERE bot_id = ${botId}), ''
      )
    `.pipe(NodeSqliteClient.readOnly);
    return row?.turns ?? 0;
  }, mapError("countNoteTurns"));

  const selectNoteReviews = SqlSchema.findAll({
    Request: BotId,
    Result: NoteReviewRow,
    execute: (botId) => sql`
      SELECT review_json AS "review" FROM bot_note_reviews
      WHERE bot_id = ${botId} ORDER BY at DESC
    `,
  });

  const listNoteReviews: BotStore["Service"]["listNoteReviews"] = Effect.fn(
    "BotStore.listNoteReviews",
  )(function* (botId) {
    const rows = yield* selectNoteReviews(botId).pipe(NodeSqliteClient.readOnly);
    return rows.map(({ review }) => review);
  }, mapError("listNoteReviews"));

  const saveNoteReview: BotStore["Service"]["saveNoteReview"] = Effect.fn(
    "BotStore.saveNoteReview",
  )(function* (review) {
    const { botId, at, before, after } = review;
    const json = yield* encodeNoteReview(review);
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const written = yield* sql`
          UPDATE bot_documents SET ${sql.update(after)}
          WHERE bot_id = ${botId} AND now = ${before.now} AND memory = ${before.memory}
          RETURNING bot_id
        `;
        if (written.length === 0) return false;
        yield* sql`
          INSERT INTO bot_note_reviews ${sql.insert({ bot_id: botId, at, review_json: json })}
        `;
        yield* sql`DELETE FROM bot_note_turns WHERE bot_id = ${botId} AND requested_at <= ${at}`;
        yield* sql`
          DELETE FROM bot_note_reviews WHERE bot_id = ${botId} AND at NOT IN (
            SELECT at FROM bot_note_reviews WHERE bot_id = ${botId}
            ORDER BY at DESC LIMIT ${NOTE_REVIEWS_KEPT}
          )
        `;
        return true;
      }),
    );
  }, mapError("saveNoteReview"));

  const undoNoteReview: BotStore["Service"]["undoNoteReview"] = Effect.fn(
    "BotStore.undoNoteReview",
  )(function* ({ botId, at, undoneAt }) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const review = (yield* selectNoteReviews(botId)).find(
          (row) => row.review.at === at,
        )?.review;
        const [notes] = yield* sql<BotOwnDocuments>`
          SELECT soul, now, memory FROM bot_documents WHERE bot_id = ${botId}
        `;
        if (review === undefined || notes === undefined || !canUndoNoteReview(review, notes)) {
          return false;
        }
        const { before, after } = review;
        yield* writeDocuments(botId, {
          ...(before.now === after.now ? {} : { now: before.now }),
          ...(before.memory === after.memory ? {} : { memory: before.memory }),
        });
        yield* sql`
          UPDATE bot_note_reviews SET review_json = ${yield* encodeNoteReview({ ...review, undoneAt })}
          WHERE bot_id = ${botId} AND at = ${at}
        `;
        return true;
      }),
    );
  }, mapError("undoNoteReview"));

  return BotStore.of({
    insert,
    readDocuments,
    writeDocuments,
    listCreatedBy,
    update,
    getIconRules,
    listIconRules,
    delete: deleteBot,
    get,
    findBySlug,
    findByThreadId,
    list,
    arrange,
    listGroups,
    insertTask,
    startHeldTask,
    openThreadTask,
    claimThreadOutcome,
    recordLateReport,
    recordOwedRun,
    findOwedByRun,
    moveOwedToReask,
    settleOwed,
    listStaleTasks,
    markStaleWoken,
    moveThread,
    setNextModel,
    listNextModels,
    clearNextModel,
    getTask,
    closeTask,
    listTasksForBot,
    listPeerTasks,
    findOpenTasksByTargetThread,
    listThreadTasks,
    listOpenLinkedThreadTasks,
    listOpenTasks,
    listAwaitedTasks,
    listOpenTasksForBot,
    readInbox,
    markInboxSeen,
    insertPeerMessage,
    listCodingThreadLinks,
    getSeenSetup,
    recordSeenSetup,
    recordNoteTurn,
    countNoteTurns,
    listNoteReviews,
    saveNoteReview,
    undoNoteReview,
  });
});

const layerWith = (
  database: Layer.Layer<SqlClient.SqlClient, SqlError.SqlError>,
  documentFiles: DocumentFiles | null,
) => Layer.effect(BotStore, make(documentFiles)).pipe(Layer.provide(database));

/** Bots keep their own database beside statev2.sqlite so the orchestration schema stays untouched. */
export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const { stateDir, baseDir } = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fileSystem.makeDirectory(stateDir, { recursive: true });
    return layerWith(
      NodeSqliteClient.layer({
        filename: path.join(stateDir, "bots.sqlite"),
        readerWorker: true,
        writerWorker: true,
        spanAttributes: { "db.name": "bots.sqlite", "service.name": "t3code-server" },
      }),
      { botsRoot: path.resolve(baseDir, "bots"), fileSystem, path },
    );
  }),
);

export const layerMemory = layerWith(NodeSqliteClient.layer({ filename: ":memory:" }), null);
