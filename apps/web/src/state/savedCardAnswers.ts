import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  appendUnsentAnswers,
  userInputDraftKey,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  savedAnswerText,
  type SavedCardAnswer,
  undeliveredCardAnswerNotice,
  waitingCardAnswer,
} from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { getMessages } from "gt-react";

import { toastManager } from "../components/ui/toast";
import { useComposerDraftStore } from "../composerDraftStore";
import {
  returnUnsentAnswersToThreadDraft,
  usePendingUserInputAnswers,
} from "../questionAttachments";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { threadEnvironment } from "./threads";

/** The answer a card waits to send, or null. */
export const useWaitingCardAnswer = (environmentId: EnvironmentId, cardKey: string | undefined) =>
  useAtomValue(threadEnvironment.savedCardAnswersAtom, (answers) =>
    waitingCardAnswer(answers, environmentId, cardKey),
  );

export const readWaitingCardAnswer = (environmentId: EnvironmentId, cardKey: string | undefined) =>
  waitingCardAnswer(
    appAtomRegistry.get(threadEnvironment.savedCardAnswersAtom),
    environmentId,
    cardKey,
  );

/** Drops the open question's copy of an answer, which would otherwise come back a second time. */
export function forgetQuestionDrafts(environmentId: string, threadId: string, requestId: string) {
  const key = userInputDraftKey(environmentId, threadId, requestId);
  usePendingUserInputAnswers.setState(({ [key]: _forgotten, ...others }) => others, true);
}

/** Puts a saved answer back where the user wrote it: the open question, or the message box. */
function restoreAnswer(saved: SavedCardAnswer) {
  const { environmentId, threadId, answer } = saved;
  if (answer.type === "user-input") {
    const key = userInputDraftKey(environmentId, threadId, answer.requestId);
    usePendingUserInputAnswers.setState({ [key]: answer.drafts });
    return;
  }
  const text = savedAnswerText(saved);
  if (text.length === 0) return;
  const store = useComposerDraftStore.getState();
  const thread = { environmentId, threadId };
  store.setPrompt(thread, appendUnsentAnswers(store.getComposerDraft(thread)?.prompt ?? "", text));
}

export async function takeBackCardAnswer(saved: SavedCardAnswer) {
  const result = await runAtomCommand(appAtomRegistry, threadEnvironment.takeBackCardAnswer, saved);
  if (result._tag === "Success" && result.value !== null) restoreAnswer(result.value);
}

/** Gives back, with a notice, each saved answer the server did not take. */
export const startReturningUndeliveredAnswers = () =>
  threadEnvironment.onCardAnswerUndelivered(appAtomRegistry, (saved) => {
    const { environmentId, threadId, answer, state } = saved;
    restoreAnswer(saved);
    if (state.type === "closed" && answer.type === "user-input") {
      returnUnsentAnswersToThreadDraft(environmentId, threadId, [answer.requestId]);
      forgetQuestionDrafts(environmentId, threadId, answer.requestId);
    }
    void getMessages().then((m) =>
      toastManager.add({
        type: state.type === "refused" ? "error" : "warning",
        title: undeliveredCardAnswerNotice(saved, m),
      }),
    );
  });
