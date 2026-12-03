import type {
  BotListResult,
  BotRecord,
  ScheduledTask,
  ScheduledTaskId,
  ScheduledTaskUpsertInput,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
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

/** Skips the write when nothing changed, so the reconcile settles. */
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

const taskFields = (task: ScheduledTask) => [
  task.id,
  task.title,
  task.prompt,
  task.enabled,
  task.schedule,
  task.projectId,
  task.threadId,
  task.threadMode,
];

/**
 * Converges each Bot's task on what the Bot's settings say whenever either side changes: the first
 * pass on boot gives existing Bots their task, and an edit, pause or delete in Settings is undone.
 */
export const syncBotTasks = <K, E, R, ListError>(input: {
  readonly scheduledTasks: ScheduledTasks;
  readonly bots: Stream.Stream<BotListResult, ListError>;
  readonly key: (bot: BotRecord) => K;
  readonly sync: (bot: BotRecord, existing: ScheduledTask | undefined) => Effect.Effect<void, E, R>;
  readonly taskId: (bot: BotRecord) => ScheduledTaskId;
}) =>
  Stream.runForEach(
    Stream.zipLatest(
      input.bots.pipe(
        Stream.map((list) => list.bots.map((entry) => entry.bot)),
        Stream.changesWith(
          (left, right) =>
            JSON.stringify(left.map(input.key)) === JSON.stringify(right.map(input.key)),
        ),
      ),
      input.scheduledTasks.subscribeList().pipe(
        Stream.tapCause((cause) => Effect.logWarning("bot task list failed", { cause })),
        Stream.retry(Schedule.spaced(Duration.seconds(5))),
        Stream.map((list) => list.tasks),
        Stream.changesWith(
          (left, right) =>
            JSON.stringify(left.map(taskFields)) === JSON.stringify(right.map(taskFields)),
        ),
      ),
    ),
    ([bots, tasks]) =>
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
  );
