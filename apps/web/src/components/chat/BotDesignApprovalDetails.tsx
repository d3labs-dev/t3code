import { botDesignCard } from "@t3tools/client-runtime/state/thread-requests";
import type { BotDesignApproval } from "@t3tools/contracts";
import { T, useMessages } from "gt-react";
import { ChevronDownIcon, TriangleAlertIcon } from "lucide-react";
import { useState } from "react";
import { cn } from "~/lib/utils";
import ChatMarkdown from "../ChatMarkdown";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";

/** The Bot a `bot_create` approval would make, as the user weighs it. */
export function BotDesignApprovalDetails({ design }: { design: BotDesignApproval }) {
  const m = useMessages();
  const [soulOpen, setSoulOpen] = useState(false);
  const card = botDesignCard(design, m);
  return (
    <div className="flex min-w-0 flex-col gap-3 text-sm" data-approval-detail="bot-design">
      <div className="flex min-w-0 items-center gap-3">
        <span
          aria-hidden
          className="flex size-10 shrink-0 items-center justify-center rounded-full text-base font-semibold text-white"
          style={{ backgroundColor: design.color }}
        >
          {card.initial}
        </span>
        <div className="min-w-0">
          <p className="truncate text-base font-semibold text-foreground">{design.name}</p>
          <p className="truncate text-xs text-muted-foreground">{card.subtitle}</p>
        </div>
      </div>
      {card.job ? (
        <p
          className={cn(
            "line-clamp-2 select-text",
            design.soul ? "text-foreground" : "text-muted-foreground",
          )}
        >
          {card.job}
        </p>
      ) : null}
      <ul
        className={cn(
          "flex flex-col gap-1 rounded-md px-3 py-2",
          card.alarming ? "bg-warning/8 dark:bg-warning/16" : "bg-muted/60",
        )}
      >
        <li className="flex gap-2">
          {card.alarming ? (
            <TriangleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
          ) : null}
          <span>
            <span className={cn("font-semibold", card.alarming && "text-warning-foreground")}>
              {card.access.label}
            </span>{" "}
            {card.access.description}
          </span>
        </li>
        {card.warnings.map((warning) => (
          <li key={warning.key} className="flex gap-2" data-bot-access-warning>
            <TriangleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
            <span>{warning.text}</span>
          </li>
        ))}
      </ul>
      <dl className="grid min-w-0 grid-cols-[auto_1fr] items-baseline gap-x-4 gap-y-1.5">
        {card.toolGroups.map((group) => (
          <div key={group.label} className="contents">
            <dt className="text-xs text-muted-foreground">{group.label}</dt>
            <dd className="flex min-w-0 flex-wrap gap-1.5">
              {group.tools.map((tool) => (
                <code
                  key={tool}
                  className="rounded-full border border-border bg-background px-2 py-0.5 font-mono text-xs text-foreground"
                >
                  {tool}
                </code>
              ))}
            </dd>
          </div>
        ))}
      </dl>
      <p className="text-xs text-muted-foreground">{card.footer}</p>
      {design.soul ? (
        <div className="border-t pt-2">
          <Collapsible open={soulOpen} onOpenChange={setSoulOpen}>
            <CollapsibleTrigger className="inline-flex items-center gap-1 text-sm text-info-foreground hover:underline">
              {soulOpen ? <T>Hide SOUL</T> : <T>Read full SOUL</T>}
              <ChevronDownIcon
                aria-hidden
                className={cn("size-3.5 transition-transform", soulOpen && "rotate-180")}
              />
            </CollapsibleTrigger>
            <CollapsiblePanel>
              <div className="mt-2 max-h-80 overflow-y-auto rounded-md border border-border p-3">
                <ChatMarkdown cwd={undefined} text={design.soul} />
              </div>
            </CollapsiblePanel>
          </Collapsible>
        </div>
      ) : null}
    </div>
  );
}
