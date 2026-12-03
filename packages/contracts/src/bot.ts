import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import {
  EnvironmentId,
  ForwardCompatibleArray,
  IsoDateTime,
  OmittedWhenNull,
  ProjectId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import { RuntimeMode } from "./providerPolicy.ts";
import { ServerProviderSkill } from "./server.ts";

export const BotId = TrimmedNonEmptyString.pipe(Schema.brand("BotId"));
export type BotId = typeof BotId.Type;

export const BotTaskId = TrimmedNonEmptyString.pipe(Schema.brand("BotTaskId"));
export type BotTaskId = typeof BotTaskId.Type;

const BOT_SLUG_MAX_LENGTH = 40;
const BOT_FALLBACK_SLUG = "bot";

export const BotSlug = Schema.String.check(
  Schema.isPattern(/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/),
).pipe(Schema.brand("BotSlug"));
export type BotSlug = typeof BotSlug.Type;

export function slugifyBotName(name: string): BotSlug {
  const slug = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, BOT_SLUG_MAX_LENGTH)
    .replace(/-$/, "");
  return BotSlug.make(slug || BOT_FALLBACK_SLUG);
}

export const BOT_DEFAULT_TOOLS = [
  "Read",
  "Write",
  "Edit",
  "Glob",
  "Grep",
  "Bash",
  "WebSearch",
  "WebFetch",
  "AskUserQuestion",
] as const;
export const BOT_DEFAULT_ICON = "squircle";
export const BOT_DEFAULT_COLOR = "#6366f1";

const BOT_AVATAR_IMAGE_TYPES = ["webp", "png", "jpeg", "gif"] as const;
export const BotAvatarImageType = Schema.Literals(BOT_AVATAR_IMAGE_TYPES);
export type BotAvatarImageType = typeof BotAvatarImageType.Type;

const BOT_AVATAR_REFERENCE_PREFIX = "avatar:";
const BOT_AVATAR_FILE_PREFIX = "avatar-";

/** An icon naming an image in the Bot's folder by the SHA-256 of its bytes. */
export const BotAvatarReference = Schema.String.check(
  Schema.isPattern(
    new RegExp(
      `^${BOT_AVATAR_REFERENCE_PREFIX}[\\da-f]{64}\\.(?:${BOT_AVATAR_IMAGE_TYPES.join("|")})$`,
    ),
  ),
).pipe(Schema.brand("BotAvatarReference"));
export type BotAvatarReference = typeof BotAvatarReference.Type;
export const isBotAvatarReference = Schema.is(BotAvatarReference);

export const botAvatarReference = (sha256Hex: string, type: BotAvatarImageType) =>
  BotAvatarReference.make(`${BOT_AVATAR_REFERENCE_PREFIX}${sha256Hex}.${type}`);

export const botAvatarFileName = (reference: BotAvatarReference) =>
  `${BOT_AVATAR_FILE_PREFIX}${reference.slice(BOT_AVATAR_REFERENCE_PREFIX.length)}`;

export const botAvatarReferenceFromFileName = (fileName: string) => {
  if (!fileName.startsWith(BOT_AVATAR_FILE_PREFIX)) return null;
  const reference = `${BOT_AVATAR_REFERENCE_PREFIX}${fileName.slice(BOT_AVATAR_FILE_PREFIX.length)}`;
  return isBotAvatarReference(reference) ? reference : null;
};

const BotStringMap = Schema.Record(Schema.String, Schema.String);

export const BotMcpServerConfig = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("stdio"),
    command: TrimmedNonEmptyString,
    args: Schema.optionalKey(Schema.Array(Schema.String)),
    env: Schema.optionalKey(BotStringMap),
  }),
  Schema.Struct({
    type: Schema.Literal("http"),
    url: TrimmedNonEmptyString,
    headers: Schema.optionalKey(BotStringMap),
  }),
  Schema.Struct({
    type: Schema.Literal("sse"),
    url: TrimmedNonEmptyString,
    headers: Schema.optionalKey(BotStringMap),
  }),
]);
export type BotMcpServerConfig = typeof BotMcpServerConfig.Type;

const BotMcpServers = Schema.Record(TrimmedNonEmptyString, BotMcpServerConfig);
const BotNames = Schema.Array(TrimmedNonEmptyString);

export const BotSystemPromptMode = Schema.Literals(["custom", "preset"]);
export type BotSystemPromptMode = typeof BotSystemPromptMode.Type;

export const BotStatus = Schema.Literals(["idle", "working", "waiting", "error"]);
export type BotStatus = typeof BotStatus.Type;

/** Only `open` is open: `blocked` waits for the target's `bot_done`, the rest are final. */
export const BotTaskStatus = Schema.Literals(["open", "done", "blocked", "cancelled"]);
export type BotTaskStatus = typeof BotTaskStatus.Type;

const BotEditableFields = {
  name: TrimmedNonEmptyString,
  role: Schema.String,
  groupName: Schema.NullOr(TrimmedNonEmptyString),
  icon: TrimmedNonEmptyString,
  color: TrimmedNonEmptyString,
  isPrimary: Schema.Boolean,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  tools: BotNames,
  mcpServerNames: BotNames,
  customMcpServers: BotMcpServers,
  skills: BotNames,
  systemPromptMode: BotSystemPromptMode,
};

export const BOT_CLOCK_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

export const BotProactiveConfig = Schema.Struct({
  enabled: Schema.Boolean,
  intervalMinutes: Schema.Int.check(Schema.isBetween({ minimum: 5, maximum: 1440 })),
  activeHoursStart: Schema.String.check(Schema.isPattern(BOT_CLOCK_TIME)),
  activeHoursEnd: Schema.String.check(Schema.isPattern(BOT_CLOCK_TIME)),
  timezone: TrimmedNonEmptyString,
});
export type BotProactiveConfig = typeof BotProactiveConfig.Type;

export const DEFAULT_BOT_PROACTIVE_CONFIG: BotProactiveConfig = {
  enabled: false,
  intervalMinutes: 30,
  activeHoursStart: "08:00",
  activeHoursEnd: "22:00",
  timezone: "UTC",
};

export const BotRecord = Schema.Struct({
  id: BotId,
  slug: BotSlug,
  ...BotEditableFields,
  proactive: BotProactiveConfig,
  muted: Schema.Boolean,
  threadId: ThreadId,
  folderPath: TrimmedNonEmptyString,
  archivedAt: Schema.NullOr(IsoDateTime),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type BotRecord = typeof BotRecord.Type;

const BotTaskFields = {
  id: BotTaskId,
  requesterBotId: BotId,
  targetThreadId: ThreadId,
  brief: Schema.String,
  status: BotTaskStatus,
  result: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  closedAt: Schema.NullOr(IsoDateTime),
};

/**
 * Work a Bot waits on. A peer Bot closes a `bot` task with `bot_done`; a supervised coding
 * thread can't speak, so its `thread` task closes when the watched run ends.
 */
export const BotTask = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("bot"),
    targetBotId: BotId,
    /** The task the requester was serving when it handed this one on. */
    parentTaskId: Schema.NullOr(BotTaskId),
    ...BotTaskFields,
  }),
  Schema.Struct({
    kind: Schema.Literal("thread"),
    /** The linked environment the watched thread runs in; null when it runs here. */
    watchedEnvironmentId: OmittedWhenNull(EnvironmentId),
    ...BotTaskFields,
  }),
]);
export type BotTask = typeof BotTask.Type;

export const BotSkillPlugin = Schema.Struct({
  /** A Claude Code plugin folder that links only the Bot's chosen skills. */
  path: TrimmedNonEmptyString,
  /** Named as Claude Code names them, `<plugin>:<skill>`. */
  skills: Schema.Array(ServerProviderSkill),
  /** Real folders the links lead into. Claude Code checks reads against the real path too. */
  readRoots: BotNames,
});
export type BotSkillPlugin = typeof BotSkillPlugin.Type;

export const BotLibrarySkill = Schema.Struct({
  ...Struct.pick(ServerProviderSkill.fields, ["name", "description", "userInvocationOnly"]),
  /** Where the skills installer got it: the repo, then the plugin inside it. Absent if added by hand. */
  pack: Schema.optionalKey(TrimmedNonEmptyString),
});
export type BotLibrarySkill = typeof BotLibrarySkill.Type;

export const BotSkillLibraryInput = Schema.Struct({ botId: BotId });
export type BotSkillLibraryInput = typeof BotSkillLibraryInput.Type;

export const BotSkillLibraryResult = Schema.Struct({
  /** The `skills/` folder of the library the server settings name, resolved on its host. */
  libraryPath: TrimmedNonEmptyString,
  skills: ForwardCompatibleArray(BotLibrarySkill),
  /** In the Bot's own `skills/` folder: always on for it, and over a shared skill of the same name. */
  botSkills: ForwardCompatibleArray(BotLibrarySkill),
});
export type BotSkillLibraryResult = typeof BotSkillLibraryResult.Type;

export const BotHarnessProfile = Schema.Struct({
  botId: BotId,
  slug: BotSlug,
  name: TrimmedNonEmptyString,
  systemPromptMode: BotSystemPromptMode,
  staticInstructions: Schema.String,
  dynamicContext: Schema.String,
  tools: BotNames,
  mcpServers: BotMcpServers,
  skillPlugin: Schema.optionalKey(BotSkillPlugin),
  additionalDirectories: BotNames,
  authSettings: Schema.optionalKey(
    Schema.Struct({
      apiKeyHelper: Schema.optionalKey(TrimmedNonEmptyString),
      anthropicBaseUrl: Schema.optionalKey(TrimmedNonEmptyString),
    }),
  ),
});
export type BotHarnessProfile = typeof BotHarnessProfile.Type;

export const BotDocuments = Schema.Struct({
  soul: Schema.String,
  now: Schema.String,
  memory: Schema.String,
  heartbeat: Schema.String,
});
export type BotDocuments = typeof BotDocuments.Type;

/** Where each document lives in a Bot's folder, and the size past which the Bot is asked to prune it. */
export const BOT_DOCUMENTS = {
  soul: { file: "SOUL.md", softCapBytes: null, primaryOnly: false },
  now: { file: "NOW.md", softCapBytes: 2_048, primaryOnly: false },
  memory: { file: "MEMORY.md", softCapBytes: 4_096, primaryOnly: false },
  heartbeat: { file: "HEARTBEAT.md", softCapBytes: 2_048, primaryOnly: true },
} as const satisfies {
  readonly [Name in keyof BotDocuments]: {
    readonly file: string;
    readonly softCapBytes: number | null;
    readonly primaryOnly: boolean;
  };
};

export const BotAvailableMcpServer = Schema.Struct({
  name: TrimmedNonEmptyString,
  transport: Schema.Literals(["stdio", "http", "sse"]),
});
export type BotAvailableMcpServer = typeof BotAvailableMcpServer.Type;

export class BotError extends Schema.TaggedError<BotError>()("BotError", {
  code: Schema.Literals([
    "bot_not_found",
    "slug_conflict",
    "handoff_refused",
    "invalid_request",
    "capability_denied",
    "operation_failed",
  ]),
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export const BotRosterEntry = Schema.Struct({
  bot: BotRecord,
  status: BotStatus,
});
export type BotRosterEntry = typeof BotRosterEntry.Type;

export const BotListInput = Schema.Struct({
  includeArchived: Schema.optionalKey(Schema.Boolean),
});
export type BotListInput = typeof BotListInput.Type;

/** The latest task through which a Bot supervises a coding thread it messaged. */
export const BotCodingThreadLink = Schema.Struct({
  botId: BotId,
  threadId: ThreadId,
  /** The linked environment the thread runs in; null when it runs beside the Bot. */
  environmentId: OmittedWhenNull(EnvironmentId),
  status: BotTaskStatus,
  createdAt: IsoDateTime,
  closedAt: Schema.NullOr(IsoDateTime),
});
export type BotCodingThreadLink = typeof BotCodingThreadLink.Type;

export const BotListResult = Schema.Struct({
  bots: ForwardCompatibleArray(BotRosterEntry),
  availableMcpServers: Schema.Array(BotAvailableMcpServer),
  /** The internal project that owns every Bot thread; null until the first Bot exists. */
  backingProjectId: Schema.NullOr(ProjectId),
  codingThreads: ForwardCompatibleArray(BotCodingThreadLink),
});
export type BotListResult = typeof BotListResult.Type;

export const BotGetInput = Schema.Struct({
  botId: BotId,
});
export type BotGetInput = typeof BotGetInput.Type;

export const BotDetailResult = Schema.Struct({
  ...BotRosterEntry.fields,
  documents: BotDocuments,
});
export type BotDetailResult = typeof BotDetailResult.Type;

export const BotDocumentsPatch = Schema.Struct({
  soul: Schema.optionalKey(Schema.String),
  now: Schema.optionalKey(Schema.String),
  memory: Schema.optionalKey(Schema.String),
  heartbeat: Schema.optionalKey(Schema.String),
});

export const BotCreateInput = Schema.Struct({
  ...Struct.mapOmit(BotEditableFields, ["name", "modelSelection"], Schema.optionalKey),
  slug: Schema.optionalKey(BotSlug).annotate({ description: "Default: derived from the name." }),
  proactive: Schema.optionalKey(BotProactiveConfig),
  documents: Schema.optionalKey(BotDocumentsPatch),
});
export type BotCreateInput = typeof BotCreateInput.Type;

/** A design as `bot_create` resolved it: grants and mode set, and no custom MCP servers. */
export const BotDesign = Schema.Struct({
  ...Struct.omit(BotCreateInput.fields, [
    "runtimeMode",
    "tools",
    "mcpServerNames",
    "customMcpServers",
  ]),
  runtimeMode: BotEditableFields.runtimeMode,
  tools: BotEditableFields.tools,
  mcpServerNames: BotEditableFields.mcpServerNames,
});
export type BotDesign = typeof BotDesign.Type;

export const BotUpdateInput = Schema.Struct({
  botId: BotId,
  slug: Schema.optionalKey(BotSlug).annotate({
    description:
      "Optional new slug. Renaming a Bot without passing slug derives one from the new name.",
  }),
  ...Struct.map(BotEditableFields, Schema.optionalKey),
  muted: Schema.optionalKey(Schema.Boolean),
  archived: Schema.optionalKey(Schema.Boolean),
  proactive: Schema.optionalKey(BotProactiveConfig),
  documents: Schema.optionalKey(BotDocumentsPatch),
});
export type BotUpdateInput = typeof BotUpdateInput.Type;

export const BotDeleteInput = Schema.Struct({
  botId: BotId,
});
export type BotDeleteInput = typeof BotDeleteInput.Type;

export const BotDeleteResult = Schema.Struct({
  botId: BotId,
});
export type BotDeleteResult = typeof BotDeleteResult.Type;

const BotDelivery = Schema.Struct({ botId: BotId, threadId: ThreadId, runId: RunId });

export const BotTaskInput = Schema.Struct({
  fromBotId: BotId,
  to: BotSlug,
  brief: TrimmedNonEmptyString,
  parentTaskId: Schema.optionalKey(BotTaskId),
});
export type BotTaskInput = typeof BotTaskInput.Type;

export const BotTaskResult = Schema.Struct({
  task: BotTask,
  /** The Bot that received the brief, its thread, and the run that carries it. */
  delivery: BotDelivery,
});
export type BotTaskResult = typeof BotTaskResult.Type;

export const BotDoneNotify = Schema.Literals(["requester", "none"]);
export type BotDoneNotify = typeof BotDoneNotify.Type;

export const BotDoneInput = Schema.Struct({
  fromBotId: BotId,
  taskId: BotTaskId,
  result: TrimmedNonEmptyString,
  notify: BotDoneNotify,
});
export type BotDoneInput = typeof BotDoneInput.Type;

export const BotDoneResult = Schema.Struct({ task: BotTask });
export type BotDoneResult = typeof BotDoneResult.Type;

export const BotMessageInput = Schema.Struct({
  fromBotId: BotId,
  to: BotSlug,
  message: TrimmedNonEmptyString,
  wake: Schema.optionalKey(Schema.Boolean),
});
export type BotMessageInput = typeof BotMessageInput.Type;

export const BotMessageResult = Schema.Struct({
  botId: BotId,
  threadId: ThreadId,
  delivery: Schema.Union([
    Schema.Struct({ when: Schema.Literal("now"), runId: RunId }),
    Schema.Struct({
      when: Schema.Literal("next_turn"),
      /** `too_deep`: a wake asked past the wake-depth limit, so it waits like a quiet message. */
      reason: Schema.Literals(["quiet", "too_deep"]),
    }),
  ]),
});
export type BotMessageResult = typeof BotMessageResult.Type;

export const BotListTasksInput = Schema.Struct({
  botId: BotId,
});
export type BotListTasksInput = typeof BotListTasksInput.Type;

export const BotListTasksResult = Schema.Struct({
  /** Tasks the Bot requested or received, newest first. */
  tasks: ForwardCompatibleArray(BotTask),
});
export type BotListTasksResult = typeof BotListTasksResult.Type;
