import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { applyServerSettingsPatch } from "./serverSettings.ts";

describe("serverSettings helpers", () => {
  it("replaces the skills every Bot shares with the patched list, so one switched off is gone", () => {
    const saved = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      botSharedSkills: ["grilling", "design-md"],
    });
    expect(
      applyServerSettingsPatch(saved, { botSharedSkills: ["design-md"] }).botSharedSkills,
    ).toEqual(["design-md"]);
  });
});
