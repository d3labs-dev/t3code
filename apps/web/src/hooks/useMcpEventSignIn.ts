import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ScheduledTask } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";

import { isWebUrl } from "../browser/webUrl";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { ensureLocalApi } from "../localApi";
import { serverEnvironment } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";

/**
 * Opens the page where the user signs an event task in to its MCP server. The server finishes
 * the sign-in when that page sends the browser back to it, and the task's list entry follows.
 */
export function useMcpEventSignIn(environmentId: EnvironmentId) {
  const gt = useGT();
  const m = useMessages();
  const start = useAtomCommand(serverEnvironment.startScheduledTaskMcpEventSignIn, {
    label: "scheduled task sign-in",
  });
  return async (task: Pick<ScheduledTask, "id">) => {
    const report = (description: string) =>
      toastManager.add(
        stackedThreadToast({ type: "error", title: gt`Could not start the sign-in`, description }),
      );
    // Reserve the tab before the request; browsers block a tab opened after it.
    const tab = window.desktopBridge ? null : window.open("", "_blank");
    if (!window.desktopBridge && tab === null) {
      report(
        gt`Your browser blocked the sign-in page. Allow pop-ups for this site, then try again.`,
      );
      return;
    }
    if (tab) tab.opener = null;
    const failed = (description: string) => {
      tab?.close();
      report(description);
    };
    const result = await start({ environmentId, input: { id: task.id } });
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) tab?.close();
      else {
        const error = squashAtomCommandFailure(result);
        failed(thrownErrorMessage(error, m) ?? String(error));
      }
      return;
    }
    const url = result.value.authorizationUrl;
    if (!isWebUrl(url)) {
      failed(gt`This sign-in link is not a web address, so it was not opened.`);
      return;
    }
    try {
      if (tab) tab.location.href = url;
      else await ensureLocalApi().shell.openExternal(url);
    } catch {
      failed(gt`Could not open the sign-in page.`);
    }
  };
}
