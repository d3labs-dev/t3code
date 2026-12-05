import type { ScheduledTaskId, ScheduledTaskMcpEventArguments, ThreadId } from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import packageJson from "../../package.json" with { type: "json" };
import * as McpEventAuthorization from "./McpEventAuthorization.ts";
import type { McpEventTask } from "./McpEventAuthorization.ts";

/** The MCP revision that carries the Events extension (SEP-3415). */
const PROTOCOL_VERSION = "2026-07-28";
// A subscribe waits for the server to verify the delivery URL against this server's hook.
const REQUEST_TIMEOUT = Duration.seconds(30);

/** A streamable HTTP MCP server and the headers its config sends, credentials included. */
export interface McpEventServer {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
}

/** What the server holds a subscription for: an event, its arguments and where it delivers. */
export interface McpEventTarget {
  readonly event: string;
  readonly arguments: ScheduledTaskMcpEventArguments;
  readonly url: string;
}

export class McpEventRequestError extends Schema.TaggedError<McpEventRequestError>()(
  "McpEventRequestError",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

/** The server takes only a signed-in user's requests, and the task holds no sign-in that works. */
export class McpEventSignInRequiredError extends Schema.TaggedError<McpEventSignInRequiredError>()(
  "McpEventSignInRequiredError",
  {},
) {
  override get message(): string {
    return "The MCP server needs a sign-in.";
  }
}

class McpEventUnauthorizedError extends Schema.TaggedError<McpEventUnauthorizedError>()(
  "McpEventUnauthorizedError",
  { wwwAuthenticate: Schema.NullOr(Schema.String) },
) {}

/** Reaches the MCP servers that event tasks subscribe to. */
export interface McpEventPublisher {
  /** The named server of the Bot whose thread this is, if it can deliver events. */
  readonly resolve: (input: {
    readonly threadId: ThreadId;
    readonly server: string;
  }) => Effect.Effect<McpEventServer, McpEventRequestError>;
  readonly subscribe: (input: {
    readonly task: McpEventTask;
    readonly server: McpEventServer;
    readonly target: McpEventTarget;
    readonly secret: string;
  }) => Effect.Effect<
    { readonly id: string; readonly refreshBefore: string | null },
    McpEventRequestError | McpEventSignInRequiredError
  >;
  readonly unsubscribe: (input: {
    readonly task: McpEventTask;
    readonly server: McpEventServer;
    readonly target: McpEventTarget;
  }) => Effect.Effect<void, McpEventRequestError | McpEventSignInRequiredError>;
  /** The page where the user signs the task in to its server, which then calls `redirectUri`. */
  readonly startSignIn: (input: {
    readonly task: McpEventTask;
    readonly server: McpEventServer;
    readonly redirectUri: string;
  }) => Effect.Effect<string, McpEventRequestError>;
  /**
   * The task that the sign-in `state` names is now signed in, in place of any sign-in it held.
   * A null code is a refusal.
   */
  readonly completeSignIn: (input: {
    readonly state: string;
    readonly code: string | null;
  }) => Effect.Effect<ScheduledTaskId, McpEventRequestError>;
  /** Whether the task holds a sign-in that its requests to this server carry. */
  readonly signedIn: (input: {
    readonly task: McpEventTask;
    readonly server: McpEventServer;
  }) => Effect.Effect<boolean>;
  /**
   * Removes the sign-in of the task created at `createdAt`, or of whichever task holds the id
   * when that is null. A task created later under the id keeps its own.
   */
  readonly signOut: (task: {
    readonly id: ScheduledTaskId;
    readonly createdAt: string | null;
  }) => Effect.Effect<void>;
}

/** A sign-in is the task's only when its server's config sends no credential of its own. */
export const sendsAuthorization = (server: McpEventServer) =>
  Object.keys(server.headers).some((name) => name.toLowerCase() === "authorization");

const JsonRpcResponse = Schema.Union([
  Schema.Struct({ result: Schema.Record(Schema.String, Schema.Unknown) }),
  Schema.Struct({
    error: Schema.Struct({
      code: Schema.Number,
      message: Schema.String,
      data: Schema.optional(Schema.Unknown),
    }),
  }),
]);
const decodeResponse = Schema.decodeUnknownOption(Schema.fromJsonString(JsonRpcResponse));
const SubscribeResult = Schema.Struct({
  id: Schema.String,
  refreshBefore: Schema.optional(Schema.NullOr(Schema.String)),
});
const decodeSubscribeResult = Schema.decodeUnknownOption(SubscribeResult);

/** A streamable HTTP server may answer with one JSON body or with SSE `data:` lines. */
const responseMessage = (contentType: string, text: string) => {
  if (!contentType.includes("text/event-stream")) return decodeResponse(text);
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n");
    const message = decodeResponse(data);
    if (Option.isSome(message)) return message;
  }
  return Option.none();
};

const reason = (data: unknown) =>
  typeof data === "object" && data !== null && "reason" in data && typeof data.reason === "string"
    ? ` (${data.reason})`
    : "";

export const make = Effect.fn("McpEventClient.make")(function* (
  resolve: McpEventPublisher["resolve"],
) {
  const client = yield* HttpClient.HttpClient;
  const authorization = yield* McpEventAuthorization.make();

  const call = Effect.fn("McpEventClient.call")(
    function* (server: McpEventServer, method: string, params: Record<string, unknown>) {
      yield* Effect.annotateCurrentSpan({ "mcp.method": method });
      const request = HttpClientRequest.post(server.url).pipe(
        HttpClientRequest.setHeaders({
          ...server.headers,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": PROTOCOL_VERSION,
          // Must equal the JSON-RPC method, or the server refuses the request.
          "mcp-method": method,
        }),
        HttpClientRequest.bodyJsonUnsafe({
          jsonrpc: "2.0",
          id: 1,
          method,
          params: {
            ...params,
            _meta: {
              "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
              "io.modelcontextprotocol/clientInfo": {
                name: "t3code",
                version: packageJson.version,
              },
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        }),
      );
      const response = yield* client.execute(request);
      if (response.status === 401) {
        return yield* new McpEventUnauthorizedError({
          wwwAuthenticate: response.headers["www-authenticate"] ?? null,
        });
      }
      const text = yield* response.text;
      const message = responseMessage(response.headers["content-type"] ?? "", text);
      if (Option.isNone(message)) {
        return yield* new McpEventRequestError({
          message: `The MCP server answered ${method} with HTTP ${response.status} and no JSON-RPC reply.`,
        });
      }
      if ("error" in message.value) {
        const { error } = message.value;
        return yield* new McpEventRequestError({
          message: `${error.message}${reason(error.data)} [${error.code}]`,
        });
      }
      return message.value.result;
    },
    (effect, _server, method) =>
      effect.pipe(
        Effect.scoped,
        Effect.timeoutOrElse({
          duration: REQUEST_TIMEOUT,
          orElse: () =>
            Effect.fail(
              new McpEventRequestError({ message: `The MCP server timed out on ${method}.` }),
            ),
        }),
        Effect.catchTags({
          HttpClientError: (error) =>
            Effect.fail(
              new McpEventRequestError({
                message: `Could not reach the MCP server: ${error.reason._tag}.`,
              }),
            ),
        }),
      ),
  );

  const signInFailed = (error: McpEventAuthorization.McpEventSignInError) =>
    new McpEventRequestError({ message: error.message, cause: error });
  const signInRequired = (task: McpEventTask, error: McpEventUnauthorizedError) =>
    authorization
      .challenged(task.id, error.wwwAuthenticate)
      .pipe(Effect.andThen(Effect.fail(new McpEventSignInRequiredError())));

  /** Sends `request` as the task: with its sign-in, renewed once if the server refuses it. */
  const asTask = Effect.fnUntraced(function* <A>(
    task: McpEventTask,
    server: McpEventServer,
    request: (
      server: McpEventServer,
    ) => Effect.Effect<A, McpEventRequestError | McpEventUnauthorizedError>,
  ) {
    if (sendsAuthorization(server)) {
      return yield* request(server).pipe(
        Effect.catchTags({
          McpEventUnauthorizedError: () =>
            Effect.fail(
              new McpEventRequestError({
                message: "The MCP server refused the Authorization header from its config.",
              }),
            ),
        }),
      );
    }
    const withToken = (token: string) =>
      request({ ...server, headers: { ...server.headers, authorization: `Bearer ${token}` } });
    const token = yield* authorization
      .accessToken(task, server.url)
      .pipe(Effect.mapError(signInFailed));
    if (Option.isNone(token)) {
      return yield* request(server).pipe(
        Effect.catchTags({ McpEventUnauthorizedError: (error) => signInRequired(task, error) }),
      );
    }
    return yield* withToken(token.value).pipe(
      Effect.catchTags({
        McpEventUnauthorizedError: Effect.fnUntraced(function* (error) {
          const renewed = yield* authorization
            .refresh(task, server.url, token.value)
            .pipe(Effect.mapError(signInFailed));
          if (Option.isNone(renewed)) return yield* signInRequired(task, error);
          return yield* withToken(renewed.value).pipe(
            Effect.catchTags({
              McpEventUnauthorizedError: (again) => signInRequired(task, again),
            }),
          );
        }),
      }),
    );
  });

  const subscribe: McpEventPublisher["subscribe"] = ({ task, server, target, secret }) =>
    asTask(task, server, (as) =>
      call(as, "events/subscribe", {
        name: target.event,
        arguments: target.arguments,
        delivery: { mode: "webhook", url: target.url, secret },
      }),
    ).pipe(
      Effect.flatMap((result) =>
        Option.match(decodeSubscribeResult(result), {
          onNone: () =>
            Effect.fail(
              new McpEventRequestError({
                message: "The MCP server's subscribe reply has no subscription id.",
              }),
            ),
          onSome: ({ id, refreshBefore }) =>
            Effect.succeed({ id, refreshBefore: refreshBefore ?? null }),
        }),
      ),
    );

  // Identified by name, arguments and URL, as the subscription id is the server's own.
  const unsubscribe: McpEventPublisher["unsubscribe"] = ({ task, server, target }) =>
    asTask(task, server, (as) =>
      call(as, "events/unsubscribe", {
        name: target.event,
        arguments: target.arguments,
        delivery: { mode: "webhook", url: target.url },
      }),
    ).pipe(Effect.asVoid);

  return {
    resolve,
    subscribe,
    unsubscribe,
    startSignIn: ({ task, server, redirectUri }) =>
      authorization
        .start({ task, serverUrl: server.url, redirectUri })
        .pipe(Effect.mapError(signInFailed)),
    completeSignIn: (input) => authorization.complete(input).pipe(Effect.mapError(signInFailed)),
    signedIn: ({ task, server }) =>
      sendsAuthorization(server)
        ? Effect.succeed(false)
        : authorization.signedIn(task, server.url).pipe(Effect.orElseSucceed(() => false)),
    signOut: (task) =>
      authorization.forget(task).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not remove an MCP event task's sign-in.", {
            taskId: task.id,
            cause,
          }),
        ),
      ),
  } satisfies McpEventPublisher;
});
