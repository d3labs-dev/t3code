/**
 * The relay's Android delivery rules, ported from infra/relay/src/agentActivity.
 * apps/mobile-nitro/Modules/T3Platform reads these keys; keep them in step
 * with the relay's.
 */
import type { BotAvatarReference, BotRecord } from "@t3tools/contracts/bot";
import type {
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2PendingRequestSummary,
  OrchestrationV2ThreadShell,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type {
  RelayAgentActivityAggregateRow,
  RelayAgentActivityAggregateState,
  RelayAgentActivityState,
  RelayAgentAwarenessPreferences,
} from "@t3tools/contracts/relay";
import { androidRecipientData } from "@t3tools/shared/agentAwareness";

type AgentActivityPhase = RelayAgentActivityState["phase"];

const RUNNING_AGENT_ACTIVITY_ROW_TTL_MS = 2 * 60 * 60 * 1_000;
const WAITING_AGENT_ACTIVITY_ROW_TTL_MS = 24 * 60 * 60 * 1_000;
const TERMINAL_AGENT_ACTIVITY_DISPLAY_TTL_MS = 15 * 60 * 1_000;
const TERMINAL_NOTIFICATION_FRESHNESS_MS = 2 * 60 * 1_000;
const MAX_SUMMARY_TEXT_LENGTH = 120;
const MAX_STATUS_TEXT_LENGTH = 40;
// A collapsed lock-screen alert shows about this much of each line.
const MAX_ALERT_TITLE_LENGTH = 40;
const MAX_ALERT_BODY_LENGTH = 90;
const MAX_DEEP_LINK_LENGTH = 512;
const MAX_ACTIVITY_ROWS = 5;
// The relay fits FCM's 4 KB data budget at 3800 bytes. Expo adds its own keys
// (experienceId, scopeKey, projectId) next to our JSON-encoded `body`.
const EXPO_DATA_BUDGET_BYTES = 3_500;

function isTerminalPhase(phase: AgentActivityPhase): boolean {
  return phase === "completed" || phase === "failed";
}

export function isAttentionPhase(phase: AgentActivityPhase): boolean {
  return phase === "waiting_for_approval" || phase === "waiting_for_input";
}

function agentActivityExpiresAt(state: Pick<RelayAgentActivityState, "phase" | "updatedAt">) {
  const ttlMs =
    state.phase === "running" || state.phase === "starting"
      ? RUNNING_AGENT_ACTIVITY_ROW_TTL_MS
      : WAITING_AGENT_ACTIVITY_ROW_TTL_MS;
  return Date.parse(state.updatedAt) + ttlMs;
}

function isExpiredAgentActivityState(
  state: Pick<RelayAgentActivityState, "phase" | "updatedAt">,
  nowMs: number,
): boolean {
  const expiresAt = agentActivityExpiresAt(state);
  return !Number.isFinite(expiresAt) || nowMs > expiresAt;
}

function isRecentTerminalState(state: RelayAgentActivityState, nowMs: number): boolean {
  const updatedAtMs = Date.parse(state.updatedAt);
  return (
    isTerminalPhase(state.phase) &&
    !Number.isNaN(updatedAtMs) &&
    nowMs - updatedAtMs <= TERMINAL_AGENT_ACTIVITY_DISPLAY_TTL_MS
  );
}

function isFreshTerminalNotification(updatedAt: string, nowMs: number): boolean {
  const updatedAtMs = Date.parse(updatedAt);
  return !Number.isNaN(updatedAtMs) && nowMs - updatedAtMs <= TERMINAL_NOTIFICATION_FRESHNESS_MS;
}

/** Counts and cuts by code point, so an emoji is never split into a lone surrogate. */
function truncateText(value: string, maxLength: number): string {
  const characters = Array.from(value.trim());
  return characters.length <= maxLength
    ? characters.join("")
    : characters
        .slice(0, maxLength - 3)
        .join("")
        .trimEnd() + "...";
}

/** Cuts at the last word break before the limit, unless that drops most of the line. */
function truncateAtWord(value: string, maxLength: number): string {
  const characters = Array.from(value.trim());
  if (characters.length <= maxLength) return characters.join("");
  const cut = characters.slice(0, maxLength - 1).join("");
  if (/\s/.test(characters[maxLength - 1]!)) return cut.trimEnd() + "…";
  const wordEnd = cut.search(/\s\S*$/);
  const kept = wordEnd >= cut.length * 0.6 ? cut.slice(0, wordEnd) : cut;
  return kept.replace(/[\s,;:.\-–—·]+$/, "") + "…";
}

function sanitizeDeepLink(value: string): string {
  const trimmed = value.trim();
  return !trimmed.startsWith("/") || trimmed.startsWith("//")
    ? "/"
    : truncateText(trimmed, MAX_DEEP_LINK_LENGTH);
}

function sanitizeRow(row: RelayAgentActivityAggregateRow): RelayAgentActivityAggregateRow {
  return {
    ...row,
    projectTitle: truncateText(row.projectTitle, MAX_SUMMARY_TEXT_LENGTH),
    threadTitle: truncateText(row.threadTitle, MAX_SUMMARY_TEXT_LENGTH),
    modelTitle: truncateText(row.modelTitle, MAX_SUMMARY_TEXT_LENGTH),
    status: truncateText(row.status, MAX_STATUS_TEXT_LENGTH),
    deepLink: sanitizeDeepLink(row.deepLink),
  };
}

function statusForPhase(phase: AgentActivityPhase): string {
  switch (phase) {
    case "waiting_for_approval":
      return "Approval";
    case "waiting_for_input":
      return "Input";
    case "completed":
      return "Done";
    case "failed":
      return "Failed";
    case "starting":
      return "Connecting";
    case "running":
      return "Working";
    case "stale":
      return "Waiting";
  }
}

function activityPhasePriority(phase: AgentActivityPhase): number {
  if (isAttentionPhase(phase)) return 0;
  if (phase === "failed") return 1;
  if (phase === "starting" || phase === "running") return 2;
  return 3;
}

function aggregateRowForState(state: RelayAgentActivityState): RelayAgentActivityAggregateRow {
  return sanitizeRow({
    environmentId: state.environmentId,
    threadId: state.threadId,
    projectTitle: state.projectTitle,
    threadTitle: state.threadTitle,
    modelTitle: state.modelTitle,
    phase: state.phase,
    status: statusForPhase(state.phase),
    updatedAt: state.updatedAt,
    deepLink: state.deepLink,
  });
}

/** What the ongoing card shows for this server's latest thread states. */
export function makeAggregateState(input: {
  readonly states: ReadonlyArray<RelayAgentActivityState>;
  readonly nowMs: number;
}): RelayAgentActivityAggregateState | null {
  const activeStates = input.states.filter(
    (state) => !isTerminalPhase(state.phase) && !isExpiredAgentActivityState(state, input.nowMs),
  );
  const recentTerminalStates = input.states
    .filter((state) => isRecentTerminalState(state, input.nowMs))
    .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  if (activeStates.length === 0) {
    const newest = recentTerminalStates[0];
    if (!newest) return null;
    return {
      title: "T3 Code",
      subtitle: newest.phase === "failed" ? "Agent work failed" : "Agent work completed",
      activeCount: 0,
      updatedAt: newest.updatedAt,
      activities: recentTerminalStates.slice(0, MAX_ACTIVITY_ROWS).map(aggregateRowForState),
    };
  }
  const displayedStates = [
    ...activeStates
      .toSorted((a, b) => activityPhasePriority(a.phase) - activityPhasePriority(b.phase))
      .slice(0, MAX_ACTIVITY_ROWS),
    ...recentTerminalStates,
  ].slice(0, MAX_ACTIVITY_ROWS);
  const updatedAt = [...activeStates, ...recentTerminalStates].reduce((latest, state) =>
    state.updatedAt.localeCompare(latest.updatedAt) > 0 ? state : latest,
  ).updatedAt;
  return {
    title: "T3 Code",
    subtitle: "Agent work in progress",
    activeCount: activeStates.length,
    updatedAt,
    activities: displayedStates.map(aggregateRowForState),
  };
}

function rowKey(row: RelayAgentActivityAggregateRow): string {
  return JSON.stringify([row.environmentId, row.threadId]);
}

function alertAllowedForPhase(
  preferences: RelayAgentAwarenessPreferences,
  phase: AgentActivityPhase,
): boolean {
  switch (phase) {
    case "waiting_for_approval":
      return preferences.notifyOnApproval;
    case "waiting_for_input":
      return preferences.notifyOnInput;
    case "completed":
      return preferences.notifyOnCompletion;
    case "failed":
      return preferences.notifyOnFailure;
    default:
      return false;
  }
}

function oneLine(value: string | null | undefined): string | null {
  const line = value?.replace(/\s+/g, " ").trim();
  return line ? line : null;
}

/** The first line with what could identify the machine or unlock an account taken out. */
export function redactedFirstLine(value: string): string | null {
  const line = value
    .split("\n")
    .map((candidate) => candidate.trim())
    .find((candidate) => candidate !== "");
  if (line === undefined) return null;
  return oneLine(
    line
      .replace(/^(?:\w*Error|Exception):\s*/, "")
      .replace(/(\w+:\/\/)[^\s/@]+@/g, "$1")
      .replace(/(\w+:\/\/[^\s?#]+)[?#]\S*/g, "$1")
      .replace(
        /(^|[\s('"`=])(?:~|[A-Za-z]:)?(?:[\\/][^\s\\/'"`),;]+){2,}/g,
        (path, lead: string) => {
          const name = path.slice(lead.length).split(/[\\/]/).at(-1);
          return `${lead}${name}`;
        },
      )
      .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
      .replace(/\b(token|key|secret|password|authorization)(\s*[=:]\s*)\S+/gi, "$1$2[redacted]")
      .replace(
        /\b(?:sk|pk|rk|ghp|gho|ghs|ghu|github_pat|xox[abpr]|AKIA)[-_][\w-]{8,}/g,
        "[redacted]",
      )
      .replace(/[A-Za-z0-9_\-+/=]{32,}/g, "[redacted]"),
  );
}

/** The turn item that holds what each kind of pending request asks. */
export function requestItemType(kind: OrchestrationV2PendingRequestSummary["kind"]) {
  switch (kind) {
    case "user_input":
      return "user_input_request";
    case "card":
      return "card_request";
    case "bot_design":
      return "bot_design_request";
    case "secret":
      return "secret_request";
    case "link":
      return "link_request";
    case "feedback":
      return "feedback_request";
    case "command":
    case "file-read":
    case "file-change":
    case "mcp-elicitation":
    case "permission":
      return "approval_request";
    case "dynamic_tool_call":
    case "auth_refresh":
      return null;
  }
}

type PendingRequestItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: NonNullable<ReturnType<typeof requestItemType>> }
>;

/** What a pending request asks of the user, in the user's terms. */
export function requestDetail(item: PendingRequestItem): string | null {
  switch (item.type) {
    case "user_input_request":
      return oneLine(item.questions[0]?.question ?? item.title);
    case "card_request":
      return oneLine(item.title) ?? oneLine(item.field?.label) ?? oneLine(item.body);
    case "bot_design_request":
      return `Create Bot ${item.design.name}?`;
    case "secret_request":
      return `Needs secret: ${item.label}`;
    case "link_request":
      return oneLine(item.reason) ?? oneLine(item.label) ?? "Link an environment";
    case "feedback_request": {
      const subject = oneLine(item.preview.subject);
      return subject === null ? "Send feedback?" : `Send feedback: ${subject}`;
    }
    case "approval_request": {
      if (item.botChange !== undefined) return `Approve change to ${item.botChange.bot.name}`;
      if (item.pushHooks !== undefined) return `Approve push to ${item.pushHooks.branch}`;
      const asked = [item.prompt, item.title, item.reason].find((text) => oneLine(text) !== null);
      const summary = asked == null ? null : redactedFirstLine(asked);
      return summary === null ? null : `Approve: ${summary}`;
    }
  }
}

export function backgroundTaskDetail(
  tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
): string | null {
  const task = tasks.find((candidate) => candidate.needsUserAction === true);
  return oneLine(task?.description);
}

/**
 * An assistant reply's opening paragraph as one plain line, without code, tables or headings.
 * A paragraph ending in a colon keeps the list or paragraph it introduces.
 */
export function replySummary(markdown: string): string | null {
  type Line = { readonly text: string; readonly listItem: boolean };
  const blocks: Array<Array<Line>> = [[]];
  const endBlock = () => {
    if (blocks.at(-1)!.length > 0) blocks.push([]);
  };
  let inFence = false;
  for (const raw of markdown.split("\n")) {
    if (/^\s{0,3}(```|~~~)/.test(raw)) {
      inFence = !inFence;
      endBlock();
      continue;
    }
    if (inFence || /^\s{0,3}(#{1,6}\s|\||[-*_]{3,}\s*$|<\/?\w)|^\s*$/.test(raw)) {
      endBlock();
      continue;
    }
    const listItem = /^\s*(?:[-*+]|\d+[.)])\s+/.test(raw);
    const text = raw
      .replace(/^\s*(?:>\s*)+/, "")
      .replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, "")
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\*\*([^*\n]+)\*\*|__([^_\n]+)__/g, "$1$2")
      .replace(/(^|[^\w*])([*_])([^*_\n]+)\2(?![\w*])/g, "$1$3")
      .replace(/~~([^~\n]+)~~/g, "$1")
      .replace(/`([^`\n]+)`/g, "$1")
      .replace(/\s+/g, " ")
      .trim();
    if (text !== "") blocks.at(-1)!.push({ text, listItem });
  }
  const lines: Array<Line> = [];
  for (const block of blocks) {
    if (block.length === 0) break;
    if (lines.length > 0 && !lines.at(-1)!.text.endsWith(":")) break;
    lines.push(...block);
  }
  // A list item that does not end its sentence would otherwise run into the next.
  const joined = lines
    .map(({ text, listItem }, index) =>
      listItem && index < lines.length - 1 && !/[.!?:;]$/.test(text) ? `${text};` : text,
    )
    .join(" ");
  return oneLine(joined);
}

type ThreadFailure = Pick<
  OrchestrationV2ThreadShell,
  "lastError" | "lastErrorClass" | "usageLimitResetAt"
>;

function failureClassLabel(failureClass: ThreadFailure["lastErrorClass"]): string | null {
  switch (failureClass) {
    case "usage_limit":
      return "Usage limit reached";
    case "transport_error":
      return "Lost the connection to the provider";
    case "permission_error":
      return "Provider denied access";
    case "provider_error":
      return "Provider error";
    default:
      return null;
  }
}

/** Why a run failed, safe to send through a push service. */
export function failureDetail(
  failure: ThreadFailure,
  nowMs: number,
  timeZone?: string,
): string | null {
  const resetAtMs = failure.usageLimitResetAt ? Date.parse(failure.usageLimitResetAt) : NaN;
  if (failure.lastErrorClass === "usage_limit") {
    if (!Number.isFinite(resetAtMs) || resetAtMs <= nowMs) return "Usage limit reached";
    const time = new Intl.DateTimeFormat("en-US", {
      ...(resetAtMs - nowMs < 20 * 60 * 60 * 1_000 ? {} : { weekday: "short" }),
      hour: "numeric",
      minute: "2-digit",
      ...(timeZone === undefined ? {} : { timeZone }),
    }).format(resetAtMs);
    return `Usage limit reached, resets ${time}`;
  }
  const reason = failure.lastError ? redactedFirstLine(failure.lastError) : null;
  const summary = reason ?? failureClassLabel(failure.lastErrorClass ?? null);
  return summary === null ? null : `Failed: ${summary}`;
}

/** The Bot a thread belongs to, which its alerts speak as. */
export interface BotAlert {
  readonly id: BotRecord["id"];
  /** The Bot's portrait, which the phone shows from its own avatar cache. */
  readonly avatar: BotAvatarReference | null;
}

/** What a thread's alert says beyond its status, keyed by thread. */
export interface ThreadAlert {
  /** What the thread asks, reports or failed with; null keeps the status line. */
  readonly detail: string | null;
  readonly bot: BotAlert | null;
}
type ThreadAlerts = ReadonlyMap<string, ThreadAlert>;

interface TransitionInput {
  readonly previousAggregate: RelayAgentActivityAggregateState;
  readonly nextAggregate: RelayAgentActivityAggregateState;
  readonly preferences: RelayAgentAwarenessPreferences;
  readonly nowMs: number;
  readonly threadAlerts?: ThreadAlerts | undefined;
}

// A waiting row's time moves only when its published state does, such as a next question.
function attentionTransitionRows(input: TransitionInput) {
  const previousWaits = new Set(
    input.previousAggregate.activities
      .filter((row) => isAttentionPhase(row.phase))
      .map((row) => JSON.stringify([rowKey(row), row.updatedAt])),
  );
  return input.nextAggregate.activities.filter(
    (row) =>
      isAttentionPhase(row.phase) &&
      !previousWaits.has(JSON.stringify([rowKey(row), row.updatedAt])) &&
      alertAllowedForPhase(input.preferences, row.phase),
  );
}

// Includes completions the previous card never showed as running.
function terminalTransitionRows(input: TransitionInput) {
  const previousPhases = new Map(
    input.previousAggregate.activities.map((row) => [rowKey(row), row.phase]),
  );
  return input.nextAggregate.activities.filter((row) => {
    const previousPhase = previousPhases.get(rowKey(row));
    return (
      isTerminalPhase(row.phase) &&
      (previousPhase === undefined || !isTerminalPhase(previousPhase)) &&
      alertAllowedForPhase(input.preferences, row.phase) &&
      isFreshTerminalNotification(row.updatedAt, input.nowMs)
    );
  });
}

function groupedAlertTitle(rows: ReadonlyArray<RelayAgentActivityAggregateRow>): string {
  if (isAttentionPhase(rows[0]!.phase)) return `${rows.length} agents need attention`;
  const failed = rows.filter((row) => row.phase === "failed").length;
  const finished = rows.length - failed;
  if (failed === 0) return `${finished} agents finished`;
  if (finished === 0) return `${failed} agents failed`;
  return `${finished} finished, ${failed} failed`;
}

interface AndroidAlert {
  /** A stable identity the phone deduplicates on; hash it before sending. */
  readonly alert_id: string;
  /** The thread a single-thread alert belongs to; its next alert replaces this one. */
  readonly alert_group?: string;
  readonly alert_channel: AndroidAlertChannel;
  readonly alert_title: string;
  readonly alert_body: string;
  readonly alert_path: string;
  readonly alert_avatar?: BotAvatarReference;
  /** The Bot whose conversation this alert belongs to; stable across conversation resets. */
  readonly alert_bot?: BotRecord["id"];
  /** Offers Mark as read; an approval stays a reminder, since reading it unblocks nothing. */
  readonly alert_mark_read?: "1";
}

// AgentNotifications.kt's channel ids. A completion is an update; anything else needs the user.
type AndroidAlertChannel = "agent-needs-you" | "agent-updates";

function alertChannel(rows: ReadonlyArray<Pick<RelayAgentActivityState, "phase">>) {
  return rows.every((row) => row.phase === "completed") ? "agent-updates" : "agent-needs-you";
}

function alertIdentity(row: Pick<RelayAgentActivityState, "environmentId" | "threadId">) {
  return [row.environmentId, row.threadId];
}

function singleRowAlert(
  row: RelayAgentActivityAggregateRow,
  identity: string,
  threadAlerts: ThreadAlerts | undefined,
): AndroidAlert {
  const alert = threadAlerts?.get(row.threadId);
  const bot = alert?.bot ?? null;
  const detail = alert?.detail?.trim();
  // A Bot's alert reads as its message, so it skips the project a thread's alert leads with.
  const body = !detail
    ? `${row.status}: ${row.projectTitle}`
    : bot === null
      ? `${row.projectTitle} · ${detail}`
      : detail;
  return {
    alert_id: identity,
    alert_group: JSON.stringify(alertIdentity(row)),
    alert_channel: alertChannel([row]),
    alert_title: truncateAtWord(row.threadTitle, MAX_ALERT_TITLE_LENGTH),
    alert_body: truncateAtWord(body, MAX_ALERT_BODY_LENGTH),
    alert_path: sanitizeDeepLink(row.deepLink),
    ...(bot === null ? {} : { alert_bot: bot.id }),
    ...(bot?.avatar == null ? {} : { alert_avatar: bot.avatar }),
    ...(bot === null || row.phase === "waiting_for_approval" ? {} : { alert_mark_read: "1" }),
  };
}

/** Alerts for one thread's state when there is no delivered card to compare with. */
function androidAlertForState(input: {
  readonly state: RelayAgentActivityState;
  readonly preferences: RelayAgentAwarenessPreferences;
  readonly nowMs: number;
  readonly threadAlerts: ThreadAlerts | undefined;
}): AndroidAlert | null {
  const { state, preferences, nowMs } = input;
  if (
    !preferences.notificationsEnabled ||
    !alertAllowedForPhase(preferences, state.phase) ||
    (isTerminalPhase(state.phase) && !isFreshTerminalNotification(state.updatedAt, nowMs))
  ) {
    return null;
  }
  return singleRowAlert(
    aggregateRowForState(state),
    JSON.stringify([...alertIdentity(state), state.phase, state.updatedAt]),
    input.threadAlerts,
  );
}

/** Alerts for threads that newly need attention, or else newly finished, since the last card. */
function androidAlertForAggregate(input: TransitionInput): AndroidAlert | null {
  if (!input.preferences.notificationsEnabled) return null;
  const attention = attentionTransitionRows(input);
  const activities = attention.length > 0 ? attention : terminalTransitionRows(input);
  const first = activities[0];
  if (!first) return null;
  if (activities.length === 1) {
    return singleRowAlert(
      first,
      JSON.stringify([...alertIdentity(first), first.phase, first.updatedAt]),
      input.threadAlerts,
    );
  }
  const hero = input.nextAggregate.activities.toSorted(
    (a, b) => activityPhasePriority(a.phase) - activityPhasePriority(b.phase),
  )[0];
  return {
    alert_id: JSON.stringify(
      activities
        .map((row) => [...alertIdentity(row), row.phase, row.updatedAt])
        .toSorted((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    ),
    alert_channel: alertChannel(activities),
    alert_title: groupedAlertTitle(activities),
    alert_body: activities.map((row) => row.threadTitle).join(", "),
    alert_path: hero?.deepLink ?? "/",
  };
}

/** The ongoing card's keys; a null aggregate clears the card. */
function androidActivityData(
  aggregate: RelayAgentActivityAggregateState | null,
): Record<string, string> {
  const rows = (aggregate?.activities ?? []).toSorted(
    (a, b) => activityPhasePriority(a.phase) - activityPhasePriority(b.phase),
  );
  const activeCount = aggregate?.activeCount ?? 0;
  const attentionCount = rows.filter((row) => isAttentionPhase(row.phase)).length;
  const failed = rows.some((row) => row.phase === "failed");
  const clean = (value: string) => value.replace(/\s+/g, " ").trim();
  const lines = rows.map((row) =>
    [row.status, clean(row.threadTitle), clean(row.projectTitle)].join("\t"),
  );
  const hero = rows[0];
  const title =
    activeCount > 0
      ? `${activeCount} active agent${activeCount === 1 ? "" : "s"}${attentionCount ? ` · ${attentionCount} need${attentionCount === 1 ? "s" : ""} attention` : ""}`
      : failed
        ? "Agent work failed"
        : "Agent work completed";
  const expiresAt = Math.max(
    0,
    ...rows.map((row) =>
      isTerminalPhase(row.phase)
        ? Date.parse(row.updatedAt) + TERMINAL_AGENT_ACTIVITY_DISPLAY_TTL_MS
        : agentActivityExpiresAt(row),
    ),
  );
  return {
    active: String(activeCount > 0),
    activity_chip: activeCount > 0 ? (attentionCount > 0 ? "Review" : "Active") : "",
    activity_title: title,
    activity_phase: hero?.phase ?? "",
    activity_active_count: String(activeCount),
    activity_attention_count: String(attentionCount),
    activity_body: hero
      ? `${hero.status}: ${clean(hero.threadTitle)} · ${clean(hero.projectTitle)}`
      : "",
    ...Object.fromEntries(lines.map((line, index) => [`activity_line_${index}`, line])),
    activity_path: hero?.deepLink ?? "/",
    activity_expires_at: String(expiresAt),
  };
}

/** Shrinks the longest texts until the JSON-encoded map fits Expo's push budget. */
export function fitPushData(input: Readonly<Record<string, string>>): Record<string, string> {
  const data = { ...input };
  const encoder = new TextEncoder();
  const textKeys = Object.keys(data).filter(
    (key) => key.endsWith("_body") || key.endsWith("_title") || key.startsWith("activity_line_"),
  );
  while (encoder.encode(JSON.stringify(data)).length > EXPO_DATA_BUDGET_BYTES) {
    const key = textKeys.toSorted(
      (a, b) => encoder.encode(data[b]!).length - encoder.encode(data[a]!).length,
    )[0];
    if (!key) break;
    if (data[key]!.length <= 8) {
      textKeys.splice(textKeys.indexOf(key), 1);
      continue;
    }
    const parts = key.startsWith("activity_line_") ? data[key]!.split("\t") : [data[key]!];
    const part = parts.length === 3 ? (parts[1]!.length > parts[2]!.length ? 1 : 2) : 0;
    const characters = Array.from(parts[part]!);
    // Five characters would become four plus the ellipsis and never shrink.
    if (characters.length <= 5) {
      textKeys.splice(textKeys.indexOf(key), 1);
      continue;
    }
    parts[part] =
      characters
        .slice(0, Math.floor(characters.length * 0.8))
        .join("")
        .trimEnd() + "…";
    data[key] = parts.join("\t");
  }
  return data;
}

interface DeviceDelivery {
  readonly data: Record<string, string>;
  /** The card to compare the next update with once this one is delivered. */
  readonly baseline: RelayAgentActivityAggregateState | null;
}

/**
 * Decides one device's push for an update, as the relay's FcmDeliveries does.
 * A null `changedState` (a tombstone or a registration replay) never alerts.
 * The phone removes the alert of `endedWait`, the wait this update ended.
 * Returns null when the phone has nothing to show and nothing to clear.
 */
export function deliveryForDevice(input: {
  readonly deviceId: string;
  readonly userId: string;
  readonly preferences: RelayAgentAwarenessPreferences;
  readonly previousAggregate: RelayAgentActivityAggregateState | null;
  readonly aggregate: RelayAgentActivityAggregateState | null;
  readonly changedState: RelayAgentActivityState | null;
  readonly endedWait?: RelayAgentActivityState | null;
  readonly nowMs: number;
  readonly threadAlerts?: ThreadAlerts;
}): DeviceDelivery | null {
  const { preferences, previousAggregate, aggregate, changedState, nowMs, threadAlerts } = input;
  const { endedWait = null } = input;
  const clear =
    endedWait !== null &&
    preferences.notificationsEnabled &&
    alertAllowedForPhase(preferences, endedWait.phase)
      ? { alert_clear: JSON.stringify(alertIdentity(endedWait)) }
      : null;
  let alert: AndroidAlert | null = null;
  if (changedState !== null && preferences.notificationsEnabled) {
    if (preferences.liveActivitiesEnabled && previousAggregate !== null && aggregate !== null) {
      alert = androidAlertForAggregate({
        previousAggregate,
        // A Bot's answer alerts while its row on the card still shows it working.
        nextAggregate: {
          ...aggregate,
          activities: aggregate.activities.map((row) =>
            row.threadId === changedState.threadId ? aggregateRowForState(changedState) : row,
          ),
        },
        preferences,
        nowMs,
        threadAlerts,
      });
    } else if (!isExpiredAgentActivityState(changedState, nowMs)) {
      alert = androidAlertForState({ state: changedState, preferences, nowMs, threadAlerts });
    }
  }
  const displayedAggregate =
    preferences.notificationsEnabled && preferences.liveActivitiesEnabled ? aggregate : null;
  if ((displayedAggregate ?? alert ?? previousAggregate ?? clear) === null) return null;
  return {
    data: {
      t3_kind: "agent_activity",
      // Servers don't learn the app version, so upstream also keeps the legacy `user_id`.
      ...androidRecipientData(input.userId, input.deviceId, null),
      updated_at: String(nowMs),
      ...androidActivityData(displayedAggregate),
      ...clear,
      ...alert,
    },
    baseline: preferences.liveActivitiesEnabled ? aggregate : null,
  };
}
