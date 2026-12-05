import { EnvironmentHttpApi } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { renderNoticePage } from "../auth/mcpOAuthHtml.ts";
import { requestUrl } from "../requestUrl.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";

const PAGE_HEADERS = {
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
  "x-frame-options": "DENY",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

const page = (status: number, heading: string, message: string) =>
  HttpServerResponse.text(renderNoticePage(heading, message), {
    status,
    contentType: "text/html; charset=utf-8",
    headers: PAGE_HEADERS,
  });

/** Where an MCP server's authorization page sends the user's browser after a sign-in. */
export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "mcpEventSignIn",
  Effect.fnUntraced(function* (handlers) {
    const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
    return handlers.handleRaw(
      "callback",
      Effect.fnUntraced(function* ({ request }) {
        const query = Option.getOrUndefined(requestUrl(request))?.searchParams;
        const state = query?.get("state") ?? null;
        if (state === null) {
          return page(400, "Sign-in failed", "This page opens only at the end of a sign-in.");
        }
        const completed = yield* scheduledTasks
          .completeMcpEventSignIn({ state, code: query?.get("code") ?? null })
          .pipe(Effect.result);
        return Result.isSuccess(completed)
          ? page(200, "Signed in", "You can close this tab.")
          : page(400, "Sign-in failed", completed.failure.message);
      }),
    );
  }),
);
