import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { BotId, type BotRecord, BotSlug } from "@t3tools/contracts/bot";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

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
  systemPromptMode: "custom",
  muted: false,
  threadId: ThreadId.make("bot-thread"),
  folderPath: "/bots/kelsier",
  archivedAt: null,
  createdAt: "2026-10-19T12:00:00.000Z",
  updatedAt: "2026-10-19T12:00:00.000Z",
};
