import type { BotLibrarySkill, BotSkillLibraryResult } from "@t3tools/contracts";

const USER_ONLY_SKILLS: "tag" | "hide" = "tag";

export interface BotSkillRow {
  readonly name: string;
  readonly listing:
    | { readonly kind: "listed"; readonly skill: BotLibrarySkill }
    | { readonly kind: "not-in-library" }
    | { readonly kind: "loading" };
  readonly enabled: boolean;
  readonly userOnlyTag: boolean;
}

export interface BotSkillPack {
  /** Null for skills added by hand, which the installer's lock file doesn't name. */
  readonly pack: string | null;
  readonly rows: ReadonlyArray<BotSkillRow>;
  readonly enabledCount: number;
  readonly total: number;
  /** Acts on the pack's skills that match the search, so it never switches a hidden one. */
  readonly turnAll: { readonly names: ReadonlyArray<string>; readonly on: boolean };
}

export interface BotOnlySkillRow {
  readonly skill: BotLibrarySkill;
  readonly replacesShared: boolean;
}

export interface BotSkillPicker {
  readonly status: "loading" | "empty-library" | "no-match" | "ready";
  /** The skills in the Bot's own folder, which it always has. */
  readonly botOnly: ReadonlyArray<BotOnlySkillRow>;
  readonly pinned: ReadonlyArray<BotSkillRow>;
  readonly packs: ReadonlyArray<BotSkillPack>;
  readonly libraryCount: number;
}

const matches = (query: string, ...fields: ReadonlyArray<string | undefined>) =>
  query === "" || fields.some((field) => field?.toLowerCase().includes(query));

/**
 * The Bot's own skills come first, each listed once even when it replaces a shared one. The Bot's
 * skills from when the screen opened stay pinned below them, so a row never jumps away from the
 * pointer that switched it. Every other skill sits in its pack, local ones first.
 */
export function botSkillPicker(input: {
  /** Null until the environment answers. */
  readonly library: BotSkillLibraryResult | null;
  readonly enabled: ReadonlyArray<string>;
  readonly pinned: ReadonlySet<string>;
  readonly query: string;
}): BotSkillPicker {
  const query = input.query.trim().toLowerCase();
  const enabled = new Set(input.enabled);
  const shared = input.library?.skills ?? [];
  const botSkills = input.library?.botSkills ?? [];
  const botSkillNames = new Set(botSkills.map((skill) => skill.name));
  const library = shared.filter(
    (skill) =>
      !botSkillNames.has(skill.name) &&
      (USER_ONLY_SKILLS === "tag" || skill.userInvocationOnly !== true || enabled.has(skill.name)),
  );
  const listed = (skill: BotLibrarySkill): BotSkillRow => ({
    name: skill.name,
    listing: { kind: "listed", skill },
    enabled: enabled.has(skill.name),
    userOnlyTag: USER_ONLY_SKILLS === "tag" && skill.userInvocationOnly === true,
  });
  const skillMatches = (skill: BotLibrarySkill) =>
    matches(query, skill.name, skill.description, skill.pack);
  const byName = new Map(shared.map((skill) => [skill.name, skill]));
  const botOnly = botSkills
    .filter(skillMatches)
    .map((skill) => ({ skill, replacesShared: byName.has(skill.name) }));
  const pinned = [...input.pinned]
    .filter((name) => !botSkillNames.has(name))
    .sort((left, right) => left.localeCompare(right))
    .flatMap((name): ReadonlyArray<BotSkillRow> => {
      const skill = byName.get(name);
      if (skill !== undefined) return skillMatches(skill) ? [listed(skill)] : [];
      if (!matches(query, name)) return [];
      return [
        {
          name,
          listing: { kind: input.library === null ? "loading" : "not-in-library" },
          enabled: enabled.has(name),
          userOnlyTag: false,
        },
      ];
    });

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
    .map(([pack, skills]): BotSkillPack => {
      const shown = skills.filter(skillMatches);
      return {
        pack,
        rows: shown.filter((skill) => !input.pinned.has(skill.name)).map(listed),
        enabledCount: skills.filter((skill) => enabled.has(skill.name)).length,
        total: skills.length,
        turnAll: {
          names: shown.map((skill) => skill.name),
          on: !shown.every((skill) => enabled.has(skill.name)),
        },
      };
    })
    .filter((pack) => pack.rows.length > 0);

  const status =
    input.library === null
      ? "loading"
      : library.length === 0 && botSkills.length === 0 && input.pinned.size === 0
        ? "empty-library"
        : botOnly.length === 0 && pinned.length === 0 && packs.length === 0
          ? "no-match"
          : "ready";
  return { status, botOnly, pinned, packs, libraryCount: library.length + botSkills.length };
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
