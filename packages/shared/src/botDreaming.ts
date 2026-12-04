import { SERVER_BOT_PROMPT_PREFIXES } from "./botPrompts.ts";

export const BOT_NOW_SCOPE = "decisions waiting on the user, commitments and exact next actions";

export const BOT_DREAMING_PROMPT = `${SERVER_BOT_PROMPT_PREFIXES.dreaming} You are idle. Consolidate your memory now so you pick up cleanly next time:

1. If your conversation was compacted since your last consolidation, use bot_search_history to recover the decisions, commitments and facts its summary left out.
2. Rewrite your NOW to hold only ${BOT_NOW_SCOPE}. Drop done items and anything your Open tasks list shows.
3. Promote durable facts, preferences, and decisions from the recent conversation into your MEMORY, kept as a clean index: move detailed project or topic notes into notes/<topic>.md and link them from MEMORY.
4. Prune entries that are stale or superseded.
5. Save NOW and MEMORY together in one bot_update call.
6. Keep this consolidation to your own memory: no bot_task, bot_done or bot_message, and no coding threads.

When you are done, reply with exactly NO_REPLY.`;
