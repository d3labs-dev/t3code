import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { CheckIcon, XIcon } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";
import { useBotsIndex } from "../../state/bots";
import { environmentThreadDetails } from "../../state/threads";
import { BotAvatar } from "../bots/BotAvatar";
import { Button } from "../ui/button";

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
function useAskingBot(environmentId: EnvironmentId, threadId: ThreadId) {
  const index = useBotsIndex();
  const key = scopedThreadKey(scopeThreadRef(environmentId, threadId));
  return (
    index.botByThreadKey.get(key) ?? index.supervisorByCodingThreadKey.get(key)?.botEntry ?? null
  );
}

/**
 * The look every request card shares. `waiting` says whether the asker holds for the answer; a
 * closed card passes null and shows its outcome instead of controls.
 */
export function RequestCardFrame(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly itemType: string;
  readonly title: ReactNode;
  readonly waiting: boolean | null;
  readonly onHide?: (() => void) | undefined;
  readonly hideDisabled?: boolean;
  readonly children?: ReactNode;
}) {
  const gt = useGT();
  const asker = useAskingBot(props.environmentId, props.threadId);
  const name = asker?.bot.name ?? gt("Agent");
  return (
    <section
      data-v2-item-type={props.itemType}
      data-request-card-state={props.waiting === null ? "closed" : "open"}
      className={cn(
        "flex min-w-0 flex-col gap-3 rounded-xl border bg-card p-4",
        props.waiting === true ? "border-warning/50" : "border-border/60",
      )}
    >
      <header className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
        {asker !== null ? (
          <BotAvatar icon={asker.bot.icon} color={asker.bot.color} owner={asker} size="xs" />
        ) : null}
        <span className="truncate">{name}</span>
        {props.waiting !== null ? (
          <>
            <span aria-hidden>·</span>
            <span className={cn("truncate", props.waiting && "text-warning-foreground")}>
              {props.waiting
                ? gt("{name} is waiting for this", { name })
                : gt("{name} keeps working", { name })}
            </span>
          </>
        ) : null}
        {props.onHide !== undefined ? (
          <Button
            type="button"
            size="icon-xs"
            variant="ghost-muted"
            className="ms-auto"
            aria-label={gt("Hide", { $context: "verb, hides a card the agent asked" })}
            disabled={props.hideDisabled}
            onClick={props.onHide}
          >
            <XIcon aria-hidden />
          </Button>
        ) : null}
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
