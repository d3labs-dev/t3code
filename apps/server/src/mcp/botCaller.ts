import { OrchestratorMcpFailure, type BotRecord, type ThreadId } from "@t3tools/contracts";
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

export const callerBot = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  return yield* botOnThread(scope.thread?.threadId);
});

export const BOT_PROVIDER_CHANGE_REFUSAL = "Provider changes are made by the user in the UI.";
