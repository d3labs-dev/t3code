import { useAtomValue } from "@effect/atom-react";
import { createPendingThreadOrderHold } from "@t3tools/client-runtime/state/thread-order-hold";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "./atom-registry";
import { botsIndexAtom } from "./bots";
import { environmentServerConfigsAtom } from "./server";
import { steadyNavigationThreadShellsAtom } from "./threads";
import { queuedThreadKeysAtom } from "./use-thread-outbox";

export const threadArrangementOpenAtom = Atom.make(false).pipe(Atom.keepAlive);

export const threadDropBusyAtom = Atom.make(false).pipe(Atom.keepAlive);

// Unpinned threads a Bot started sit in the Bots shelf, so the hold must not count them as active.
const orderableThreadShellsAtom = Atom.make((get) => {
  const { supervisorByCodingThreadKey } = get(botsIndexAtom);
  return get(steadyNavigationThreadShellsAtom).filter(
    (thread) =>
      thread.pinnedAt != null ||
      !supervisorByCodingThreadKey.has(`${thread.environmentId}:${thread.id}`),
  );
});

export const { pendingThreadOrderAtom, getPendingThreadOrder, beginPendingThreadOrder } =
  createPendingThreadOrderHold({
    registry: appAtomRegistry,
    threadsAtom: orderableThreadShellsAtom,
    serverConfigsAtom: environmentServerConfigsAtom,
    queuedThreadKeysAtom,
    label: "mobile:pending-thread-order",
  });

export function usePendingThreadOrder() {
  return useAtomValue(pendingThreadOrderAtom);
}
