import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as McpEventAuthorization from "./McpEventAuthorization.ts";

it.effect("the transport for addresses a server names refuses every private one", () =>
  Effect.gen(function* () {
    const transport = yield* McpEventAuthorization.McpEventPublicTransport;
    const refused = (url: string) =>
      transport.check(new URL(url)).pipe(
        Effect.flip,
        Effect.map((error) => error._tag),
      );
    for (const url of [
      "https://127.0.0.1/token",
      "https://[::1]:8080/register",
      "https://10.0.0.5/.well-known/oauth-authorization-server",
      "https://100.64.0.7/token",
      "https://169.254.169.254/latest/meta-data",
    ]) {
      expect(yield* refused(url)).toBe("WebhookAddressRejected");
    }
    yield* transport.check(new URL("https://8.8.8.8/token"));
  }).pipe(Effect.provide(McpEventAuthorization.layerPublicTransport)),
);
