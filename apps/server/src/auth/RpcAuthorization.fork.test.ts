import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { describe, expect, it } from "@effect/vitest";

import { requiredScopeForRpcMethod } from "./RpcAuthorization.ts";

describe("RPC authorization scopes", () => {
  it("lets readers see Bots but keeps changing them behind operate scope", () => {
    for (const method of [WS_METHODS.botsSubscribe, WS_METHODS.botsGet, WS_METHODS.botsListTasks]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthOrchestrationReadScope);
    }
    for (const method of [
      WS_METHODS.botsCreate,
      WS_METHODS.botsUpdate,
      WS_METHODS.botsDelete,
      WS_METHODS.botsArrange,
    ]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthOrchestrationOperateScope);
    }
  });
});
