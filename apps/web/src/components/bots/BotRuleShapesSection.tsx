import { T } from "gt-react";
import { useId } from "react";

import type { BotIconRuleSectionProps } from "./BotIconRuleParts";

/** One optional shape per rule, while the Default Icon is a built-in shape (spec §9). */
export function BotRuleShapesSection(_props: BotIconRuleSectionProps) {
  const labelId = useId();
  return (
    <section className="flex flex-col gap-1.5" aria-labelledby={labelId}>
      <span id={labelId} className="text-xs font-medium text-muted-foreground">
        <T>Shapes by rule</T>
      </span>
      <p className="text-2xs text-muted-foreground">
        <T>
          Optional. Use another shape while a rule applies. When more than one rule applies, the
          higher one wins. The face still follows the Bot's status.
        </T>
      </p>
    </section>
  );
}
