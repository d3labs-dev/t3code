import { useAtomValue } from "@effect/atom-react";
import {
  buildPendingUserInputAnswers,
  type PendingUserInputDraftAnswer,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
} from "@t3tools/client-runtime/state/pending-user-input";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import {
  appendUnsentAnswers,
  declinePendingApprovals,
  displacedCustomAnswer,
  onThreadRequestsResolved,
  pruneResolvedUserInputDrafts,
  questionAnswerModel,
  sendApprovalFeedback,
  seedUserInputDraftAnswers,
  type ThreadPendingApproval,
  type ThreadPendingUserInput,
  type ThreadUserInputQuestion,
  unsentCustomAnswers,
  userInputDraftKey,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  type CardAnswer,
  cardAnswerKey,
  isWaitingCardAnswer,
  savedAnswerText,
  type SavedCardAnswer,
  undeliveredCardAnswerNotice,
  waitingCardAnswer,
} from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";

import { m } from "../i18n/messages.ts";
import { alert } from "../ui/uikit.ts";
import { queueComposerDraft } from "../features/thread/Composer.tsx";
import { readComposerDraft, waitForComposerDraftsLoaded } from "./composerDrafts.ts";
import { appAtomRegistry } from "./registry.ts";
import {
  composerSettingsAtom,
  environmentThreadDetails,
  reconcileAnswerModel,
  threadEnvironment,
} from "./threads.ts";

type ThreadRef = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

type UserInputDrafts = Record<string, Record<string, PendingUserInputDraftAnswer>>;

const editedDraftsAtom = Atom.make<UserInputDrafts>({}).pipe(Atom.keepAlive);

const draftKeyOf = ({ environmentId, threadId }: ThreadRef, requestId: RuntimeRequestId) =>
  userInputDraftKey(environmentId, threadId, requestId);

const waitingAnswersAtom = Atom.make((get) =>
  get(threadEnvironment.savedCardAnswersAtom).filter(isWaitingCardAnswer),
).pipe(Atom.keepAlive);

/**
 * Edited answers per request, and those saved until the server reconnects; suggested answers show
 * until the user changes them.
 */
export const userInputDraftsAtom = Atom.make((get): UserInputDrafts => {
  const edited = get(editedDraftsAtom);
  const saved = get(waitingAnswersAtom).flatMap((entry) =>
    entry.answer.type === "user-input"
      ? [[draftKeyOf(entry, entry.answer.requestId), entry.answer.drafts] as const]
      : [],
  );
  return saved.length === 0 ? edited : { ...edited, ...Object.fromEntries(saved) };
}).pipe(Atom.keepAlive);

const inFlightRequestsAtom = Atom.make<Readonly<Record<string, true>>>({}).pipe(Atom.keepAlive);

/** Cards whose answer is in flight or saved until the server reconnects, so their buttons disable. */
export const respondingRequestsAtom = Atom.make((get): Readonly<Record<string, true>> => {
  const inFlight = get(inFlightRequestsAtom);
  const saved = get(waitingAnswersAtom);
  return saved.length === 0
    ? inFlight
    : {
        ...inFlight,
        ...Object.fromEntries(saved.map(({ answer }) => [cardAnswerKey(answer), true as const])),
      };
}).pipe(Atom.keepAlive);

/** The answer a card waits to send, or null. */
export const useWaitingCardAnswer = (environmentId: EnvironmentId, cardKey: string | undefined) =>
  useAtomValue(threadEnvironment.savedCardAnswersAtom, (answers) =>
    waitingCardAnswer(answers, environmentId, cardKey),
  );

function returnToComposer(ref: ThreadRef, answers: ReadonlyArray<string>) {
  void waitForComposerDraftsLoaded().then(() => {
    const text = readComposerDraft(`${ref.environmentId}:${ref.threadId}`).text;
    queueComposerDraft(ref, appendUnsentAnswers(text, answers), "append");
  });
}

// Another device, an interrupt or the turn ending can resolve a request; its drafts go with it.
// Stop, expiry or dismissal sent nothing, so typed answers move to the thread's composer first.
onThreadRequestsResolved(({ environmentId, threadId, pendingRequestIds, unansweredRequestIds }) => {
  const drafts = appAtomRegistry.get(editedDraftsAtom);
  const unsentAnswers = unsentCustomAnswers(drafts, environmentId, threadId, unansweredRequestIds);
  if (unsentAnswers.length > 0) returnToComposer({ environmentId, threadId }, unsentAnswers);
  const pruned = pruneResolvedUserInputDrafts(drafts, environmentId, threadId, pendingRequestIds);
  if (pruned !== drafts) appAtomRegistry.set(editedDraftsAtom, pruned);
});

/** Puts a saved answer back where the user wrote it: the open question, or the message box. */
function restoreAnswer(saved: SavedCardAnswer) {
  const { answer } = saved;
  if (answer.type === "user-input" && saved.state.type !== "closed") {
    const key = draftKeyOf(saved, answer.requestId);
    appAtomRegistry.update(editedDraftsAtom, (all) => ({ ...all, [key]: answer.drafts }));
    return;
  }
  const text = savedAnswerText(saved);
  if (text.length > 0) returnToComposer(saved, text);
}

export async function takeBackCardAnswer(saved: SavedCardAnswer) {
  const result = await runAtomCommand(appAtomRegistry, threadEnvironment.takeBackCardAnswer, saved);
  if (result._tag === "Success" && result.value !== null) restoreAnswer(result.value);
}

/** Gives back, with a notice, each saved answer the server did not take. */
export const installUndeliveredCardAnswers = () =>
  threadEnvironment.onCardAnswerUndelivered(appAtomRegistry, (saved) => {
    restoreAnswer(saved);
    alert(undeliveredCardAnswerNotice(saved, m), "");
  });

/** The question drafts the card shows: edits over the provider's suggested answers. */
export function userInputDrafts(
  drafts: Record<string, Record<string, PendingUserInputDraftAnswer>>,
  ref: ThreadRef,
  request: ThreadPendingUserInput,
): Record<string, PendingUserInputDraftAnswer> {
  return seedUserInputDraftAnswers(
    request.questions,
    drafts[draftKeyOf(ref, request.requestId)] ?? {},
  );
}

function updateDraft(
  ref: ThreadRef,
  request: ThreadPendingUserInput,
  question: ThreadUserInputQuestion,
  change: (draft: PendingUserInputDraftAnswer | undefined) => PendingUserInputDraftAnswer,
) {
  const all = appAtomRegistry.get(editedDraftsAtom);
  const key = draftKeyOf(ref, request.requestId);
  const seeded = userInputDrafts(all, ref, request)[question.id];
  appAtomRegistry.set(editedDraftsAtom, {
    ...all,
    [key]: { ...all[key], [question.id]: change(seeded) },
  });
}

export function selectUserInputOption(
  ref: ThreadRef,
  request: ThreadPendingUserInput,
  question: ThreadUserInputQuestion,
  value: string,
) {
  let displaced = "";
  updateDraft(ref, request, question, (draft) => {
    const next = togglePendingUserInputOptionSelection(question, draft, value);
    displaced = displacedCustomAnswer(draft, next);
    return next;
  });
  // The typed text is the user's own words: keep it in the thread's composer, not nowhere.
  if (displaced) returnToComposer(ref, [displaced]);
}

export function setUserInputCustomAnswer(
  ref: ThreadRef,
  request: ThreadPendingUserInput,
  question: ThreadUserInputQuestion,
  text: string,
) {
  updateDraft(ref, request, question, (draft) =>
    setPendingUserInputCustomAnswer(question, draft, text),
  );
}

/** Text that reaches an answer off screen. Once its request closed, it goes to the thread's composer. */
export function keepUserInputCustomAnswer(
  ref: ThreadRef,
  request: ThreadPendingUserInput,
  question: ThreadUserInputQuestion,
  text: string,
) {
  const pending = appAtomRegistry.get(environmentThreadDetails.pendingRequestsAtom(ref));
  if (pending?.userInputs.some((input) => input.requestId === request.requestId) !== false) {
    setUserInputCustomAnswer(ref, request, question, text);
    return;
  }
  returnToComposer(ref, [text]);
}

async function whileResponding<A>(requestId: RuntimeRequestId, run: () => Promise<A>) {
  if (appAtomRegistry.get(respondingRequestsAtom)[requestId]) return undefined;
  appAtomRegistry.update(inFlightRequestsAtom, (current) => ({
    ...current,
    [requestId]: true as const,
  }));
  try {
    return await run();
  } finally {
    appAtomRegistry.update(inFlightRequestsAtom, ({ [requestId]: _done, ...rest }) => rest);
  }
}

const answerCard = ({ environmentId, threadId }: ThreadRef, answer: CardAnswer) =>
  runAtomCommand(appAtomRegistry, threadEnvironment.answerCard, {
    environmentId,
    input: { threadId, answer },
  });

/** For the cards that have no line of their own for an error. */
async function answerCardOrAlert(ref: ThreadRef, answer: CardAnswer) {
  const result = await answerCard(ref, answer);
  if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
    alert(m(msg("Could not send your answer.")), atomCommandFailureMessage(result, m));
  }
  return result;
}

export function respondToApproval(
  ref: ThreadRef,
  requestId: RuntimeRequestId,
  decision: ProviderApprovalDecision,
  feedback?: string,
) {
  const approval = appAtomRegistry
    .get(environmentThreadDetails.pendingRequestsAtom(ref))
    ?.approvals.find((entry) => entry.requestId === requestId);
  if (approval?.responseCapability !== "live") return Promise.resolve(undefined);
  return whileResponding(requestId, () =>
    answerCardOrAlert(ref, {
      type: "approval",
      requestId,
      decision,
      ...(feedback === undefined ? {} : { feedback }),
    }),
  );
}

/**
 * apps/mobile's send while approvals wait: the text is the first approval's decline feedback
 * when it takes feedback (resolves "responded"), else every approval is declined first and the
 * message steers the agent (resolves whether it may send).
 */
export async function declineForSend(
  ref: ThreadRef,
  approvals: ReadonlyArray<ThreadPendingApproval>,
  text: string,
): Promise<"responded" | boolean> {
  const respond = (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
    feedback?: string,
  ) => respondToApproval(ref, requestId, decision, feedback);
  const first = approvals[0];
  if (first?.supportsFeedback) {
    return (await sendApprovalFeedback(first, text, respond)) ? "responded" : false;
  }
  return declinePendingApprovals(approvals, respond);
}

export function submitUserInput(ref: ThreadRef, request: ThreadPendingUserInput) {
  const drafts = userInputDrafts(appAtomRegistry.get(userInputDraftsAtom), ref, request);
  const answers = buildPendingUserInputAnswers(request.questions, drafts);
  if (answers === null || request.responseCapability === "not_resumable") {
    return Promise.resolve(undefined);
  }
  const thread = appAtomRegistry.get(environmentThreadDetails.threadAtom(ref));
  const pick = appAtomRegistry.get(composerSettingsAtom(ref)).modelSelection;
  const selection = questionAnswerModel(request, thread?.projection.thread.modelSelection, pick);
  return whileResponding(request.requestId, async () => {
    const result = await answerCard(ref, {
      type: "user-input",
      requestId: request.requestId,
      answers,
      ...selection,
      drafts,
    });
    if (result._tag !== "Success") return result;
    if (result.value.savedOnDevice) {
      // The saved answer holds them now, and a second copy would come back twice.
      const key = draftKeyOf(ref, request.requestId);
      appAtomRegistry.update(editedDraftsAtom, ({ [key]: _saved, ...others }) => others);
    } else if (selection.modelSelection && result.value.sequence !== null) {
      reconcileAnswerModel(ref, selection.modelSelection, result.value.sequence);
    }
    return result;
  });
}

export function dismissUserInput(ref: ThreadRef, request: ThreadPendingUserInput) {
  return whileResponding(request.requestId, () =>
    answerCardOrAlert(ref, { type: "dismiss", requestId: request.requestId }),
  );
}
