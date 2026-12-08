import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { Button } from "../ui/button";
import { ComposerBanner } from "./ComposerBanner";
import { useAskingBot } from "./RequestCard";

/**
 * The card waiting on the user above the composer. It collapses to one line, and stays collapsed
 * until the user expands it or the next card docks.
 */
export function DockedCard(props: {
  /** Which request the card answers; a new one starts expanded. */
  readonly dockKey: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly waitingCount: number;
  /** The card draws its own frame, so the drawer's glass frame steps aside while it shows. */
  readonly framed: boolean;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const asker = useAskingBot(props.environmentId, props.threadId)?.bot.name ?? gt`Agent`;
  const [collapsedKey, setCollapsedKey] = useState<string | null>(null);
  const collapsed = collapsedKey === props.dockKey;
  return (
    <ComposerBanner.Root
      data-chat-composer-top-drawer="true"
      variant="info"
      className={props.framed && !collapsed ? "before:hidden" : undefined}
    >
      {collapsed ? (
        <ComposerBanner.Row
          render={<button type="button" />}
          title={gt`Expand the card`}
          aria-expanded={false}
          className="px-4 py-1.5"
          onClick={() => setCollapsedKey(null)}
        >
          <ComposerBanner.Content>
            <span className="flex-none text-muted-foreground">{asker}</span>
            <ComposerBanner.Separator />
            <span className="min-w-0 flex-1 truncate text-secondary-label">{props.title}</span>
          </ComposerBanner.Content>
          <ComposerBanner.Actions className="gap-0">
            {props.waitingCount > 1 ? (
              <ComposerBanner.Count>{gt`${{ count: props.waitingCount }} waiting`}</ComposerBanner.Count>
            ) : null}
            <ComposerBanner.ToggleIcon expanded={false} />
          </ComposerBanner.Actions>
        </ComposerBanner.Row>
      ) : (
        <div className="relative">
          <Button
            type="button"
            size="icon-xs"
            variant="outline"
            className="absolute -top-2.5 left-1/2 z-10 -translate-x-1/2"
            aria-label={gt`Collapse the card`}
            aria-expanded
            title={gt`Collapse the card`}
            onClick={() => setCollapsedKey(props.dockKey)}
          >
            <ChevronDownIcon aria-hidden />
          </Button>
          {props.children}
        </div>
      )}
    </ComposerBanner.Root>
  );
}
