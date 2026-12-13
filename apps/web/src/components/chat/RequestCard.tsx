import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { CheckIcon } from "lucide-react";
import type { ReactNode } from "react";

import { useBotsIndex } from "../../state/bots";
import { environmentThreadDetails } from "../../state/threads";
import { BotAvatar } from "../bots/BotAvatar";

/** The record a request card shows; null until the thread's detail has loaded it. */
export function useRuntimeRequest(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  requestId: RuntimeRequestId,
) {
  return useAtomValue(
    environmentThreadDetails.threadAtom(scopeThreadRef(environmentId, threadId)),
    (thread) =>
      thread?.projection.runtimeRequests.find((request) => request.id === requestId) ?? null,
  );
}

/** The Bot whose thread asks, or the Bot supervising the coding thread that asks. */
export function useAskingBot(environmentId: EnvironmentId, threadId: ThreadId) {
  const index = useBotsIndex();
  const key = scopedThreadKey(scopeThreadRef(environmentId, threadId));
  return (
    index.botByThreadKey.get(key) ?? index.supervisorByCodingThreadKey.get(key)?.botEntry ?? null
  );
}

/** The look every request card shares: who asked, the title, then the card's own content. */
export function RequestCardFrame(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly itemType: string;
  readonly title: ReactNode;
  readonly children?: ReactNode;
}) {
  const gt = useGT();
  const asker = useAskingBot(props.environmentId, props.threadId);
  return (
    <section
      data-v2-item-type={props.itemType}
      className="flex min-w-0 flex-col gap-3 rounded-xl border border-border/60 bg-card p-4"
    >
      <header className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
        {asker !== null ? (
          <BotAvatar icon={asker.bot.icon} color={asker.bot.color} owner={asker} size="xs" />
        ) : null}
        <span className="truncate">{asker?.bot.name ?? gt`Agent`}</span>
      </header>
      <p className="text-sm font-semibold wrap-anywhere text-foreground">{props.title}</p>
      {props.children}
    </section>
  );
}

/** A closed card's last line: how it ended, kept after its controls are gone. */
export function RequestCardOutcome(props: {
  readonly answered: boolean;
  readonly children: ReactNode;
}) {
  return (
    <p className="flex min-w-0 items-center gap-1.5 border-t border-border/60 pt-2.5 text-xs text-muted-foreground">
      {props.answered ? <CheckIcon className="size-3.5 shrink-0" aria-hidden /> : null}
      <span className="min-w-0 wrap-anywhere">{props.children}</span>
    </p>
  );
}
