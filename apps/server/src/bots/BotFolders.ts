import {
  BOT_DOCUMENTS,
  type BotAvailableMcpServer,
  type BotAvatarImageType,
  type BotAvatarReference,
  type BotDocuments,
  type BotHarnessProfile,
  type BotId,
  BotMcpServerConfig,
  type BotSkillLibraryResult,
  type BotRecord,
  type BotSkillPlugin,
  botAvatarFileName,
  botAvatarReference,
  botAvatarReferenceFromFileName,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { listBotSkillLibrary, materializeBotSkills } from "./BotSkills.ts";

export type BotAuthSettings = NonNullable<BotHarnessProfile["authSettings"]>;
export interface BotAvatarImage {
  readonly bytes: Uint8Array;
  readonly type: BotAvatarImageType;
}
type BotMcpServers = Readonly<Record<string, BotMcpServerConfig>>;
type DocumentName = keyof BotDocuments;

export class BotFolderError extends Schema.TaggedError<BotFolderError>()("BotFolderError", {
  operation: Schema.Literals([
    "ensure",
    "read-document",
    "write-document",
    "write-avatar",
    "remove-avatar",
    "link-skills",
    "list-skills",
  ]),
  path: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Bot folder operation '${this.operation}' failed for ${this.path}.`;
  }
}

export class BotFolders extends Context.Service<
  BotFolders,
  {
    /** `<baseDir>/bots`: one immutable folder per bot id, plus `_shared/`. */
    readonly root: string;
    readonly sharedDir: string;
    readonly folderFor: (botId: BotId) => string;
    /** Creates `_shared/`, the bot's folder and its `notes/`; returns the folder path. */
    readonly ensure: (folderPath: string) => Effect.Effect<string, BotFolderError>;
    /** A missing document reads as empty and is created empty, since the Bot reads it with its own tools. */
    readonly readDocuments: (folderPath: string) => Effect.Effect<BotDocuments, BotFolderError>;
    /** `seed` writes only documents that do not exist yet, so a kept folder keeps its memory. */
    readonly writeDocuments: (
      folderPath: string,
      documents: Partial<BotDocuments>,
      mode: "replace" | "seed",
    ) => Effect.Effect<void, BotFolderError>;
    /** Points providers that read AGENTS.md, not Claude's harness profile, at the bot's files. */
    readonly writeAgentsFile: (
      bot: Pick<BotRecord, "folderPath" | "name" | "role">,
    ) => Effect.Effect<void, BotFolderError>;
    /** The file holding a stored avatar, or null when the folder doesn't hold it. */
    readonly findAvatar: (
      folderPath: string,
      avatar: BotAvatarReference,
    ) => Effect.Effect<string | null>;
    /** Stores the image under its content hash and returns the icon that names it. */
    readonly writeAvatar: (
      folderPath: string,
      image: BotAvatarImage,
    ) => Effect.Effect<BotAvatarReference, BotFolderError>;
    /** Removes every stored avatar except the one `icon` names. */
    readonly removeAvatarsExcept: (
      folderPath: string,
      icon: string,
    ) => Effect.Effect<void, BotFolderError>;
    /** Names and transports only: configs can hold credentials. */
    readonly listAvailableMcpServers: Effect.Effect<ReadonlyArray<BotAvailableMcpServer>>;
    /** Global servers named in `names`, with `custom` overriding them by name. */
    readonly resolveMcpServers: (
      names: ReadonlyArray<string>,
      custom: BotMcpServers,
    ) => Effect.Effect<BotMcpServers>;
    readonly readAuthSettings: Effect.Effect<BotAuthSettings | undefined>;
    /** The shared library the server settings name, and the skills in the Bot's own folder. */
    readonly listSkillLibrary: (
      folderPath: string,
    ) => Effect.Effect<BotSkillLibraryResult, BotFolderError>;
    /** Links the named library skills and the Bot's own into its folder; none when it has none. */
    readonly linkSkills: (
      folderPath: string,
      names: ReadonlyArray<string>,
    ) => Effect.Effect<BotSkillPlugin | undefined, BotFolderError>;
  }
>()("t3/bots/BotFolders") {}

const agentsFileContents = (bot: Pick<BotRecord, "name" | "role">) =>
  [
    `# ${bot.name}`,
    "",
    `You are ${bot.name}, a persistent T3 Code Bot.${bot.role.trim() === "" ? "" : ` Role: ${bot.role.trim()}`}`,
    "",
    `If \`delegate_task\` started you, you are a worker for ${bot.name}, not the Bot. Don't edit \`SOUL.md\`, \`NOW.md\`, \`MEMORY.md\`, \`HEARTBEAT.md\` or \`notes/\`.`,
    "",
    "Before you act, read these files in this folder:",
    "",
    "- `SOUL.md`: your identity, voice and standing rules.",
    "- `NOW.md`: your hot working state: active coding threads, open commitments, pending decisions and next actions. Keep it concise (about 2 KB) and drop finished items.",
    "- `MEMORY.md`: your curated long-term index of durable facts, preferences and decisions. Keep it under 4 KB and link to topic files in `notes/`.",
    "- `notes/`: detailed per-project or per-topic notes. Read them on demand.",
    "",
    "`../_shared/` holds handoff files shared with the other Bots.",
    "",
    "If you are the primary Bot, `HEARTBEAT.md` may hold an optional checklist for your background check-ins.",
    "",
  ].join("\n");

const decodeJsonObject = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const decodeMcpServerConfig = Schema.decodeUnknownOption(BotMcpServerConfig);
const decodeTrimmed = Schema.decodeUnknownOption(TrimmedNonEmptyString);

// Claude Code treats an entry without `type` as stdio unless it has a URL.
const toMcpServerConfig = (raw: unknown): Option.Option<BotMcpServerConfig> =>
  Predicate.isObject(raw)
    ? decodeMcpServerConfig({ type: "url" in raw ? "http" : "stdio", ...raw })
    : Option.none();

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const serverSettings = yield* ServerSettings.ServerSettingsService;

  const root = path.resolve(config.baseDir, "bots");
  const sharedDir = path.join(root, "_shared");
  const folderFor = (botId: BotId) => path.join(root, botId);
  const documentPath = (folderPath: string, name: DocumentName) =>
    path.join(folderPath, BOT_DOCUMENTS[name].file);
  const claudeConfigPath = path.join(homeDirectory, ".claude.json");
  const claudeSettingsPath = path.join(homeDirectory, ".claude", "settings.json");

  const writeFile = (filePath: string, contents: string) =>
    writeFileStringAtomically({ filePath, contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.mapError(
        (cause) => new BotFolderError({ operation: "write-document", path: filePath, cause }),
      ),
    );

  const ensure: BotFolders["Service"]["ensure"] = Effect.fn("BotFolders.ensure")(
    function* (folderPath) {
      for (const directory of [sharedDir, folderPath, path.join(folderPath, "notes")]) {
        yield* fileSystem
          .makeDirectory(directory, { recursive: true })
          .pipe(
            Effect.mapError(
              (cause) => new BotFolderError({ operation: "ensure", path: directory, cause }),
            ),
          );
      }
      return folderPath;
    },
  );

  // "wx" never clobbers a document the Bot wrote meanwhile, and a missing folder stays missing.
  const readDocument = (filePath: string) =>
    fileSystem.readFileString(filePath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () =>
          fileSystem
            .writeFileString(filePath, "", { flag: "wx" })
            .pipe(Effect.ignore, Effect.as("")),
      ),
      Effect.mapError(
        (cause) => new BotFolderError({ operation: "read-document", path: filePath, cause }),
      ),
    );

  const readDocuments: BotFolders["Service"]["readDocuments"] = Effect.fn(
    "BotFolders.readDocuments",
  )(function* (folderPath) {
    const [soul, now, memory, heartbeat] = yield* Effect.all([
      readDocument(documentPath(folderPath, "soul")),
      readDocument(documentPath(folderPath, "now")),
      readDocument(documentPath(folderPath, "memory")),
      readDocument(documentPath(folderPath, "heartbeat")),
    ]);
    return { soul, now, memory, heartbeat };
  });

  const writeDocuments: BotFolders["Service"]["writeDocuments"] = Effect.fn(
    "BotFolders.writeDocuments",
  )(function* (folderPath, documents, mode) {
    for (const name of ["soul", "now", "memory", "heartbeat"] as const) {
      const contents = documents[name];
      if (contents === undefined) continue;
      const filePath = documentPath(folderPath, name);
      if (
        mode === "seed" &&
        (yield* fileSystem.exists(filePath).pipe(Effect.orElseSucceed(() => false)))
      ) {
        continue;
      }
      yield* writeFile(filePath, contents);
    }
  });

  const writeAgentsFile: BotFolders["Service"]["writeAgentsFile"] = (bot) =>
    writeFile(path.join(bot.folderPath, "AGENTS.md"), agentsFileContents(bot)).pipe(
      Effect.withSpan("BotFolders.writeAgentsFile"),
    );

  const avatarPath = (folderPath: string, avatar: BotAvatarReference) =>
    path.join(folderPath, botAvatarFileName(avatar));

  const findAvatar: BotFolders["Service"]["findAvatar"] = (folderPath, avatar) => {
    const filePath = avatarPath(folderPath, avatar);
    return fileSystem.exists(filePath).pipe(
      Effect.map((exists) => (exists ? filePath : null)),
      Effect.orElseSucceed(() => null),
    );
  };

  const writeAvatar: BotFolders["Service"]["writeAvatar"] = Effect.fn("BotFolders.writeAvatar")(
    function* (folderPath, image) {
      const hash = yield* digest.digest(Digest.sha256, image.bytes).pipe(Effect.map(Hex.encode));
      const avatar = botAvatarReference(hash, image.type);
      yield* fileSystem.writeFile(avatarPath(folderPath, avatar), image.bytes);
      return avatar;
    },
    (effect, folderPath) =>
      Effect.mapError(
        effect,
        (cause) => new BotFolderError({ operation: "write-avatar", path: folderPath, cause }),
      ),
  );

  const removeAvatarsExcept: BotFolders["Service"]["removeAvatarsExcept"] = Effect.fn(
    "BotFolders.removeAvatarsExcept",
  )(
    function* (folderPath, icon) {
      const stale = (yield* fileSystem.readDirectory(folderPath)).filter((fileName) => {
        const avatar = botAvatarReferenceFromFileName(fileName);
        return avatar !== null && avatar !== icon;
      });
      for (const fileName of stale) yield* fileSystem.remove(path.join(folderPath, fileName));
    },
    (effect, folderPath) =>
      Effect.mapError(
        effect,
        (cause) => new BotFolderError({ operation: "remove-avatar", path: folderPath, cause }),
      ),
  );

  // ~/.claude.json also holds every project's history and can be megabytes; parse it once per change.
  const globalServersCache = yield* Ref.make<{
    readonly stamp: string;
    readonly servers: BotMcpServers;
  } | null>(null);

  const readGlobalMcpServers = Effect.gen(function* () {
    const info = yield* fileSystem.stat(claudeConfigPath).pipe(Effect.option);
    if (Option.isNone(info)) return {};
    const stamp = `${Option.getOrUndefined(info.value.mtime)?.getTime() ?? 0}:${info.value.size}`;
    const cached = yield* Ref.get(globalServersCache);
    if (cached?.stamp === stamp) return cached.servers;
    const parsed = yield* fileSystem.readFileString(claudeConfigPath).pipe(
      Effect.map(decodeJsonObject),
      Effect.orElseSucceed(() => Option.none()),
    );
    if (Option.isNone(parsed)) {
      yield* Effect.logWarning("Bots could not read Claude's global MCP servers.", {
        path: claudeConfigPath,
      });
    }
    const rawServers = Option.match(parsed, {
      onNone: () => undefined,
      onSome: (config) => config["mcpServers"],
    });
    const servers: Record<string, BotMcpServerConfig> = {};
    if (Predicate.isObject(rawServers)) {
      for (const [name, raw] of Object.entries(rawServers)) {
        const server = toMcpServerConfig(raw);
        if (name.trim() !== "" && Option.isSome(server)) servers[name.trim()] = server.value;
      }
    }
    yield* Ref.set(globalServersCache, { stamp, servers });
    return servers;
  }).pipe(Effect.withSpan("BotFolders.readGlobalMcpServers"));

  const listAvailableMcpServers: BotFolders["Service"]["listAvailableMcpServers"] =
    readGlobalMcpServers.pipe(
      Effect.map((servers) =>
        Object.entries(servers).map(([name, server]) => ({
          name: TrimmedNonEmptyString.make(name),
          transport: server.type,
        })),
      ),
    );

  const resolveMcpServers: BotFolders["Service"]["resolveMcpServers"] = (names, custom) =>
    readGlobalMcpServers.pipe(
      Effect.map((global) => ({
        ...Object.fromEntries(
          names.flatMap((name) =>
            Object.hasOwn(global, name) ? [[name, global[name]!] as const] : [],
          ),
        ),
        ...custom,
      })),
    );

  const readAuthSettings: BotFolders["Service"]["readAuthSettings"] = Effect.gen(function* () {
    const settings = yield* fileSystem.readFileString(claudeSettingsPath).pipe(
      Effect.map(decodeJsonObject),
      Effect.orElseSucceed(() => Option.none()),
    );
    if (Option.isNone(settings)) return undefined;
    const env = settings.value["env"];
    const apiKeyHelper = decodeTrimmed(settings.value["apiKeyHelper"]);
    const anthropicBaseUrl = decodeTrimmed(
      Predicate.isObject(env) ? env["ANTHROPIC_BASE_URL"] : undefined,
    );
    if (Option.isNone(apiKeyHelper) && Option.isNone(anthropicBaseUrl)) return undefined;
    const authSettings: BotAuthSettings = {
      ...(Option.isSome(apiKeyHelper) ? { apiKeyHelper: apiKeyHelper.value } : {}),
      ...(Option.isSome(anthropicBaseUrl) ? { anthropicBaseUrl: anthropicBaseUrl.value } : {}),
    };
    return authSettings;
  }).pipe(Effect.withSpan("BotFolders.readAuthSettings"));

  const skillStoreRoot = serverSettings.getSettings.pipe(
    Effect.map(({ botSkillsLibrary }) =>
      path.resolve(expandHomePath(botSkillsLibrary || "~/.agents", homeDirectory)),
    ),
  );

  const listSkillLibrary: BotFolders["Service"]["listSkillLibrary"] = Effect.fn(
    "BotFolders.listSkillLibrary",
  )(
    function* (folderPath) {
      const storeRoot = yield* skillStoreRoot;
      return yield* Effect.all(
        {
          libraryPath: Effect.succeed(TrimmedNonEmptyString.make(path.join(storeRoot, "skills"))),
          skills: listBotSkillLibrary(storeRoot),
          botSkills: listBotSkillLibrary(folderPath),
        },
        { concurrency: "unbounded" },
      );
    },
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
    (effect, folderPath) =>
      Effect.mapError(
        effect,
        (cause) => new BotFolderError({ operation: "list-skills", path: folderPath, cause }),
      ),
  );

  const linkSkills: BotFolders["Service"]["linkSkills"] = (folderPath, names) =>
    Effect.flatMap(skillStoreRoot, (storeRoot) =>
      materializeBotSkills({ folderPath, names, storeRoot }),
    ).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.mapError(
        (cause) => new BotFolderError({ operation: "link-skills", path: folderPath, cause }),
      ),
    );

  return BotFolders.of({
    root,
    sharedDir,
    folderFor,
    ensure,
    readDocuments,
    writeDocuments,
    writeAgentsFile,
    findAvatar,
    writeAvatar,
    removeAvatarsExcept,
    listAvailableMcpServers,
    resolveMcpServers,
    readAuthSettings,
    listSkillLibrary,
    linkSkills,
  });
});

export const layer = Layer.effect(BotFolders, make);
