import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { BotSkillPlugin } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BotFolders from "./BotFolders.ts";
import { listBotSkillLibrary, materializeBotSkills } from "./BotSkills.ts";

const writeSkill = Effect.fnUntraced(function* (
  storeRoot: string,
  name: string,
  extraFrontmatter = "",
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(path.join(storeRoot, "skills", name), { recursive: true });
  yield* fileSystem.writeFileString(
    path.join(storeRoot, "skills", name, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${name} things\n${extraFrontmatter}---\n\nBody.\n`,
  );
});

it.layer(NodeServices.layer)("materializeBotSkills", (it) => {
  it.effect(
    "links only the Bot's installed skills beside the store's docs, and follows changes",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-bot-skills-" });
        const storeRoot = path.join(root, "store");
        const folderPath = path.join(root, "bot");
        yield* writeSkill(storeRoot, "poteto-mode", "disable-model-invocation: true\n");
        yield* writeSkill(storeRoot, "diagnosing-bugs");
        yield* writeSkill(storeRoot, "grilling");
        yield* fileSystem.makeDirectory(path.join(storeRoot, "docs", "harness"), {
          recursive: true,
        });
        yield* fileSystem.writeFileString(
          path.join(storeRoot, "docs", "harness", "claude-code.md"),
          "# pstack in Claude Code\n",
        );
        const materialize = (names: ReadonlyArray<string>) =>
          materializeBotSkills({ folderPath, names, storeRoot });

        const plugin = yield* materialize(["poteto-mode", "diagnosing-bugs", "not-installed"]);
        assert.isDefined(plugin);
        if (plugin === undefined) return;
        assert.deepEqual(
          plugin.skills.map((skill) => [skill.name, skill.userInvocationOnly === true]),
          [
            ["agents:diagnosing-bugs", false],
            ["agents:poteto-mode", true],
          ],
        );
        // Claude Code resolves `..` from the link's own path, so it has to land on the docs link.
        assert.equal(
          yield* fileSystem.readFileString(
            path.join(plugin.path, "skills", "poteto-mode", "../../docs/harness/claude-code.md"),
          ),
          "# pstack in Claude Code\n",
        );
        assert.deepEqual(plugin.readRoots, [
          plugin.path,
          yield* fileSystem.realPath(path.join(storeRoot, "skills")),
          yield* fileSystem.realPath(path.join(storeRoot, "docs")),
        ]);

        const narrowed = yield* materialize(["diagnosing-bugs"]);
        assert.deepEqual(
          narrowed?.skills.map((skill) => skill.name),
          ["agents:diagnosing-bugs"],
        );
        assert.deepEqual(yield* fileSystem.readDirectory(path.join(plugin.path, "skills")), [
          "diagnosing-bugs",
        ]);

        assert.isUndefined(yield* materialize([]));
        assert.isFalse(yield* fileSystem.exists(plugin.path));
      }),
  );

  it.effect(
    "loads the skills in a Bot's own folder for that Bot only, over a shared skill of the same name",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-bot-own-skills-" });
        const storeRoot = path.join(root, "store");
        const botA = path.join(root, "bot-a");
        const botB = path.join(root, "bot-b");
        yield* writeSkill(storeRoot, "grilling");
        yield* writeSkill(storeRoot, "design-md");
        yield* writeSkill(botA, "grilling");
        yield* writeSkill(botA, "house-style");
        const skillNames = (plugin: BotSkillPlugin | undefined) =>
          plugin?.skills.map((skill) => skill.name);

        const pluginA = yield* materializeBotSkills({
          folderPath: botA,
          names: ["grilling", "design-md"],
          storeRoot,
        });
        assert.deepEqual(skillNames(pluginA), [
          "agents:design-md",
          "agents:grilling",
          "agents:house-style",
        ]);
        assert.equal(
          yield* fileSystem.realPath(
            path.join(botA, ".linked-skills", "agents", "skills", "grilling"),
          ),
          yield* fileSystem.realPath(path.join(botA, "skills", "grilling")),
        );
        assert.include(
          pluginA?.readRoots ?? [],
          yield* fileSystem.realPath(path.join(botA, "skills")),
        );

        const pluginB = yield* materializeBotSkills({
          folderPath: botB,
          names: ["grilling"],
          storeRoot,
        });
        assert.deepEqual(skillNames(pluginB), ["agents:grilling"]);
        assert.equal(
          yield* fileSystem.realPath(
            path.join(botB, ".linked-skills", "agents", "skills", "grilling"),
          ),
          yield* fileSystem.realPath(path.join(storeRoot, "skills", "grilling")),
        );

        assert.deepEqual(
          skillNames(yield* materializeBotSkills({ folderPath: botA, names: [], storeRoot })),
          ["agents:grilling", "agents:house-style"],
        );
        assert.deepEqual(
          (yield* listBotSkillLibrary(botA)).map((skill) => skill.name),
          ["grilling", "house-style"],
        );
      }),
  );

  it.effect(
    "links into .linked-skills and removes the old .skills links, never the Bot's own skills",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-bot-link-folder-" });
        const storeRoot = path.join(root, "store");
        const folderPath = path.join(root, "bot");
        yield* writeSkill(storeRoot, "grilling");
        yield* writeSkill(folderPath, "house-style");
        const oldLinks = path.join(folderPath, ".skills", "agents", "skills");
        yield* fileSystem.makeDirectory(oldLinks, { recursive: true });
        yield* fileSystem.symlink(
          path.join(storeRoot, "skills", "grilling"),
          path.join(oldLinks, "grilling"),
        );

        const plugin = yield* materializeBotSkills({ folderPath, names: ["grilling"], storeRoot });
        assert.equal(plugin?.path, path.join(folderPath, ".linked-skills", "agents"));
        assert.isFalse(yield* fileSystem.exists(path.join(folderPath, ".skills")));
        assert.isTrue(
          yield* fileSystem.exists(path.join(storeRoot, "skills", "grilling", "SKILL.md")),
        );
        assert.isTrue(
          yield* fileSystem.exists(path.join(folderPath, "skills", "house-style", "SKILL.md")),
        );

        const fresh = path.join(root, "fresh-bot");
        assert.isUndefined(
          yield* materializeBotSkills({ folderPath: fresh, names: [], storeRoot }),
        );
      }),
  );

  it.effect(
    "lists the shared library, each skill in the pack the installer's lock file names",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const storeRoot = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-bot-library-" });
        yield* writeSkill(storeRoot, "poteto-mode", "disable-model-invocation: true\n");
        yield* writeSkill(storeRoot, "codebase-design");
        yield* writeSkill(storeRoot, "design-md");
        assert.deepEqual(
          (yield* listBotSkillLibrary(storeRoot)).map((skill) => skill.pack),
          [undefined, undefined, undefined],
        );

        yield* fileSystem.writeFileString(
          path.join(storeRoot, ".skill-lock.json"),
          JSON.stringify({
            version: 3,
            skills: {
              "poteto-mode": { source: "cursor/plugins", skillPath: "pstack/skills/poteto-mode" },
              "codebase-design": { source: "mattpocock/skills", pluginName: "mattpocock-skills" },
              "design-md": { skillPath: "skills/design-md/SKILL.md" },
            },
          }),
        );
        assert.deepEqual(yield* listBotSkillLibrary(storeRoot), [
          {
            name: "codebase-design",
            description: "codebase-design things",
            pack: "mattpocock/skills › mattpocock-skills",
          },
          { name: "design-md", description: "design-md things" },
          {
            name: "poteto-mode",
            description: "poteto-mode things",
            userInvocationOnly: true,
            pack: "cursor/plugins",
          },
        ]);
      }),
  );
});

it.layer(NodeServices.layer)("the skills library folder setting", (it) => {
  it.effect("lists and links the configured folder's skills, and a missing folder lists none", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-bot-library-root-" });
      const libraryRoot = path.join(root, "claude");
      const missingRoot = path.join(root, "missing");
      const folderPath = path.join(root, "bot");
      yield* writeSkill(libraryRoot, "grilling");

      yield* Effect.gen(function* () {
        const folders = yield* BotFolders.BotFolders;
        const settings = yield* ServerSettings.ServerSettingsService;

        const library = yield* folders.listSkillLibrary(folderPath);
        assert.deepEqual(
          library.skills.map((skill) => skill.name),
          ["grilling"],
        );
        assert.equal(library.libraryPath, path.join(libraryRoot, "skills"));
        const plugin = yield* folders.linkSkills(folderPath, ["grilling"]);
        assert.deepEqual(
          plugin?.skills.map((skill) => skill.name),
          ["agents:grilling"],
        );

        yield* settings.updateSettings({ botSkillsLibrary: missingRoot });
        assert.deepEqual(yield* folders.listSkillLibrary(folderPath), {
          skills: [],
          botSkills: [],
          libraryPath: path.join(missingRoot, "skills"),
        });
        assert.isUndefined(yield* folders.linkSkills(folderPath, ["grilling"]));

        yield* settings.updateSettings({ botSkillsLibrary: "relative/library" });
        assert.equal(
          (yield* folders.listSkillLibrary(folderPath)).libraryPath,
          path.join(root, ".agents", "skills"),
        );
      }).pipe(
        Effect.provide(
          BotFolders.layer.pipe(
            Layer.provideMerge(
              ServerSettings.ServerSettingsService.layerTest({ botSkillsLibrary: libraryRoot }),
            ),
            Layer.provide(ServerConfig.layerTest(root, root)),
            Layer.provide(Layer.succeed(HostProcess.HomeDirectory, root)),
            Layer.provide(NodeCrypto.layer),
          ),
        ),
      );
    }),
  );
});
