import { botDesignCard } from "@t3tools/client-runtime/state/thread-requests";
import type { BotDesignApproval } from "@t3tools/contracts";
import { T, useMessages } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import { useState } from "react";
import { cn } from "~/lib/utils";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";

/** The Bot a `bot_create` approval would make: who it is up front, everything else on request. */
export function BotDesignApprovalDetails({ design }: { design: BotDesignApproval }) {
  const m = useMessages();
  const [open, setOpen] = useState(false);
  const card = botDesignCard(design, m);
  return (
    <div className="flex min-w-0 flex-col gap-2 py-1 text-sm" data-approval-detail="bot-design">
      <div className="flex min-w-0 items-center gap-2.5">
        <span
          aria-hidden
          className="flex size-8 shrink-0 items-center justify-center rounded-full font-semibold text-white"
          style={{ backgroundColor: design.color }}
        >
          {card.initial}
        </span>
        <div className="min-w-0">
          <p className="truncate font-medium text-foreground">{design.name}</p>
          <p className="truncate text-xs text-muted-foreground">{card.role}</p>
        </div>
      </div>
      {card.job ? <p className="line-clamp-2 text-muted-foreground">{card.job}</p> : null}
      <Collapsible open={open} onOpenChange={setOpen}>
        <CollapsibleTrigger className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
          <T>Details</T>
          <ChevronDownIcon
            aria-hidden
            className={cn("size-3.5 transition-transform", open && "rotate-180")}
          />
        </CollapsibleTrigger>
        <CollapsiblePanel>
          <div className="mt-1.5 flex max-h-80 flex-col gap-2 overflow-y-auto text-xs text-muted-foreground select-text">
            <p className="whitespace-pre-line">{card.details.join("\n")}</p>
            {design.soul ? (
              <p className="whitespace-pre-wrap text-foreground">{design.soul}</p>
            ) : null}
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </div>
  );
}
