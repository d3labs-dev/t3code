import {
  ClaudeSettings,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type ProviderInstanceId,
  type ServerSettings,
} from "@t3tools/contracts";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { resolveClaudeHomePath } from "../provider/Drivers/ClaudeHome.ts";

const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);

/** Claude session ids are UUIDs and name transcript files; anything else must not reach a path. */
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ClaudeSession {
  readonly providerInstanceId: ProviderInstanceId;
  readonly sessionId: string;
}

/** The Claude sessions a thread's provider threads and turns ran in. */
export const claudeSessionsOf = (records: {
  readonly providerThreads: ReadonlyArray<OrchestrationV2ProviderThread>;
  readonly providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>;
}): ReadonlyArray<ClaudeSession> => {
  const instanceByProviderThread = new Map(
    records.providerThreads.map((thread) => [thread.id, thread.providerInstanceId]),
  );
  const refs = [
    ...records.providerThreads.map((thread) => ({
      ref: thread.nativeThreadRef,
      providerInstanceId: thread.providerInstanceId,
    })),
    ...records.providerTurns.map((turn) => ({
      ref: turn.nativeThreadRef ?? null,
      providerInstanceId: instanceByProviderThread.get(turn.providerThreadId),
    })),
  ];
  return refs.flatMap(({ ref, providerInstanceId }) =>
    ref?.driver === "claudeAgent" &&
    ref.nativeId !== null &&
    SESSION_ID.test(ref.nativeId) &&
    providerInstanceId !== undefined
      ? [{ providerInstanceId, sessionId: ref.nativeId }]
      : [],
  );
};

const claudeHome = Effect.fn("BotTranscripts.claudeHome")(function* (
  settings: ServerSettings,
  providerInstanceId: ProviderInstanceId,
) {
  const instance = settings.providerInstances[providerInstanceId];
  const config = Option.getOrElse(decodeClaudeSettings(instance?.config ?? {}), () => ({
    homePath: "",
  }));
  const environment = yield* mergeProviderInstanceEnvironment(
    instance?.environment,
    yield* HostProcess.Environment,
  );
  return yield* resolveClaudeHomePath(config, environment);
});

/**
 * Deletes each session's transcript, `projects/<encoded cwd>/<session id>.jsonl`, and the folder of
 * its subagents' transcripts beside it, from the Claude home of the instance that ran it. Returns
 * the removed paths.
 */
export const deleteClaudeTranscripts = Effect.fn("BotTranscripts.deleteClaudeTranscripts")(
  function* (settings: ServerSettings, sessions: ReadonlyArray<ClaudeSession>) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const sessionIdsByHome = new Map<string, Set<string>>();
    for (const session of sessions) {
      const home = yield* claudeHome(settings, session.providerInstanceId);
      const ids = sessionIdsByHome.get(home) ?? new Set<string>();
      ids.add(session.sessionId);
      sessionIdsByHome.set(home, ids);
    }
    const removed: Array<string> = [];
    for (const [home, sessionIds] of sessionIdsByHome) {
      const projectsDir = path.join(home, "projects");
      const projects = yield* fileSystem
        .readDirectory(projectsDir)
        .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
      for (const project of projects) {
        for (const sessionId of sessionIds) {
          for (const name of [`${sessionId}.jsonl`, sessionId]) {
            const target = path.join(projectsDir, project, name);
            if (!(yield* fileSystem.exists(target))) continue;
            yield* fileSystem.remove(target, { recursive: true });
            removed.push(target);
          }
        }
      }
    }
    return removed;
  },
);
