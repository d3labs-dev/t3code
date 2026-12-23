import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BotHarnessProfile } from "@t3tools/contracts/bot";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProviderSkill } from "@t3tools/contracts/server";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { ProviderAdapterProtocolError } from "./ProviderAdapter.ts";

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

/** What changed in a Bot's setup since a native session last saw it, and what reached it since. */
export interface BotUpdate {
  /** Empty when nothing changed and nothing reached the Bot; setup changes skip a first prompt. */
  readonly text: string;
  /** Marks this setup, the Bot's own edits and its news seen; run it when an accepted turn ends. */
  readonly record: (nativeThreadId: string) => Effect.Effect<void>;
}

/** Where a Bot's chat compacts, on whichever turn reaches it. A lower limit already set wins. */
export const BOT_COMPACT_TOKENS = 200_000;

/** For a provider whose session has no system prompt of its own to carry the profile. */
export const botProfileInstructions = (profile: BotHarnessProfile): string =>
  [profile.staticInstructions, profile.dynamicContext]
    .filter((section) => section.trim().length > 0)
    .join("\n\n");

const none = () => Effect.succeedNone;

export class BotHarnessResolver extends Context.Reference<{
  readonly resolve: (
    thread: BotHarnessThread,
  ) => Effect.Effect<Option.Option<BotHarnessProfile>, BotHarnessUnavailableError>;
  readonly pendingUpdate: (
    thread: BotHarnessThread & { readonly nativeThreadId: string | null },
  ) => Effect.Effect<Option.Option<BotUpdate>, BotHarnessUnavailableError>;
}>("t3/orchestration-v2/BotHarnessResolver", {
  defaultValue: () => ({ resolve: none, pendingUpdate: none }),
}) {}

/** The skills a Bot's folder gives its sessions, or none for a folder that is not a Bot's. */
export class BotFolderSkills extends Context.Reference<
  (cwd: string) => Effect.Effect<Option.Option<ReadonlyArray<ServerProviderSkill>>>
>("t3/orchestration-v2/BotFolderSkills", { defaultValue: () => none }) {}

/** A Bot thread's profile as instruction text, empty for any other thread. */
export const readBotInstructions = (
  resolver: Effect.Success<typeof BotHarnessResolver>,
  driver: ProviderDriverKind,
  thread: BotHarnessThread,
) =>
  resolver.resolve(thread).pipe(
    Effect.map(Option.match({ onNone: () => "", onSome: botProfileInstructions })),
    Effect.mapError(
      (cause) =>
        new ProviderAdapterProtocolError({ driver, detail: cause.message, payload: cause }),
    ),
  );
