import {
  BOT_DEFAULT_TOOLS,
  type BotCreateInput,
  type OrchestrationV2BotDesignField,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
  type RunId,
  type RuntimeMode,
  type ServerProvider,
} from "@t3tools/contracts";
import { formatModelSlugName } from "@t3tools/shared/model";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { formatModelSelectionEffort, readSelectedEffortValue } from "./state/threadExecution.ts";

const RUNTIME_MODE_LABELS = {
  "approval-required": msg("Supervised", { $context: "permission mode, agent asks before acting" }),
  "auto-accept-edits": msg("Auto-accept edits"),
  auto: msg("Auto", { $context: "permission mode, provider approves routine actions" }),
  "full-access": msg("Full access"),
} satisfies Record<RuntimeMode, string>;

export type BotProposalItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "bot_design_request" }
>;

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
  design: BotCreateInput,
  resolve: MFunctionType = mFallback,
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
  const mcpServers = [
    ...(design.mcpServerNames ?? []),
    ...Object.keys(design.customMcpServers ?? {}),
  ];
  const facts = [
    { label: resolve(msg("Model")), value: effort === null ? model : `${model} · ${effort}` },
    ...(design.runtimeMode === undefined
      ? []
      : [
          {
            label: resolve(msg("Access", { $context: "a Bot's permission mode" })),
            value: resolve(RUNTIME_MODE_LABELS[design.runtimeMode]),
          },
        ]),
    ...(mcpServers.length === 0
      ? []
      : [{ label: resolve(msg("MCP servers")), value: mcpServers.join(", ") }]),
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
        (design.tools ?? BOT_DEFAULT_TOOLS).join(", ") ||
        resolve(msg("none", { $context: "no tools or servers" })),
    },
    soul: soul === undefined ? "" : soulRest(soul),
  };
}

const BOT_DESIGN_FIELD_LABELS = {
  name: msg("name", { $context: "a Bot setting that changed" }),
  slug: msg("handle", { $context: "a Bot setting that changed" }),
  role: msg("role", { $context: "a Bot setting that changed" }),
  groupName: msg("group", { $context: "a Bot setting that changed" }),
  icon: msg("icon", { $context: "a Bot setting that changed" }),
  color: msg("color", { $context: "a Bot setting that changed" }),
  isPrimary: msg("primary", { $context: "a Bot setting that changed" }),
  modelSelection: msg("model", { $context: "a Bot setting that changed" }),
  runtimeMode: msg("access", { $context: "a Bot setting that changed" }),
  tools: msg("tools", { $context: "a Bot setting that changed" }),
  mcpServerNames: msg("MCP servers", { $context: "a Bot setting that changed" }),
  customMcpServers: msg("MCP servers", { $context: "a Bot setting that changed" }),
  skills: msg("skills", { $context: "a Bot setting that changed" }),
  systemPromptMode: msg("system prompt", { $context: "a Bot setting that changed" }),
  proactive: msg("check-ins", { $context: "a Bot setting that changed" }),
  documents: msg("SOUL", { $context: "a Bot setting that changed" }),
} satisfies Record<OrchestrationV2BotDesignField, string>;

/** "Changed: model, role" for a proposal that replaces one a user message withdrew. */
export function botProposalChanges(
  fields: ReadonlyArray<OrchestrationV2BotDesignField> | undefined,
  resolve: MFunctionType = mFallback,
): string | null {
  if (fields === undefined || fields.length === 0) return null;
  const labels = [...new Set(fields.map((field) => resolve(BOT_DESIGN_FIELD_LABELS[field])))];
  return resolve(msg("Changed: {fields}", { fields: labels.join(", ") }));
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
  const result: Entry[] = [];
  let exchangeStart = 0;
  const placeExchange = (end: number) => {
    const lastReplyByRun = new Map<RunId, number>();
    for (let index = exchangeStart; index < end; index += 1) {
      const role = roles[index];
      if (role?.role === "reply") lastReplyByRun.set(role.runId, index);
    }
    const moves = (index: number) => {
      const role = roles[index];
      return role?.role === "proposal" && lastReplyByRun.has(role.runId);
    };
    for (let index = exchangeStart; index < end; index += 1) {
      if (moves(index)) continue;
      result.push(entries[index]!);
      const role = roles[index];
      if (role?.role !== "reply" || lastReplyByRun.get(role.runId) !== index) continue;
      for (let card = exchangeStart; card < end; card += 1) {
        const cardRole = roles[card];
        if (moves(card) && cardRole?.role === "proposal" && cardRole.runId === role.runId) {
          result.push(entries[card]!);
        }
      }
    }
  };
  roles.forEach((role, index) => {
    if (role?.role !== "user") return;
    placeExchange(index);
    result.push(entries[index]!);
    exchangeStart = index + 1;
  });
  placeExchange(entries.length);
  return result;
}
