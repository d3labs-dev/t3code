import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import { withMessageSenderNote } from "@t3tools/contracts/orchestrationV2";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";

import { isSlashCommandMessage } from "./ContextHandoffDelivery.ts";

const VOICE_MODE_NOTE = `<voice-mode>
This is a live voice conversation. The user spoke this message and will hear your reply read aloud, so reply the way you would say it out loud: one or two short sentences, with no lists, links, file names or symbols.
If you need to look anything up or do any work first, begin by saying one short line about what you are about to check, so they hear you right away. Write that line before you think the question through and before your first tool call, then do the work and give the answer. If you can answer without any work, skip the line and just answer.
</voice-mode>`;

/** A stored user message as the agent reads it, with the notes the chat does not show. */
export function providerMessageText(
  message: Parameters<typeof withMessageSenderNote>[0] & {
    readonly text: string;
    readonly context?: OrchestrationMessageContext | undefined;
  },
): string {
  const text = withMessageSenderNote(
    message,
    projectComposerContextForProvider({
      text: message.text,
      records: message.context?.records ?? [],
    }),
  );
  // Providers read everything after a slash command as its arguments.
  if (!message.context?.voiceMode || isSlashCommandMessage({ role: "user", text })) return text;
  return text === "" ? VOICE_MODE_NOTE : `${text}\n\n${VOICE_MODE_NOTE}`;
}
