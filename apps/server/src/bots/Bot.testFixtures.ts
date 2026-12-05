import { BotId, type BotRecord, BotSlug, ProviderInstanceId, ThreadId } from "@t3tools/contracts";

export const primaryBot: BotRecord = {
  id: BotId.make("kelsier"),
  slug: BotSlug.make("kelsier"),
  name: "Kelsier",
  role: "",
  groupName: null,
  icon: "bot",
  color: "blue",
  isPrimary: true,
  modelSelection: {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "model",
    options: [{ id: "effort", value: "high" }],
  },
  runtimeMode: "full-access",
  tools: [],
  mcpServerNames: [],
  customMcpServers: {},
  skills: [],
  systemPromptMode: "custom",
  muted: false,
  threadId: ThreadId.make("bot-thread"),
  folderPath: "/bots/kelsier",
  archivedAt: null,
  createdAt: "2026-10-19T12:00:00.000Z",
  updatedAt: "2026-10-19T12:00:00.000Z",
};
