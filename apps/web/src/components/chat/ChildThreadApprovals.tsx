import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
import type { ChildThreadApproval } from "@t3tools/client-runtime/state/thread-requests";
import {
  fullAccessOverrideExplanation,
  PUSH_HOOKS_APPROVAL_QUESTION,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { T, useGT, useMessages, Var } from "gt-react";
import { useState, type ReactNode } from "react";
import { useWaitingCardAnswer } from "../../state/savedCardAnswers";
import { useEnvironmentScopeDenied } from "../../state/session";
import { childThreadApprovalsAtom, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { ApprovalText } from "./ApprovalText";
import { InlineButton } from "../ui/button";
import { BotChangeApprovalCard } from "./BotProposalCards";
import { ComposerPendingApprovalActions } from "./ComposerPendingApprovalActions";
import { PushHooksApprovalDetails } from "./PushHooksApprovalDetails";
import { SavedCardAnswerNote } from "./SavedCardAnswerNote";

/** What a child asks to do and the answers to it, without saying which child. */
export function ChildApprovalBody({
  entry,
  staleNote,
}: {
  entry: Pick<ChildThreadApproval, "thread" | "approval">;
  /** What to do when the session that asked is gone. */
  staleNote?: ReactNode;
}) {
  const canRespond = !useEnvironmentScopeDenied(
    entry.thread.environmentId,
    AuthOrchestrationOperateScope,
  );
  const answerCard = useAtomCommand(threadEnvironment.answerCard, { reportFailure: false });
  const saved = useWaitingCardAnswer(entry.thread.environmentId, entry.approval.requestId);
  const gt = useGT();
  const messages = useMessages();
  const [sending, setSending] = useState(false);
  const responding = sending || saved !== null;
  const [error, setError] = useState<string | null>(null);
  const { approval } = entry;
  const respondTo = async (requestId: RuntimeRequestId, decision: ProviderApprovalDecision) => {
    if (!canRespond || responding) return;
    setSending(true);
    setError(null);
    const result = await answerCard({
      environmentId: entry.thread.environmentId,
      input: {
        threadId: entry.thread.threadId,
        answer: { type: "approval", requestId, decision },
      },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error ? failure.message : gt`Failed to submit approval decision.`,
      );
    }
    setSending(false);
    return result;
  };
  const live = approval.responseCapability === "live";
  const stale = live
    ? null
    : (staleNote ?? (
        <T>Provider process is gone. Interrupt or restart the child thread to respond.</T>
      ));
  if (approval.botChange) {
    return (
      <BotChangeApprovalCard
        environmentId={entry.thread.environmentId}
        change={approval.botChange}
        busy={responding}
        saved={saved}
        onRespond={
          live && canRespond
            ? (decision) => void respondTo(approval.requestId, decision)
            : undefined
        }
        error={error ?? stale}
      />
    );
  }
  return (
    <>
      {approval.pushHooks ? (
        <>
          <p className="mb-1">{messages(PUSH_HOOKS_APPROVAL_QUESTION)}</p>
          <PushHooksApprovalDetails pushHooks={approval.pushHooks} />
        </>
      ) : (
        <ApprovalText text={approval.detail || approval.requestKind} />
      )}
      {approval.appName ? <p className="mt-2 text-muted-foreground">{approval.appName}</p> : null}
      {stale === null ? null : <p className="mt-2 text-warning">{stale}</p>}
      {approval.reason ? <p className="mt-2 text-muted-foreground">{approval.reason}</p> : null}
      {approval.fullAccessOverride ? (
        <p className="mt-2 text-muted-foreground">
          {fullAccessOverrideExplanation(approval.fullAccessOverride, messages)}
        </p>
      ) : null}
      {saved === null ? null : (
        <div className="mt-2">
          <SavedCardAnswerNote saved={saved} />
        </div>
      )}
      <div className="mt-2 flex flex-wrap gap-2">
        <ComposerPendingApprovalActions
          environmentId={entry.thread.environmentId}
          requestId={approval.requestId}
          isResponding={responding}
          canRespond={live}
          disabled={!canRespond}
          options={approval.options}
          onRespondToApproval={respondTo}
        />
      </div>
      {error !== null ? (
        <p role="alert" className="mt-2 text-destructive">
          {error}
        </p>
      ) : null}
    </>
  );
}

function ChildApproval({
  entry,
  onOpenThread,
}: {
  entry: ChildThreadApproval;
  onOpenThread: (threadId: ThreadId, environmentId?: EnvironmentId) => void;
}) {
  const gt = useGT();
  const childLink = (
    <InlineButton onClick={() => onOpenThread(entry.thread.threadId, entry.thread.environmentId)}>
      {entry.title}
    </InlineButton>
  );
  return (
    <section
      aria-label={gt`Approval from ${{ title: entry.title }}`}
      className={
        entry.approval.botChange
          ? "text-xs"
          : "rounded-lg border border-border bg-background p-3 text-xs"
      }
    >
      <p className="mb-2 font-medium">
        <T>
          Approval needed from <Var>{childLink}</Var>
        </T>
      </p>
      <ChildApprovalBody entry={entry} />
    </section>
  );
}

export function ChildThreadApprovals({
  threadRef,
  onOpenThread,
}: {
  threadRef: ScopedThreadRef | null;
  onOpenThread: (threadId: ThreadId, environmentId?: EnvironmentId) => void;
}) {
  const approvals = useAtomValue(childThreadApprovalsAtom(threadRef));
  if (approvals.length === 0) return null;
  return (
    <div className="mb-2 flex max-h-80 flex-col gap-2 overflow-auto">
      {approvals.map((entry) => (
        <ChildApproval
          key={JSON.stringify([
            entry.thread.environmentId,
            entry.thread.threadId,
            entry.approval.requestId,
          ])}
          entry={entry}
          onOpenThread={onOpenThread}
        />
      ))}
    </div>
  );
}
