import { type BotSkillPlugin, slugifyBotName } from "@t3tools/contracts/bot";
import type { ServerProviderSkill } from "@t3tools/contracts/server";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Hash from "effect/Hash";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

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
 * Links the shared library's skills and the Bot's own, which win a name clash, into a Claude Code
 * plugin beside the library's `docs/`, so relative links resolve. Codex and Antigravity load
 * `<folder>/.agents/skills`, which links there. Unchanged links stay for a live process using them.
 */
export const materializeBotSkills = Effect.fn("BotSkills.materialize")(function* (
  input: BotSkillFolders,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const pluginPath = path.join(input.folderPath, ".linked-skills", PLUGIN_NAME);
  const linksPath = path.join(pluginPath, "skills");
  const libraryDocs = path.join(input.libraryRoot, "docs");
  const agentSkillsPath = path.join(input.folderPath, ".agents", "skills");

  const syncLink = Effect.fnUntraced(function* (link: string, target: string | undefined) {
    const current = yield* fileSystem.readLink(link).pipe(Effect.option);
    if (target !== undefined && Option.getOrUndefined(current) === target) return;
    yield* fileSystem.remove(link, { recursive: true, force: true });
    if (target !== undefined) yield* fileSystem.symlink(target, link);
  });

  // Antigravity leaves an empty folder here. Anything else was put there by someone, so it stays.
  const syncAgentSkills = Effect.fnUntraced(function* (target: string | undefined) {
    const held = yield* fileSystem.readLink(agentSkillsPath).pipe(
      Effect.map((current) => (current === linksPath ? [] : [current])),
      Effect.catch(() => fileSystem.readDirectory(agentSkillsPath)),
      Effect.orElseSucceed(() => []),
    );
    if (held.length > 0) {
      yield* Effect.logWarning("Kept a Bot's own .agents/skills; Codex and Antigravity use that.", {
        path: agentSkillsPath,
      });
      return;
    }
    if (target !== undefined) {
      yield* fileSystem.makeDirectory(path.dirname(agentSkillsPath), { recursive: true });
    }
    yield* syncLink(agentSkillsPath, target);
  });

  const skills = yield* discoverBotSkills(input);
  const targets = new Map(skills.map((skill) => [skill.name, path.dirname(skill.path)]));
  if (targets.size === 0) {
    yield* syncAgentSkills(undefined);
    yield* fileSystem.remove(pluginPath, { recursive: true, force: true });
    return undefined;
  }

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
  yield* syncAgentSkills(linksPath);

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
    textHash: Hash.array(
      yield* Effect.forEach(skills, (skill) => fileSystem.readFileString(skill.path)),
    ),
  };
  return plugin;
});

const SKILL_NAME = /^(?=.{1,64}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SKILL_FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

export class BotSkillRefusedError extends Schema.TaggedError<BotSkillRefusedError>()(
  "BotSkillRefusedError",
  {
    reason: Schema.Literals(["name", "linked", "changed"]),
    skill: Schema.String,
    suggestedName: Schema.String,
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "name":
        return `"${this.skill}" can't name a skill: use up to 64 lowercase letters, digits and single hyphens. Try "${this.suggestedName}".`;
      case "linked":
        return `The skill "${this.skill}" is a link to files installed outside the Bots, which other threads use too, so it can't be changed here. Save your version under a new name, such as "${this.suggestedName}".`;
      case "changed":
        return `The skill "${this.skill}" changed while the approval waited. Nothing was saved. Read it again, then ask again.`;
    }
  }
}

export const isBotSkillRefusedError = Schema.is(BotSkillRefusedError);

/** A SKILL.md to write, and what the file held when it was drafted: `null` for a new skill. */
export const BotSkillDraft = Schema.Struct({
  name: Schema.String,
  filePath: Schema.String,
  saved: Schema.NullOr(Schema.String),
  contents: Schema.String,
});
export type BotSkillDraft = typeof BotSkillDraft.Type;

/** The SKILL.md's text, or null without one. Refuses one that a link leads to. */
const readOwnSkill = Effect.fn("BotSkills.readOwn")(function* (name: string, filePath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = path.dirname(filePath);
  const skills = path.dirname(folder);
  for (const entry of [skills, folder, filePath]) {
    if (Option.isNone(yield* fileSystem.readLink(entry).pipe(Effect.option))) continue;
    const taken = new Set(
      yield* fileSystem.readDirectory(skills).pipe(Effect.orElseSucceed(() => [])),
    );
    let attempt = 2;
    while (taken.has(`${name}-${attempt}`)) attempt += 1;
    return yield* new BotSkillRefusedError({
      reason: "linked",
      skill: name,
      suggestedName: `${name}-${attempt}`,
    });
  }
  return (yield* fileSystem.exists(filePath)) ? yield* fileSystem.readFileString(filePath) : null;
});

/** Drafts `<root>/skills/<name>/SKILL.md`, keeping the frontmatter a saved one has beyond these fields. */
export const draftBotSkill = Effect.fn("BotSkills.draft")(function* (input: {
  readonly root: string;
  readonly name: string;
  readonly description: string;
  readonly text: string;
}) {
  const path = yield* Path.Path;
  const { name, description } = input;
  if (!SKILL_NAME.test(name)) {
    return yield* new BotSkillRefusedError({
      reason: "name",
      skill: name,
      suggestedName: slugifyBotName(name),
    });
  }
  const filePath = path.join(input.root, "skills", name, "SKILL.md");
  const saved = yield* readOwnSkill(name, filePath);
  const { Document, isMap, parseDocument } = yield* Effect.promise(() => import("yaml"));
  const parsed = parseDocument(SKILL_FRONTMATTER.exec(saved ?? "")?.[1] ?? "");
  const frontmatter =
    parsed.errors.length === 0 && isMap(parsed.contents) ? parsed : new Document({});
  frontmatter.set("name", name);
  frontmatter.set("description", description);
  const draft: BotSkillDraft = {
    name,
    filePath,
    saved,
    contents: `---\n${frontmatter.toString({ lineWidth: 0 })}---\n\n${input.text.trim()}\n`,
  };
  return draft;
});

/** Writes the draft only while the file still holds what it was drafted against. */
export const saveBotSkill = Effect.fn("BotSkills.save")(function* (draft: BotSkillDraft) {
  yield* writeFileStringAtomically({
    filePath: draft.filePath,
    contents: draft.contents,
    beforeRename: Effect.gen(function* () {
      if ((yield* readOwnSkill(draft.name, draft.filePath)) !== draft.saved) {
        return yield* new BotSkillRefusedError({
          reason: "changed",
          skill: draft.name,
          suggestedName: draft.name,
        });
      }
    }),
  });
});
