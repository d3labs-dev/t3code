import { BotId, BotSlug } from "@t3tools/contracts/bot";
import type { OrchestrationV2RuntimeRequest } from "@t3tools/contracts/orchestrationV2";
import { describe, expect, it } from "vite-plus/test";

import { botProposalState } from "./botProposal.ts";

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
