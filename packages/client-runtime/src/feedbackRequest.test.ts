import { describe, expect, it } from "vite-plus/test";

import { feedbackRequestDisplay } from "./feedbackRequest.ts";

const WAITING = { status: "waiting" } as const;

describe("feedbackRequestDisplay", () => {
  it("lets only the thread that asked answer, and names how each card ended", () => {
    expect(feedbackRequestDisplay(WAITING, { status: "pending" }, "local")).toEqual({
      kind: "pending",
    });
    expect(feedbackRequestDisplay(WAITING, { status: "pending" }, "inherited").kind).toBe(
      "pending-elsewhere",
    );
    expect(
      (["resolved", "dismissed", "cancelled"] as const).map((status) =>
        feedbackRequestDisplay(WAITING, { status }, "local"),
      ),
    ).toEqual([
      { kind: "answered", outcome: "sent", label: "Sent" },
      { kind: "answered", outcome: "not-sent", label: "Not sent" },
      { kind: "answered", outcome: "not-sent", label: "Closed without sending" },
    ]);
  });
});
