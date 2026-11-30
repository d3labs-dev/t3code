import type { BotExchange, BotId, IsoDateTime } from "@t3tools/contracts";
import * as Result from "effect/Result";

export const MAX_HANDOFF_DEPTH = 4;
export const MAX_HANDOFFS_PER_HOUR = 60;

type OpenHandoff = Pick<BotExchange, "fromBotId" | "toBotId" | "depth" | "createdAt">;

// Ported from rohit3a/t3code@5012a601 (apps/server/src/bots/BotHandoffService.ts, MIT).
const openPathExists = (open: ReadonlyArray<OpenHandoff>, fromBotId: BotId, toBotId: BotId) => {
  const outgoing = new Map<BotId, Array<BotId>>();
  for (const { fromBotId: from, toBotId: to } of open) {
    if (to === null) continue;
    outgoing.set(from, [...(outgoing.get(from) ?? []), to]);
  }
  const visited = new Set<BotId>();
  const pending = [fromBotId];
  while (pending.length > 0) {
    const current = pending.pop()!;
    if (current === toBotId) return true;
    if (visited.has(current)) continue;
    visited.add(current);
    pending.push(...(outgoing.get(current) ?? []));
  }
  return false;
};

/**
 * The depth of a new handoff, or the sentence that refuses it. Only open handoffs to the sender
 * since a person last spoke to it (`chainStartedAt`) add depth. `recentHandoffs` counts the
 * sender's handoffs in the trailing hour.
 */
export function checkHandoff(input: {
  readonly fromBotId: BotId;
  readonly toBotId: BotId;
  readonly open: ReadonlyArray<OpenHandoff>;
  readonly chainStartedAt: IsoDateTime | null;
  readonly recentHandoffs: number;
}): Result.Result<number, string> {
  const { fromBotId, toBotId, open, chainStartedAt } = input;
  if (openPathExists(open, toBotId, fromBotId)) {
    return Result.fail(
      "That Bot is already part of open handoffs that lead back to you, so this message would make a loop.",
    );
  }
  const depth = open
    .filter(
      (handoff) =>
        handoff.toBotId === fromBotId &&
        (chainStartedAt === null || handoff.createdAt > chainStartedAt),
    )
    .reduce((deepest, handoff) => Math.max(deepest, handoff.depth + 1), 0);
  if (depth > MAX_HANDOFF_DEPTH) {
    return Result.fail(
      `This handoff would sit more than ${MAX_HANDOFF_DEPTH} Bots deep in a chain of open handoffs.`,
    );
  }
  if (input.recentHandoffs >= MAX_HANDOFFS_PER_HOUR) {
    return Result.fail(
      `You have taken part in ${MAX_HANDOFFS_PER_HOUR} Bot handoffs in the last hour.`,
    );
  }
  return Result.succeed(depth);
}
