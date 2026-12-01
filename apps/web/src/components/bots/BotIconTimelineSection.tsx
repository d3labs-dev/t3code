import { T } from "gt-react";
import { useId } from "react";

import type { BotIconRuleSectionProps } from "./BotIconRuleParts";

/** Timeline images per rule, while the Default Icon is an image (spec §1-5). */
export function BotIconTimelineSection(_props: BotIconRuleSectionProps) {
  const labelId = useId();
  return (
    <section className="flex flex-col gap-1.5" aria-labelledby={labelId}>
      <span id={labelId} className="text-xs font-medium text-muted-foreground">
        <T>Icon timeline</T>
      </span>
      <p className="text-2xs text-muted-foreground">
        <T>
          Swap the icon as time passes. When more than one rule applies, the higher one wins. Times
          are whole minutes, hours or days, like 15m, 16h or 2d. PNG, JPEG or WebP, cropped to a
          circle.
        </T>
      </p>
    </section>
  );
}
