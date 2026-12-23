import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2RunAttempt,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ClaudeSettings, type ServerSettings } from "@t3tools/contracts/settings";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { resolveAntigravityInstanceDirectories } from "../provider/antigravityAuthSupport.ts";
import { resolveClaudeHomePath } from "../provider/Drivers/ClaudeHome.ts";

const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);

/** Each driver's session ids name its files; anything else must not reach a path. */
const SESSION_ID = {
  claudeAgent: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  antigravity: /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
};
type TranscriptDriver = keyof typeof SESSION_ID;
const isTranscriptDriver = (driver: string): driver is TranscriptDriver =>
  Object.hasOwn(SESSION_ID, driver);

export interface ProviderSession {
  readonly driver: TranscriptDriver;
  readonly providerInstanceId: ProviderInstanceId;
  readonly sessionId: string;
}

/** The Claude and Antigravity sessions a thread's provider threads, turns and attempts ran in. */
export const providerSessionsOf = (records: {
  readonly providerThreads: ReadonlyArray<OrchestrationV2ProviderThread>;
  readonly providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>;
  readonly attempts: ReadonlyArray<OrchestrationV2RunAttempt>;
}): ReadonlyArray<ProviderSession> => {
  const providerThreads = new Map(records.providerThreads.map((thread) => [thread.id, thread]));
  const candidates = [
    ...records.providerThreads.map((thread) => ({
      thread,
      sessionId: thread.nativeThreadRef?.nativeId,
    })),
    ...records.providerTurns.map((turn) => ({
      thread: providerThreads.get(turn.providerThreadId),
      sessionId: turn.nativeThreadRef?.nativeId,
    })),
    ...records.attempts.map((attempt) => ({
      thread: providerThreads.get(attempt.providerThreadId),
      sessionId: attempt.nativeThreadId,
    })),
  ];
  const sessions = new Map<string, ProviderSession>();
  for (const { thread, sessionId } of candidates) {
    if (thread === undefined || sessionId == null) continue;
    const driver: string = thread.driver;
    const { providerInstanceId } = thread;
    if (!isTranscriptDriver(driver) || !SESSION_ID[driver].test(sessionId)) continue;
    sessions.set(`${providerInstanceId}\0${sessionId}`, { driver, providerInstanceId, sessionId });
  }
  return [...sessions.values()];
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
 * Where a session keeps its history. Claude: `projects/<encoded cwd>/<id>.jsonl` and the folder of
 * its subagents' transcripts beside it, in the instance's Claude home. Antigravity: its database,
 * brain folder and annotations in the private profile T3 passes as `--gemini-dir`.
 */
const sessionPaths = Effect.fn("BotTranscripts.sessionPaths")(function* (
  input: { readonly settings: ServerSettings; readonly stateDir: string },
  session: ProviderSession,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const id = session.sessionId;
  if (session.driver === "claudeAgent") {
    const projectsDir = path.join(
      yield* claudeHome(input.settings, session.providerInstanceId),
      "projects",
    );
    const projects = yield* fileSystem
      .readDirectory(projectsDir)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    return projects.flatMap((project) =>
      [`${id}.jsonl`, id].map((name) => path.join(projectsDir, project, name)),
    );
  }
  const { profile } = yield* resolveAntigravityInstanceDirectories(
    input.stateDir,
    session.providerInstanceId,
  ).pipe(Effect.provide(Digest.layerWebCrypto));
  const appData = path.join(profile, "antigravity-acp");
  return [
    ...[".db", ".db-wal", ".db-shm"].map((suffix) =>
      path.join(appData, "conversations", `${id}${suffix}`),
    ),
    path.join(appData, "brain", id),
    path.join(appData, "annotations", `${id}.pbtxt`),
  ];
});

/** Deletes the files where each session kept its history. Returns the removed paths. */
export const deleteProviderTranscripts = Effect.fn("BotTranscripts.deleteProviderTranscripts")(
  function* (
    input: { readonly settings: ServerSettings; readonly stateDir: string },
    sessions: ReadonlyArray<ProviderSession>,
  ) {
    const fileSystem = yield* FileSystem.FileSystem;
    const removed: Array<string> = [];
    for (const session of sessions) {
      for (const target of yield* sessionPaths(input, session)) {
        if (!(yield* fileSystem.exists(target))) continue;
        yield* fileSystem.remove(target, { recursive: true });
        removed.push(target);
      }
    }
    return removed;
  },
);
