import { BOT_ICON_MAX_START_MINUTES } from "@t3tools/contracts";

const MINUTES_PER_HOUR = 60;
const MINUTES_PER_DAY = 1_440;

const MINUTES_PER_UNIT: Readonly<Record<string, number>> = {
  m: 1,
  h: MINUTES_PER_HOUR,
  d: MINUTES_PER_DAY,
};

const DURATION = /^(\d+) *([mhd]?)$/i;

/** Reads `15m`, `16h`, `2d`, `15 M` or a bare `15` (minutes) as whole minutes, up to 365d. */
export function parseBotIconMinutes(text: string): number | null {
  const match = DURATION.exec(text.trim());
  if (match === null) return null;
  const [, amount = "", unit = ""] = match;
  const perUnit = unit === "" ? 1 : MINUTES_PER_UNIT[unit.toLowerCase()];
  if (perUnit === undefined) return null;
  const minutes = Number(amount) * perUnit;
  return minutes <= BOT_ICON_MAX_START_MINUTES ? minutes : null;
}

/** The shortest exact form: days, else hours, else minutes. */
export function formatBotIconMinutes(minutes: number): string {
  if (minutes > 0 && minutes % MINUTES_PER_DAY === 0) return `${minutes / MINUTES_PER_DAY}d`;
  if (minutes > 0 && minutes % MINUTES_PER_HOUR === 0) return `${minutes / MINUTES_PER_HOUR}h`;
  return `${minutes}m`;
}
