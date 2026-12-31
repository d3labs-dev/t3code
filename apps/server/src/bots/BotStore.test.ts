import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { BotId, type BotRecord, BotSlug, type BotTask, BotTaskId } from "@t3tools/contracts/bot";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as BotStore from "./BotStore.ts";

const at = "2026-11-26T00:00:00.000Z";

const bot = (slug: string): BotRecord => ({
  id: BotId.make(`bot-${slug}`),
  slug: BotSlug.make(slug),
  name: slug,
  role: "",
  groupName: null,
  icon: "squircle",
  color: "#6366f1",
  isPrimary: false,
  modelSelection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-haiku-4-5" },
  runtimeMode: "full-access",
  systemPromptMode: "custom",
  muted: false,
  threadId: ThreadId.make(`thread-${slug}`),
  folderPath: `/bots/${slug}`,
  archivedAt: null,
  createdAt: at,
  updatedAt: at,
});

it.effect(
  "upgrades an older database: messages between Bots become tasks once, pending ones stay open, none list as news, Bots gain icon rules and a sidebar order and lose their own MCP servers",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-bot-store-" });
      const config = ServerConfig.layerTest(baseDir, baseDir);
      const { stateDir } = yield* ServerConfig.ServerConfig.pipe(Effect.provide(config));
      const withStore = <A, E>(
        body: (store: BotStore.BotStore["Service"]) => Effect.Effect<A, E>,
      ) =>
        BotStore.BotStore.pipe(
          Effect.flatMap(body),
          Effect.provide(BotStore.layer.pipe(Layer.provide(config))),
        );

      const engineer = bot("engineer");
      const reviewer = bot("reviewer");
      yield* withStore((store) => Effect.all([store.insert(engineer), store.insert(reviewer)]));
      const codingThreadId = ThreadId.make("thread-coding");
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`DROP TABLE bot_tasks`;
        yield* sql`ALTER TABLE bots DROP COLUMN inbox_seen_at`;
        yield* sql`ALTER TABLE bots DROP COLUMN icon_rules_json`;
        yield* sql`ALTER TABLE bots DROP COLUMN sort_order`;
        yield* sql`ALTER TABLE bots ADD COLUMN hop_count INTEGER NOT NULL DEFAULT 0`;
        yield* sql`ALTER TABLE bots ADD COLUMN chain_started_at TEXT`;
        yield* sql`ALTER TABLE bots ADD COLUMN mcp_server_names_json TEXT NOT NULL DEFAULT '["github"]'`;
        yield* sql`ALTER TABLE bots ADD COLUMN custom_mcp_servers_json TEXT NOT NULL DEFAULT '{"old":{"type":"http","url":"https://old.example/mcp"}}'`;
        yield* sql`
          CREATE TABLE bot_exchanges (
            exchange_id TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            from_bot_id TEXT NOT NULL,
            to_bot_id TEXT,
            watched_thread_id TEXT NOT NULL,
            source_thread_id TEXT,
            target_run_id TEXT,
            depth INTEGER NOT NULL,
            expect_reply INTEGER NOT NULL,
            status TEXT NOT NULL,
            summary TEXT,
            created_at TEXT NOT NULL,
            resolved_at TEXT
          )
        `;
        const row = (
          id: string,
          kind: string,
          toBotId: BotId | null,
          watched: ThreadId,
          status: string,
          summary: string | null,
        ) => sql`
          INSERT INTO bot_exchanges VALUES (
            ${id}, ${kind}, ${engineer.id}, ${toBotId}, ${watched}, NULL, ${`run-${id}`}, 0, 1,
            ${status}, ${summary}, ${at}, ${status === "pending" ? null : at}
          )
        `;
        yield* row("pending", "bot_message", reviewer.id, reviewer.threadId, "pending", null);
        yield* row("replied", "bot_message", reviewer.id, reviewer.threadId, "replied", "LGTM.");
        yield* row("orphaned", "bot_message", null, reviewer.threadId, "pending", null);
        yield* row("coding", "coding_thread", null, codingThreadId, "woken", "Fixed it.");
        yield* row("mention", "mention", null, engineer.threadId, "pending", null);
      }).pipe(
        Effect.provide(NodeSqliteClient.layer({ filename: path.join(stateDir, "bots.sqlite") })),
      );

      // The upgrade stamps stale times from the wall clock, not the test clock, so read it after.
      const staleIdsAt = (store: BotStore.BotStore["Service"], hoursLater: number) =>
        Effect.sync(() =>
          DateTime.formatIso(DateTime.add(DateTime.nowUnsafe(), { hours: hoursLater })),
        ).pipe(
          Effect.flatMap((at) => store.listStaleTasks(at)),
          Effect.map((tasks) => tasks.map(({ id }) => id)),
        );
      const reopen = () =>
        withStore((store) =>
          Effect.all({
            bots: store.list({ includeArchived: true }),
            tasks: store.listTasksForBot(engineer.id),
            open: store.listOpenTasksForBot(reviewer.id),
            inbox: store.readInbox(engineer.id),
            staleNow: staleIdsAt(store, 0),
            staleNextDay: staleIdsAt(store, 25),
          }),
        );
      const migrated = yield* reopen();
      assert.deepStrictEqual(migrated.bots, [engineer, reviewer]);
      const brief = "(sent before tasks)";
      assert.deepStrictEqual(
        migrated.tasks.toSorted((left, right) => left.id.localeCompare(right.id)),
        [
          {
            id: BotTaskId.make("pending"),
            requesterBotId: engineer.id,
            targetBotId: reviewer.id,
            targetThreadId: reviewer.threadId,
            parentTaskId: null,
            brief,
            status: "open",
            result: null,
            createdAt: at,
            closedAt: null,
          },
          {
            id: BotTaskId.make("replied"),
            requesterBotId: engineer.id,
            targetBotId: reviewer.id,
            targetThreadId: reviewer.threadId,
            parentTaskId: null,
            brief,
            status: "done",
            result: "LGTM.",
            createdAt: at,
            closedAt: at,
          },
        ],
      );
      assert.deepStrictEqual(
        migrated.open.tasks.map(({ id }) => id),
        ["pending"],
      );
      assert.deepStrictEqual(migrated.inbox, { messages: [], olderCount: 0 });
      assert.deepStrictEqual(migrated.staleNow, []);
      assert.deepStrictEqual(migrated.staleNextDay, ["pending"]);

      const again = yield* reopen();
      assert.deepStrictEqual(again.tasks, migrated.tasks);
      const iconRules = { working: [{ after: 30, icon: "😵‍💫" }] };
      const rules = yield* withStore((store) =>
        store.update({ ...engineer, iconRules }).pipe(
          Effect.andThen(
            Effect.all({
              engineer: store.getIconRules(engineer.id),
              listed: store.listIconRules({ includeArchived: false }),
              bots: store.list({ includeArchived: true }),
            }),
          ),
        ),
      );
      assert.deepStrictEqual(rules, {
        engineer: iconRules,
        listed: { [engineer.id]: iconRules },
        bots: [engineer, reviewer],
      });
      const tables = yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'bot_exchanges'
        `;
      }).pipe(
        Effect.provide(NodeSqliteClient.layer({ filename: path.join(stateDir, "bots.sqlite") })),
      );
      assert.deepStrictEqual(tables, []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "upgrades a database that has coding-thread tasks: drops them and keeps the tasks between Bots",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-bot-store-" });
      const config = ServerConfig.layerTest(baseDir, baseDir);
      const { stateDir } = yield* ServerConfig.ServerConfig.pipe(Effect.provide(config));
      const withStore = <A, E>(
        body: (store: BotStore.BotStore["Service"]) => Effect.Effect<A, E>,
      ) =>
        BotStore.BotStore.pipe(
          Effect.flatMap(body),
          Effect.provide(BotStore.layer.pipe(Layer.provide(config))),
        );

      const engineer = bot("engineer");
      const reviewer = bot("reviewer");
      yield* withStore((store) => Effect.all([store.insert(engineer), store.insert(reviewer)]));
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`DROP TABLE bot_tasks`;
        yield* sql`
          CREATE TABLE bot_tasks (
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
          CREATE UNIQUE INDEX bot_tasks_thread ON bot_tasks (requester_bot_id, target_thread_id)
          WHERE kind = 'thread'
        `;
        const task = (id: string, kind: "bot" | "thread", status: string, result: string | null) =>
          sql`INSERT INTO bot_tasks ${sql.insert({
            task_id: id,
            kind,
            requester_bot_id: engineer.id,
            target_bot_id: kind === "bot" ? reviewer.id : null,
            target_thread_id: kind === "bot" ? reviewer.threadId : `thread-${id}`,
            brief: id,
            status,
            result,
            watched_run_id: kind === "bot" ? null : `run-${id}`,
            outcome_key: kind === "bot" ? null : "done",
            created_at: at,
            closed_at: result === null ? null : at,
          })}`;
        yield* task("coding-open", "thread", "open", null);
        yield* task("coding-done", "thread", "done", "Fixed it.");
        yield* task("review", "bot", "open", null);
        // Its target was still telling the user the result, which no longer holds a task open.
        yield* task("reported", "bot", "open", "LGTM.");
        yield* task("shipped", "bot", "done", "Shipped.");
      }).pipe(
        Effect.provide(NodeSqliteClient.layer({ filename: path.join(stateDir, "bots.sqlite") })),
      );

      const peerTask = (id: string, status: BotTask["status"], result: string | null) => ({
        id: BotTaskId.make(id),
        requesterBotId: engineer.id,
        targetBotId: reviewer.id,
        targetThreadId: reviewer.threadId,
        parentTaskId: null,
        brief: id,
        status,
        result,
        createdAt: at,
        closedAt: result === null ? null : at,
      });
      const upgraded = yield* withStore((store) =>
        Effect.all({
          tasks: store.listTasksForBot(engineer.id),
          open: store.listOpenTasks(),
          added: store.insertTask(peerTask("next", "open", null)),
        }),
      );
      assert.deepStrictEqual(
        upgraded.tasks.toSorted((left, right) => left.id.localeCompare(right.id)),
        [
          peerTask("reported", "done", "LGTM."),
          peerTask("review", "open", null),
          peerTask("shipped", "done", "Shipped."),
        ],
      );
      assert.deepStrictEqual(
        upgraded.open.map(({ id }) => id),
        ["review"],
      );
      assert.isTrue(upgraded.added);
      const reopened = yield* withStore((store) => store.listOpenTasks());
      assert.deepStrictEqual(
        reopened.map(({ id }) => id),
        ["review", "next"],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "keeps loading, updating and adding Bots beside tool and skill lists saved by older servers",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-bot-store-" });
      const config = ServerConfig.layerTest(baseDir, baseDir);
      const { stateDir } = yield* ServerConfig.ServerConfig.pipe(Effect.provide(config));
      const withStore = <A, E>(
        body: (store: BotStore.BotStore["Service"]) => Effect.Effect<A, E>,
      ) =>
        BotStore.BotStore.pipe(
          Effect.flatMap(body),
          Effect.provide(BotStore.layer.pipe(Layer.provide(config))),
        );
      const reader = bot("reader");
      yield* withStore((store) => store.insert(reader));
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE bots SET tools_json = '["Read","CodingThreads"]', skills_json = '["grilling"]'`;
        yield* sql`PRAGMA user_version = 1`;
      }).pipe(
        Effect.provide(NodeSqliteClient.layer({ filename: path.join(stateDir, "bots.sqlite") })),
      );

      const engineer = bot("engineer");
      yield* withStore((store) =>
        Effect.all([store.update({ ...reader, role: "Reads" }), store.insert(engineer)]),
      );
      assert.deepStrictEqual(yield* withStore((store) => store.list({ includeArchived: true })), [
        { ...reader, role: "Reads" },
        engineer,
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("never shows a Bot news again when an older turn records after a newer one", () =>
  Effect.gen(function* () {
    const store = yield* BotStore.BotStore;
    const lead = bot("lead");
    const engineer = bot("engineer");
    yield* store.insert(lead);
    yield* store.insert(engineer);
    const message = (id: string, createdAt: string) =>
      store.insertPeerMessage({
        id,
        fromBotId: lead.id,
        toBotId: engineer.id,
        text: id,
        createdAt,
      });
    yield* message("first", "2026-11-26T01:00:00.000Z");
    yield* message("second", "2026-11-26T02:00:00.000Z");

    yield* store.markInboxSeen({ botId: engineer.id, seenAt: "2026-11-26T02:00:00.000Z" });
    yield* store.markInboxSeen({ botId: engineer.id, seenAt: "2026-11-26T01:00:00.000Z" });

    assert.deepStrictEqual(yield* store.readInbox(engineer.id), { messages: [], olderCount: 0 });
  }).pipe(Effect.provide(BotStore.layerMemory)),
);

it.effect(
  "imports each Bot's SOUL.md, NOW.md and MEMORY.md and the crew rules once, keeping _shared/ as it was",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-bot-docs-" });
      const config = ServerConfig.layerTest(baseDir, baseDir);
      const { stateDir } = yield* ServerConfig.ServerConfig.pipe(Effect.provide(config));
      const withStore = <A, E>(
        body: (store: BotStore.BotStore["Service"]) => Effect.Effect<A, E>,
      ) =>
        BotStore.BotStore.pipe(
          Effect.flatMap(body),
          Effect.provide(BotStore.layer.pipe(Layer.provide(config))),
        );
      const botsRoot = path.join(baseDir, "bots");
      const sharedDir = path.join(botsRoot, "_shared");
      const scout = { ...bot("scout"), folderPath: path.join(botsRoot, "scout") };
      const quiet = { ...bot("quiet"), folderPath: path.join(botsRoot, "quiet") };
      yield* withStore((store) => Effect.all([store.insert(scout), store.insert(quiet)]));
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`DROP TABLE bot_documents`;
        yield* sql`DROP TABLE bot_team`;
      }).pipe(
        Effect.provide(NodeSqliteClient.layer({ filename: path.join(stateDir, "bots.sqlite") })),
      );
      const longNow = "- follow up\n".repeat(400);
      yield* fileSystem.makeDirectory(scout.folderPath, { recursive: true });
      yield* fileSystem.makeDirectory(sharedDir, { recursive: true });
      yield* fileSystem.writeFileString(path.join(scout.folderPath, "SOUL.md"), "# Scout\n");
      yield* fileSystem.writeFileString(path.join(scout.folderPath, "NOW.md"), longNow);
      yield* fileSystem.writeFileString(path.join(scout.folderPath, "MEMORY.md"), "- Likes vp.\n");
      yield* fileSystem.writeFileString(path.join(sharedDir, "crew-rules.md"), "- Be kind.\n");
      yield* fileSystem.writeFileString(path.join(sharedDir, "plan.md"), "Ship it.\n");

      const imported = yield* withStore((store) =>
        Effect.all({ scout: store.readDocuments(scout.id), quiet: store.readDocuments(quiet.id) }),
      );
      assert.deepStrictEqual(imported, {
        scout: { soul: "# Scout\n", now: longNow, memory: "- Likes vp.\n", team: "- Be kind.\n" },
        quiet: { soul: "", now: "", memory: "", team: "- Be kind.\n" },
      });
      assert.deepStrictEqual((yield* fileSystem.readDirectory(scout.folderPath)).toSorted(), [
        "MEMORY.md.imported",
        "NOW.md.imported",
        "SOUL.md.imported",
      ]);
      assert.deepStrictEqual((yield* fileSystem.readDirectory(sharedDir)).toSorted(), [
        "crew-rules.md",
        "plan.md",
      ]);

      yield* fileSystem.writeFileString(path.join(scout.folderPath, "NOW.md"), "stale");
      yield* fileSystem.writeFileString(path.join(sharedDir, "TEAM.md"), "stale");
      const reopened = yield* withStore((store) => store.readDocuments(scout.id));
      assert.deepStrictEqual(reopened, imported.scout);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps the sidebar's groups and each group's order after a restart", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-bot-store-" });
    const config = ServerConfig.layerTest(baseDir, baseDir);
    const withStore = <A, E>(body: (store: BotStore.BotStore["Service"]) => Effect.Effect<A, E>) =>
      BotStore.BotStore.pipe(
        Effect.flatMap(body),
        Effect.provide(BotStore.layer.pipe(Layer.provide(config))),
      );
    const later = "2026-11-27T00:00:00.000Z";
    const inGroup = (slug: string, groupName: string) => ({ ...bot(slug), groupName });
    const writer = inGroup("writer", "Design");
    const editor = inGroup("editor", "Design");
    const critic = inGroup("critic", "Design");
    const deployer = inGroup("deployer", "Ops");
    const oncall = inGroup("oncall", "Ops");

    yield* withStore((store) =>
      Effect.forEach([writer, editor, critic, deployer, oncall], (each) => store.insert(each)).pipe(
        Effect.andThen(
          store.arrange(
            { _tag: "moveBot", botId: critic.id, groupName: "Design", beforeBotId: writer.id },
            later,
          ),
        ),
        Effect.andThen(
          store.arrange(
            { _tag: "moveBot", botId: oncall.id, groupName: "Design", beforeBotId: writer.id },
            later,
          ),
        ),
        Effect.andThen(
          store.arrange({ _tag: "renameGroup", from: "Ops", to: "Operations" }, later),
        ),
        Effect.andThen(store.arrange({ _tag: "addGroup", name: "Later" }, later)),
      ),
    );

    const reloaded = yield* withStore((store) =>
      Effect.all({ bots: store.list({ includeArchived: true }), groups: store.listGroups() }),
    );
    const slugsIn = (groupName: string) =>
      reloaded.bots.filter((each) => each.groupName === groupName).map(({ slug }) => slug);
    assert.deepStrictEqual(slugsIn("Design"), ["critic", "oncall", "writer", "editor"]);
    assert.deepStrictEqual(slugsIn("Operations"), ["deployer"]);
    assert.deepStrictEqual(reloaded.groups, ["Design", "Operations", "Later"]);
    // Clients refresh a Bot's icon rules when its updatedAt moves, which a new place alone must not do.
    assert.deepStrictEqual(
      Object.fromEntries(reloaded.bots.map(({ slug, updatedAt }) => [slug, updatedAt])),
      { critic: at, oncall: later, writer: at, editor: at, deployer: later },
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const withFreshStore = <A, E>(body: (store: BotStore.BotStore["Service"]) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-bot-store-" });
    return yield* BotStore.BotStore.pipe(
      Effect.flatMap(body),
      Effect.provide(BotStore.layer.pipe(Layer.provide(ServerConfig.layerTest(baseDir, baseDir)))),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const groupedBot = (slug: string, groupName: string) => ({ ...bot(slug), groupName });

it.effect("moves a group before another, or last", () =>
  withFreshStore((store) =>
    Effect.gen(function* () {
      for (const name of ["Creative", "Engineering", "Operations"]) {
        yield* store.arrange({ _tag: "addGroup", name }, at);
      }
      yield* store.arrange({ _tag: "moveGroup", name: "Operations", beforeName: "Creative" }, at);
      assert.deepStrictEqual(yield* store.listGroups(), ["Operations", "Creative", "Engineering"]);
      yield* store.arrange({ _tag: "moveGroup", name: "Operations", beforeName: null }, at);
      assert.deepStrictEqual(yield* store.listGroups(), ["Creative", "Engineering", "Operations"]);
      yield* store.arrange({ _tag: "moveGroup", name: "Creative", beforeName: "Gone" }, at);
      assert.deepStrictEqual(yield* store.listGroups(), ["Engineering", "Operations", "Creative"]);
    }),
  ),
);

it.effect("upgrades groups without a place to their alphabetical order", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-bot-store-" });
    const config = ServerConfig.layerTest(baseDir, baseDir);
    const { stateDir } = yield* ServerConfig.ServerConfig.pipe(Effect.provide(config));
    const withStore = <A, E>(body: (store: BotStore.BotStore["Service"]) => Effect.Effect<A, E>) =>
      BotStore.BotStore.pipe(
        Effect.flatMap(body),
        Effect.provide(BotStore.layer.pipe(Layer.provide(config))),
      );
    yield* withStore((store) => store.insert(groupedBot("planner", "operations")));
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DROP TABLE bot_groups`;
      yield* sql`CREATE TABLE bot_groups (name TEXT PRIMARY KEY)`;
      yield* sql`INSERT INTO bot_groups (name) VALUES ('Zine'), ('Creative')`;
    }).pipe(
      Effect.provide(NodeSqliteClient.layer({ filename: path.join(stateDir, "bots.sqlite") })),
    );

    const upgraded = yield* withStore((store) => store.listGroups());
    assert.deepStrictEqual(upgraded, ["Creative", "operations", "Zine"]);
    const moved = yield* withStore((store) =>
      store
        .arrange({ _tag: "moveGroup", name: "Zine", beforeName: "operations" }, at)
        .pipe(Effect.andThen(store.listGroups())),
    );
    assert.deepStrictEqual(moved, ["Creative", "Zine", "operations"]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps a group's place when it is renamed", () =>
  withFreshStore((store) =>
    Effect.gen(function* () {
      for (const name of ["Creative", "Engineering", "Operations"]) {
        yield* store.arrange({ _tag: "addGroup", name }, at);
      }
      yield* store.arrange({ _tag: "renameGroup", from: "Creative", to: "Studio" }, at);
      assert.deepStrictEqual(yield* store.listGroups(), ["Studio", "Engineering", "Operations"]);
    }),
  ),
);

it.effect("lists and moves a group that only a Bot names, until its last Bot leaves", () =>
  withFreshStore((store) =>
    Effect.gen(function* () {
      yield* store.arrange({ _tag: "addGroup", name: "Creative" }, at);
      yield* store.insert(groupedBot("deployer", "Operations"));
      yield* store.insert(groupedBot("builder", "Engineering"));
      assert.deepStrictEqual(yield* store.listGroups(), ["Creative", "Engineering", "Operations"]);
      yield* store.arrange({ _tag: "moveGroup", name: "Operations", beforeName: "Creative" }, at);
      assert.deepStrictEqual(yield* store.listGroups(), ["Operations", "Creative", "Engineering"]);
      const deployer = groupedBot("deployer", "Operations");
      yield* store.arrange(
        { _tag: "moveBot", botId: deployer.id, groupName: "Creative", beforeBotId: null },
        at,
      );
      assert.deepStrictEqual(yield* store.listGroups(), ["Creative", "Engineering"]);
    }),
  ),
);
