import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { SERVER_PUSH_WS_METHODS } from "@t3tools/contracts/serverPush";

// A phone asking for pushes about work it can already read needs no more than read access.
export const SERVER_PUSH_RPC_SCOPES = {
  [SERVER_PUSH_WS_METHODS.serverPushRegisterDevice]: AuthOrchestrationReadScope,
  [SERVER_PUSH_WS_METHODS.serverPushUnregisterDevice]: AuthOrchestrationReadScope,
} as const;
