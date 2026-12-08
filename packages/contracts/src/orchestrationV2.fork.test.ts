import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import {
  OrchestrationV2Command,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
  OrchestrationV2TurnItemJson,
} from "./orchestrationV2.ts";

const now = DateTime.makeUnsafe("2026-04-20T00:00:00.000Z");

const decodeOrchestrationV2TurnItemJson = Schema.decodeUnknownSync(OrchestrationV2TurnItemJson);
const encodeOrchestrationV2TurnItemJson = Schema.encodeSync(OrchestrationV2TurnItemJson);

describe("bot design cards", () => {
  const roundTrip = <T, E>(schema: Schema.Codec<T, E>, wire: unknown) => {
    const codec = Schema.toCodecJson(schema);
    return Schema.encodeSync(codec)(Schema.decodeUnknownSync(codec)(wire));
  };
  const proposal = {
    id: "item-bot-design",
    type: "bot_design_request",
    threadId: "thread-1",
    runId: "run-1",
    nodeId: "node-1",
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: null,
    startedAt: null,
    completedAt: null,
    updatedAt: DateTime.formatIso(now),
    requestId: "request-1",
    proposerBotId: "bot-ops",
    design: {
      name: "Scout",
      slug: "scout",
      modelSelection: { instanceId: "claudeAgent", model: "claude-haiku-5-5" },
      role: "Watches CI",
      runtimeMode: "approval-required",
      tools: ["Read", "Grep"],
      mcpServerNames: [],
      documents: { soul: "# Scout" },
    },
    changedFields: ["modelSelection", "role"],
  };
  const request = {
    id: "request-1",
    nodeId: "node-1",
    providerTurnId: null,
    nativeRequestRef: null,
    kind: "bot_design",
    status: "pending",
    responseCapability: { type: "message" },
    createdAt: DateTime.formatIso(now),
    resolvedAt: null,
  };

  it("sends a proposed Bot's card over the wire unchanged", () => {
    expect(encodeOrchestrationV2TurnItemJson(decodeOrchestrationV2TurnItemJson(proposal))).toEqual(
      proposal,
    );
    const withoutChanges = Struct.omit(proposal, ["changedFields"]);
    expect(roundTrip(OrchestrationV2TurnItem, withoutChanges)).toEqual(withoutChanges);
  });

  it("rejects a changed field that is not part of a Bot's design", () => {
    expect(() =>
      decodeOrchestrationV2TurnItemJson({ ...proposal, changedFields: ["password"] }),
    ).toThrow();
  });

  it("carries how each proposal ended, and still reads requests stored before it existed", () => {
    for (const botDesign of [
      { type: "created", botId: "bot-scout", slug: "scout" },
      { type: "superseded" },
      { type: "failed", error: "Slug @scout is taken" },
    ]) {
      const ended = { ...request, botDesign };
      expect(roundTrip(OrchestrationV2RuntimeRequest, ended)).toEqual(ended);
    }
    expect(roundTrip(OrchestrationV2RuntimeRequest, request)).toEqual(request);
  });

  it("still reads an approval stored with the old Bot design, and drops it", () => {
    const approval = {
      ...Struct.omit(proposal, ["requestId", "proposerBotId", "design", "changedFields"]),
      id: "item-approval",
      type: "approval_request",
      requestId: "request-1",
      requestKind: "mcp-elicitation",
      prompt: 'Create the Bot "Scout"?',
    };
    const decoded = decodeOrchestrationV2TurnItemJson({
      ...approval,
      botDesign: {
        name: "Scout",
        role: "Watches CI",
        color: "#6366f1",
        model: "claude-haiku-5-5",
        runtimeMode: "full-access",
        tools: ["Read"],
        mcpServers: [],
      },
    });
    expect(decoded).not.toHaveProperty("botDesign");
    expect(encodeOrchestrationV2TurnItemJson(decoded)).toEqual(approval);
  });

  it("lets the user create a proposed Bot, and still reads responses without it", () => {
    const respond = {
      type: "runtime-request.respond",
      commandId: "command-1",
      threadId: "thread-1",
      requestId: "request-1",
    };
    const create = { ...respond, botDesign: { action: "create" } };
    expect(roundTrip(OrchestrationV2Command, create)).toEqual(create);
    expect(roundTrip(OrchestrationV2Command, respond)).toEqual(respond);
  });
});
