import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  type BotAvatarImageType,
  type BotAvatarReference,
  type BotHarnessProfile,
  type BotId,
  type BotRecord,
  type BotSkillPlugin,
  botAvatarFileName,
  botAvatarReference,
  botAvatarReferenceFromFileName,
} from "@t3tools/contracts/bot";
import type { ServerProviderSkill } from "@t3tools/contracts/server";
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
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import {
  type BotSkillDraft,
  type BotSkillRefusedError,
  discoverBotSkills,
  draftBotSkill,
  isBotSkillRefusedError,
  materializeBotSkills,
  saveBotSkill,
} from "./BotSkills.ts";

export type BotSkillScope = "this_bot" | "every_bot";
export type BotAuthSettings = NonNullable<BotHarnessProfile["authSettings"]>;
export interface BotAvatarImage {
  readonly bytes: Uint8Array;
  readonly type: BotAvatarImageType;
}

export class BotFolderError extends Schema.TaggedError<BotFolderError>()("BotFolderError", {
  operation: Schema.Literals([
    "ensure",
    "write-agents-file",
    "write-avatar",
    "remove-avatar",
    "link-skills",
    "draft-skill",
    "save-skill",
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
    /** `<baseDir>/bots`: one immutable folder per bot id. */
    readonly root: string;
    readonly folderFor: (botId: BotId) => string;
    /** Creates the bot's folder and its `notes/`; returns the folder path. */
    readonly ensure: (folderPath: string) => Effect.Effect<string, BotFolderError>;
    /** Tells an agent started in the folder whose files these are; a deleted folder stays deleted. */
    readonly writeAgentsFile: (
      bot: Pick<BotRecord, "folderPath">,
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
    /** Removes every stored avatar the `keep` icons don't name. */
    readonly removeAvatarsExcept: (
      folderPath: string,
      keep: ReadonlySet<string>,
    ) => Effect.Effect<void, BotFolderError>;
    readonly readAuthSettings: Effect.Effect<BotAuthSettings | undefined>;
    /** The skills `linkSkills` would link, read without touching the links a turn may be using. */
    readonly listSkills: (folderPath: string) => Effect.Effect<ReadonlyArray<ServerProviderSkill>>;
    /** Links every skill in `<baseDir>/bot-library` and the Bot's own into its folder. */
    readonly linkSkills: (
      folderPath: string,
    ) => Effect.Effect<BotSkillPlugin | undefined, BotFolderError>;
    /** The SKILL.md that would save this skill, in the Bot's folder or in the library every Bot shares. */
    readonly draftSkill: (input: {
      readonly folderPath: string;
      readonly scope: BotSkillScope;
      readonly name: string;
      readonly description: string;
      readonly text: string;
    }) => Effect.Effect<BotSkillDraft, BotSkillRefusedError | BotFolderError>;
    /** Saves the draft and links it for every Bot that has it, so an open session sees it. */
    readonly saveSkill: (
      draft: BotSkillDraft,
    ) => Effect.Effect<void, BotSkillRefusedError | BotFolderError>;
  }
>()("t3/bots/BotFolders") {}

const AGENTS_FILE_CONTENTS =
  "This is a T3 Code Bot's folder: `notes/` belongs to the Bot's own thread, so change it only on its behalf. The Bot's SOUL, NOW and MEMORY live in T3 Code.\n";

const decodeJsonObject = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const decodeTrimmed = Schema.decodeUnknownOption(TrimmedNonEmptyString);

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const homeDirectory = yield* HostProcess.HomeDirectory;

  const root = path.resolve(config.baseDir, "bots");
  const libraryRoot = path.resolve(config.baseDir, "bot-library");
  const folderFor = (botId: BotId) => path.join(root, botId);
  const claudeSettingsPath = path.join(homeDirectory, ".claude", "settings.json");

  const ensure: BotFolders["Service"]["ensure"] = Effect.fn("BotFolders.ensure")(
    function* (folderPath) {
      for (const directory of [folderPath, path.join(folderPath, "notes")]) {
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

  const writeAgentsFile: BotFolders["Service"]["writeAgentsFile"] = (bot) =>
    fileSystem.exists(bot.folderPath).pipe(
      Effect.orElseSucceed(() => false),
      Effect.flatMap((exists) => {
        if (!exists) return Effect.void;
        const filePath = path.join(bot.folderPath, "AGENTS.md");
        return writeFileStringAtomically({ filePath, contents: AGENTS_FILE_CONTENTS }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.mapError(
            (cause) =>
              new BotFolderError({ operation: "write-agents-file", path: filePath, cause }),
          ),
        );
      }),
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
    function* (folderPath, keep) {
      const stale = (yield* fileSystem.readDirectory(folderPath)).filter((fileName) => {
        const avatar = botAvatarReferenceFromFileName(fileName);
        return avatar !== null && !keep.has(avatar);
      });
      for (const fileName of stale) yield* fileSystem.remove(path.join(folderPath, fileName));
    },
    (effect, folderPath) =>
      Effect.mapError(
        effect,
        (cause) => new BotFolderError({ operation: "remove-avatar", path: folderPath, cause }),
      ),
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

  const listSkills: BotFolders["Service"]["listSkills"] = (folderPath) =>
    discoverBotSkills({ folderPath, libraryRoot }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

  const linkSkills: BotFolders["Service"]["linkSkills"] = (folderPath) =>
    materializeBotSkills({ folderPath, libraryRoot }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.mapError(
        (cause) => new BotFolderError({ operation: "link-skills", path: folderPath, cause }),
      ),
    );

  const skillFailure = (operation: "draft-skill" | "save-skill", at: string) => (cause: unknown) =>
    isBotSkillRefusedError(cause) ? cause : new BotFolderError({ operation, path: at, cause });

  const draftSkill: BotFolders["Service"]["draftSkill"] = ({ folderPath, scope, ...skill }) => {
    const skillRoot = scope === "every_bot" ? libraryRoot : folderPath;
    return draftBotSkill({ ...skill, root: skillRoot }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.mapError(skillFailure("draft-skill", skillRoot)),
    );
  };

  const saveSkill: BotFolders["Service"]["saveSkill"] = Effect.fn("BotFolders.saveSkill")(
    function* (draft) {
      yield* saveBotSkill(draft).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.mapError(skillFailure("save-skill", draft.filePath)),
      );
      const folders = isWithinRoot(path, draft.filePath, libraryRoot)
        ? yield* fileSystem.readDirectory(root).pipe(
            Effect.map((names) => names.map((name) => path.join(root, name))),
            Effect.orElseSucceed(() => []),
          )
        : [path.resolve(draft.filePath, "../../..")];
      yield* Effect.forEach(folders, (folder) => Effect.ignore(linkSkills(folder), { log: true }), {
        discard: true,
      });
    },
  );

  return BotFolders.of({
    root,
    folderFor,
    ensure,
    writeAgentsFile,
    findAvatar,
    writeAvatar,
    removeAvatarsExcept,
    readAuthSettings,
    listSkills,
    linkSkills,
    draftSkill,
    saveSkill,
  });
});

export const layer = Layer.effect(BotFolders, make);
