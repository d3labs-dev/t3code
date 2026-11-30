import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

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
