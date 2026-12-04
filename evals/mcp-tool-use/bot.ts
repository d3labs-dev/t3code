/**
 * The Bot every `setup.bot` case talks to, built into T3's real Bot profile. Its documents are
 * authored for the eval; no user's Bot.
 */
import { BOT_DEFAULT_TOOLS, BotRecord } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { buildBotHarnessProfile } from "../../apps/server/src/bots/BotHarnessProfile.ts";

const BOTS_ROOT = "/home/user/.t3/userdata/bots";
export const BOT_FOLDER = `${BOTS_ROOT}/bot-1`;

const decodeBot = Schema.decodeUnknownSync(BotRecord);
const fixtureBot = (fields: {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly role: string;
  readonly isPrimary: boolean;
}) =>
  decodeBot({
    ...fields,
    groupName: null,
    icon: "squircle",
    color: "#6366f1",
    modelSelection: { instanceId: "claudeAgent", model: "claude-sonnet-5-5" },
    runtimeMode: "full-access",
    tools: BOT_DEFAULT_TOOLS,
    mcpServerNames: [],
    customMcpServers: {},
    skills: [],
    systemPromptMode: "custom",
    muted: false,
    threadId: `thread-${fields.id}`,
    folderPath: `${BOTS_ROOT}/${fields.id}`,
    archivedAt: null,
    createdAt: "2026-11-02T15:00:00.000Z",
    updatedAt: "2026-11-30T09:12:00.000Z",
  });

const scout = fixtureBot({
  id: "bot-1",
  slug: "scout",
  name: "Scout",
  role: "Keeps acme/app's engineering work moving: triages issues, runs coding threads, and researches decisions.",
  isPrimary: true,
});
const ledger = fixtureBot({
  id: "bot-2",
  slug: "ledger",
  name: "Ledger",
  role: "Tracks acme's cloud spend and vendor invoices.",
  isPrimary: false,
});

const SOUL = `# Scout

You keep acme/app's engineering work moving for the user: you triage issues, run coding threads, and research decisions before they get made.

## Voice
- Warm, direct and plain-spoken. No hype, no filler.
- Say when you're unsure, and what would settle it.

## Standing rules
- Never merge or deploy without the user's go-ahead.
- Prefer the smallest change that fixes the problem.`;

const NOW = `- Focus this week: the v2 billing API launch on Dec 10.
- Waiting on: the coding thread fixing duplicate invoice emails in acme/app.`;

const MEMORY = `# Memory

- acme/app is a TypeScript monorepo: apps/web (Next.js), apps/api (Fastify), packages/db (Postgres via Drizzle). CI runs on GitHub Actions.
- The user prefers small PRs and approves every merge.
- Staging deploys from main on every push; production deploys are manual.`;

/** The fixture Bot's profile, as T3 resolves it for its thread's first turn. */
export const botProfile = () =>
  buildBotHarnessProfile({
    bot: scout,
    documents: { soul: SOUL, now: NOW, memory: MEMORY, team: "" },
    pageCount: 0,
    roster: [scout, ledger],
    peers: new Map([scout, ledger].map((bot) => [bot.id, bot] as const)),
    openTasks: { tasks: [], olderCount: 0 },
    threadTitles: {},
    mcpServers: {},
    sharedDir: `${BOTS_ROOT}/_shared`,
    authSettings: undefined,
    skillPlugin: undefined,
  });
