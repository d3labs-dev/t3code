import { createBotActivityAtoms } from "@t3tools/client-runtime/state/bots";

import { botsEnvironment } from "../../state/bots.ts";
import { environmentThreadShells } from "../../state/threads.ts";

export const { attentionAtom, workersAtom } = createBotActivityAtoms({
  indexAtom: botsEnvironment.indexAtom,
  threadShellAtom: environmentThreadShells.quietThreadShellAtom,
  captainWorkersAtom: environmentThreadShells.captainWorkersAtom,
});
