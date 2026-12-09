import { describe, expect, it } from "vite-plus/test";

import {
  filterAvailableSettingsSearchItems,
  searchSettings,
  settingsNavGroups,
} from "./settingsSearch";

describe("searchSettings", () => {
  it("shows the Secrets and Bots pages in nav and search only when an environment supports them", () => {
    const availability = {
      hasCloudPublicConfig: false,
      hasEnvironment: true,
      hasProviderSettingsEnvironment: true,
      canManageLocalBackend: false,
      isWslSettingsRowVisible: false,
      hasThreadAutoSettlement: false,
    };
    for (const enabled of [false, true]) {
      const navPaths = settingsNavGroups({
        secretProviders: enabled,
        mcpGateway: false,
        bots: enabled,
      }).flatMap((group) => group.paths);
      const items = filterAvailableSettingsSearchItems({
        ...availability,
        hasSecretProvidersEnvironment: enabled,
        hasBotsEnvironment: enabled,
      });
      const found = (query: string) => searchSettings(query, items).map((item) => item.to);
      expect(navPaths.includes("/settings/secrets")).toBe(enabled);
      expect(found("1password").includes("/settings/secrets")).toBe(enabled);
      expect(navPaths.includes("/settings/bots")).toBe(enabled);
      expect(found("skills library").includes("/settings/bots")).toBe(enabled);
    }
  });

  it.each(["usage providers", "CLIProxyAPI", "CLI proxy hub", "management key"])(
    "finds usage-provider management by %s",
    (query) => {
      expect(searchSettings(query)[0]).toMatchObject({
        id: "usage-providers",
        to: "/settings/providers",
      });
    },
  );
});
