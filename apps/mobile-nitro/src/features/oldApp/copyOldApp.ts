import { deriveThreadTitleSeed } from "@t3tools/client-runtime/operations";
import { ConnectionCatalogDocument } from "@t3tools/client-runtime/platform";
import { decodeReviewDrafts } from "@t3tools/client-runtime/pull-request-review-drafts";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { PastedTextAttachmentSource } from "@t3tools/contracts/chatAttachment";
import {
  type ComposerContextRecord,
  OrchestrationMessageContext,
} from "@t3tools/contracts/composerContext";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  ProviderInteractionMode,
  RuntimeMode,
} from "@t3tools/contracts/providerPolicy";
import { COLORLESS_SEED } from "@t3tools/shared/customBackgroundColors";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { videoMimeType } from "@t3tools/shared/video";
import type { OldAppData, T3Platform } from "app-t3platform";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { SavedDraftAttachment } from "../../state/attachmentCache.ts";
import type { DraftsDocument } from "../../state/composerDrafts.ts";
import { decodePreferences, encodePreferences } from "../../state/preferences.logic.ts";
import type { QueuedNewChat } from "../../state/threadOutbox.ts";

type OldApp = Pick<
  OldAppData,
  "readSecret" | "readPreferences" | "readFile" | "listFiles" | "copyFile"
>;
type NewApp = Pick<
  T3Platform,
  "getSecureItem" | "setSecureItem" | "readCacheFile" | "writeCacheFile"
>;

const CATALOG = "t3code.connection-catalog.v1";
// Servers accept a paired phone's token only with a proof signed by this key.
const PROOF_KEY = "t3code.cloud.dpop-proof-key";
// Servers keep a phone's push registration under this id, so a new one would leave two behind.
const DEVICE_ID = "t3code.agent-awareness.device-id";

// apps/mobile's use-composer-drafts.ts and thread-outbox-model.ts import React Native, so the
// fields carried over are repeated here.
const OldAttachment = Schema.Struct({
  id: Schema.String,
  type: Schema.Literals(["image", "file"]),
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  fileUri: Schema.optional(Schema.String),
  source: Schema.optional(PastedTextAttachmentSource),
});
const OldContent = {
  text: Schema.String,
  context: Schema.optional(Schema.Unknown),
  attachments: Schema.Array(OldAttachment),
  modelSelection: Schema.optional(ModelSelection),
  runtimeMode: Schema.optional(RuntimeMode),
};
const OldWorkspace = {
  branch: Schema.NullOr(Schema.String),
  worktreePath: Schema.NullOr(Schema.String),
  startFromOrigin: Schema.optional(Schema.Boolean),
  pullRequestReference: Schema.optional(Schema.String),
  repositories: Schema.optional(Schema.Array(Schema.String)),
};
const WorkspaceMode = Schema.Literals(["local", "worktree"]);

const OldDraft = Schema.Struct({
  ...OldContent,
  workspaceSelection: Schema.optional(Schema.Struct({ ...OldWorkspace, mode: WorkspaceMode })),
  project: Schema.optional(Schema.Struct({ environmentId: EnvironmentId, projectId: ProjectId })),
});
type OldDraft = typeof OldDraft.Type;

const OldMessage = Schema.Struct({
  ...OldContent,
  environmentId: EnvironmentId,
  threadId: ThreadId,
  messageId: MessageId,
  commandId: CommandId,
  restoreToDraft: Schema.optional(Schema.Boolean),
  interactionMode: Schema.optional(ProviderInteractionMode),
  creation: Schema.optional(
    Schema.Struct({
      ...OldWorkspace,
      projectId: ProjectId,
      projectTitle: Schema.optional(Schema.String),
      projectCwd: Schema.optional(Schema.String),
      workspaceMode: WorkspaceMode,
    }),
  ),
  createdAt: Schema.String,
});
type OldMessage = typeof OldMessage.Type;

/** The Material blue the old app saved as the color of a picture without any. */
const OLD_COLORLESS_SEED = 0xff4285f4;

const decodeCatalog = Schema.decodeSync(Schema.fromJsonString(ConnectionCatalogDocument));
const JsonObject = Schema.Record(Schema.String, Schema.Unknown);
const decodeObject = Schema.decodeUnknownOption(Schema.fromJsonString(JsonObject));
const decodeDrafts = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ drafts: JsonObject })),
);
const decodeDraft = Schema.decodeUnknownOption(OldDraft);
const decodeMessage = Schema.decodeUnknownOption(Schema.fromJsonString(OldMessage));
const decodeContext = Schema.decodeUnknownOption(OrchestrationMessageContext);

const has = async (app: NewApp, file: string) => (await app.readCacheFile(file)) !== undefined;

async function writeNew(app: NewApp, file: string, contents: object) {
  if (!(await has(app, file))) await app.writeCacheFile(file, JSON.stringify(contents));
}

function copySecret(old: OldApp, app: NewApp, name: string) {
  if (app.getSecureItem(name) !== undefined) return;
  const saved = old.readSecret(name);
  if (saved === undefined) return;
  // Nitro can't add a server while the catalog it has is unreadable.
  if (name === CATALOG) decodeCatalog(saved);
  app.setSecureItem(name, saved);
}

async function copySettings(old: OldApp, app: NewApp) {
  if (await has(app, "preferences.json")) return;
  for (const name of old.listFiles("phone-background")) {
    old.copyFile(`phone-background/${name}`, `phone-background/${name}`);
  }
  const saved = decodeObject(old.readPreferences());
  if (Option.isNone(saved)) return;
  const { themeMode, ...settings } = saved.value;
  const theme = themeMode === "system" ? "auto" : themeMode;
  const preferences = decodePreferences(JSON.stringify({ ...settings, theme }));
  const sourceColors = Object.fromEntries(
    Object.entries(preferences.phoneBackground?.sourceColors ?? {}).map(([imageId, seed]) => [
      imageId,
      seed === OLD_COLORLESS_SEED ? COLORLESS_SEED : seed,
    ]),
  );
  const phoneBackground = preferences.phoneBackground && {
    ...preferences.phoneBackground,
    sourceColors,
  };
  await app.writeCacheFile(
    "preferences.json",
    encodePreferences({ ...preferences, phoneBackground }),
  );
}

async function copyReviewDrafts(old: OldApp, app: NewApp) {
  if (await has(app, "pull-request-drafts.json")) return;
  const saved = old.readFile("pull-request-drafts/drafts.json");
  if (saved === undefined || Option.isNone(Option.liftThrowable(decodeReviewDrafts)(saved))) return;
  await app.writeCacheFile("pull-request-drafts.json", saved);
}

interface Content {
  readonly text: string;
  readonly records: ReadonlyArray<ComposerContextRecord>;
  readonly attachments: ReadonlyArray<typeof SavedDraftAttachment.Type>;
}

/** What was typed, with its files copied. Nitro lists files beside the text instead of in it. */
function readContent(old: OldApp, saved: Pick<OldDraft, "text" | "context" | "attachments">) {
  const records = Option.match(decodeContext(saved.context), {
    onNone: () => [],
    onSome: (context) => context.records,
  });
  const files = new Set(
    records.flatMap((record) => ("attachmentId" in record ? [record.contextId] : [])),
  );
  return {
    text: replaceComposerContextReferences(saved.text, (reference) =>
      files.has(reference.contextId) ? "" : reference.source,
    ),
    records: records.filter((record) => !files.has(record.contextId)),
    attachments: saved.attachments.flatMap((attachment) => {
      const { id, type, name, mimeType, sizeBytes, fileUri } = attachment;
      if (fileUri === undefined) return [];
      const file = decodeURIComponent(fileUri.slice(fileUri.lastIndexOf("/") + 1));
      const path = `composer-attachments/${file}`;
      if (!old.copyFile(`t3-composer-attachments/${file}`, path)) return [];
      return [
        {
          id,
          kind: type === "file" && videoMimeType(attachment) !== null ? "video" : type,
          path,
          name,
          mimeType,
          sizeBytes,
          width: 0,
          height: 0,
          thumbnailPath: "",
          ...(attachment.source ? { source: attachment.source } : {}),
        },
      ];
    }),
  } satisfies Content;
}

const isEmpty = ({ text, attachments }: Content) => text.trim() === "" && attachments.length === 0;

function joinContent(parts: ReadonlyArray<Content>): Content {
  return {
    text: parts
      .map((part) => part.text)
      .filter((text) => text.trim() !== "")
      .join("\n\n"),
    records: [
      ...new Map(parts.flatMap((part) => part.records).map((r) => [r.contextId, r])).values(),
    ],
    attachments: [
      ...new Map(parts.flatMap((part) => part.attachments).map((a) => [a.id, a])).values(),
    ],
  };
}

const contextOf = ({ records }: Content) =>
  records.length === 0 ? {} : { context: { version: 1 as const, records } };

/** The queued chat, or null when Nitro can't send it as it was and it has to be a draft. */
function queuedChat(message: OldMessage, content: Content): QueuedNewChat | null {
  const { creation, modelSelection, runtimeMode } = message;
  if (!creation?.projectCwd || !modelSelection || !runtimeMode || creation.worktreePath !== null)
    return null;
  const { environmentId, threadId, messageId, commandId, createdAt } = message;
  const { projectId, projectTitle, projectCwd, workspaceMode, branch } = creation;
  return {
    environmentId,
    threadId,
    messageId,
    commandId,
    createdAt,
    text: content.text,
    ...contextOf(content),
    attachments: content.attachments,
    title: deriveThreadTitleSeed({
      text: content.text,
      attachments: content.attachments.map(({ kind, name, mimeType, sizeBytes }) => ({
        type: kind === "image" ? "image" : "file",
        name,
        mimeType,
        sizeBytes,
      })),
    }),
    modelSelection,
    runtimeMode,
    interactionMode: message.interactionMode ?? DEFAULT_PROVIDER_INTERACTION_MODE,
    projectId,
    projectTitle: projectTitle ?? "",
    projectCwd,
    workspaceMode,
    branch,
    startFromOrigin: creation.startFromOrigin ?? false,
    ...(creation.repositories ? { repositories: creation.repositories } : {}),
    ...(creation.pullRequestReference
      ? { pullRequestReference: creation.pullRequestReference }
      : {}),
  };
}

type SavedDrafts = (typeof DraftsDocument.Type)["drafts"];

function newChatDraft(
  content: Content,
  { modelSelection, runtimeMode }: Pick<OldDraft, "modelSelection" | "runtimeMode">,
  target: Pick<OldMessage, "environmentId" | "threadId"> & { readonly projectId: ProjectId },
  workspace: OldDraft["workspaceSelection"],
): SavedDrafts[string] {
  // Nitro can't start a chat in an existing worktree. A new one still leaves the checkout alone.
  const mode = workspace?.worktreePath ? "worktree" : (workspace?.mode ?? null);
  return {
    text: content.text,
    ...contextOf(content),
    newChat: {
      ...target,
      workspaceMode: mode,
      baseBranch: mode === "worktree" ? (workspace?.branch ?? null) : null,
      startFromOrigin: workspace?.startFromOrigin ?? null,
      repositories: workspace?.repositories ?? null,
      ...(workspace?.pullRequestReference
        ? { pullRequestReference: workspace.pullRequestReference }
        : {}),
    },
    newChatPicks: {
      ...(modelSelection ? { modelSelection } : {}),
      ...(runtimeMode ? { runtimeMode } : {}),
      attachments: content.attachments,
    },
  };
}

async function copyMessages(old: OldApp, app: NewApp) {
  if (await has(app, "composer-drafts.json")) return;
  const catalog = app.getSecureItem(CATALOG);
  const paired = new Set(
    catalog === undefined ? [] : decodeCatalog(catalog).targets.map((t) => t.environmentId),
  );
  const newChats = new Map<string, (content: Content) => SavedDrafts[string]>();
  const threads = new Map<string, Array<Content>>();
  const addToThread = (key: string, content: Content) =>
    threads.set(key, [...(threads.get(key) ?? []), content]);

  const chats: QueuedNewChat[] = [];
  const messages = old
    .listFiles("thread-outbox")
    .filter((name) => name.endsWith(".json"))
    .flatMap((name) => Option.toArray(decodeMessage(old.readFile(`thread-outbox/${name}`))))
    .toSorted((left, right) => left.createdAt.localeCompare(right.createdAt));
  for (const message of messages) {
    const content = readContent(old, message);
    const { environmentId, threadId, creation } = message;
    // Buttons such as pausing a goal queue messages too. They were never typed, so they are no draft.
    if (isEmpty(content) || (!creation && message.restoreToDraft === false)) continue;
    // Nitro drops queued chats of servers it doesn't know, and keeps their drafts.
    const chat = paired.has(environmentId) ? queuedChat(message, content) : null;
    const key = `${environmentId}:${threadId}`;
    if (chat) chats.push(chat);
    else {
      addToThread(key, content);
      if (!creation) continue;
      const target = { environmentId, threadId, projectId: creation.projectId };
      const workspace = { ...creation, mode: creation.workspaceMode };
      newChats.set(key, (all) => newChatDraft(all, message, target, workspace));
    }
  }

  const saved = Option.getOrUndefined(decodeDrafts(old.readFile("composer-drafts/drafts.json")));
  for (const [key, value] of Object.entries(saved?.drafts ?? {})) {
    const draft = Option.getOrUndefined(decodeDraft(value));
    // An edit of a queued message ended with the old app.
    if (draft === undefined || key.includes("~queued-edit~")) continue;
    const content = readContent(old, draft);
    if (isEmpty(content)) continue;
    if (draft.project) {
      const { environmentId, projectId } = draft.project;
      const threadId = ThreadId.make(key.slice("new-task:".length));
      const target = { environmentId, threadId, projectId };
      const newKey = `${environmentId}:${threadId}`;
      addToThread(newKey, content);
      newChats.set(newKey, (all) => newChatDraft(all, draft, target, draft.workspaceSelection));
    } else addToThread(key, content);
  }

  const drafts = [...threads].map(([key, parts]) => [key, joinContent(parts)] as const);
  await writeNew(app, "thread-outbox.json", { chats });
  // A new chat's files are saved with its draft.
  const replies = drafts.filter(([key]) => !newChats.has(key));
  await writeNew(
    app,
    "draft-attachments.json",
    Object.fromEntries(replies.map(([key, content]) => [key, content.attachments])),
  );
  const document: typeof DraftsDocument.Type = {
    version: 1,
    drafts: Object.fromEntries(
      drafts.map(([key, content]) => [
        key,
        newChats.get(key)?.(content) ?? { text: content.text, ...contextOf(content) },
      ]),
    ),
  };
  // Last, because its presence is what keeps this copy from running again.
  await writeNew(app, "composer-drafts.json", document);
}

const PARTS: Readonly<Record<string, (old: OldApp, app: NewApp) => void | Promise<void>>> = {
  "proof key": (old, app) => copySecret(old, app, PROOF_KEY),
  "device id": (old, app) => copySecret(old, app, DEVICE_ID),
  servers: (old, app) => copySecret(old, app, CATALOG),
  settings: copySettings,
  "review drafts": copyReviewDrafts,
  messages: copyMessages,
};

/**
 * Copies each part of the old app's data that this app has none of yet, so newer data always wins
 * and a repeated copy adds nothing twice. Resolves whether every part was copied.
 */
export async function copyOldApp(old: OldApp, app: NewApp): Promise<boolean> {
  let complete = true;
  for (const [name, copy] of Object.entries(PARTS)) {
    try {
      await copy(old, app);
    } catch {
      complete = false;
      // Only the name: the error of a failed decode can quote a credential.
      console.warn(`Could not copy the old app's ${name}.`);
    }
  }
  return complete;
}
