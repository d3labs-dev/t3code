import * as ThreadOrder from "@t3tools/client-runtime/state/thread-order";

import { mSource } from "gt-react-native";

export {
  applyPendingThreadOrder,
  computeThreadMoveAvailability,
  createPendingThreadOrder,
  createThreadMovePlanner,
  reconcilePendingThreadOrder,
  threadDropLifecycle,
  threadOrderAfterMove,
  type OrderRow,
  type PendingThreadOrder,
  type ThreadMoveAvailability,
  type ThreadMoveDestination,
} from "@t3tools/client-runtime/state/thread-order";

export type ThreadDragSection = ThreadOrder.ThreadDragSection | "bots";

export function threadDragAction(
  source: ThreadDragSection,
  destination: ThreadDragSection,
  resolve = mSource,
) {
  if (destination === "bots") return null;
  if (source !== "bots") return ThreadOrder.threadDragAction(source, destination, resolve);
  // A thread a Bot started returns to the Bots shelf unless it is pinned or settled.
  return destination === "pinned" || destination === "settled"
    ? ThreadOrder.threadDragAction("active", destination, resolve)
    : null;
}
