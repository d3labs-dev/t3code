import { SERVER_BOT_PROMPT_PREFIXES } from "./botPrompts.ts";

export const BOT_NOW_SCOPE = "decisions waiting on the user, commitments and exact next actions";

export const BOT_DREAMING_PROMPT = `${SERVER_BOT_PROMPT_PREFIXES.dreaming} You are idle. Consolidate your memory files now so you pick up cleanly next time:

1. If your conversation was compacted since your last consolidation, use bot_search_history to recover the decisions, commitments and facts its summary left out.
2. Rewrite NOW.md to hold only ${BOT_NOW_SCOPE}. Drop done items and anything your Open tasks list shows. Keep it within the character budget its heading shows.
3. Promote durable facts, preferences, and decisions from the recent conversation into MEMORY.md. Keep MEMORY.md within the character budget its heading shows, as a clean index: move detailed project or topic notes into notes/<topic>.md and link them from MEMORY.md.
4. Prune entries that are stale or superseded.
5. Do not send bot_task, bot_done or bot_message, or launch coding threads, during this consolidation.

When you are done, reply with exactly NO_REPLY.`;
