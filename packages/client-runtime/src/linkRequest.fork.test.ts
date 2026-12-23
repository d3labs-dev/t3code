import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { linkRequestDisplay } from "./linkRequest.ts";

const asked = { url: "https://box.example.ts.net", label: "Box", status: "waiting" } as const;
const accessLabel = (access: string) => `<${access}>`;

describe("linkRequestDisplay", () => {
  it("names the environment linked and the access the user chose", () => {
    expect(
      linkRequestDisplay(
        asked,
        {
          status: "resolved",
          link: {
            type: "linked",
            environmentId: EnvironmentId.make("environment-box"),
            label: "Box",
            access: "auto",
          },
        },
        "local",
        accessLabel,
      ),
    ).toEqual({ kind: "answered", outcome: "linked", label: "Linked Box · <auto>" });
  });

  it("shows why a link failed, and never offers the actions outside the asking thread", () => {
    expect(
      linkRequestDisplay(
        asked,
        { status: "resolved", link: { type: "failed", failure: "Pairing code expired." } },
        "local",
        accessLabel,
      ),
    ).toMatchObject({ outcome: "failed", label: "Could not link: Pairing code expired." });
    expect(
      linkRequestDisplay(asked, { status: "pending" }, "inherited", accessLabel),
    ).toMatchObject({ kind: "pending-elsewhere" });
  });
});
