import { describe, expect, it } from "vite-plus/test";

import { botSkillPicker } from "./botSkills.ts";

const skill = (name: string, pack?: string) => ({
  name,
  description: `${name} things`,
  ...(pack === undefined ? {} : { pack }),
});

const picker = (input: {
  readonly skills?: ReadonlyArray<ReturnType<typeof skill>>;
  readonly botSkills?: ReadonlyArray<ReturnType<typeof skill>>;
  readonly enabled?: ReadonlyArray<string>;
  readonly shared?: ReadonlyArray<string>;
  /** Defaults to what is on now, as on a screen that just opened. */
  readonly openedWith?: ReadonlyArray<string>;
  readonly query?: string;
}) =>
  botSkillPicker({
    library: {
      libraryPath: "/home/bot/.agents/skills",
      skills: input.skills ?? [],
      botSkills: input.botSkills ?? [],
    },
    enabled: input.enabled ?? [],
    shared: input.shared ?? [],
    openedWith: new Set(input.openedWith ?? [...(input.shared ?? []), ...(input.enabled ?? [])]),
    query: input.query ?? "",
  });

const LIBRARY = [
  skill("codebase-design", "mattpocock/skills"),
  skill("grilling", "mattpocock/skills"),
  skill("design-md"),
  skill("animate", "emilkowalski/skills"),
  skill("poteto-mode", "cursor/plugins"),
];

const packsOf = (result: ReturnType<typeof picker>) =>
  result.packs.map((pack) => [
    pack.pack,
    pack.startsOpen,
    pack.rows.map((row) => `${row.name}${row.enabled ? "+" : ""}`),
  ]);

describe("botSkillPicker", () => {
  it("says nothing matches when a search hides every row, and empty only for an empty library", () => {
    expect(picker({ enabled: ["grilling"], query: "zzz" }).status).toBe("no-match");
    expect(picker({ skills: [skill("grilling")], query: "zzz" }).status).toBe("no-match");
    expect(picker({ botSkills: [skill("house-style")], query: "zzz" }).status).toBe("no-match");
    expect(picker({}).status).toBe("empty-library");
    expect(picker({ botSkills: [skill("house-style")] }).status).toBe("ready");
  });

  it("lists the Bot's own skills on top, and a library skill they replace only once", () => {
    const result = picker({
      skills: [skill("grilling", "mattpocock/skills"), skill("design-md")],
      botSkills: [skill("grilling"), skill("house-style")],
      enabled: ["grilling"],
    });
    expect(result.botOnly.map((row) => [row.skill.name, row.replacesLibrary])).toEqual([
      ["grilling", true],
      ["house-style", false],
    ]);
    expect(result.notInLibrary).toEqual([]);
    expect(result.libraryCount).toBe(1);
    expect(result.packs.flatMap((pack) => pack.rows.map((row) => row.name))).toEqual(["design-md"]);
    expect(picker({ botSkills: [skill("house-style")], query: "grill" }).botOnly).toEqual([]);
  });

  it("keeps skills that are on inside their packs, with those packs first and open", () => {
    const opened = picker({ skills: LIBRARY, enabled: ["poteto-mode", "grilling", "gone"] });
    expect(packsOf(opened)).toEqual([
      ["cursor/plugins", true, ["poteto-mode+"]],
      ["mattpocock/skills", true, ["codebase-design", "grilling+"]],
      [null, false, ["design-md"]],
      ["emilkowalski/skills", false, ["animate"]],
    ]);
    expect(opened.notInLibrary.map((row) => [row.name, row.enabled])).toEqual([["gone", true]]);

    const switched = picker({
      skills: LIBRARY,
      enabled: ["animate"],
      openedWith: ["poteto-mode", "grilling", "gone"],
    });
    expect(packsOf(switched)).toEqual([
      ["cursor/plugins", true, ["poteto-mode"]],
      ["mattpocock/skills", true, ["codebase-design", "grilling"]],
      [null, false, ["design-md"]],
      ["emilkowalski/skills", false, ["animate+"]],
    ]);
    expect(switched.notInLibrary.map((row) => [row.name, row.enabled])).toEqual([["gone", false]]);
  });

  it("keeps a row for a skill that is on when the library stops listing it while the screen is open", () => {
    const moved = picker({ skills: [], enabled: ["grilling"], openedWith: [] });
    expect(moved.notInLibrary.map((row) => [row.name, row.enabled])).toEqual([["grilling", true]]);
  });

  it("shows the skills every Bot shares as on and locked, and leaves them out of a pack's switch", () => {
    const result = picker({
      skills: LIBRARY,
      enabled: ["codebase-design"],
      shared: ["grilling", "poteto-mode", "retired"],
    });
    const rows = result.packs.flatMap((pack) => pack.rows);
    expect(rows.filter((row) => row.enabled).map((row) => [row.name, row.shared])).toEqual([
      ["poteto-mode", true],
      ["codebase-design", false],
      ["grilling", true],
    ]);
    expect(result.notInLibrary.map((row) => [row.name, row.enabled, row.shared])).toEqual([
      ["retired", true, true],
    ]);
    expect(result.enabledCount).toBe(4);
    expect(result.packs.map((pack) => [pack.pack, pack.enabledCount, pack.turnAll])).toEqual([
      ["cursor/plugins", 1, null],
      ["mattpocock/skills", 2, { names: ["codebase-design"], on: false }],
      [null, 0, { names: ["design-md"], on: true }],
      ["emilkowalski/skills", 0, { names: ["animate"], on: true }],
    ]);
  });
});
