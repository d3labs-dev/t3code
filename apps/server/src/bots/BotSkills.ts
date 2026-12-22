import type { BotSkillPlugin, ServerProviderSkill } from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import {
  discoverClaudePluginSkills,
  discoverClaudeSkillFolder,
} from "../provider/Drivers/ClaudeSkills.ts";

const PLUGIN_NAME = "agents";

interface BotSkillFolders {
  readonly folderPath: string;
  /** Holds `skills/<name>/`, and optionally `docs/`. */
  readonly libraryRoot: string;
}

/** Every skill in the library, then the Bot's own, which win a name clash. */
export const discoverBotSkills = Effect.fn("BotSkills.discover")(function* (
  input: BotSkillFolders,
) {
  const path = yield* Path.Path;
  const skills = new Map<string, ServerProviderSkill>();
  for (const root of [input.libraryRoot, input.folderPath]) {
    for (const skill of yield* discoverClaudeSkillFolder(path.join(root, "skills"))) {
      skills.set(skill.name, skill);
    }
  }
  return [...skills.values()];
});

/**
 * Links every skill in the library every Bot shares, plus every skill in the Bot's own
 * `<folder>/skills`, into `<folder>/.linked-skills/agents`, a Claude Code plugin. The Bot's own copy
 * wins a name clash. The library's `docs/` sits beside the links as it does in the library, so a
 * skill's relative links resolve. Unchanged links stay put for a live process that already loaded them.
 */
export const materializeBotSkills = Effect.fn("BotSkills.materialize")(function* (
  input: BotSkillFolders,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const pluginPath = path.join(input.folderPath, ".linked-skills", PLUGIN_NAME);
  const linksPath = path.join(pluginPath, "skills");
  const libraryDocs = path.join(input.libraryRoot, "docs");

  const targets = new Map(
    (yield* discoverBotSkills(input)).map((skill) => [skill.name, path.dirname(skill.path)]),
  );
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
  const hasDocs = yield* fileSystem.exists(libraryDocs);
  yield* syncLink(path.join(pluginPath, "docs"), hasDocs ? libraryDocs : undefined);

  const plugin: BotSkillPlugin = {
    path: pluginPath,
    skills: yield* discoverClaudePluginSkills(pluginPath),
    readRoots: [
      pluginPath,
      ...(yield* Effect.forEach(
        [...targets.values(), ...(hasDocs ? [libraryDocs] : [])],
        (folder) => fileSystem.realPath(folder),
      )),
    ],
  };
  return plugin;
});
