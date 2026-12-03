import {
  BotId,
  BotSlug,
  type OrchestrationV2RuntimeRequest,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { botProposalCard, botProposalState } from "./botProposal.ts";

type ProposalRecord = Pick<OrchestrationV2RuntimeRequest, "status" | "botDesign">;

describe("botProposalState", () => {
  it.each<[string, ProposalRecord, ReturnType<typeof botProposalState>]>([
    ["pending", { status: "pending" }, { type: "waiting", error: null }],
    [
      "pending after a failed create",
      { status: "pending", botDesign: { type: "failed", error: "Slug @scout is taken" } },
      { type: "waiting", error: "Slug @scout is taken" },
    ],
    [
      "resolved as created",
      {
        status: "resolved",
        botDesign: { type: "created", botId: BotId.make("bot-scout"), slug: BotSlug.make("scout") },
      },
      { type: "created" },
    ],
    ["dismissed", { status: "dismissed" }, { type: "hidden" }],
    ["cancelled as superseded", { status: "cancelled", botDesign: { type: "superseded" } }, null],
    ["dismissed as superseded", { status: "dismissed", botDesign: { type: "superseded" } }, null],
  ])("draws a %s proposal", (_name, request, expected) => {
    expect(botProposalState(request)).toEqual(expected);
  });
});

describe("botProposalCard", () => {
  it("names a design's tools by the switches they turn on, then the tools no switch covers", () => {
    const card = botProposalCard({
      name: "Scout",
      modelSelection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-haiku" },
      runtimeMode: "full-access",
      tools: ["Read", "Grep", "WebSearch", "WebFetch", "Bash", "NotebookEdit"],
      mcpServerNames: [],
    });
    expect(card.tools.value).toBe("Web, Shell, NotebookEdit");
  });
});
