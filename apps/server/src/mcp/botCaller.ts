import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BotRecord } from "@t3tools/contracts/bot";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as BotService from "../bots/BotService.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";

export const botOnThread = Effect.fn("mcp.botOnThread")(function* (threadId: ThreadId | undefined) {
  if (threadId === undefined) return Option.none<BotRecord>();
  return yield* (yield* BotService.BotService)
    .getByThreadId(threadId)
    .pipe(
      Effect.mapError(
        (error) =>
          new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
      ),
    );
});

/** A Bot reads a thread the way a parent reads its subagent: the latest message, whole up to a wake's length. */
export const BOT_THREAD_READ_DEFAULTS = {
  limit: 1,
  maxCharsPerItem: BotService.MAX_WAKE_TEXT_LENGTH,
} as const;

export const callerBot = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  return yield* botOnThread(scope.thread?.threadId);
});

/** Only `bot_update`, which asks the user, moves a Bot to another provider. */
export const refuseBotProviderChange = (held: ProviderInstanceId, next: ProviderInstanceId) =>
  held === next
    ? Effect.void
    : Effect.fail(
        new OrchestratorMcpFailure({
          code: "capability_denied",
          message: `A Bot can't move from ${held} to ${next} here. Provider changes are made by the user in the UI.`,
        }),
      );

/** A Bot's own project is its folder, so its launch that names no project starts a scratch thread. */
export const launchesScratch = (
  scope: McpInvocationContext.McpInvocationContext["Service"],
  input: { readonly projectId?: ProjectId | undefined; readonly scratch?: boolean | undefined },
) => input.scratch === true || (scope.bot !== undefined && input.projectId === undefined);
