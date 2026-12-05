import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as BotStore from "./BotStore.ts";

const RETIRED_TASK_PREFIXES = ["bot-checkin:", "bot-dream:"];
const HEARTBEAT_FILE = "HEARTBEAT.md";
const RETIRED_NOTE = "heartbeat-retired";

/**
 * Retires the Bot check-in, which events replaced, and memory consolidation, which compaction
 * replaced: deletes their scheduled tasks and each Bot folder's empty HEARTBEAT.md, and moves a
 * non-empty one into `notes/` so nothing is lost. Runs on every start before the scheduler's first
 * pass, so no retired task fires, and finds nothing once it has run.
 */
export const retireBotFeatures = Effect.gen(function* () {
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  const store = yield* BotStore.BotStore;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const freeNotePath = Effect.fn("BotFeatureRetirement.freeNotePath")(function* (notesDir: string) {
    for (let attempt = 1; ; attempt += 1) {
      const candidate = path.join(
        notesDir,
        attempt === 1 ? `${RETIRED_NOTE}.md` : `${RETIRED_NOTE}-${attempt}.md`,
      );
      if (!(yield* fileSystem.exists(candidate))) return candidate;
    }
  });

  const retireHeartbeatFile = Effect.fn("BotFeatureRetirement.retireHeartbeatFile")(
    function* (folderPath: string) {
      const heartbeatPath = path.join(folderPath, HEARTBEAT_FILE);
      const contents = yield* fileSystem.readFileString(heartbeatPath).pipe(
        Effect.asSome,
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.succeed(Option.none<string>()),
        ),
      );
      if (Option.isNone(contents)) return;
      if (contents.value.trim() === "") return yield* fileSystem.remove(heartbeatPath);
      const notesDir = path.join(folderPath, "notes");
      yield* fileSystem.makeDirectory(notesDir, { recursive: true });
      yield* fileSystem.rename(heartbeatPath, yield* freeNotePath(notesDir));
    },
    (effect, folderPath) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Couldn't retire a Bot's HEARTBEAT.md.", { folderPath, cause }),
        ),
      ),
  );

  const { tasks } = yield* scheduledTasks.list();
  yield* Effect.forEach(
    tasks.filter((task) => RETIRED_TASK_PREFIXES.some((prefix) => task.id.startsWith(prefix))),
    (task) => scheduledTasks.delete({ id: task.id }),
    { discard: true },
  );
  const bots = yield* store.list({ includeArchived: true });
  yield* Effect.forEach(bots, (bot) => retireHeartbeatFile(bot.folderPath), { discard: true });
}).pipe(
  Effect.catch((cause) => Effect.logWarning("Couldn't retire old Bot features.", { cause })),
  Effect.withSpan("BotFeatureRetirement.retire"),
);
