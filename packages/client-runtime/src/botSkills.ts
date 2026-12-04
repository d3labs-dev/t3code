import type { BotLibrarySkill, BotSkillLibraryResult } from "@t3tools/contracts";

export interface BotSkillRow {
  readonly name: string;
  /** Absent for a skill that is on but no longer in the library. */
  readonly skill: BotLibrarySkill | undefined;
  readonly enabled: boolean;
  /** On for every Bot from the server settings, so one Bot's settings can't switch it. */
  readonly shared: boolean;
  readonly userOnlyTag: boolean;
}

export interface BotSkillPack {
  /** Null for skills added by hand, which the installer's lock file doesn't name. */
  readonly pack: string | null;
  readonly rows: ReadonlyArray<BotSkillRow>;
  readonly enabledCount: number;
  readonly total: number;
  /** Had a skill on when the screen opened, so it sorts first and starts expanded. */
  readonly startsOpen: boolean;
  /**
   * Acts on the pack's skills that match the search, so it never switches a hidden one. Null when
   * every one of them is shared.
   */
  readonly turnAll: { readonly names: ReadonlyArray<string>; readonly on: boolean } | null;
}

export interface BotOnlySkillRow {
  readonly skill: BotLibrarySkill;
  readonly replacesLibrary: boolean;
}

export interface BotSkillPicker {
  readonly status: "loading" | "empty-library" | "no-match" | "ready";
  /** The skills in the Bot's own folder, which it always has. */
  readonly botOnly: ReadonlyArray<BotOnlySkillRow>;
  readonly packs: ReadonlyArray<BotSkillPack>;
  /** On when the screen opened but gone from the library, kept so they can be switched off. */
  readonly notInLibrary: ReadonlyArray<BotSkillRow>;
  readonly libraryCount: number;
  /** Shared skills count too. */
  readonly enabledCount: number;
}

const matches = (query: string, ...fields: ReadonlyArray<string | undefined>) =>
  query === "" || fields.some((field) => field?.toLowerCase().includes(query));

/**
 * The Bot's own skills come first, each listed once even when it replaces a library one. Every
 * other skill sits in its pack, local ones first. Packs that had a skill on when the screen opened
 * go above the rest and start expanded; switching a skill later reorders nothing, so a row never
 * jumps away from the pointer that switched it.
 */
export function botSkillPicker(input: {
  /** Null until the environment answers. */
  readonly library: BotSkillLibraryResult | null;
  /** The skills this picker switches: one Bot's own, or the ones every Bot shares. */
  readonly enabled: ReadonlyArray<string>;
  /** On for every Bot from the server settings. Empty where the picker edits that set itself. */
  readonly shared: ReadonlyArray<string>;
  /** Every skill that was on, shared or not, when the screen opened. */
  readonly openedWith: ReadonlySet<string>;
  readonly query: string;
}): BotSkillPicker {
  const query = input.query.trim().toLowerCase();
  const shared = new Set(input.shared);
  const enabled = new Set([...input.shared, ...input.enabled]);
  const librarySkills = input.library?.skills ?? [];
  const libraryNames = new Set(librarySkills.map((skill) => skill.name));
  const botSkills = input.library?.botSkills ?? [];
  const botSkillNames = new Set(botSkills.map((skill) => skill.name));
  const library = librarySkills.filter((skill) => !botSkillNames.has(skill.name));
  const row = (name: string, skill: BotLibrarySkill | undefined): BotSkillRow => ({
    name,
    skill,
    enabled: enabled.has(name),
    shared: shared.has(name),
    userOnlyTag: skill?.userInvocationOnly === true,
  });
  const skillMatches = (skill: BotLibrarySkill) =>
    matches(query, skill.name, skill.description, skill.pack);
  const botOnly = botSkills
    .filter(skillMatches)
    .map((skill) => ({ skill, replacesLibrary: libraryNames.has(skill.name) }));
  const missing =
    input.library === null
      ? []
      : [...new Set([...input.openedWith, ...enabled])]
          .filter((name) => !libraryNames.has(name) && !botSkillNames.has(name))
          .sort((left, right) => left.localeCompare(right));
  const notInLibrary = missing
    .filter((name) => matches(query, name))
    .map((name) => row(name, undefined));

  const skillsByPack = new Map<string | null, Array<BotLibrarySkill>>();
  for (const skill of library) {
    const pack = skill.pack ?? null;
    const skills = skillsByPack.get(pack);
    if (skills === undefined) skillsByPack.set(pack, [skill]);
    else skills.push(skill);
  }
  const packs = [...skillsByPack]
    .map(([pack, skills]): BotSkillPack => {
      const shown = skills.filter(skillMatches);
      const switchable = shown.filter((skill) => !shared.has(skill.name));
      return {
        pack,
        rows: shown.map((skill) => row(skill.name, skill)),
        enabledCount: skills.filter((skill) => enabled.has(skill.name)).length,
        total: skills.length,
        startsOpen: skills.some((skill) => input.openedWith.has(skill.name)),
        turnAll:
          switchable.length === 0
            ? null
            : {
                names: switchable.map((skill) => skill.name),
                on: !switchable.every((skill) => enabled.has(skill.name)),
              },
      };
    })
    .filter((pack) => pack.rows.length > 0)
    .sort(
      (left, right) =>
        Number(right.startsOpen) - Number(left.startsOpen) ||
        (left.pack === null ? -1 : right.pack === null ? 1 : left.pack.localeCompare(right.pack)),
    );

  const status =
    input.library === null
      ? "loading"
      : library.length === 0 && botSkills.length === 0 && missing.length === 0
        ? "empty-library"
        : botOnly.length === 0 && notInLibrary.length === 0 && packs.length === 0
          ? "no-match"
          : "ready";
  return {
    status,
    botOnly,
    packs,
    notInLibrary,
    libraryCount: library.length,
    enabledCount: enabled.size,
  };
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
