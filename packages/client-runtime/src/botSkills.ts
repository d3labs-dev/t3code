import type { BotLibrarySkill } from "@t3tools/contracts";

export const BOT_SKILL_STORE = "~/.agents/skills";

const USER_ONLY_SKILLS: "tag" | "hide" = "tag";

export interface BotSkillRow {
  readonly name: string;
  /** Null for a skill the Bot still names after it left the library. */
  readonly skill: BotLibrarySkill | null;
  readonly enabled: boolean;
  readonly userOnlyTag: boolean;
}

export interface BotSkillPack {
  /** Null for skills added by hand, which the installer's lock file doesn't name. */
  readonly pack: string | null;
  readonly rows: ReadonlyArray<BotSkillRow>;
  readonly names: ReadonlyArray<string>;
  readonly enabledCount: number;
}

export interface BotSkillPicker {
  readonly pinned: ReadonlyArray<BotSkillRow>;
  readonly packs: ReadonlyArray<BotSkillPack>;
  readonly libraryCount: number;
}

const matches = (query: string, ...fields: ReadonlyArray<string | undefined>) =>
  query === "" || fields.some((field) => field?.toLowerCase().includes(query));

/**
 * The Bot's skills from when the screen opened stay pinned on top, so a row never jumps away from
 * the pointer that switched it. Every other skill sits in its pack, local ones first.
 */
export function botSkillPicker(input: {
  readonly library: ReadonlyArray<BotLibrarySkill>;
  readonly enabled: ReadonlyArray<string>;
  readonly pinned: ReadonlySet<string>;
  readonly query: string;
}): BotSkillPicker {
  const query = input.query.trim().toLowerCase();
  const enabled = new Set(input.enabled);
  const library = input.library.filter(
    (skill) =>
      USER_ONLY_SKILLS === "tag" || skill.userInvocationOnly !== true || enabled.has(skill.name),
  );
  const row = (name: string, skill: BotLibrarySkill | null): BotSkillRow => ({
    name,
    skill,
    enabled: enabled.has(name),
    userOnlyTag: USER_ONLY_SKILLS === "tag" && skill?.userInvocationOnly === true,
  });
  const byName = new Map(input.library.map((skill) => [skill.name, skill]));
  const pinned = [...input.pinned]
    .sort((left, right) => left.localeCompare(right))
    .map((name) => row(name, byName.get(name) ?? null))
    .filter((pinnedRow) =>
      matches(query, pinnedRow.name, pinnedRow.skill?.description, pinnedRow.skill?.pack),
    );

  const skillsByPack = new Map<string | null, Array<BotLibrarySkill>>();
  for (const skill of library) {
    const pack = skill.pack ?? null;
    const skills = skillsByPack.get(pack);
    if (skills === undefined) skillsByPack.set(pack, [skill]);
    else skills.push(skill);
  }
  const packs = [...skillsByPack]
    .sort(([left], [right]) =>
      left === null ? -1 : right === null ? 1 : left.localeCompare(right),
    )
    .map(([pack, skills]) => ({
      pack,
      rows: skills
        .filter((skill) => !input.pinned.has(skill.name))
        .filter((skill) => matches(query, skill.name, skill.description, skill.pack))
        .map((skill) => row(skill.name, skill)),
      names: skills.map((skill) => skill.name),
      enabledCount: skills.filter((skill) => enabled.has(skill.name)).length,
    }))
    .filter((pack) => pack.rows.length > 0);

  return { pinned, packs, libraryCount: library.length };
}

export function setBotSkills(
  enabled: ReadonlyArray<string>,
  names: ReadonlyArray<string>,
  on: boolean,
): ReadonlyArray<string> {
  if (!on) {
    const off = new Set(names);
    return enabled.filter((name) => !off.has(name));
  }
  const current = new Set(enabled);
  return [...enabled, ...names.filter((name) => !current.has(name))];
}
