import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  BotAvatarReference,
  type BotExchange,
  BotExchangeId,
  BotId,
  type BotRecord,
  BotSlug,
  DEFAULT_BOT_ICON_RULES,
  DEFAULT_BOT_PROACTIVE_CONFIG,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import { checkHandoff } from "./BotHandoff.ts";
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
  tools: [],
  mcpServerNames: [],
  customMcpServers: {},
  skills: [],
  systemPromptMode: "custom",
  proactive: DEFAULT_BOT_PROACTIVE_CONFIG,
  iconRules: DEFAULT_BOT_ICON_RULES,
  muted: false,
  threadId: ThreadId.make(`thread-${slug}`),
  folderPath: `/bots/${slug}`,
  archivedAt: null,
  createdAt: at,
  updatedAt: at,
});

it.effect(
  "opens a database from before handoff rules and mentions with its rows and without old hop counts as depth",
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
        yield* sql`ALTER TABLE bots ADD COLUMN hop_count INTEGER NOT NULL DEFAULT 0`;
        yield* sql`UPDATE bots SET hop_count = 3`;
        yield* sql`ALTER TABLE bots DROP COLUMN chain_started_at`;
        yield* sql`ALTER TABLE bot_exchanges RENAME COLUMN depth TO hop_count`;
        yield* sql`ALTER TABLE bot_exchanges DROP COLUMN source_thread_id`;
        yield* sql`
        INSERT INTO bot_exchanges VALUES (
          'legacy', 'bot_message', ${engineer.id}, ${reviewer.id}, ${reviewer.threadId}, 'run-1',
          6, 1, 'pending', NULL, ${at}, NULL
        )
      `;
      }).pipe(
        Effect.provide(NodeSqliteClient.layer({ filename: path.join(stateDir, "bots.sqlite") })),
      );

      const handoff: BotExchange = {
        id: BotExchangeId.make("handoff"),
        kind: "bot_message",
        fromBotId: reviewer.id,
        toBotId: engineer.id,
        watchedThreadId: engineer.threadId,
        sourceThreadId: null,
        targetRunId: null,
        depth: 3,
        expectReply: true,
        status: "pending",
        summary: null,
        createdAt: at,
        resolvedAt: null,
      };
      const mention: BotExchange = {
        ...handoff,
        id: BotExchangeId.make("mention"),
        kind: "mention",
        fromBotId: engineer.id,
        toBotId: null,
        sourceThreadId: ThreadId.make("thread-source"),
        depth: 0,
        expectReply: false,
      };
      const [bots, kept, inserted, chainStartedAt] = yield* withStore((store) =>
        Effect.all([
          store.list({ includeArchived: true }),
          store.listOpenHandoffs(),
          store.insertExchange(handoff).pipe(Effect.andThen(store.insertExchange(mention))),
          store
            .startFreshChain({ threadId: engineer.threadId, at })
            .pipe(Effect.andThen(store.getChainStartedAt(engineer.id))),
        ]),
      );
      assert.deepStrictEqual(bots, [engineer, reviewer]);
      assert.strictEqual(chainStartedAt, at);
      assert.deepStrictEqual(
        kept.map(({ id, depth }) => ({ id, depth })),
        [{ id: BotExchangeId.make("legacy"), depth: 0 }],
      );
      assert.isTrue(inserted);
      const nextFromReviewer = checkHandoff({
        fromBotId: reviewer.id,
        toBotId: BotId.make("bot-designer"),
        open: kept,
        chainStartedAt: null,
      });
      assert.deepStrictEqual(nextFromReviewer, Result.succeed(1));

      const afterReopen = yield* withStore((store) => store.listExchangesForBot(engineer.id));
      assert.deepStrictEqual(
        afterReopen.map(({ id, depth }) => ({ id, depth })),
        [
          { id: BotExchangeId.make("mention"), depth: 0 },
          { id: BotExchangeId.make("handoff"), depth: 3 },
          { id: BotExchangeId.make("legacy"), depth: 0 },
        ],
      );
      assert.deepStrictEqual(afterReopen[0], mention);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps a Bot's icon rules and reads a Bot saved before them as the defaults", () =>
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

    const painter: BotRecord = {
      ...bot("painter"),
      iconRules: {
        order: ["lastCalled", "workDuration", "leftOnDelivered"],
        timelines: {
          workDuration: [
            { startMinutes: 15, image: BotAvatarReference.make(`avatar:${"b".repeat(64)}.webp`) },
          ],
          leftOnDelivered: [],
          lastCalled: [],
        },
        ruleShapes: { workDuration: null, leftOnDelivered: "cat", lastCalled: "crown" },
        lastCalledShapeAfterMinutes: 90,
      },
    };
    const legacy = bot("legacy");
    yield* withStore((store) => Effect.all([store.insert(painter), store.insert(legacy)]));
    assert.deepStrictEqual(
      yield* withStore((store) => store.get(painter.id)),
      Option.some(painter),
    );

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`ALTER TABLE bots DROP COLUMN icon_rules_json`;
    }).pipe(
      Effect.provide(NodeSqliteClient.layer({ filename: path.join(stateDir, "bots.sqlite") })),
    );
    const reread = yield* withStore((store) => store.get(painter.id));
    assert.deepStrictEqual(
      Option.map(reread, (record) => record.iconRules),
      Option.some(DEFAULT_BOT_ICON_RULES),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
