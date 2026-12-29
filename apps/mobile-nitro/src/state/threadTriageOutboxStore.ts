import {
  makeCardAnswerOutboxStore,
  makeThreadTriageOutboxStore,
  ThreadTriageOutboxStorageError,
} from "@t3tools/client-runtime/platform";
import * as Effect from "effect/Effect";

import { clearWhenEnvironmentRemoved } from "../connection/environmentOwnedData.ts";
import { readDocumentFileMovedFromCache } from "../platform/documentFile.ts";
import { t3Platform } from "../platform/native.ts";
import { whenLaunchSettled } from "../platform/startupTrace.ts";

/** A documents file, so neither the OS purging the cache nor clearing it loses unsynced changes. */
function documentOutbox(file: string) {
  // This process is the file's only writer, so once read, memory matches the file and the read
  // on each shell status change (several per resume) skips the disk.
  let stored: string | null | undefined;
  // An interrupted update's promise keeps running, so updates queue here rather than on the fiber.
  let settled: Promise<void> = Promise.resolve();
  return (next: (stored: string | null) => string | null) =>
    Effect.tryPromise({
      try: () => {
        const update = settled.then(async () => {
          if (stored === undefined) {
            // The outbox reads on every shell status, the first ones during cold launch. The file
            // waits for the first Chats rows; the replay of what it holds waits on this read.
            await whenLaunchSettled();
            stored = (await readDocumentFileMovedFromCache(t3Platform(), file)) ?? null;
          }
          const value = next(stored);
          if (value === null) return;
          await t3Platform().writeDocumentFile(file, value);
          stored = value;
        });
        settled = update.catch(() => undefined);
        return update;
      },
      catch: (cause) => new ThreadTriageOutboxStorageError({ cause }),
    });
}

/** apps/mobile's mobileThreadTriageOutboxStore. */
export const nitroThreadTriageOutboxStore = makeThreadTriageOutboxStore(
  documentOutbox("thread-triage-outbox.json"),
);

export const nitroCardAnswerOutboxStore = makeCardAnswerOutboxStore(
  documentOutbox("card-answer-outbox.json"),
);

clearWhenEnvironmentRemoved((environmentId) =>
  Effect.runPromise(nitroThreadTriageOutboxStore.clearEnvironment(environmentId)),
);
clearWhenEnvironmentRemoved((environmentId) =>
  Effect.runPromise(nitroCardAnswerOutboxStore.clearEnvironment(environmentId)),
);
