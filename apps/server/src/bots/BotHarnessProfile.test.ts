import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import { ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as BotHarnessResolver from "../orchestration-v2/Adapters/BotHarnessResolver.ts";
import * as BotFolders from "./BotFolders.ts";
import { layerBotHarnessResolver } from "./BotHarnessProfile.ts";
import { primaryBot } from "./BotHeartbeat.testFixtures.ts";
import * as BotStore from "./BotStore.ts";

const unreadable = new BotStore.BotStoreError({ operation: "findByThreadId", cause: "disk" });

it.layer(
  layerBotHarnessResolver.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(BotStore.BotStore)({
          findByThreadId: () => Effect.fail(unreadable),
          findByHeartbeatThreadId: () => Effect.fail(unreadable),
        }),
        Layer.mock(BotFolders.BotFolders)({
          root: "/home/user/.t3/bots",
          sharedDir: "/home/user/.t3/bots/_shared",
          folderFor: (botId) => `/home/user/.t3/bots/${botId}`,
        }),
        NodeServices.layer,
      ),
    ),
  ),
)("an unreadable Bot store", (it) => {
  it.effect("stops a turn in a Bot's folder, and leaves other threads alone", () =>
    Effect.gen(function* () {
      const resolver = yield* BotHarnessResolver.BotHarnessResolver;
      const threadId = ThreadId.make("thread-spook");

      const inBotFolder = yield* Effect.flip(
        resolver.resolve({ threadId, cwd: "/home/user/.t3/bots/spook" }),
      );
      expect(inBotFolder).toBeInstanceOf(BotHarnessResolver.BotHarnessUnavailableError);

      const elsewhere = yield* resolver.resolve({ threadId, cwd: "/home/user/code/app" });
      expect(Option.isNone(elsewhere)).toBe(true);
    }),
  );
});

it.layer(NodeServices.layer)("a Bot's skills", (it) => {
  it.effect(
    "tells a running session once when its skill names change, not when a skill file does",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-bot-skills-home-" });
        const writeSkill = (name: string, description: string) => {
          const folder = path.join(home, ".agents", "skills", name);
          return fileSystem
            .makeDirectory(folder, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(
                  path.join(folder, "SKILL.md"),
                  `---\nname: ${name}\ndescription: ${description}\n---\n\nBody.\n`,
                ),
              ),
            );
        };
        yield* writeSkill("grilling", "Grill a plan.");
        yield* writeSkill("diagnosing-bugs", "Debug a failure.");

        const layerBots = Layer.mergeAll(
          BotStore.layerMemory,
          BotFolders.layer.pipe(
            Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-bot-skills-" })),
            Layer.provide(Layer.succeed(HostProcess.HomeDirectory, home)),
            Layer.provide(NodeCrypto.layer),
          ),
        );
        yield* Effect.gen(function* () {
          const store = yield* BotStore.BotStore;
          const folders = yield* BotFolders.BotFolders;
          const resolver = yield* BotHarnessResolver.BotHarnessResolver;
          const folderPath = yield* folders.ensure(folders.folderFor(primaryBot.id));
          const bot = {
            ...primaryBot,
            folderPath,
            skills: [TrimmedNonEmptyString.make("grilling")],
          };
          yield* store.insert(bot);
          const setSkills = (...skills: ReadonlyArray<string>) =>
            store.update({
              ...bot,
              skills: skills.map((skill) => TrimmedNonEmptyString.make(skill)),
            });
          const turn = Effect.gen(function* () {
            const update = yield* resolver.pendingUpdate({
              threadId: bot.threadId,
              cwd: folderPath,
              nativeThreadId: "session-1",
            });
            assert.isTrue(Option.isSome(update));
            if (Option.isNone(update)) return "";
            yield* update.value.record("session-1");
            return update.value.text;
          });
          const notice = (skills: string) =>
            `<bot-update>\nYour Bot setup changed. Any section below replaces the one in your instructions.\n\n## Skills\n\n${skills}\n</bot-update>`;

          const texts = [
            yield* turn,
            yield* writeSkill("grilling", "Grill a plan until it holds.").pipe(
              Effect.andThen(turn),
            ),
            yield* setSkills("grilling", "diagnosing-bugs").pipe(Effect.andThen(turn)),
            yield* turn,
            yield* setSkills("diagnosing-bugs").pipe(Effect.andThen(turn)),
            yield* turn,
          ];

          assert.deepStrictEqual(texts, [
            "",
            "",
            notice("grilling, diagnosing-bugs"),
            "",
            notice("diagnosing-bugs"),
            "",
          ]);
        }).pipe(Effect.provide(layerBotHarnessResolver.pipe(Layer.provideMerge(layerBots))));
      }),
  );
});
