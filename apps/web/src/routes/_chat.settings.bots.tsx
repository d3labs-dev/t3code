import { createFileRoute, Navigate } from "@tanstack/react-router";

import { BotsSettingsPanel } from "../components/settings/BotsSettings";
import { useHasBotsEnvironment } from "../components/settings/useAvailableSettingsSearchItems";
import { useEnvironments } from "../state/environments";

export const Route = createFileRoute("/_chat/settings/bots")({
  component: BotsSettingsRoute,
});

function BotsSettingsRoute() {
  const enabled = useHasBotsEnvironment();
  // Only redirect once every environment reported capabilities; one may run Bots after another loads.
  const { isReady, environments } = useEnvironments();
  const allReported =
    isReady && environments.every((environment) => environment.serverConfig !== null);
  if (!enabled && allReported) return <Navigate to="/settings/general" replace />;
  return <BotsSettingsPanel />;
}
