import { createFileRoute, Navigate } from "@tanstack/react-router";

import { botsSettingsEnvironmentId } from "../components/settings/BotsSettings.logic";
import { BotsSettingsPanel } from "../components/settings/BotsSettings";
import { useHasBotsEnvironment } from "../components/settings/useAvailableSettingsSearchItems";
import { useBotsIndex } from "../state/bots";
import { useEnvironments, usePrimaryEnvironmentId } from "../state/environments";

export const Route = createFileRoute("/_chat/settings/bots")({
  component: BotsSettingsRoute,
});

function BotsSettingsRoute() {
  const enabled = useHasBotsEnvironment();
  const { machine } = Route.useSearch();
  const botsEnvironmentId = botsSettingsEnvironmentId(
    useBotsIndex().bots,
    usePrimaryEnvironmentId(),
  );
  // Only redirect once every environment reported capabilities; one may run Bots after another loads.
  const { isReady, environments } = useEnvironments();
  const allReported =
    isReady && environments.every((environment) => environment.serverConfig !== null);
  if (!enabled && allReported) return <Navigate to="/settings/general" replace />;
  if (machine === undefined && botsEnvironmentId !== null)
    return (
      <Navigate
        to="/settings/bots"
        search={(previous) => ({ ...previous, machine: botsEnvironmentId })}
        replace
      />
    );
  return <BotsSettingsPanel />;
}
