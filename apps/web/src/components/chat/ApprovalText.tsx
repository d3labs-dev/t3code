import {
  type ApprovalTextPart,
  approvalTextParts,
} from "@t3tools/client-runtime/state/thread-requests";
import { T, useGT, plural, part as gtPart } from "gt-react";
import { useState } from "react";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { InlineButton } from "../ui/button";

/**
 * What an approval asks to run, as it will run: characters a screen would not draw are shown by
 * name. Text too long to show in full is shown as its beginning and its end, with a note between
 * them of how much is left out.
 */
export function ApprovalText({
  text,
  label,
  className,
}: {
  text: string;
  label?: string;
  className?: string;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const { parts, tail, hiddenLength } = approvalTextParts(text);
  const cut = hiddenLength > 0;
  return (
    <>
      <ApprovalTextBox
        parts={parts}
        label={label}
        className={className}
        detail={cut ? "cut" : "complete"}
      />
      {cut ? (
        <>
          <span className="block font-sans text-xs text-warning-foreground">
            {gt`${plural(
              { count: hiddenLength },
              {
                one: gtPart`… ${{ hidden: hiddenLength.toLocaleString(locale) }} character in the middle is not shown.`,
                other: gtPart`… ${{ hidden: hiddenLength.toLocaleString(locale) }} characters in the middle are not shown.`,
              },
            )} The text ends with:`}
          </span>
          <ApprovalTextBox parts={tail} className={className} detail="end" fromEnd />
        </>
      ) : null}
    </>
  );
}

function ApprovalTextBox({
  parts,
  label,
  className,
  detail,
  fromEnd = false,
}: {
  parts: ReadonlyArray<ApprovalTextPart>;
  label?: string | undefined;
  className?: string | undefined;
  detail: "complete" | "cut" | "end";
  /** Opens scrolled to its last line: the end of the text is what this box is for. */
  fromEnd?: boolean;
}) {
  const [clipped, setClipped] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const watch = (box: HTMLElement | null) => {
    if (!box) return;
    if (fromEnd) box.scrollTop = box.scrollHeight;
    const measure = () => setClipped(box.scrollHeight > box.clientHeight + 1);
    measure();
    return observeResize(box, measure);
  };
  return (
    <div className="relative min-w-0 font-sans text-xs">
      <code
        ref={watch}
        aria-label={label}
        className={cn(
          "block min-w-0 overflow-auto whitespace-pre-wrap font-mono text-xs leading-5 text-foreground select-text! wrap-anywhere [scrollbar-width:thin] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
          expanded ? "pb-5" : "max-h-40",
          clipped && (fromEnd ? "mask-t-from-70%" : "mask-b-from-70%"),
          className,
        )}
        data-approval-detail={detail}
        aria-keyshortcuts="Space Shift+Space"
        tabIndex={0}
      >
        <ApprovalTextParts parts={parts} />
      </code>
      {clipped || expanded ? (
        <InlineButton
          tone="muted"
          className={cn("absolute end-0", fromEnd && !expanded ? "top-0" : "bottom-0")}
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? <T>Show less</T> : <T>Show all</T>}
        </InlineButton>
      ) : null}
    </div>
  );
}

function ApprovalTextParts({ parts }: { parts: ReadonlyArray<ApprovalTextPart> }) {
  return parts.map((part, index) =>
    part.named ? (
      // oxlint-disable-next-line react/no-array-index-key -- parts never reorder and two may read alike
      <span key={index} className="rounded-xs bg-warning-surface text-warning-foreground">
        {part.text}
      </span>
    ) : (
      part.text
    ),
  );
}
