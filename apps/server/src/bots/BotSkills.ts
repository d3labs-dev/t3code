import type { BotSkillPlugin } from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { discoverClaudePluginSkills } from "../provider/Drivers/ClaudeSkills.ts";

const PLUGIN_NAME = "agents";

/**
 * Links a Bot's chosen skills from the shared store into `<folder>/.skills/agents`, a Claude Code
 * plugin. The store's `docs/` sits beside the links as it does in the store, so a skill's
 * relative links resolve. Unchanged links stay put for a live process that already loaded them.
 */
export const materializeBotSkills = Effect.fn("BotSkills.materialize")(function* (input: {
  readonly folderPath: string;
  readonly names: ReadonlyArray<string>;
  /** Holds `skills/<name>/` and `docs/`, like `~/.agents`. */
  readonly storeRoot: string;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const skillsFolder = path.join(input.folderPath, ".skills");
  const pluginPath = path.join(skillsFolder, PLUGIN_NAME);
  const linksPath = path.join(pluginPath, "skills");
  const storeSkills = path.join(input.storeRoot, "skills");
  const storeDocs = path.join(input.storeRoot, "docs");

  const installed = new Set(
    yield* fileSystem.readDirectory(storeSkills).pipe(Effect.orElseSucceed(() => [])),
  );
  const chosen = new Set(input.names.filter((name) => installed.has(name)));
  if (chosen.size === 0) {
    yield* fileSystem.remove(skillsFolder, { recursive: true, force: true });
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
  for (const name of new Set([...linked, ...chosen])) {
    yield* syncLink(
      path.join(linksPath, name),
      chosen.has(name) ? path.join(storeSkills, name) : undefined,
    );
  }
  const hasDocs = yield* fileSystem.exists(storeDocs);
  yield* syncLink(path.join(pluginPath, "docs"), hasDocs ? storeDocs : undefined);

  const plugin: BotSkillPlugin = {
    path: pluginPath,
    skills: yield* discoverClaudePluginSkills(pluginPath),
    readRoots: [
      pluginPath,
      ...(yield* Effect.forEach(hasDocs ? [storeSkills, storeDocs] : [storeSkills], (folder) =>
        fileSystem.realPath(folder),
      )),
    ],
  };
  return plugin;
});
