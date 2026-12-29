import {
  makeCardAnswerOutboxStore,
  makeThreadTriageOutboxStore,
  ThreadTriageOutboxStorageError,
} from "@t3tools/client-runtime/platform";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

async function withOutboxLock(key: string, signal: AbortSignal, modify: () => void) {
  if (navigator.locks) return navigator.locks.request(key, { signal }, modify);

  // Plain HTTP LAN tabs lack Web Locks. IndexedDB serializes readwrite transactions on one store.
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open(key);
    open.onupgradeneeded = () => open.result.createObjectStore(key);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => resolve(open.result);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(key, "readwrite");
      transaction.onabort = () => reject(transaction.error);
      transaction.objectStore(key).get(key).onsuccess = () => {
        try {
          if (!signal.aborted) modify();
          // A later transaction abort cannot roll back the localStorage write.
          resolve();
        } catch (cause) {
          reject(cause);
        }
      };
    });
  } finally {
    database.close();
  }
}

/** In localStorage, so tabs share it and clearing the environment cache keeps unsynced changes. */
const browserOutbox = (key: string) =>
  [
    (next: (stored: string | null) => string | null) =>
      Effect.tryPromise({
        try: (signal) =>
          withOutboxLock(key, signal, () => {
            const value = next(window.localStorage.getItem(key));
            if (value !== null) window.localStorage.setItem(key, value);
          }),
        catch: (cause) => new ThreadTriageOutboxStorageError({ cause }),
      }),
    Stream.callback<void>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const listener = (event: StorageEvent) => {
            if (event.key === key || event.key === null) Queue.offerUnsafe(queue, undefined);
          };
          window.addEventListener("storage", listener);
          return listener;
        }),
        (listener) => Effect.sync(() => window.removeEventListener("storage", listener)),
      ).pipe(Effect.asVoid),
    ),
  ] as const;

export const browserThreadTriageOutboxStore = makeThreadTriageOutboxStore(
  ...browserOutbox("t3code:thread-triage-outbox"),
);

export const browserCardAnswerOutboxStore = makeCardAnswerOutboxStore(
  ...browserOutbox("t3code:card-answer-outbox"),
);
