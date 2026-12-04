import { describe, expect, it } from "@effect/vitest";
import { EnvironmentHttpApi, ScheduledTaskError } from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as McpEventSignInRoute from "./mcpEventSignInRoute.ts";
import { ScheduledTaskService } from "./ScheduledTaskService.ts";

class SignInTestApi extends HttpApi.make("environment").add(
  EnvironmentHttpApi.groups.mcpEventSignIn,
) {}

type Complete = ScheduledTaskService["Service"]["completeMcpEventSignIn"];

const handlerFor = (complete: Complete) =>
  HttpRouter.toWebHandler(
    HttpApiBuilder.layer(SignInTestApi).pipe(
      Layer.provide(McpEventSignInRoute.layer),
      Layer.provide(Layer.mock(ScheduledTaskService)({ completeMcpEventSignIn: complete })),
      Layer.provide(
        HttpPlatform.layer.pipe(
          Layer.provideMerge(NodeServices.layer),
          Layer.provideMerge(Etag.layerWeak),
        ),
      ),
      Layer.provide(NodeServices.layer),
    ),
    { disableLogger: true },
  );

const callback = (query: string) =>
  new Request(`http://env.local/api/mcp-events/oauth/callback${query}`);

describe("MCP event sign-in callback", () => {
  it.live("completes the sign-in its state and code name, and says so on a page", () =>
    Effect.gen(function* () {
      const completed: Array<Parameters<Complete>[0]> = [];
      const { handler, dispose } = handlerFor((input) =>
        Effect.sync(() => void completed.push(input)),
      );
      const response = yield* Effect.promise(() => handler(callback("?state=s-1&code=c-1")));
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/html");
      expect(response.headers.get("cache-control")).toBe("no-store");
      const html = yield* Effect.promise(() => response.text());
      expect(html).toContain("Signed in");
      expect(html).toContain("You can close this tab.");
      expect(completed).toEqual([{ state: "s-1", code: "c-1" }]);
      yield* Effect.promise(dispose);
    }),
  );

  it.live("reports a refused or unknown sign-in with its reason escaped", () =>
    Effect.gen(function* () {
      const completed: Array<Parameters<Complete>[0]> = [];
      const { handler, dispose } = handlerFor((input) =>
        Effect.sync(() => void completed.push(input)).pipe(
          Effect.andThen(
            Effect.fail(new ScheduledTaskError({ message: "<script>alert(1)</script> refused." })),
          ),
        ),
      );
      const response = yield* Effect.promise(() =>
        handler(callback("?state=s-2&error=access_denied&error_description=%3Cb%3Eno%3C%2Fb%3E")),
      );
      expect(response.status).toBe(400);
      const html = yield* Effect.promise(() => response.text());
      expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt; refused.");
      expect(html).not.toContain("<script>");
      expect(html).not.toContain("<b>no</b>");
      expect(completed).toEqual([{ state: "s-2", code: null }]);
      yield* Effect.promise(dispose);
    }),
  );

  it.live("completes nothing for a request without a state", () =>
    Effect.gen(function* () {
      let calls = 0;
      const { handler, dispose } = handlerFor(() => Effect.sync(() => void (calls += 1)));
      const response = yield* Effect.promise(() => handler(callback("?code=c-1")));
      expect(response.status).toBe(400);
      expect(calls).toBe(0);
      yield* Effect.promise(dispose);
    }),
  );
});
