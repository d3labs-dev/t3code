import type {
  BotDesign,
  OrchestrationV2BotDesignField,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
  ProviderApprovalBotChange,
  RunId,
  RuntimeMode,
  ServerProvider,
} from "@t3tools/contracts";
import { formatModelSlugName } from "@t3tools/shared/model";
import { mFallback, msg } from "gt-i18n";
import type { M, Msg } from "gt-i18n";

import { BOT_CAPABILITIES, extraBotTools, hasBotCapability } from "./botForm.ts";
import { type ApprovalTextPart, approvalTextParts } from "./state/threadRequests.ts";
import { formatModelSelectionEffort, readSelectedEffortValue } from "./state/threadExecution.ts";

const RUNTIME_MODE_LABELS = {
  "approval-required": msg({ context: "permission mode, agent asks before acting" })`Supervised`,
  "auto-accept-edits": msg("Auto-accept edits"),
  auto: msg({ context: "permission mode, provider approves routine actions" })`Auto`,
  "full-access": msg("Full access"),
} satisfies Record<RuntimeMode, string | Msg>;

export type BotProposalItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "bot_design_request" }
>;

export type BotProposalRow = OrchestrationV2ProjectedTurnItem & { readonly item: BotProposalItem };

export const isBotProposalRow = (row: OrchestrationV2ProjectedTurnItem): row is BotProposalRow =>
  row.item.type === "bot_design_request";

/** What a proposed Bot's card shows. A proposal a later user message withdrew shows nothing. */
export type BotProposalState =
  | { readonly type: "waiting"; readonly error: string | null }
  | { readonly type: "created" }
  | { readonly type: "hidden" };

export function botProposalState(
  request: Pick<OrchestrationV2RuntimeRequest, "status" | "botDesign"> | null,
): BotProposalState | null {
  if (request === null || request.botDesign?.type === "superseded") return null;
  if (request.status === "pending") {
    return {
      type: "waiting",
      error: request.botDesign?.type === "failed" ? request.botDesign.error : null,
    };
  }
  if (request.botDesign?.type === "created") return { type: "created" };
  if (request.status === "dismissed") return { type: "hidden" };
  return null;
}

function soulParagraphs(soul: string) {
  return soul
    .split(/\n\s*\n/)
    .map((block) => block.trim())
    .filter((block) => block !== "");
}

/** The SOUL's first paragraph that is not a heading: the Bot's job, which the card shows. */
function soulJob(soul: string): string | undefined {
  return soulParagraphs(soul)
    .find((block) => !block.startsWith("#"))
    ?.replace(/\s+/g, " ");
}

/** The SOUL without its title and the job paragraph, both already on the card. */
function soulRest(soul: string): string {
  const blocks = soulParagraphs(soul);
  const jobIndex = blocks.findIndex((block) => !block.startsWith("#"));
  return blocks
    .filter((block, index) => index !== jobIndex && !(index === 0 && /^#\s/.test(block)))
    .join("\n\n");
}

/** What a proposed Bot's card says, so web and mobile draw the same card. */
export function botProposalCard(
  design: BotDesign,
  resolve: M = mFallback,
  providers: ReadonlyArray<ServerProvider> = [],
) {
  const soul = design.documents?.soul;
  const selection = design.modelSelection;
  const model = formatModelSlugName(selection.model);
  const effort =
    formatModelSelectionEffort(
      selection,
      providers.find((provider) => provider.instanceId === selection.instanceId)?.models,
    ) ?? readSelectedEffortValue(selection);
  const facts = [
    { label: resolve(msg("Model")), value: effort === null ? model : `${model} · ${effort}` },
    {
      label: resolve(msg({ context: "a Bot's permission mode" })`Access`),
      value: resolve(RUNTIME_MODE_LABELS[design.runtimeMode]),
    },
    ...(design.mcpServerNames.length === 0
      ? []
      : [{ label: resolve(msg("MCP servers")), value: design.mcpServerNames.join(", ") }]),
  ];
  return {
    initial: design.name.charAt(0).toUpperCase(),
    role: design.role?.trim() || resolve(msg("new Bot")),
    job:
      (soul === undefined ? undefined : soulJob(soul)) ??
      resolve(msg("Its SOUL will be written from its name and role.")),
    facts,
    replacesPrimary: design.isPrimary === true,
    tools: {
      label: resolve(msg("Tools")),
      value:
        [
          ...BOT_CAPABILITIES.flatMap((capability) =>
            hasBotCapability(design.tools, capability) ? [resolve(capability.label)] : [],
          ),
          ...extraBotTools(design.tools),
        ].join(", ") || resolve(msg({ context: "no tools or servers" })`none`),
    },
    soul: soul === undefined ? "" : soulRest(soul),
  };
}

const BOT_DESIGN_FIELD_LABELS = {
  name: msg({ context: "a Bot setting that changed" })`name`,
  slug: msg({ context: "a Bot setting that changed" })`handle`,
  role: msg({ context: "a Bot setting that changed" })`role`,
  groupName: msg({ context: "a Bot setting that changed" })`group`,
  icon: msg({ context: "a Bot setting that changed" })`icon`,
  color: msg({ context: "a Bot setting that changed" })`color`,
  isPrimary: msg({ context: "a Bot setting that changed" })`primary`,
  modelSelection: msg({ context: "a Bot setting that changed" })`model`,
  runtimeMode: msg({ context: "a Bot setting that changed" })`access`,
  tools: msg({ context: "a Bot setting that changed" })`tools`,
  mcpServerNames: msg({ context: "a Bot setting that changed" })`MCP servers`,
  skills: msg({ context: "a Bot setting that changed" })`skills`,
  systemPromptMode: msg({ context: "a Bot setting that changed" })`system prompt`,
  documents: msg({ context: "a Bot setting that changed" })`SOUL`,
} satisfies Record<OrchestrationV2BotDesignField, string | Msg>;

/** "Changed: model, role" for a proposal that replaces one a user message withdrew. */
export function botProposalChanges(
  fields: ReadonlyArray<OrchestrationV2BotDesignField> | undefined,
  resolve: M = mFallback,
): string | null {
  if (fields === undefined || fields.length === 0) return null;
  return changedLine(
    fields.map((field) => resolve(BOT_DESIGN_FIELD_LABELS[field])),
    resolve,
  );
}

function changedLine(labels: ReadonlyArray<string>, resolve: M) {
  return resolve(msg`Changed: ${{ fields: [...new Set(labels)].join(", ") }}`);
}

/**
 * What the card for a `bot_update` approval says. A change to the TEAM alone is about every Bot,
 * so the TEAM is its subject.
 */
export function botChangeCard(change: ProviderApprovalBotChange, resolve: M = mFallback) {
  const teamOnly =
    change.team !== undefined && change.soul === undefined && change.grants.length === 0;
  const { id, icon, color } = change.bot;
  return {
    name: teamOnly ? "TEAM" : change.bot.name,
    /** The TEAM has no avatar of its own; its card shows the TEAM's initial. */
    avatar: teamOnly ? null : { id, icon, color },
    role: teamOnly
      ? resolve(msg("Rules every Bot follows"))
      : change.bot.role.trim() || `@${change.bot.slug}`,
    changes: changedLine(
      [
        ...(change.soul === undefined ? [] : ["SOUL"]),
        ...(change.team === undefined ? [] : ["TEAM"]),
        ...change.grants.map((grant) => grant.label),
      ],
      resolve,
    ),
    facts: change.grants.map((grant) => ({ label: grant.label, parts: shownParts(grant.value) })),
    documents: [
      ...(change.soul === undefined ? [] : [{ label: "SOUL", hunks: shownHunks(change.soul) }]),
      ...(change.team === undefined ? [] : [{ label: "TEAM", hunks: shownHunks(change.team) }]),
    ],
  };
}

/**
 * What the user approves, as it will run: characters a screen would not draw, such as a bidi
 * override in a command, are named, as in any approval text.
 */
function shownParts(text: string): ReadonlyArray<ApprovalTextPart> {
  const { parts, tail, hiddenLength } = approvalTextParts(text);
  return hiddenLength === 0 ? parts : [...parts, { text: "…", named: true }, ...tail];
}

function shownHunks(hunks: NonNullable<ProviderApprovalBotChange["soul"]>) {
  return hunks.map((hunk) =>
    hunk.map((line) => ({ type: line.type, parts: shownParts(line.text) })),
  );
}

/** What an entry is to the ordering of proposal cards; null for anything else. */
export type BotProposalOrderRole =
  | { readonly role: "user" }
  | { readonly role: "reply"; readonly runId: RunId }
  | { readonly role: "proposal"; readonly runId: RunId }
  | null;

/**
 * A Bot calls `bot_create` before it writes the reply that presents the cards, so each run's cards
 * move, in call order, to just under that run's last reply before the next user message. A run
 * with no reply yet keeps its cards where they are.
 */
export function placeBotProposalsUnderReply<Entry>(
  entries: ReadonlyArray<Entry>,
  roleOf: (entry: Entry) => BotProposalOrderRole,
): ReadonlyArray<Entry> {
  const roles = entries.map(roleOf);
  if (!roles.some((role) => role?.role === "proposal")) return entries;
  const anchors = new Map<string, number>();
  let exchange = 0;
  const keys = roles.map((role, index) => {
    if (role?.role === "user") exchange += 1;
    if (role === null || role.role === "user") return null;
    const key = `${exchange}:${role.runId}`;
    if (role.role === "reply") anchors.set(key, index);
    return key;
  });
  const place = (index: number) => {
    const anchor = roles[index]?.role === "proposal" ? anchors.get(keys[index]!) : undefined;
    return anchor === undefined ? index : anchor + 0.5;
  };
  return entries
    .map((entry, index) => ({ entry, at: place(index) }))
    .sort((a, b) => a.at - b.at)
    .map(({ entry }) => entry);
}
