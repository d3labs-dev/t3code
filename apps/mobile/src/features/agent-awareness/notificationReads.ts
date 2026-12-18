import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { appAtomRegistry } from "../../state/atom-registry";
import { threadEnvironment } from "../../state/threads";
import { workspaceConnections } from "../../state/workspace";
import {
  type AndroidAlertRead,
  forgetAndroidAlertRead,
  onAndroidAlertRead,
  pendingAndroidAlertReads,
} from "./androidNotifications";

const decodeAlertGroup = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Tuple([EnvironmentId, ThreadId])),
);

/**
 * App-lifetime: records a thread read from its Android alert as a visit, as opening it would.
 * The tap only stores the read, because visits travel over the environment's socket.
 */
export function installAgentNotificationReads(): () => void {
  const sending = new Set<string>();

  const send = (read: AndroidAlertRead, environmentId: EnvironmentId, threadId: ThreadId) => {
    const key = `${read.group}\n${read.readAt}`;
    if (sending.has(key)) return;
    sending.add(key);
    void runAtomCommand(
      appAtomRegistry,
      threadEnvironment.visit,
      { environmentId, input: { threadId, visitedAt: new Date(read.readAt).toISOString() } },
      { reportFailure: false, reportDefect: false },
    )
      .then((result) => {
        if (result._tag === "Success") forgetAndroidAlertRead(read);
      })
      .finally(() => sending.delete(key));
  };

  const sendPending = () => {
    const connected = new Set(
      appAtomRegistry
        .get(workspaceConnections.environmentsAtom)
        .filter((environment) => environment.connectionState === "connected")
        .map((environment) => environment.environmentId),
    );
    for (const read of pendingAndroidAlertReads()) {
      Option.match(decodeAlertGroup(read.group), {
        onNone: () => forgetAndroidAlertRead(read),
        onSome: ([environmentId, threadId]) => {
          if (connected.has(environmentId)) send(read, environmentId, threadId);
        },
      });
    }
  };

  const stopConnections = appAtomRegistry.subscribe(
    workspaceConnections.environmentsAtom,
    sendPending,
    { immediate: true },
  );
  const stopReads = onAndroidAlertRead(sendPending);
  return () => {
    stopConnections();
    stopReads();
  };
}
