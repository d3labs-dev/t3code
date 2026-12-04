import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { botsSettingsEnvironmentId } from "./BotsSettings.logic";

const laptop = EnvironmentId.make("laptop");
const server = EnvironmentId.make("server");

describe("botsSettingsEnvironmentId", () => {
  it("opens the Bots page on the environment that runs the Bots, not this device's own", () => {
    expect(botsSettingsEnvironmentId([{ environmentId: server }], laptop)).toBe(server);
  });
});
