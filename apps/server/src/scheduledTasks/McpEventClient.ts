import {
  mcpServerVariableRecord,
  type McpHttpTransport,
  type ResolvedMcpServer,
} from "@t3tools/contracts/agentTools";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScheduledTaskMcpEventArguments } from "@t3tools/contracts/scheduledTask";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import packageJson from "../../package.json" with { type: "json" };
import * as McpClientOAuth from "../mcp/McpClientOAuth.ts";
import { expandEnvironmentReferences } from "../mcp/mcpEnvironmentReferences.ts";
import { resolveAgentTools } from "../mcp/resolveAgentTools.ts";
import * as ServerSettings from "../serverSettings.ts";

/** The MCP revision that carries the Events extension (SEP-3415). */
const PROTOCOL_VERSION = "2026-07-28";
// A subscribe waits for the server to verify the delivery URL against this server's hook.
const REQUEST_TIMEOUT = Duration.seconds(30);

/**
 * A streamable HTTP server from Settings → Tools as the task's project sees it, variables
 * expanded. T3's sign-in to it is the one the MCP gateway uses for agents' tool calls.
 */
export type McpEventServer = ResolvedMcpServer & { readonly transport: McpHttpTransport };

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

/** The server takes only a signed-in user's requests, and T3 holds no sign-in to it that works. */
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
  {},
) {}

/** Reaches the MCP servers that event tasks subscribe to. */
export interface McpEventPublisher {
  /** The project's Settings → Tools server of this name, if it can deliver events. */
  readonly resolve: (input: {
    readonly projectId: ProjectId;
    readonly server: string;
  }) => Effect.Effect<McpEventServer, McpEventRequestError>;
  readonly subscribe: (input: {
    readonly server: McpEventServer;
    readonly target: McpEventTarget;
    readonly secret: string;
  }) => Effect.Effect<
    { readonly id: string; readonly refreshBefore: string | null },
    McpEventRequestError | McpEventSignInRequiredError
  >;
  readonly unsubscribe: (input: {
    readonly server: McpEventServer;
    readonly target: McpEventTarget;
  }) => Effect.Effect<void, McpEventRequestError | McpEventSignInRequiredError>;
  /** The page where the user approves T3's sign-in to the server. */
  readonly startSignIn: (server: McpEventServer) => Effect.Effect<string, McpEventRequestError>;
  /** Ends the sign-in with the address the browser landed on after the user approved. */
  readonly completeSignIn: (
    server: McpEventServer,
    callbackUrl: string,
  ) => Effect.Effect<void, McpEventRequestError>;
  /** Whether T3 holds a sign-in that its requests to this server carry. */
  readonly signedIn: (server: McpEventServer) => Effect.Effect<boolean>;
}

/** T3's sign-in is used only when the server's config sends no credential of its own. */
export const sendsAuthorization = (server: McpEventServer) =>
  server.transport.headers.some((header) => header.name.toLowerCase() === "authorization");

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

const unavailable = (message: string) => new McpEventRequestError({ message });

/** The project's Settings → Tools server of this name, as the MCP gateway would reach it. */
const resolveFromSettings = Effect.fn("McpEventClient.resolve")(function* (
  settings: ServerSettings.ServerSettingsService["Service"],
  input: { readonly projectId: ProjectId; readonly server: string },
) {
  const current = yield* settings.getSettings.pipe(
    Effect.mapError(() => unavailable("Could not read this environment's settings.")),
  );
  const server = resolveAgentTools(current, input.projectId).servers.find(
    (candidate) => candidate.name === input.server,
  );
  if (server === undefined) {
    return yield* unavailable(
      `"${input.server}" is not one of this project's servers in Settings → Tools, or it is turned off.`,
    );
  }
  const environment = yield* HostProcess.Environment;
  const [expanded] = expandEnvironmentReferences([server], (name) => environment[name]).servers;
  if (expanded === undefined) {
    return yield* unavailable(`MCP server "${input.server}" names a variable that is not set.`);
  }
  if (expanded.transport.type !== "http") {
    return yield* unavailable(
      `MCP server "${input.server}" runs as a command; events need a streamable HTTP server.`,
    );
  }
  return { name: expanded.name, transport: expanded.transport } satisfies McpEventServer;
});

export const make = Effect.fn("McpEventClient.make")(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const resolve: McpEventPublisher["resolve"] = (input) => resolveFromSettings(settings, input);
  const client = yield* HttpClient.HttpClient;
  const oauth = yield* McpClientOAuth.McpClientOAuth;

  const call = Effect.fn("McpEventClient.call")(
    function* (
      server: McpEventServer,
      token: string | undefined,
      method: string,
      params: Record<string, unknown>,
    ) {
      yield* Effect.annotateCurrentSpan({ "mcp.method": method });
      const request = HttpClientRequest.post(server.transport.url).pipe(
        HttpClientRequest.setHeaders({
          ...mcpServerVariableRecord(server.transport.headers),
          ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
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
        return yield* new McpEventUnauthorizedError();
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
    (effect, _server, _token, method) =>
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

  const signInFailed = (error: McpClientOAuth.McpClientOAuthError) =>
    new McpEventRequestError({ message: error.detail, cause: error });
  const signInRequired = () => Effect.fail(new McpEventSignInRequiredError());

  /** Sends `request` with T3's sign-in to the server, renewed once if the server refuses it. */
  const signedRequest = Effect.fnUntraced(function* <A>(
    server: McpEventServer,
    request: (
      token: string | undefined,
    ) => Effect.Effect<A, McpEventRequestError | McpEventUnauthorizedError>,
  ) {
    if (sendsAuthorization(server)) {
      return yield* request(undefined).pipe(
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
    const token = yield* oauth.accessToken(server);
    if (token === undefined) {
      return yield* request(undefined).pipe(
        Effect.catchTags({ McpEventUnauthorizedError: signInRequired }),
      );
    }
    return yield* request(token).pipe(
      Effect.catchTags({
        McpEventUnauthorizedError: Effect.fnUntraced(function* () {
          const renewed = yield* oauth.accessToken(server, token);
          if (renewed === undefined) return yield* signInRequired();
          return yield* request(renewed).pipe(
            Effect.catchTags({ McpEventUnauthorizedError: signInRequired }),
          );
        }),
      }),
    );
  });

  const subscribe: McpEventPublisher["subscribe"] = ({ server, target, secret }) =>
    signedRequest(server, (token) =>
      call(server, token, "events/subscribe", {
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
  const unsubscribe: McpEventPublisher["unsubscribe"] = ({ server, target }) =>
    signedRequest(server, (token) =>
      call(server, token, "events/unsubscribe", {
        name: target.event,
        arguments: target.arguments,
        delivery: { mode: "webhook", url: target.url },
      }),
    ).pipe(Effect.asVoid);

  return {
    resolve,
    subscribe,
    unsubscribe,
    startSignIn: (server) =>
      oauth.start(server).pipe(
        Effect.map(({ authorizationUrl }) => authorizationUrl),
        Effect.mapError(signInFailed),
      ),
    completeSignIn: (server, callbackUrl) =>
      oauth.complete(server, callbackUrl).pipe(Effect.mapError(signInFailed)),
    signedIn: (server) =>
      sendsAuthorization(server) ? Effect.succeed(false) : oauth.holdsToken(server),
  } satisfies McpEventPublisher;
});
