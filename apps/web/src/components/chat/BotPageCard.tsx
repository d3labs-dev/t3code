import type { BotSharedPage, ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT } from "gt-react";

import { useRightPanelStore } from "~/rightPanelStore";
import { textDirection } from "~/textDirection";
import { Button } from "../ui/button";

/** A page a Bot shared with `share_page`; it opens beside the chat. */
export function BotPageCard(props: {
  readonly page: BotSharedPage;
  readonly threadRef: ScopedThreadRef | null;
}) {
  const gt = useGT();
  const { path, title } = props.page;
  const { threadRef } = props;
  const open = threadRef
    ? () => useRightPanelStore.getState().openFile(threadRef, path)
    : undefined;
  return (
    <div
      role="group"
      aria-label={title}
      dir={textDirection(title)}
      className="surface-glass my-[0.65rem] flex w-full min-w-0 cursor-pointer items-center gap-3 rounded-xl border border-border/70 px-3 py-2.5 text-foreground shadow-xs"
      onClick={open}
    >
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-3">
          <div className="flex min-w-0 flex-1 items-baseline gap-2">
            <div className="min-w-0 truncate text-sm font-medium text-foreground">{title}</div>
            <div className="shrink-0 text-xs text-muted-foreground">
              <T context="web page">Page</T>
            </div>
          </div>
          {/* Its click reaches the card's handler. */}
          <Button
            data-thread-find-ignore
            type="button"
            size="sm"
            variant="outline"
            className="shrink-0"
            disabled={open === undefined}
            aria-label={gt`Open ${{ title }}`}
          >
            <T context="verb, opens a page">Open</T>
          </Button>
        </div>
        <div dir="ltr" className="truncate font-mono text-xs text-muted-foreground">
          {path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1)}
        </div>
      </div>
    </div>
  );
}
