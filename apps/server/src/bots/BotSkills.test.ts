import * as NodeServices from "@effect/platform-node/NodeServices";
import type { BotSkillPlugin } from "@t3tools/contracts/bot";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { materializeBotSkills } from "./BotSkills.ts";

const writeSkill = Effect.fnUntraced(function* (root: string, name: string, extraFrontmatter = "") {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(path.join(root, "skills", name), { recursive: true });
  yield* fileSystem.writeFileString(
    path.join(root, "skills", name, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${name} things\n${extraFrontmatter}---\n\nBody.\n`,
  );
});

it.layer(NodeServices.layer)("materializeBotSkills", (it) => {
  it.effect(
    "links every library skill beside the library's docs, and follows changes to the library",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-bot-skills-" });
        const libraryRoot = path.join(root, "bot-library");
        const folderPath = path.join(root, "bot");
        const elsewhere = path.join(root, "elsewhere");
        const librarySkill = (name: string) => path.join(libraryRoot, "skills", name);
        const materialize = materializeBotSkills({ folderPath, libraryRoot });

        assert.isUndefined(yield* materialize);

        yield* writeSkill(libraryRoot, "diagnosing-bugs");
        yield* writeSkill(elsewhere, "poteto-mode", "disable-model-invocation: true\n");
        yield* fileSystem.symlink(
          path.join(elsewhere, "skills", "poteto-mode"),
          librarySkill("poteto-mode"),
        );
        yield* fileSystem.symlink(path.join(elsewhere, "deleted"), librarySkill("deleted"));
        yield* fileSystem.makeDirectory(path.join(libraryRoot, "docs", "harness"), {
          recursive: true,
        });
        yield* fileSystem.writeFileString(
          path.join(libraryRoot, "docs", "harness", "claude-code.md"),
          "# pstack in Claude Code\n",
        );

        const plugin = yield* materialize;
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
        // A library skill that is itself a link is read at the folder it leads to.
        assert.deepEqual(plugin.readRoots, [
          plugin.path,
          yield* fileSystem.realPath(librarySkill("diagnosing-bugs")),
          yield* fileSystem.realPath(path.join(elsewhere, "skills", "poteto-mode")),
          yield* fileSystem.realPath(path.join(libraryRoot, "docs")),
        ]);

        yield* fileSystem.remove(librarySkill("poteto-mode"));
        assert.deepEqual(
          (yield* materialize)?.skills.map((skill) => skill.name),
          ["agents:diagnosing-bugs"],
        );
        assert.deepEqual(yield* fileSystem.readDirectory(path.join(plugin.path, "skills")), [
          "diagnosing-bugs",
        ]);

        yield* fileSystem.remove(path.join(libraryRoot, "skills"), { recursive: true });
        assert.isUndefined(yield* materialize);
        assert.isFalse(yield* fileSystem.exists(plugin.path));
      }),
  );

  it.effect(
    "loads the skills in a Bot's own folder for that Bot only, over a library skill of the same name",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-bot-own-skills-" });
        const libraryRoot = path.join(root, "bot-library");
        const botA = path.join(root, "bot-a");
        const botB = path.join(root, "bot-b");
        yield* writeSkill(libraryRoot, "grilling");
        yield* writeSkill(botA, "grilling");
        yield* writeSkill(botA, "house-style");
        const skillNames = (plugin: BotSkillPlugin | undefined) =>
          plugin?.skills.map((skill) => skill.name);
        const linkedGrilling = (folderPath: string) =>
          fileSystem.realPath(
            path.join(folderPath, ".linked-skills", "agents", "skills", "grilling"),
          );

        const pluginA = yield* materializeBotSkills({ folderPath: botA, libraryRoot });
        assert.deepEqual(skillNames(pluginA), ["agents:grilling", "agents:house-style"]);
        assert.equal(
          yield* linkedGrilling(botA),
          yield* fileSystem.realPath(path.join(botA, "skills", "grilling")),
        );

        const pluginB = yield* materializeBotSkills({ folderPath: botB, libraryRoot });
        assert.deepEqual(skillNames(pluginB), ["agents:grilling"]);
        assert.equal(
          yield* linkedGrilling(botB),
          yield* fileSystem.realPath(path.join(libraryRoot, "skills", "grilling")),
        );

        const rewritten = path.join(libraryRoot, "skills", "grilling", "SKILL.md");
        yield* fileSystem.writeFileString(
          rewritten,
          (yield* fileSystem.readFileString(rewritten)).replace("Body.", "New body."),
        );
        assert.notEqual(
          (yield* materializeBotSkills({ folderPath: botB, libraryRoot }))?.textHash,
          pluginB?.textHash,
        );

        const agentSkills = (folderPath: string) => path.join(folderPath, ".agents", "skills");
        assert.equal(
          yield* fileSystem.realPath(agentSkills(botB)),
          yield* fileSystem.realPath(path.join(botB, ".linked-skills", "agents", "skills")),
        );
        yield* fileSystem.remove(agentSkills(botB));
        yield* writeSkill(path.join(botB, ".agents"), "its-own");
        yield* materializeBotSkills({ folderPath: botB, libraryRoot });
        assert.deepEqual(yield* fileSystem.readDirectory(agentSkills(botB)), ["its-own"]);
      }),
  );
});
