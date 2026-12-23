import {
  BearerConnectionProfile,
  BearerConnectionTarget,
  DpopConnectionCredential,
} from "@t3tools/client-runtime/connection";
import {
  ConnectionCatalogDocument,
  EMPTY_CONNECTION_CATALOG_DOCUMENT,
} from "@t3tools/client-runtime/platform";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import {
  formatComposerContextReference,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { decodePreferences } from "../../state/preferences.logic.ts";
import { copyOldApp } from "./copyOldApp.ts";

const CATALOG = "t3code.connection-catalog.v1";
const DEVICE_ID = "t3code.agent-awareness.device-id";
const PROOF_KEY = "t3code.cloud.dpop-proof-key";
const env = EnvironmentId.make("env");

const catalog = Schema.encodeSync(Schema.fromJsonString(ConnectionCatalogDocument))({
  ...EMPTY_CONNECTION_CATALOG_DOCUMENT,
  targets: [
    new BearerConnectionTarget({ environmentId: env, label: "Home", connectionId: "bearer:env" }),
  ],
  profiles: [
    new BearerConnectionProfile({
      connectionId: "bearer:env",
      environmentId: env,
      label: "Home",
      httpBaseUrl: "http://home.test",
      wsBaseUrl: "ws://home.test",
    }),
  ],
  credentials: [
    {
      connectionId: "bearer:env",
      credential: new DpopConnectionCredential({ accessToken: "test-token", expiresAtEpochMs: 1 }),
    },
  ],
});

const playlist = {
  id: "playlist",
  name: "Mountains",
  source: {
    kind: "image",
    imageIds: ["a".repeat(64)],
    rotationMinutes: 30,
    order: "sequential",
    transition: "fade",
  },
  folders: [{ path: "album", imageIds: [] }],
  filter: { kind: "none" },
  fade: 50,
  fadeHeight: 60,
  fadeSoftness: 70,
  opacity: 40,
  createdAt: "2026-12-01T00:00:00.000Z",
};
const mention = threadContextRecord(
  { environmentId: env, threadId: ThreadId.make("other") },
  "Other",
);
const chip = formatComposerContextReference(mention);
const document = {
  version: 1,
  kind: "file",
  contextId: ComposerContextId.make("file-1"),
  label: "notes.txt",
  attachmentId: "file-1",
  name: "notes.txt",
  mimeType: "text/plain",
  sizeBytes: 5,
} as const;
const attachment = (id: string, name: string) => ({
  id,
  type: "file",
  name,
  mimeType: "text/plain",
  sizeBytes: 5,
  fileUri: `file:///data/user/0/app/files/t3-composer-attachments/${encodeURIComponent(name)}`,
});
const message = (messageId: string, createdAt: string, rest: object) =>
  JSON.stringify({
    schemaVersion: 4,
    environmentId: env,
    threadId: "thread",
    messageId,
    commandId: `command-${messageId}`,
    text: messageId,
    attachments: [],
    createdAt,
    ...rest,
  });
const creation = {
  threadId: "queued-thread",
  modelSelection: { instanceId: "claudeAgent", model: "haiku" },
  runtimeMode: "full-access",
  creation: {
    projectId: "project",
    projectTitle: "Project",
    projectCwd: "/project",
    workspaceMode: "worktree",
    branch: "main",
    worktreePath: null,
  },
};

const reviewDrafts = JSON.stringify({
  version: 1,
  drafts: { pr: { summary: "Looks good", comment: "", comments: [] } },
});

const OLD_FILES: Readonly<Record<string, string>> = {
  [`phone-background/${"a".repeat(64)}.webp`]: "picture",
  "t3-composer-attachments/my notes.txt": "notes",
  "t3-composer-attachments/log.txt": "log",
  "composer-drafts/drafts.json": JSON.stringify({
    schemaVersion: 1,
    drafts: {
      "env:thread": {
        text: `See ${chip} and ${formatComposerContextReference(document)}`,
        context: { version: 1, records: [mention, document] },
        attachments: [attachment("file-1", "my notes.txt")],
      },
      "env:broken": { text: 1 },
      "new-task:1": {
        text: "New chat",
        attachments: [],
        project: { environmentId: env, projectId: "project", createdAt: "2026-12-01" },
        workspaceSelection: { mode: "worktree", branch: "dev", worktreePath: null },
      },
    },
  }),
  "pull-request-drafts/drafts.json": reviewDrafts,
  "thread-outbox/2.json": message("second", "2026-12-02T00:00:00.000Z", {
    attachments: [attachment("file-2", "log.txt")],
  }),
  "thread-outbox/1.json": message("first", "2026-12-01T00:00:00.000Z", {}),
  "thread-outbox/3.json": message("third", "2026-12-03T00:00:00.000Z", creation),
  "thread-outbox/4.json": message("reply to third", "2026-12-04T00:00:00.000Z", {
    threadId: "queued-thread",
  }),
  "thread-outbox/5.json": "{damaged",
};

function oldApp(damagedServers = false) {
  const copied = new Map<string, string>();
  return {
    copied,
    readSecret: (name: string) => {
      if (name === DEVICE_ID) return "device";
      if (name === PROOF_KEY) return "key";
      if (damagedServers) throw new Error("bad tag");
      return name === CATALOG ? catalog : undefined;
    },
    readPreferences: () =>
      JSON.stringify({
        themeMode: "system",
        baseFontSize: 18,
        threadListBotsShelfExpanded: true,
        botVisualStyle: "glass",
        phoneBackground: {
          playlists: [playlist],
          activePlaylistId: "playlist",
          dynamicTheme: true,
          sourceColors: { ["a".repeat(64)]: 0xff4285f4, ["b".repeat(64)]: 0xff2f8f93 },
        },
      }),
    readFile: (path: string) => OLD_FILES[path],
    listFiles: (directory: string) =>
      Object.keys(OLD_FILES).flatMap((path) =>
        path.startsWith(`${directory}/`) ? [path.slice(directory.length + 1)] : [],
      ),
    copyFile: (path: string, destination: string) => {
      const contents = OLD_FILES[path];
      if (contents !== undefined) copied.set(destination, contents);
      return contents !== undefined;
    },
  };
}

/** Nitro's storage. From the write numbered `stopAt` nothing is saved, as when the app is killed. */
function newApp(stopAt = Infinity) {
  const secrets = new Map<string, string>();
  const files = new Map<string, string>();
  let writes = 0;
  const write = (target: Map<string, string>, key: string, value: string) => {
    writes += 1;
    if (writes >= stopAt) throw new Error("killed");
    target.set(key, value);
  };
  return {
    secrets,
    files,
    json: (file: string) => JSON.parse(files.get(file) ?? "null"),
    getSecureItem: (key: string) => secrets.get(key),
    setSecureItem: (key: string, value: string) => write(secrets, key, value),
    readCacheFile: async (file: string) => files.get(file),
    writeCacheFile: async (file: string, contents: string) => write(files, file, contents),
  };
}

describe("copyOldApp", () => {
  it("brings servers, settings, drafts and queued messages over", async () => {
    const [old, app] = [oldApp(), newApp()];
    expect(await copyOldApp(old, app)).toBe(true);

    expect(Object.fromEntries(app.secrets)).toEqual({
      [PROOF_KEY]: "key",
      [DEVICE_ID]: "device",
      [CATALOG]: catalog,
    });
    const preferences = decodePreferences(app.files.get("preferences.json"));
    expect(preferences).toMatchObject({
      theme: "auto",
      baseFontSize: 18,
      threadListBotsShelfExpanded: true,
      botVisualStyle: "glass",
      phoneBackground: {
        playlists: [playlist],
        activePlaylistId: "playlist",
        // The blue the old app gave black-and-white pictures turns gray.
        sourceColors: { ["a".repeat(64)]: 0xff808080, ["b".repeat(64)]: 0xff2f8f93 },
      },
    });
    expect(app.files.get("pull-request-drafts.json")).toBe(reviewDrafts);
    expect(app.json("composer-drafts.json").drafts).toMatchObject({
      "env:thread": {
        text: `first\n\nsecond\n\nSee ${chip} and `,
        context: { records: [mention] },
      },
      "env:queued-thread": { text: "reply to third" },
      "env:1": {
        text: "New chat",
        newChat: { projectId: "project", workspaceMode: "worktree", baseBranch: "dev" },
      },
    });
    expect(app.json("draft-attachments.json")).toMatchObject({
      "env:thread": [
        { id: "file-2", path: "composer-attachments/log.txt" },
        { id: "file-1", path: "composer-attachments/my notes.txt" },
      ],
    });
    expect(app.json("thread-outbox.json").chats).toMatchObject([
      { messageId: "third", threadId: "queued-thread", branch: "main", projectCwd: "/project" },
    ]);
    expect([...old.copied.keys()].toSorted()).toEqual([
      "composer-attachments/log.txt",
      "composer-attachments/my notes.txt",
      `phone-background/${"a".repeat(64)}.webp`,
    ]);
  });

  it("ends the same when it stops at any point and runs again", async () => {
    const whole = newApp();
    await copyOldApp(oldApp(), whole);
    const writes = whole.secrets.size + whole.files.size;
    expect(writes).toBeGreaterThan(4);
    for (let stopAt = 1; stopAt <= writes; stopAt++) {
      const stopped = newApp(stopAt);
      expect(await copyOldApp(oldApp(), stopped)).toBe(false);
      const app = newApp();
      stopped.secrets.forEach((value, key) => app.secrets.set(key, value));
      stopped.files.forEach((contents, file) => app.files.set(file, contents));
      expect(await copyOldApp(oldApp(), app)).toBe(true);
      expect(Object.fromEntries(app.secrets)).toEqual(Object.fromEntries(whole.secrets));
      expect(Object.fromEntries(app.files)).toEqual(Object.fromEntries(whole.files));
    }
  });

  it("keeps what this app already saved", async () => {
    const app = newApp();
    for (const file of ["preferences.json", "composer-drafts.json"]) app.files.set(file, "newer");
    app.secrets.set(CATALOG, "newer");
    await copyOldApp(oldApp(), app);
    expect(app.files.get("preferences.json")).toBe("newer");
    expect(app.files.get("composer-drafts.json")).toBe("newer");
    expect(app.secrets.get(CATALOG)).toBe("newer");
  });

  it("copies the rest when the servers can't be read, with queued chats as drafts", async () => {
    const app = newApp();
    expect(await copyOldApp(oldApp(true), app)).toBe(false);
    expect(app.files.has("preferences.json")).toBe(true);
    expect(app.json("thread-outbox.json").chats).toEqual([]);
    expect(Object.values(app.json("composer-drafts.json").drafts)).toContainEqual(
      expect.objectContaining({ text: "third\n\nreply to third" }),
    );
  });
});
