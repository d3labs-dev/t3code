import type {
  BotListResult,
  BotRecord,
  ScheduledTask,
  ScheduledTaskId,
  ScheduledTaskUpsertInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import type * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";

type ScheduledTasks = ScheduledTaskService.ScheduledTaskService["Service"];

export type BotTaskInput = ScheduledTaskUpsertInput & { readonly id: ScheduledTaskId };

const sameTask = (task: ScheduledTask, input: BotTaskInput) =>
  task.title === input.title &&
  task.prompt === input.prompt &&
  task.enabled === input.enabled &&
  JSON.stringify(task.schedule) === JSON.stringify(input.schedule) &&
  task.projectId === input.projectId &&
  task.threadId === input.threadId &&
  task.threadMode === input.threadMode;

/** Saves a Bot's own task only when it is missing or differs, so a due run keeps its time. */
export const saveBotTask = (
  scheduledTasks: ScheduledTasks,
  existing: ScheduledTask | undefined,
  input: BotTaskInput,
) =>
  existing !== undefined && sameTask(existing, input)
    ? Effect.void
    : scheduledTasks.upsert(input).pipe(Effect.asVoid);

export const disableBotTask = (
  scheduledTasks: ScheduledTasks,
  existing: ScheduledTask | undefined,
) =>
  existing?.enabled === true
    ? scheduledTasks.setEnabled({ id: existing.id, enabled: false }).pipe(Effect.asVoid)
    : Effect.void;

/**
 * Brings each Bot's task in line with the Bot whenever the fields it reads change, starting with
 * the first list on boot, which is how existing Bots get their task.
 */
export const syncBotTasks = <K, E, R, ListError>(input: {
  readonly scheduledTasks: ScheduledTasks;
  readonly bots: Stream.Stream<BotListResult, ListError>;
  readonly key: (bot: BotRecord) => K;
  readonly sync: (bot: BotRecord, existing: ScheduledTask | undefined) => Effect.Effect<void, E, R>;
  readonly taskId: (bot: BotRecord) => ScheduledTaskId;
}) =>
  Stream.runForEach(
    input.bots.pipe(
      Stream.map((list) => list.bots.map((entry) => entry.bot)),
      Stream.changesWith(
        (left, right) =>
          JSON.stringify(left.map(input.key)) === JSON.stringify(right.map(input.key)),
      ),
    ),
    (bots) =>
      input.scheduledTasks.list().pipe(
        Effect.flatMap(({ tasks }) =>
          Effect.forEach(
            bots,
            (bot) => {
              const id = input.taskId(bot);
              return input.sync(
                bot,
                tasks.find((task) => task.id === id),
              );
            },
            { discard: true },
          ),
        ),
        Effect.catch((cause) => Effect.logWarning("bot task sync failed", { cause })),
      ),
  );
