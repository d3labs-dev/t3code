import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";

import type * as CursorAgentSdk from "./CursorAgentSdk.ts";

/** A Cursor agent that finishes every run at once and hands back each message it was sent. */
export const makeFinishingCursorAgent = Effect.gen(function* () {
  const messages = yield* Queue.unbounded<string>();
  let runs = 0;
  const runner: CursorAgentSdk.CursorAgentSdkRunner["Service"] = {
    assertComplete: Effect.void,
    open: () =>
      Effect.succeed({
        agentId: "native-cursor-agent",
        listMessages: Effect.succeed([]),
        close: Effect.void,
        send: (input) =>
          Effect.sync(() => {
            Queue.offerUnsafe(
              messages,
              typeof input.message === "string" ? input.message : input.message.text,
            );
            runs += 1;
            const runId = `native-cursor-run-${runs}`;
            return {
              agentId: "native-cursor-agent",
              runId,
              wait: Effect.succeed({
                id: runId,
                requestId: `native-request-${runs}`,
                status: "finished" as const,
                model: { id: "composer-2.5" },
                durationMs: 1,
              }),
              cancel: Effect.void,
            };
          }),
      }),
  };
  return { runner, nextMessage: Queue.take(messages) };
});
