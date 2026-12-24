import { useAtomValue } from "@effect/atom-react";
import { noteReviewOutcome, shownNoteReviews } from "@t3tools/client-runtime/bot-form";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { BOT_DOCUMENTS, type BotNoteReview, type NoteEdit } from "@t3tools/contracts/bot";
import { T, useGT, useMessages } from "gt-react";
import { CheckIcon, ChevronRightIcon, CopyIcon, Undo2Icon } from "lucide-react";
import { useState } from "react";

import { namedClipboardTarget, useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useClientSettings } from "../../hooks/useSettings";
import { botsEnvironment } from "../../state/bots";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatDayAwareTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { reportBotFailure } from "./botActions";

/** When a Bot's notes were checked, and each line that changed. */
export function BotNoteReviews(props: {
  readonly environmentId: EnvironmentId;
  readonly reviews: ReadonlyArray<BotNoteReview>;
}) {
  const reviews = shownNoteReviews(props.reviews);
  if (reviews.length === 0) return null;
  return (
    <section aria-labelledby="bot-note-reviews-title" className="flex flex-col gap-1.5">
      <h3 id="bot-note-reviews-title" className="text-xs font-medium text-muted-foreground">
        <T>Checks of NOW and MEMORY</T>
      </h3>
      <ul className="divide-y divide-border/60 rounded-xl border border-border/60">
        {reviews.map((review) => (
          <NoteReviewRow key={review.at} environmentId={props.environmentId} review={review} />
        ))}
      </ul>
    </section>
  );
}

function NoteReviewRow(props: {
  readonly environmentId: EnvironmentId;
  readonly review: BotNoteReview;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, review } = props;
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const canUndo = useAtomValue(botsEnvironment.undoNoteReview.permissionAtom(environmentId));
  const undoReview = useAtomCommand(botsEnvironment.undoNoteReview, {
    label: "bot notes undo",
    reportFailure: false,
  });
  const [busy, setBusy] = useState(false);
  const time = formatDayAwareTimestamp(review.at, timestampFormat, undefined, undefined, m);
  const outcome = m(noteReviewOutcome(review));
  const label = (
    <>
      <span className="text-foreground">{gt`Checked ${{ time }}`}</span>
      <span className="ms-auto text-muted-foreground">{outcome}</span>
    </>
  );
  if (review.edits.length === 0) {
    return <li className="flex items-center gap-2 py-2 ps-8.5 pe-3 text-xs">{label}</li>;
  }

  const undo = async () => {
    setBusy(true);
    const result = await undoReview({
      environmentId,
      input: { botId: review.botId, at: review.at },
    });
    setBusy(false);
    reportBotFailure(gt`Could not undo the changes`, result);
  };

  return (
    <li>
      <Collapsible>
        <CollapsibleTrigger className="group flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-xs outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
          <ChevronRightIcon
            aria-hidden
            className="size-3.5 shrink-0 text-muted-foreground group-data-panel-open:rotate-90"
          />
          {label}
        </CollapsibleTrigger>
        <CollapsiblePanel>
          <div className="flex flex-col gap-4 ps-8.5 pe-3 pt-1 pb-3">
            <ul className="flex flex-col gap-4">
              {review.edits.map((edit) => (
                <NoteEditItem
                  key={`${edit.note}:${edit.old}:${edit.new}`}
                  edit={edit}
                  copyable={!review.canUndo && review.undoneAt === null}
                />
              ))}
            </ul>
            {review.canUndo ? (
              <Button
                size="sm"
                variant="outline"
                className="self-start"
                disabled={!canUndo || busy}
                onClick={() => void undo()}
              >
                <Undo2Icon aria-hidden />
                <T>Undo</T>
              </Button>
            ) : review.undoneAt === null ? (
              <p className="text-xs text-muted-foreground">
                <T>
                  The notes have changed since, so this can't be undone. You can copy the old text.
                </T>
              </p>
            ) : null}
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </li>
  );
}

function NoteEditItem({ edit, copyable }: { readonly edit: NoteEdit; readonly copyable: boolean }) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: namedClipboardTarget(gt`Old text`),
  });
  return (
    <li className="flex flex-col gap-1.5 text-xs">
      <p className="text-foreground">
        <span className="me-2 font-mono text-2xs text-muted-foreground">
          {BOT_DOCUMENTS[edit.note].heading}
        </span>
        {edit.why}
      </p>
      {edit.old === "" ? null : (
        <div className="flex items-start gap-1 rounded-md bg-diff-deletion/15 px-2 py-1.5">
          <del className="min-w-0 flex-1 whitespace-pre-wrap text-diff-deletion-foreground no-underline wrap-anywhere">
            {edit.old}
          </del>
          {copyable ? (
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={isCopied ? gt`Copied` : gt`Copy old text`}
              onClick={() => copyToClipboard(edit.old)}
            >
              {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
            </Button>
          ) : null}
        </div>
      )}
      {edit.new === "" ? null : (
        <ins className="rounded-md bg-diff-addition/15 px-2 py-1.5 whitespace-pre-wrap text-diff-addition-foreground no-underline wrap-anywhere">
          {edit.new}
        </ins>
      )}
    </li>
  );
}
