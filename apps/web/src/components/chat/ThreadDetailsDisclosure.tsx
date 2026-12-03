import { ChevronDownIcon, type LucideIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { cn } from "../../lib/utils";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import {
  THREAD_DETAILS_PANEL_CHEVRON_CLASS,
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "./threadDetailsPanelStyles";

export interface ThreadDetailsDisclosureControl {
  readonly expanded: boolean;
  readonly onExpandedChange: (expanded: boolean) => void;
}

export function ThreadDetailsDisclosure(props: {
  readonly icon: LucideIcon;
  readonly label: string;
  readonly count: number;
  readonly status?: ReactNode;
  readonly actions?: ReactNode;
  readonly control?: ThreadDetailsDisclosureControl | undefined;
  readonly children: ReactNode;
}) {
  const [uncontrolledExpanded, setUncontrolledExpanded] = useState(false);
  const expanded = props.control ? props.control.expanded : uncontrolledExpanded;
  const Icon = props.icon;
  return (
    <div>
      <div className="flex min-w-0 items-center gap-1">
        <ThreadDetailsControl
          className="shrink"
          aria-expanded={expanded}
          onClick={() => {
            const next = !expanded;
            if (props.control) props.control.onExpandedChange(next);
            else setUncontrolledExpanded(next);
          }}
        >
          <Icon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
          <span className={cn(THREAD_DETAILS_PANEL_LABEL_CLASS, "min-w-0 flex-1 truncate")}>
            {props.label}
          </span>
          {props.status}
          {expanded ? null : (
            <span className="shrink-0 text-xs font-normal tabular-nums text-muted-foreground">
              {props.count}
            </span>
          )}
          <ChevronDownIcon
            aria-hidden
            className={cn(
              THREAD_DETAILS_PANEL_CHEVRON_CLASS,
              "transition-transform",
              !expanded && "-rotate-90",
            )}
          />
        </ThreadDetailsControl>
        {expanded ? props.actions : null}
      </div>
      {expanded ? props.children : null}
    </div>
  );
}
