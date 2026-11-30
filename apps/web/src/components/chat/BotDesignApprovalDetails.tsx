import {
  botAccessWarningMessage,
  botDesignAccess,
  botDesignJob,
  botDesignToolGroups,
} from "@t3tools/client-runtime/state/thread-requests";
import { botAccessWarnings, type BotDesignApproval } from "@t3tools/contracts";
import { formatModelSlugName } from "@t3tools/shared/model";
import { T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, TriangleAlertIcon } from "lucide-react";
import { useState } from "react";
import { cn } from "~/lib/utils";
import ChatMarkdown from "../ChatMarkdown";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";

/** The Bot a `bot_create` approval would make, as the user weighs it. */
export function BotDesignApprovalDetails({ design }: { design: BotDesignApproval }) {
  const m = useMessages();
  const gt = useGT();
  const [soulOpen, setSoulOpen] = useState(false);
  const job = botDesignJob(design.soul);
  const access = botDesignAccess(design.runtimeMode, m);
  const warnings = botAccessWarnings(design);
  const alarming = design.runtimeMode === "full-access" || warnings.length > 0;
  const footer = [
    formatModelSlugName(design.model),
    design.mcpServers.length === 0 ? gt("no MCP servers") : design.mcpServers.join(", "),
    ...(design.isPrimary ? [gt("replaces your primary Bot")] : []),
  ];
  return (
    <div
      className="flex min-w-0 flex-col gap-3 rounded-lg border border-border bg-card p-3 text-sm"
      data-approval-detail="bot-design"
    >
      <div className="flex min-w-0 items-center gap-3">
        <span
          aria-hidden
          className="flex size-9 shrink-0 items-center justify-center rounded-full bg-muted font-semibold text-muted-foreground"
        >
          {design.name.charAt(0).toUpperCase()}
        </span>
        <div className="min-w-0">
          <p className="truncate font-semibold text-foreground">{design.name}</p>
          <p className="truncate text-xs text-muted-foreground">
            {design.role === "" ? gt("new Bot") : gt("{role} · new Bot", { role: design.role })}
          </p>
        </div>
      </div>
      {job ? <p className="select-text text-foreground">{job}</p> : null}
      <ul
        className={cn(
          "flex flex-col gap-1 rounded-md px-3 py-2",
          alarming ? "bg-warning/8 dark:bg-warning/16" : "bg-muted/60",
        )}
      >
        <li className="flex gap-2">
          {alarming ? (
            <TriangleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
          ) : null}
          <span>
            <span className={cn("font-semibold", alarming && "text-warning-foreground")}>
              {access.label}
            </span>{" "}
            {access.description}
          </span>
        </li>
        {warnings.map((warning) => (
          <li
            key={warning.kind === "reaches" ? warning.server : warning.kind}
            className="flex gap-2"
            data-bot-access-warning={warning.kind}
          >
            <TriangleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
            <span>{botAccessWarningMessage(warning, m)}</span>
          </li>
        ))}
      </ul>
      <dl className="grid min-w-0 grid-cols-[auto_1fr] items-baseline gap-x-4 gap-y-1.5">
        {botDesignToolGroups(design.tools, m).map((group) => (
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
      <p className="text-xs text-muted-foreground">{footer.join(" · ")}</p>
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
