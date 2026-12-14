import {
  OrchestratorMcpFailure,
  type BotRecord,
  type ProjectId,
  type ProviderInstanceId,
  type ThreadId,
} from "@t3tools/contracts";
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

/** Only the user moves a Bot to another provider: another adapter may ignore the Bot's tools. */
export const refuseBotProviderChange = (held: ProviderInstanceId, next: ProviderInstanceId) =>
  held === next
    ? Effect.void
    : Effect.fail(
        new OrchestratorMcpFailure({
          code: "capability_denied",
          message: `A Bot can't move from ${held} to ${next} here. Provider changes are made by the user in the UI.`,
        }),
      );

/** A Bot's own project is its folder, so its coding threads name a project or start with none. */
export const refuseBotFolderLaunch = (
  scope: McpInvocationContext.McpInvocationContext["Service"],
  target: { readonly projectId?: ProjectId | undefined; readonly scratch?: boolean | undefined },
) =>
  scope.bot === undefined || target.projectId !== undefined || target.scratch === true
    ? Effect.void
    : Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            "A Bot launches coding threads outside its folder: pass `projectId` for a project, or `scratch: true` for no project.",
        }),
      );
