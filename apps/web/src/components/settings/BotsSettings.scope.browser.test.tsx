import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import { EnvironmentId, ServerConfig } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import "../../index.css";
import type { EnvironmentPresentation } from "../../state/environments";

const mac = EnvironmentId.make("mac");
const omarchy = EnvironmentId.make("omarchy");
const decodeServerConfig = Schema.decodeSync(ServerConfig);

const environment = (
  environmentId: EnvironmentId,
  label: string,
  botSkillsLibrary: string,
): EnvironmentPresentation => {
  const serverConfig = decodeServerConfig({
    environment: {
      environmentId,
      label,
      platform: { os: "linux", arch: "x64" },
      serverVersion: "1.0.0",
      orchestrationProtocolVersion: 2,
      capabilities: { botSkillsLibrary: true },
    },
    auth: {
      policy: "loopback-browser",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["browser-session-cookie"],
      sessionCookieName: "t3_session",
    },
    cwd: "/workspace",
    keybindingsConfigPath: "/workspace/keybindings.json",
    keybindings: [],
    issues: [],
    providers: [],
    availableEditors: [],
    observability: {
      logsDirectoryPath: "/workspace/logs",
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
    },
    settings: { botSkillsLibrary },
  });
  return {
    environmentId,
    label,
    displayUrl: `http://${label}:3773`,
    relayManaged: false,
    pinned: false,
    entry: {
      target: new PrimaryConnectionTarget({
        environmentId,
        label,
        httpBaseUrl: `http://${label}:3773`,
        wsBaseUrl: `ws://${label}:3773/ws`,
      }),
      profile: Option.none(),
      enabled: true,
    },
    connection: { phase: "connected", error: null, traceId: null },
    refusedRouteIds: [],
    serverConfig,
  };
};

const environments = [environment(mac, "Mac", ""), environment(omarchy, "omarchy", "~/.claude")];

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: () => ({
    isReady: true,
    networkStatus: "online" as const,
    environments,
    presentationById: new Map(),
  }),
  usePrimaryEnvironmentId: () => mac,
  usePrimaryEnvironment: () => environments[0]!,
  readEnvironment: () => environments[0]!,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
  useEnvironmentsWithScope: () => new Set([mac, omarchy]),
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => [],
  useServerConfigs: () =>
    new Map(environments.map((entry) => [entry.environmentId, entry.serverConfig!])),
}));
vi.mock(import("../../state/bots"), async (original) => ({
  ...(await original()),
  useBotsIndex: (() => ({ bots: [{ environmentId: omarchy }] })) as never,
}));

import { BotsSettingsPanel } from "./BotsSettings";
import { SettingsScopeProvider } from "./SettingsScopeContext";

it("edits the Bots settings of the environment that runs the Bots, not this device's own", async () => {
  await using screen = await render(
    <SettingsScopeProvider
      search={{}}
      singleEnvironment
      preferEnvironmentWithBots
      onChange={() => {}}
    >
      <BotsSettingsPanel />
    </SettingsScopeProvider>,
    { router: "/settings/bots" },
  );

  await expect
    .element(screen.getByRole("textbox", { name: "Skills library folder" }))
    .toHaveValue("~/.claude");
});
