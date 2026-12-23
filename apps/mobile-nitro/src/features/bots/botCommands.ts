import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommand,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { msg } from "gt-i18n";

import { m } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { alert } from "../../ui/uikit.ts";

/** What the command answered, or null after an alert titled `failure` said why it did not. */
export async function runBotCommand<W, A, E>(
  command: AtomCommand<W, A, E>,
  input: W,
  failure: string,
): Promise<A | null> {
  const result = await runAtomCommand(appAtomRegistry, command, input, { reportFailure: false });
  if (result._tag === "Success") return result.value;
  if (!isAtomCommandInterrupted(result)) {
    alert(
      failure,
      errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("Try again.")),
    );
  }
  return null;
}
