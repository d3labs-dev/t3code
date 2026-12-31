import { isCompactionCommandMessage } from "@t3tools/contracts/orchestrationV2";

type InputMessage = Omit<Parameters<typeof isCompactionCommandMessage>[0], "role"> & {
  readonly senderThreadId?: string | undefined;
  readonly scheduledTaskId?: string | undefined;
};

/** A person typed it: not a Bot, the server, a schedule or a compaction. */
export function isHumanInput(message: InputMessage): boolean {
  return (
    message.createdBy === "user" &&
    message.senderThreadId === undefined &&
    message.scheduledTaskId === undefined &&
    !isCompactionCommandMessage({ role: "user", ...message })
  );
}
