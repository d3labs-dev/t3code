import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import * as Schema from "effect/Schema";

import { t3Platform } from "../platform/native.ts";
import { SavedDraftAttachment } from "./attachmentCache.ts";
import { draftsAtom, restoreDraftAttachments } from "./composerAttachments.ts";
import {
  QUEUED_EDIT_MARKER,
  readComposerDraft,
  waitForComposerDraftsLoaded,
} from "./composerDrafts.ts";
import { appAtomRegistry } from "./registry.ts";

/**
 * Upstream saves a draft's files only for new chats. This keeps an existing thread's too, so they
 * survive a restart like the text beside them.
 */
const THREAD_ATTACHMENTS_FILE = "draft-attachments.json";

const ThreadAttachments = Schema.fromJsonString(
  Schema.Record(Schema.String, Schema.Array(SavedDraftAttachment)),
);
const decode = Schema.decodeUnknownOption(ThreadAttachments);
const encode = Schema.encodeSync(ThreadAttachments);

let writes: Promise<void> = Promise.resolve();

function save() {
  const attachments = Object.fromEntries(
    Object.entries(appAtomRegistry.get(draftsAtom)).flatMap(([key, draft]) =>
      key.includes(QUEUED_EDIT_MARKER) || readComposerDraft(key).newChat
        ? []
        : [[key, draft.attachments] as const],
    ),
  );
  writes = writes
    .then(() => t3Platform().writeCacheFile(THREAD_ATTACHMENTS_FILE, encode(attachments)))
    .catch(() => undefined);
}

/** Puts saved files back in their drafts, then saves every change. Call once at app start. */
export async function keepThreadAttachments(): Promise<void> {
  const [raw] = await Promise.all([
    t3Platform().readCacheFile(THREAD_ATTACHMENTS_FILE),
    waitForComposerDraftsLoaded(),
  ]);
  const saved = decode(raw);
  if (saved._tag === "Some") {
    for (const [key, attachments] of Object.entries(saved.value)) {
      const thread = parseScopedThreadKey(key);
      if (thread) restoreDraftAttachments(key, thread.environmentId, attachments);
    }
  }
  appAtomRegistry.subscribe(draftsAtom, save);
}
