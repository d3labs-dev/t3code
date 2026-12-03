import { BotId, type BotRecord, BotSlug, ProviderInstanceId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { at, botThreadId } from "./BotDreaming.testFixtures.ts";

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
  threadId: botThreadId,
  folderPath: "/bots/kelsier",
  archivedAt: null,
  createdAt: DateTime.formatIso(at()),
  updatedAt: DateTime.formatIso(at()),
};
