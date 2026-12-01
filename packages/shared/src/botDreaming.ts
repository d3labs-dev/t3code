import { BOT_NO_REPLY_TOKEN, SERVER_BOT_PROMPT_PREFIXES } from "./botProactive.ts";

export const BOT_DREAMING_PROMPT = `${SERVER_BOT_PROMPT_PREFIXES.dreaming} You are idle. Consolidate your memory files now so you pick up cleanly next time. Your next session may start fresh from these files alone:

1. Rewrite NOW.md with your active coding threads, open commitments, pending decisions, and the exact next action for each. Record all pending work and everything you are waiting on, such as coding threads you launched and replies you expect from peer Bots. Remove completed items and keep it under about 2 KB.
2. Promote durable facts, preferences, and decisions from the recent conversation into MEMORY.md. Keep MEMORY.md under about 4 KB as a clean index: move detailed project or topic notes into notes/<topic>.md and link them from MEMORY.md.
3. Write down internals or code worth documenting that you learned in this session, such as how something works, where it lives, and traps you hit, in notes/<topic>.md.
4. Prune entries that are stale or superseded.
5. Do not send bot_message or launch coding threads during this consolidation.

When you are done, reply with exactly ${BOT_NO_REPLY_TOKEN}.`;

/** A person's or peer Bot's message and the Bot's final reply to it. */
export interface BotRecentRound {
  readonly message: string;
  readonly reply: string;
}

export function buildBotSessionHandoffPrompt(rounds: ReadonlyArray<BotRecentRound>): string {
  const recent =
    rounds.length === 0
      ? ""
      : `

For continuity only, here are the last ${rounds.length} exchanges of this thread. They are already handled: do not act on them again or answer them.

<recent-exchanges>
${rounds
  .map(
    (round) => `<exchange>
<message>
${round.message}
</message>
<your-reply>
${round.reply}
</your-reply>
</exchange>`,
  )
  .join("\n")}
</recent-exchanges>`;
  return `${SERVER_BOT_PROMPT_PREFIXES.sessionHandoff} Your previous session was handed off to this fresh one. Your SOUL.md, NOW.md and MEMORY.md are as you wrote them just before the handoff; they and your notes/ folder carry your context now.${recent}

Reply with exactly ${BOT_NO_REPLY_TOKEN}.`;
}
