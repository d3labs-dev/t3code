import { describe, expect, it } from "vite-plus/test";
import { MessageId } from "@t3tools/contracts/baseSchemas";

import { deriveTimelineMinimapItems } from "./timelineMinimapItems";

describe("deriveTimelineMinimapItems", () => {
  it("labels a peer Bot's message with its body, not its envelope", () => {
    const at = "2026-10-01T00:00:00Z";
    const [item] = deriveTimelineMinimapItems([
      {
        kind: "message",
        id: "peer",
        createdAt: at,
        showAssistantMeta: false,
        showAssistantCopyButton: false,
        assistantCopyStreaming: false,
        message: {
          id: MessageId.make("peer"),
          role: "user",
          text: "[From Bot: Navani (navani)]\n\nThanks. I'll take it to Diego.",
          createdBy: "agent",
          runId: null,
          streaming: false,
          createdAt: at,
          updatedAt: at,
        },
      },
    ]);
    expect(item?.userText).toBe("Thanks. I'll take it to Diego.");
  });
});
