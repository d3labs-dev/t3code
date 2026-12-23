import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import { BotId, type BotRecord } from "@t3tools/contracts/bot";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import { primaryBot } from "./Bot.testFixtures.ts";
import { retireBotFeatures } from "./BotFeatureRetirement.ts";
import * as BotStore from "./BotStore.ts";

const intervalTask = (id: string) => ({
  id: ScheduledTaskId.make(id),
  title: id,
  prompt: "Check in.",
  enabled: true,
  schedule: { type: "interval" as const, everyMs: 60_000 },
  projectId: ProjectId.make("project:bots"),
  workspaceStrategy: { type: "root" as const },
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  runtimeMode: "full-access" as const,
  interactionMode: "default" as const,
});

it.effect(
  "retiring the check-in and consolidation deletes their tasks and empty HEARTBEAT.md, and moves a kept one to notes",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-bot-retire-" });
      const botIn = (name: string): BotRecord => ({
        ...primaryBot,
        id: BotId.make(name),
        folderPath: path.join(root, name),
      });
      const [empty, kept, keptAgain, none] = ["empty", "kept", "kept-again", "none"].map(botIn);
      for (const bot of [empty!, kept!, keptAgain!, none!]) {
        yield* fileSystem.makeDirectory(path.join(bot.folderPath, "notes"), { recursive: true });
      }
      const heartbeat = (bot: BotRecord) => path.join(bot.folderPath, "HEARTBEAT.md");
      const note = (bot: BotRecord, file: string) => path.join(bot.folderPath, "notes", file);
      yield* fileSystem.writeFileString(heartbeat(empty!), " \n");
      yield* fileSystem.writeFileString(heartbeat(kept!), "- Watch CI.");
      yield* fileSystem.writeFileString(heartbeat(keptAgain!), "- Watch deploys.");
      yield* fileSystem.writeFileString(note(keptAgain!, "heartbeat-retired.md"), "older note");

      const scheduledTasks = ScheduledTaskService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ManagedPolicy.layerTest(),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
            Layer.mock(ThreadManagementService.ThreadManagementService)({}),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/projects",
              isScratchProject: () => Effect.succeed(false),
            }),
            NodeCrypto.layer,
            Layer.succeed(Scheduler.Scheduler, { register: () => Effect.void }),
          ),
        ),
      );
      const remaining = yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        for (const id of [
          "bot-checkin:kept",
          "bot-checkin:empty",
          "bot-dream:kept",
          "user:daily",
        ]) {
          yield* service.upsert(intervalTask(id));
        }
        yield* retireBotFeatures;
        return (yield* service.list()).tasks.map((task) => task.id).toSorted();
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            scheduledTasks,
            Layer.mock(BotStore.BotStore)({
              list: () => Effect.succeed([empty!, kept!, keptAgain!, none!]),
            }),
          ),
        ),
      );

      expect(remaining).toEqual(["user:daily"]);
      for (const bot of [empty!, kept!, keptAgain!, none!]) {
        expect(yield* fileSystem.exists(heartbeat(bot))).toBe(false);
      }
      expect(yield* fileSystem.readFileString(note(kept!, "heartbeat-retired.md"))).toBe(
        "- Watch CI.",
      );
      expect(yield* fileSystem.readFileString(note(keptAgain!, "heartbeat-retired.md"))).toBe(
        "older note",
      );
      expect(yield* fileSystem.readFileString(note(keptAgain!, "heartbeat-retired-2.md"))).toBe(
        "- Watch deploys.",
      );
      expect(yield* fileSystem.exists(note(empty!, "heartbeat-retired.md"))).toBe(false);
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, SqlitePersistence.layerMemory)),
    ),
);
