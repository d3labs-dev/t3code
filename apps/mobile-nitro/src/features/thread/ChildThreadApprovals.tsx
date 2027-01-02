import { useAtomValue } from "@effect/atom-react";
import type { ChildThreadApproval } from "@t3tools/client-runtime/state/thread-requests";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { ScrollView, ScrollViewContent, Text } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useEnvironmentScopeDenied } from "../../state/server.ts";
import { childThreadApprovalsAtom } from "../../state/threads.ts";
import { useTheme } from "../../ui/theme.ts";
import { CardSourceContext, PendingApprovalCard } from "./RequestCards.tsx";

function ChildApproval(props: { readonly entry: ChildThreadApproval }) {
  const theme = useTheme();
  const m = useMessages();
  const { entry } = props;
  const canOperate = !useEnvironmentScopeDenied(
    entry.thread.environmentId,
    AuthOrchestrationOperateScope,
  );
  return (
    <CardSourceContext.Provider
      value={
        <Text fontSize={12} fontWeight="medium" color={theme.muted}>
          {m(msg`Approval from ${{ title: entry.title }}`)}
        </Text>
      }
    >
      <PendingApprovalCard
        threadRef={entry.thread}
        approval={entry.approval}
        canOperate={canOperate}
      />
    </CardSourceContext.Provider>
  );
}

/**
 * apps/mobile's ChildThreadApprovals: bubbles pending approval requests from child/subagent
 * threads into the parent thread above its composer.
 */
export function ChildThreadApprovals(props: { readonly threadRef: ScopedThreadRef }) {
  const approvals = useAtomValue(childThreadApprovalsAtom(props.threadRef));
  if (approvals.length === 0) return null;
  if (approvals.length === 1) {
    const only = approvals[0]!;
    return <ChildApproval entry={only} />;
  }
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="never"
      isNestedScrollingEnabled
      layout={{ maxHeight: 280 }}
    >
      <ScrollViewContent layout={{ gap: 10 }}>
        {approvals.map((entry) => (
          <ChildApproval
            key={`${entry.thread.environmentId}:${entry.thread.threadId}:${entry.approval.requestId}`}
            entry={entry}
          />
        ))}
      </ScrollViewContent>
    </ScrollView>
  );
}
