import {
  type BotLibrarySkill,
  type BotSkillPlugin,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  discoverClaudePluginSkills,
  discoverClaudeSkillFolder,
} from "../provider/Drivers/ClaudeSkills.ts";

const PLUGIN_NAME = "agents";

/**
 * Links a Bot's chosen skills from the shared store, plus every skill in its own `<folder>/skills`,
 * into `<folder>/.linked-skills/agents`, a Claude Code plugin. The Bot's own copy wins a name clash. The
 * store's `docs/` sits beside the links as it does in the store, so a skill's relative links
 * resolve. Unchanged links stay put for a live process that already loaded them.
 */
export const materializeBotSkills = Effect.fn("BotSkills.materialize")(function* (input: {
  readonly folderPath: string;
  readonly names: ReadonlyArray<string>;
  /** Holds `skills/<name>/`, and optionally `docs/`, like `~/.agents` or `~/.claude`. */
  readonly storeRoot: string;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const pluginPath = path.join(input.folderPath, ".linked-skills", PLUGIN_NAME);
  // Links lived in `.skills` before the Bot's own skills took `skills/`; only that link folder goes.
  yield* fileSystem.remove(path.join(input.folderPath, ".skills"), {
    recursive: true,
    force: true,
  });
  const linksPath = path.join(pluginPath, "skills");
  const storeSkills = path.join(input.storeRoot, "skills");
  const storeDocs = path.join(input.storeRoot, "docs");
  const ownSkills = path.join(input.folderPath, "skills");

  const installed = new Set(
    yield* fileSystem.readDirectory(storeSkills).pipe(Effect.orElseSucceed(() => [])),
  );
  const chosen = new Set(input.names.filter((name) => installed.has(name)));
  const own = (yield* discoverClaudeSkillFolder(ownSkills)).map((skill) => skill.name);
  const targets = new Map([
    ...[...chosen].map((name) => [name, path.join(storeSkills, name)] as const),
    ...own.map((name) => [name, path.join(ownSkills, name)] as const),
  ]);
  if (targets.size === 0) {
    yield* fileSystem.remove(pluginPath, { recursive: true, force: true });
    return undefined;
  }

  const syncLink = Effect.fnUntraced(function* (link: string, target: string | undefined) {
    const current = yield* fileSystem.readLink(link).pipe(Effect.option);
    if (target !== undefined && Option.getOrUndefined(current) === target) return;
    yield* fileSystem.remove(link, { recursive: true, force: true });
    if (target !== undefined) yield* fileSystem.symlink(target, link);
  });

  yield* fileSystem.makeDirectory(linksPath, { recursive: true });
  yield* writeFileStringAtomically({
    filePath: path.join(pluginPath, ".claude-plugin", "plugin.json"),
    contents: `{ "name": "${PLUGIN_NAME}" }\n`,
  });
  const linked = yield* fileSystem.readDirectory(linksPath);
  for (const name of new Set([...linked, ...targets.keys()])) {
    yield* syncLink(path.join(linksPath, name), targets.get(name));
  }
  const hasDocs = yield* fileSystem.exists(storeDocs);
  const sharedRoots = chosen.size === 0 ? [] : hasDocs ? [storeSkills, storeDocs] : [storeSkills];
  yield* syncLink(path.join(pluginPath, "docs"), hasDocs ? storeDocs : undefined);

  const plugin: BotSkillPlugin = {
    path: pluginPath,
    skills: yield* discoverClaudePluginSkills(pluginPath),
    readRoots: [
      pluginPath,
      ...(yield* Effect.forEach(
        [...sharedRoots, ...(own.length === 0 ? [] : [ownSkills])],
        (folder) => fileSystem.realPath(folder),
      )),
    ],
  };
  return plugin;
});

const decodeSkillLock = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ skills: Schema.Record(Schema.String, Schema.Unknown) })),
);
const decodeSkillLockRecord = Schema.decodeUnknownOption(
  Schema.Struct({
    source: TrimmedNonEmptyString,
    pluginName: Schema.optionalKey(TrimmedNonEmptyString),
  }),
);

/**
 * The skills in `<storeRoot>/skills`, each in the pack the `skills` installer recorded in
 * `<storeRoot>/.skill-lock.json`. A skill the lock doesn't name was added by hand and has none.
 */
export const listBotSkillLibrary = Effect.fn("BotSkills.listLibrary")(function* (
  storeRoot: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const [skills, lock] = yield* Effect.all([
    discoverClaudeSkillFolder(path.join(storeRoot, "skills")),
    fileSystem.readFileString(path.join(storeRoot, ".skill-lock.json")).pipe(
      Effect.map(decodeSkillLock),
      Effect.orElseSucceed(() => Option.none()),
    ),
  ]);
  const packByName = new Map(
    Object.entries(Option.getOrUndefined(lock)?.skills ?? {}).flatMap(([name, raw]) =>
      Option.match(decodeSkillLockRecord(raw), {
        onNone: () => [],
        onSome: (record) => [
          [
            name,
            TrimmedNonEmptyString.make(
              record.pluginName === undefined
                ? record.source
                : `${record.source} › ${record.pluginName}`,
            ),
          ] as const,
        ],
      }),
    ),
  );
  return skills.map((skill): BotLibrarySkill => {
    const pack = packByName.get(skill.name);
    return {
      name: skill.name,
      ...(skill.description === undefined ? {} : { description: skill.description }),
      ...(skill.userInvocationOnly === true ? { userInvocationOnly: true } : {}),
      ...(pack === undefined ? {} : { pack }),
    };
  });
});
