import { ThreadId, type BotHarnessProfile } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export class BotHarnessUnavailableError extends Schema.TaggedError<BotHarnessUnavailableError>()(
  "BotHarnessUnavailableError",
  { threadId: ThreadId, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Couldn't read the Bot for thread ${this.threadId}, so its turn didn't start without its tool limits.`;
  }
}

export interface BotHarnessThread {
  readonly threadId: ThreadId;
  /** The session's working directory, which tells a Bot's thread apart when its store can't. */
  readonly cwd: string | null;
}

/** What changed in a Bot's setup since a native session last saw it. */
export interface BotUpdate {
  /** The `<bot-update>` part; empty when nothing changed or on the session's first prompt. */
  readonly text: string;
  /** Marks this setup seen by the session; run it only once the provider accepted the prompt. */
  readonly record: (nativeThreadId: string) => Effect.Effect<void>;
  /** Marks the Bot's own NOW.md and MEMORY.md edits seen; run it once that provider turn ends. */
  readonly recordOwnEdits: (nativeThreadId: string) => Effect.Effect<void>;
}

export class BotHarnessResolver extends Context.Reference<{
  readonly resolve: (
    thread: BotHarnessThread,
  ) => Effect.Effect<Option.Option<BotHarnessProfile>, BotHarnessUnavailableError>;
  readonly pendingUpdate: (
    thread: BotHarnessThread & { readonly nativeThreadId: string },
  ) => Effect.Effect<Option.Option<BotUpdate>, BotHarnessUnavailableError>;
}>("t3/orchestration-v2/BotHarnessResolver", {
  defaultValue: () => ({
    resolve: () => Effect.succeedNone,
    pendingUpdate: () => Effect.succeedNone,
  }),
}) {}
