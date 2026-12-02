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
  readonly query?: string;
}) =>
  botSkillPicker({
    library: {
      libraryPath: "/home/bot/.agents/skills",
      skills: input.skills ?? [],
      botSkills: input.botSkills ?? [],
    },
    enabled: input.enabled ?? [],
    pinned: new Set(input.enabled ?? []),
    query: input.query ?? "",
  });

describe("botSkillPicker", () => {
  it("says nothing matches when a search hides every row, and empty only for an empty library", () => {
    expect(picker({ enabled: ["grilling"], query: "zzz" }).status).toBe("no-match");
    expect(picker({ skills: [skill("grilling")], query: "zzz" }).status).toBe("no-match");
    expect(picker({ botSkills: [skill("house-style")], query: "zzz" }).status).toBe("no-match");
    expect(picker({}).status).toBe("empty-library");
    expect(picker({ botSkills: [skill("house-style")] }).status).toBe("ready");
  });

  it("lists the Bot's own skills on top, and a shared skill they replace only once", () => {
    const result = picker({
      skills: [skill("grilling", "mattpocock/skills"), skill("design-md")],
      botSkills: [skill("grilling"), skill("house-style")],
      enabled: ["grilling"],
    });
    expect(result.botOnly.map((row) => [row.skill.name, row.replacesShared])).toEqual([
      ["grilling", true],
      ["house-style", false],
    ]);
    expect(result.pinned).toEqual([]);
    expect(result.libraryCount).toBe(1);
    expect(result.packs.flatMap((pack) => pack.rows.map((row) => row.name))).toEqual(["design-md"]);
    expect(picker({ botSkills: [skill("house-style")], query: "grill" }).botOnly).toEqual([]);
  });
});
