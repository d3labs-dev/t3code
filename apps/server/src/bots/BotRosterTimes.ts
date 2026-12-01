import {
  isBlockingRequest,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ThreadShell,
  type RunId,
} from "@t3tools/contracts";
import { isBotNoReplyMessage } from "@t3tools/shared/botProactive";
import * as DateTime from "effect/DateTime";

type Shell = Pick<
  OrchestrationV2ThreadShell,
  | "status"
  | "activityRunStartedAt"
  | "latestRunStartedAt"
  | "latestRunRequestedAt"
  | "latestRunCompletedAt"
>;

/** When the user last answered a question or approval the Bot was blocked on. */
export const latestWaitEnd = (
  requests: ReadonlyArray<
    Pick<OrchestrationV2RuntimeRequest, "status" | "resolvedAt" | "responseCapability">
  >,
): DateTime.Utc | null =>
  requests.reduce<DateTime.Utc | null>(
    (latest, request) =>
      request.status === "pending" || request.resolvedAt === null || !isBlockingRequest(request)
        ? latest
        : latest === null
          ? request.resolvedAt
          : DateTime.max(latest, request.resolvedAt),
    null,
  );

/** Work restarts its clock when the Bot resumes after waiting on the user (D16). */
export const workingSince = (shell: Shell, waitEnd: DateTime.Utc | null): string | null => {
  const started =
    shell.activityRunStartedAt ?? shell.latestRunStartedAt ?? shell.latestRunRequestedAt ?? null;
  if (started === null) return null;
  return DateTime.formatIso(
    waitEnd !== null && DateTime.isGreaterThan(waitEnd, started) ? waitEnd : started,
  );
};

export const erroredAt = (shell: Shell): string | null =>
  shell.status === "failed" && shell.latestRunCompletedAt != null
    ? DateTime.formatIso(shell.latestRunCompletedAt)
    : null;

/** The run's last assistant message is a reply the user should read, not NO_REPLY or nothing. */
export const isDelivery = (
  runId: RunId,
  messages: ReadonlyArray<
    Pick<OrchestrationV2ConversationMessage, "runId" | "role" | "text" | "createdAt">
  >,
): boolean => {
  const last = messages
    .filter(
      (message) =>
        message.runId === runId && message.role === "assistant" && message.text.trim() !== "",
    )
    .reduce<(typeof messages)[number] | undefined>(
      (latest, message) =>
        latest === undefined || DateTime.isGreaterThanOrEqualTo(message.createdAt, latest.createdAt)
          ? message
          : latest,
      undefined,
    );
  return last !== undefined && !isBotNoReplyMessage(last.text);
};
