// Voice mode hears speech from 0.1, or 0.06 above the room. These place that at -62 dBFS and 8 dB,
// because phone microphones are tuned far quieter than a desktop's: speech can be near -45 dBFS.
const SILENCE_DBFS = -75;
const RANGE_DB = 130;

/** The level voice mode listens to, 0 to 1, from a phone recorder's meter in dBFS. */
export const voiceActivityLevel = (decibels: number): number =>
  Math.min(1, Math.max(0, (decibels - SILENCE_DBFS) / RANGE_DB));
