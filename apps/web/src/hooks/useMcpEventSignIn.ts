import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import { useMessages } from "gt-react";
import { useRef, useState } from "react";

import { useMcpSignInDialog } from "../components/chat/McpSignInDialog";
import { formatEnvironmentQueryError } from "../state/query";
import { serverEnvironment } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";

/**
 * Signs an event task's MCP server in through the paste-back dialog. The sign-in is T3's own,
 * the one the MCP gateway uses, and the server subscribes the task once it completes.
 */
export function useMcpEventSignIn(environmentId: EnvironmentId) {
  const start = useAtomCommand(serverEnvironment.startScheduledTaskMcpEventSignIn, {
    reportFailure: false,
  });
  const complete = useAtomCommand(serverEnvironment.completeScheduledTaskMcpEventSignIn, {
    reportFailure: false,
  });
  const m = useMessages();
  const [server, setServer] = useState("");
  // The dialog starts within the click, before a state update could reach its callbacks.
  const taskId = useRef<ScheduledTask["id"] | null>(null);
  const { begin, dialog } = useMcpSignInDialog({
    server,
    start: async () => {
      const result = await start({ environmentId, input: { id: taskId.current! } });
      return result._tag === "Failure"
        ? { ok: false, message: formatEnvironmentQueryError(result.cause, m) }
        : { ok: true, value: result.value.authorizationUrl };
    },
    complete: async (callbackUrl) => {
      const result = await complete({
        environmentId,
        input: { id: taskId.current!, callbackUrl },
      });
      return result._tag === "Failure"
        ? { ok: false, message: formatEnvironmentQueryError(result.cause, m) }
        : { ok: true, value: result.value };
    },
  });
  return {
    begin: (task: ScheduledTask) => {
      if (task.schedule.type !== "mcp_event") return;
      taskId.current = task.id;
      setServer(task.schedule.server);
      void begin();
    },
    dialog,
  };
}
