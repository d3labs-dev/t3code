import {
  APPROVAL_KIND_LABEL,
  FULL_ACCESS_OVERRIDE_QUESTION,
  fullAccessOverrideExplanation,
  PUSH_HOOKS_APPROVAL_LABEL,
  PUSH_HOOKS_APPROVAL_QUESTION,
} from "@t3tools/client-runtime/state/thread-requests";
import { msg, T, useMessages, type Msg } from "gt-react";
import { ShieldIcon } from "lucide-react";
import { memo } from "react";
import { type PendingApproval } from "../../session-logic";
import { InlineButton } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { ApprovalText } from "./ApprovalText";
import { BotChangeApprovalCard } from "./BotProposalCards";
import { ComposerPendingApprovalActions } from "./ComposerPendingApprovalActions";
import { PushHooksApprovalDetails } from "./PushHooksApprovalDetails";
import { SavedCardAnswerNote } from "./SavedCardAnswerNote";
import { useWaitingCardAnswer } from "../../state/savedCardAnswers";
import type { EnvironmentId, RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";

const APPROVAL_PRESENTATION = {
  command: {
    label: APPROVAL_KIND_LABEL.command,
    detailLabel: msg({ context: "noun, shell command awaiting approval" })`Command`,
  },
  "file-change": { label: APPROVAL_KIND_LABEL["file-change"], detailLabel: msg("File change") },
  "file-read": { label: APPROVAL_KIND_LABEL["file-read"], detailLabel: msg("File to read") },
  permission: { label: APPROVAL_KIND_LABEL.permission, detailLabel: msg("Permission request") },
  "mcp-elicitation": {
    label: APPROVAL_KIND_LABEL["mcp-elicitation"],
    detailLabel: msg("App access request"),
  },
} satisfies Record<PendingApproval["requestKind"], { label: string; detailLabel: string | Msg }>;

/** A pending approval as one card: what is asked, the request itself, then the answers. */
export const TimelinePendingApprovalRow = memo(function TimelinePendingApprovalRow({
  approval,
  environmentId,
  respondingRequestIds,
  canOperateThread,
  onRespondToApproval,
}: {
  approval: PendingApproval;
  environmentId: EnvironmentId;
  respondingRequestIds: ReadonlyArray<RuntimeRequestId>;
  canOperateThread: boolean;
  onRespondToApproval:
    | ((requestId: RuntimeRequestId, decision: ProviderApprovalDecision) => Promise<unknown>)
    | undefined;
}) {
  const m = useMessages();
  const saved = useWaitingCardAnswer(environmentId, approval.requestId);
  const canRespond = approval.responseCapability === "live";
  if (approval.botChange) {
    return (
      <div className="flex min-h-0 flex-col pb-2">
        <BotChangeApprovalCard
          environmentId={environmentId}
          change={approval.botChange}
          busy={respondingRequestIds.includes(approval.requestId)}
          onRespond={
            canRespond && canOperateThread && onRespondToApproval
              ? (decision) => void onRespondToApproval(approval.requestId, decision)
              : undefined
          }
          error={
            canRespond ? null : (
              <T>Provider process is gone. Interrupt or restart the run to respond.</T>
            )
          }
          saved={saved}
        />
      </div>
    );
  }
  const presentation = APPROVAL_PRESENTATION[approval.requestKind];
  // T3 Code's own question reads as the app asking: a plain sentence, then what it names.
  const { pushHooks } = approval;
  const label = pushHooks ? PUSH_HOOKS_APPROVAL_LABEL : presentation.label;
  return (
    <div
      role="group"
      aria-label={m(label)}
      data-v2-item-type="approval_request"
      className="my-1.5 flex min-w-0 flex-col gap-2.5 rounded-xl border border-border/60 bg-card p-3 text-xs"
    >
      <div className="flex min-w-0 flex-wrap items-start gap-x-2 gap-y-1">
        <div className="flex min-w-0 flex-1 items-start gap-2">
          <ShieldIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span className="min-w-0 text-sm font-medium text-foreground wrap-anywhere">
              {m(label)}
            </span>
            {approval.appName ? (
              <span className="min-w-0 truncate text-muted-foreground">{approval.appName}</span>
            ) : null}
          </div>
        </div>
        {approval.fullAccessOverride ? (
          <span className="ms-auto">
            <Popover>
              <PopoverTrigger openOnHover render={<InlineButton tone="muted" />}>
                {m(FULL_ACCESS_OVERRIDE_QUESTION)}
              </PopoverTrigger>
              <PopoverPopup
                aria-label={m(FULL_ACCESS_OVERRIDE_QUESTION)}
                tooltipStyle
                side="top"
                className="max-w-[min(22rem,calc(100vw-2rem))] whitespace-normal"
              >
                {fullAccessOverrideExplanation(approval.fullAccessOverride, m)}
              </PopoverPopup>
            </Popover>
          </span>
        ) : null}
      </div>
      <div className="flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-background px-2.5 py-2">
        {pushHooks ? (
          <>
            <span className="block min-w-0 text-foreground select-text! wrap-anywhere">
              {m(PUSH_HOOKS_APPROVAL_QUESTION)}
            </span>
            <PushHooksApprovalDetails pushHooks={pushHooks} />
          </>
        ) : (
          <ApprovalText
            text={approval.detail || m(presentation.label)}
            label={m(presentation.detailLabel)}
            {...(approval.requestKind === "command"
              ? {}
              : { className: "font-sans text-muted-foreground" })}
          />
        )}
      </div>
      {approval.reason ? (
        <p className="text-muted-foreground select-text wrap-anywhere">{approval.reason}</p>
      ) : null}
      <SavedCardAnswerNote saved={saved} />
      {canRespond ? (
        onRespondToApproval ? (
          <div className="flex min-w-0 flex-wrap items-center justify-end gap-2">
            <ComposerPendingApprovalActions
              environmentId={environmentId}
              requestId={approval.requestId}
              disabled={!canOperateThread}
              isResponding={respondingRequestIds.includes(approval.requestId)}
              canRespond={canRespond}
              options={approval.options}
              onRespondToApproval={onRespondToApproval}
            />
          </div>
        ) : null
      ) : (
        <p className="text-warning-foreground">
          <T>Provider process is gone. Interrupt or restart the run to respond.</T>
        </p>
      )}
    </div>
  );
});
