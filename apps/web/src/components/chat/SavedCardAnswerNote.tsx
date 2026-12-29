import { CARD_ANSWER_SAVED, type SavedCardAnswer } from "@t3tools/client-runtime/state/threads";
import { T, useMessages } from "gt-react";
import { CloudOffIcon } from "lucide-react";

import { takeBackCardAnswer } from "../../state/savedCardAnswers";
import { InlineButton } from "../ui/button";

/** On a card whose answer waits for the server: that it will be sent, and a way to take it back. */
export function SavedCardAnswerNote({ saved }: { readonly saved: SavedCardAnswer | null }) {
  const m = useMessages();
  if (saved === null) return null;
  return (
    <p role="status" className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
      <CloudOffIcon aria-hidden className="size-3.5 shrink-0" />
      <span className="min-w-0">{m(CARD_ANSWER_SAVED)}</span>
      <InlineButton onClick={() => void takeBackCardAnswer(saved)}>
        <T>Undo</T>
      </InlineButton>
    </p>
  );
}
