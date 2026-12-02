import type { BotId, BotTask } from "@t3tools/contracts";
import * as Result from "effect/Result";

export const MAX_HANDOFF_DEPTH = 4;

/**
 * Refuses a task that would loop back to a Bot that asked for work up its own parent chain, or
 * sit more than `MAX_HANDOFF_DEPTH` tasks deep. `ancestors` starts at the new task's parent.
 * Other open tasks don't count, however long they stay open.
 */
export function checkTaskChain(input: {
  readonly toBotId: BotId;
  readonly ancestors: ReadonlyArray<Pick<BotTask, "requesterBotId">>;
}): Result.Result<void, string> {
  if (input.ancestors.some(({ requesterBotId }) => requesterBotId === input.toBotId)) {
    return Result.fail(
      "That Bot already handed off work in this task's chain, so this task would loop back to it.",
    );
  }
  if (input.ancestors.length > MAX_HANDOFF_DEPTH) {
    return Result.fail(
      `This task would sit more than ${MAX_HANDOFF_DEPTH} tasks deep in its chain.`,
    );
  }
  return Result.succeed(undefined);
}
