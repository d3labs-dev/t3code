import { createBotActivityAtoms } from "@t3tools/client-runtime/state/bots";

import { botsEnvironment } from "../../state/bots.ts";
import { captainRequestThreadsAtom, environmentThreadShells } from "../../state/threads.ts";

export const { activityAtom, resolvedBotIconAtom, workersAtom } = createBotActivityAtoms({
  indexAtom: botsEnvironment.indexAtom,
  iconRulesAtom: botsEnvironment.iconRulesOf,
  threadShellAtom: environmentThreadShells.quietThreadShellAtom,
  captainWorkersAtom: environmentThreadShells.captainWorkersAtom,
  captainRequestThreadsAtom,
});
