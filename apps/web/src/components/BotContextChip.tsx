import { BotIcon } from "lucide-react";

import { ContextChip, ContextChipLabel } from "./ContextChip";

/** Inline chip for a mentioned Bot, in the composer and in sent messages. */
export function BotContextChip(props: { label: string; copyMarkdown?: string }) {
  return (
    <ContextChip kind="bot" data-markdown-copy={props.copyMarkdown}>
      <BotIcon />
      <ContextChipLabel>{props.label}</ContextChipLabel>
    </ContextChip>
  );
}
