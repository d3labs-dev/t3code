// @effect-diagnostics-next-line nodeBuiltinImport:off -- Node's HMAC signs as an outside MCP server would.
import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";

import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { ScheduledTaskUpsertInput, type ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as McpWebhookTransport from "../mcp/McpWebhookTransport.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as McpEventAuthorization from "./McpEventAuthorization.ts";
import * as McpEventClient from "./McpEventClient.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";

type Service = ScheduledTaskService.ScheduledTaskService["Service"];
type SendInput = Parameters<
  ThreadManagementService.ThreadManagementService["Service"]["sendToThread"]
>[0];

const decodeUpsertInput = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);
const SERVER_URL = "https://events.example/mcp";
const LOCAL_ORIGIN = "http://127.0.0.1:4100";
/** Where the user's browser reaches this server. */
const CLIENT_ORIGIN = "https://t3.example";
const ISSUER = "https://events.example/api/auth";
const RESOURCE_METADATA_URL =
  "https://events.example/.well-known/oauth-protected-resource/mcp?elicitation_mode=model";
/** What names resolve to. The MCP server's own is a tailnet address, as a user's can be. */
const ADDRESSES: Readonly<Record<string, string>> = {
  "events.example": "100.64.0.7",
  "auth.example": "93.184.216.34",
  "internal.example": "10.0.0.5",
};
const NEEDS_SIGN_IN =
  "Sign in to events so this task can receive its events (Settings → Scheduled tasks).";

const eventTaskInput = (overrides: Record<string, unknown> = {}) =>
  decodeUpsertInput({
    id: "scheduled-task:events",
    title: "Group messages",
    prompt: "New message: {{body.data.text}}",
    enabled: true,
    schedule: {
      type: "mcp_event",
      server: "events",
      event: "chat.message.received",
      arguments: { chatType: "group" },
    },
    projectId: "project-bots",
    threadId: "thread-bot",
    threadMode: "continue",
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: "claudeAgent", model: "claude-haiku-5-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    ...overrides,
  });

interface AuthorizationCall {
  readonly url: string;
  readonly body: Record<string, unknown>;
}

/** A request as it left: through which client, and what it does with a redirect. */
interface SentRequest {
  readonly url: string;
  readonly via: "own" | "public";
  readonly redirect: string | undefined;
}

interface ServerCall {
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly params: {
    readonly name: string;
    readonly arguments: Record<string, unknown>;
    readonly delivery: { readonly url: string; readonly secret?: string };
    readonly _meta: Record<string, unknown>;
  };
}

/** An MCP server with the Events extension: it verifies the hook before it subscribes. */
const makeFakeServer = (unsubscribes: Queue.Queue<ServerCall>) => {
  const calls: Array<ServerCall> = [];
  /** Requests to the authorization server: metadata, registration and tokens. */
  const authorizationCalls: Array<AuthorizationCall> = [];
  const requests: Array<SentRequest> = [];
  const state = {
    service: undefined as Service | undefined,
    /** Where the Bot's config says the server is. */
    url: SERVER_URL,
    /** Where the server's 401 says its sign-in details are. */
    resourceMetadataUrl: RESOURCE_METADATA_URL,
    protectedResource: { resource: SERVER_URL, authorization_servers: [ISSUER] } as Record<
      string,
      unknown
    >,
    /** Where the authorization server is, and what its metadata says in place of the usual. */
    issuer: ISSUER,
    authorizationServer: {} as Record<string, unknown>,
    /** What the Bot's config sends with every request. */
    headers: { authorization: "Bearer server-token" } as Record<string, string>,
    /** The one bearer token the server takes, when it takes only a signed-in user's requests. */
    accessToken: null as string | null,
    issuedTokens: 0,
    /** Seconds an issued access token lasts. */
    tokenLifetime: 3600,
    refreshRefused: false,
    /** The PKCE challenge each code the user's approval issued must be redeemed with. */
    codes: new Map<string, string>(),
    approvals: 0,
    subscribeError: null as { code: number; message: string } | null,
    /** Why the Bot can no longer hold the subscription, while it cannot. */
    resolveError: null as string | null,
    /** Holds every unsubscribe until it completes. */
    unsubscribeGate: null as Deferred.Deferred<void> | null,
    secret: "",
    deliveries: 0,
  };

  const subscriptionId = (params: ServerCall["params"]) =>
    `evs_${NodeCrypto.createHash("sha256")
      .update(JSON.stringify([params.name, params.arguments, params.delivery.url]))
      .digest("hex")
      .slice(0, 16)}`;

  /** Posts to a hook as the server does, signed with `secret` unless told otherwise. */
  const post = (
    url: string,
    body: unknown,
    options: {
      readonly webhookId: string;
      readonly subscriptionId: string;
      readonly secret?: string;
    },
  ) =>
    Effect.gen(function* () {
      const [hookId, token] = url.slice(`${LOCAL_ORIGIN}/api/hooks/`.length).split("/");
      const bodyText = JSON.stringify(body);
      const timestamp = String(Math.floor((yield* Clock.currentTimeMillis) / 1000));
      const key = Buffer.from((options.secret ?? state.secret).slice("whsec_".length), "base64");
      const signature = NodeCrypto.createHmac("sha256", key)
        .update(`${options.webhookId}.${timestamp}.${bodyText}`)
        .digest("base64");
      return yield* state.service!.triggerWebhook({
        hookId: decodeURIComponent(hookId!),
        token: token!,
        method: "POST",
        path: `/api/hooks/${hookId}`,
        query: "",
        headers: {
          "content-type": "application/json",
          "webhook-id": options.webhookId,
          "webhook-timestamp": timestamp,
          "webhook-signature": `v1,${signature}`,
          "x-mcp-subscription-id": options.subscriptionId,
        },
        body: new TextEncoder().encode(bodyText),
        bodyText,
      });
    });

  const respond = (request: Parameters<Parameters<typeof HttpClient.make>[0]>[0], body: unknown) =>
    HttpClientResponse.fromWeb(
      request,
      new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, ...body! }), {
        headers: { "content-type": "application/json" },
      }),
    );

  const json = (
    request: Parameters<Parameters<typeof HttpClient.make>[0]>[0],
    status: number,
    body: unknown,
    headers: Record<string, string> = {},
  ) =>
    HttpClientResponse.fromWeb(
      request,
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json", ...headers },
      }),
    );

  const issueToken = () => {
    state.issuedTokens += 1;
    state.accessToken = `access-${state.issuedTokens}`;
    return {
      access_token: state.accessToken,
      token_type: "Bearer",
      expires_in: state.tokenLifetime,
      refresh_token: `refresh-${state.issuedTokens}`,
    };
  };

  /** The authorization server the MCP server's metadata names. */
  const authorize = (
    request: Parameters<Parameters<typeof HttpClient.make>[0]>[0],
    text: string,
  ) => {
    const server = new URL(state.url);
    const issuer = new URL(state.issuer);
    const issuerPath = issuer.pathname === "/" ? "" : issuer.pathname;
    if (
      request.url === state.resourceMetadataUrl ||
      request.url === `${server.origin}/.well-known/oauth-protected-resource${server.pathname}`
    ) {
      authorizationCalls.push({ url: request.url, body: {} });
      return json(request, 200, state.protectedResource);
    }
    if (request.url === `${issuer.origin}/.well-known/oauth-authorization-server${issuerPath}`) {
      authorizationCalls.push({ url: request.url, body: {} });
      return json(request, 200, {
        issuer: state.issuer,
        authorization_endpoint: `${state.issuer}/authorize`,
        token_endpoint: `${state.issuer}/token`,
        registration_endpoint: `${state.issuer}/register`,
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        ...state.authorizationServer,
      });
    }
    if (request.url === `${state.issuer}/register`) {
      authorizationCalls.push({ url: request.url, body: JSON.parse(text) });
      return json(request, 201, { client_id: "client-t3" });
    }
    if (request.url === `${state.issuer}/token`) {
      const form = Object.fromEntries(new URLSearchParams(text));
      authorizationCalls.push({ url: request.url, body: form });
      if (form.grant_type === "refresh_token") {
        return state.refreshRefused || form.refresh_token !== `refresh-${state.issuedTokens}`
          ? json(request, 400, { error: "invalid_grant" })
          : json(request, 200, issueToken());
      }
      const challenge = state.codes.get(form.code ?? "");
      state.codes.delete(form.code ?? "");
      const redeemed =
        challenge !== undefined &&
        challenge ===
          NodeCrypto.createHash("sha256")
            .update(form.code_verifier ?? "")
            .digest("base64url");
      return redeemed
        ? json(request, 200, issueToken())
        : json(request, 400, { error: "invalid_grant" });
    }
    return undefined;
  };

  /** The user approves the sign-in page; their browser then loads the address this returns. */
  const approve = (authorizationUrl: string) => {
    const page = new URL(authorizationUrl);
    state.approvals += 1;
    const code = `code-${state.approvals}`;
    state.codes.set(code, page.searchParams.get("code_challenge")!);
    return { state: page.searchParams.get("state")!, code };
  };

  const clientVia = (via: SentRequest["via"]) =>
    HttpClient.make((request) =>
      Effect.gen(function* () {
        const init = yield* Effect.serviceOption(FetchHttpClient.RequestInit);
        requests.push({
          url: request.url,
          via,
          redirect: Option.getOrUndefined(init)?.redirect,
        });
        const text =
          request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
        const authorization = authorize(request, text);
        if (authorization !== undefined) return authorization;
        if (request.url !== state.url) return json(request, 404, { error: "not_found" });
        const message = JSON.parse(text);
        const call: ServerCall = {
          method: message.method,
          headers: request.headers,
          params: message.params,
        };
        calls.push(call);
        if (
          state.accessToken !== null &&
          call.headers["authorization"] !== `Bearer ${state.accessToken}`
        ) {
          return json(
            request,
            401,
            { error: "unauthorized" },
            {
              "www-authenticate": `Bearer resource_metadata="${state.resourceMetadataUrl}", scope="mcp offline_access"`,
            },
          );
        }
        if (call.method === "events/unsubscribe") {
          yield* Queue.offer(unsubscribes, call);
          if (state.unsubscribeGate !== null) yield* Deferred.await(state.unsubscribeGate);
          return respond(request, { result: {} });
        }
        if (state.subscribeError !== null) {
          const error = state.subscribeError;
          state.subscribeError = null;
          return respond(request, { error });
        }
        state.secret = call.params.delivery.secret!;
        const challenge = `challenge-${calls.length}`;
        const answer = yield* post(
          call.params.delivery.url,
          { type: "verification", challenge },
          {
            webhookId: `msg_verification_${calls.length}`,
            subscriptionId: subscriptionId(call.params),
          },
        ).pipe(Effect.orDie);
        if (answer._tag !== "challenge" || answer.challenge !== challenge) {
          return respond(request, {
            error: { code: -32015, message: "The callback endpoint failed verification" },
          });
        }
        const now = yield* Clock.currentTimeMillis;
        return respond(request, {
          result: {
            id: subscriptionId(call.params),
            refreshBefore: DateTime.formatIso(DateTime.makeUnsafe(now + 24 * 60 * 60_000)),
            cursor: null,
          },
        });
      }),
    );

  /** Public addresses only, as the real transport, with `ADDRESSES` for a resolver. */
  const publicTransport = {
    check: (url: URL) => {
      const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
      const address = NodeNet.isIP(host) === 0 ? ADDRESSES[host] : host;
      return address !== undefined && McpWebhookTransport.isGloballyRoutable(address)
        ? Effect.void
        : Effect.fail(
            new McpWebhookTransport.WebhookAddressRejected({
              message: `${host} is not a public address`,
            }),
          );
    },
    client: clientVia("public"),
  };

  const lastSubscribe = () => calls.findLast((call) => call.method === "events/subscribe")!;

  /** A notice about the subscription itself, such as that the server ended it. */
  const notify = (body: unknown) =>
    post(lastSubscribe().params.delivery.url, body, {
      webhookId: `msg_control_${calls.length}`,
      subscriptionId: subscriptionId(lastSubscribe().params),
    });

  /** An event delivery from the subscription the last subscribe made. */
  const deliver = (
    text: string,
    options: {
      readonly webhookId?: string;
      readonly subscriptionId?: string;
      readonly secret?: string;
    } = {},
  ) => {
    state.deliveries += 1;
    const last = lastSubscribe();
    return post(
      last.params.delivery.url,
      {
        eventId: `evt_${state.deliveries}`,
        name: last.params.name,
        timestamp: "1970-01-01T00:00:00.000Z",
        data: { chatType: "group", text },
        cursor: String(state.deliveries),
      },
      {
        webhookId: options.webhookId ?? `evt_${state.deliveries}`,
        subscriptionId: options.subscriptionId ?? subscriptionId(last.params),
        ...(options.secret === undefined ? {} : { secret: options.secret }),
      },
    );
  };

  return {
    calls,
    authorizationCalls,
    requests,
    unsubscribes,
    state,
    client: clientVia("own"),
    publicTransport,
    deliver,
    notify,
    subscriptionId,
    approve,
  };
};

/** Runs `work`, then waits for a span named `name` that it started, even in a forked fiber, to end. */
const awaitingSpan = <A, E, R>(name: string, work: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const ended = yield* Deferred.make<void>();
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (...args) => {
          end(...args);
          if (span.name === name) Deferred.doneUnsafe(ended, Effect.void);
        };
        return span;
      },
    });
    const result = yield* work.pipe(Effect.withTracer(tracer));
    yield* Deferred.await(ended);
    return result;
  });

const withService = <A, E>(
  body: (input: {
    readonly service: Service;
    readonly server: ReturnType<typeof makeFakeServer>;
    /** What the server's secret store holds, by name. */
    readonly secrets: ReadonlyMap<string, Uint8Array>;
    readonly sends: Queue.Queue<SendInput>;
    /** Ends every turn the task's messages start; until then they run. */
    readonly turnsEnd: Deferred.Deferred<void>;
    readonly refresh: Effect.Effect<void>;
    readonly dispatchDue: Effect.Effect<void>;
  }) => Effect.Effect<A, E, never>,
) =>
  Effect.gen(function* () {
    const server = makeFakeServer(yield* Queue.unbounded<ServerCall>());
    const sends = yield* Queue.unbounded<SendInput>();
    const sent: Array<SendInput> = [];
    const turnsEnd = yield* Deferred.make<void>();
    const workers = new Map<string, Effect.Effect<void>>();
    const secrets = new Map<string, Uint8Array>();
    const layerPublisher = Layer.effect(
      ScheduledTaskService.ScheduledTaskMcpEventPublisher,
      McpEventClient.make(({ threadId, server: name }) =>
        server.state.resolveError !== null
          ? Effect.fail(
              new McpEventClient.McpEventRequestError({ message: server.state.resolveError }),
            )
          : threadId === ("thread-bot" as ThreadId) && name === "events"
            ? Effect.succeed({ url: server.state.url, headers: server.state.headers })
            : Effect.fail(
                new McpEventClient.McpEventRequestError({ message: `No MCP server ${name}.` }),
              ),
      ),
    ).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(HttpClient.HttpClient, server.client),
          Layer.succeed(McpEventAuthorization.McpEventPublicTransport, server.publicTransport),
          NodePlatformCrypto.layer,
          Layer.mock(ServerSecretStore.ServerSecretStore)({
            get: (name) => Effect.sync(() => Option.fromUndefinedOr(secrets.get(name))),
            set: (name, value) => Effect.sync(() => void secrets.set(name, value)),
            remove: (name) => Effect.sync(() => void secrets.delete(name)),
          }),
        ),
      ),
    );
    const layerDependencies = Layer.mergeAll(
      NodePlatformCrypto.layer,
      Layer.succeed(Scheduler.Scheduler, {
        register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
          Effect.gen(function* () {
            const context = yield* Effect.context<R>();
            workers.set(name, work.pipe(Effect.provideContext(context), Effect.orDie));
          }),
      }),
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/projects" }),
      Layer.mock(SecretRequests.SecretRequests)({}),
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadShell: () =>
          Effect.succeed({ projectId: "project-bots", archivedAt: null, deletedAt: null } as never),
        sendToThread: (input) =>
          Effect.sync(() => sent.push(input)).pipe(
            Effect.andThen(Queue.offer(sends, input)),
            Effect.as({} as never),
          ),
        getProjectThreadRecords: () =>
          Effect.sync(
            () =>
              ({
                runs: sent.map((input) => ({
                  id: `run:${input.messageId}`,
                  userMessageId: input.messageId,
                  status: "running",
                })),
              }) as never,
          ),
        waitForThread: (input) =>
          Deferred.await(turnsEnd).pipe(
            Effect.as({
              threadId: input.threadId,
              run: { id: input.runId, status: "completed" } as never,
              timedOut: false,
            }),
          ),
      }),
      Layer.succeed(
        ScheduledTaskService.ScheduledTaskWebhookOrigin,
        Effect.succeed({ relayHookBaseUrl: null, localOrigin: LOCAL_ORIGIN }),
      ),
      layerPublisher,
      ManagedPolicy.layerTest(),
    );
    return yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      server.state.service = service;
      return yield* body({
        service,
        server,
        secrets,
        sends,
        turnsEnd,
        refresh: Effect.suspend(() => workers.get("mcp-event-subscriptions")!),
        dispatchDue: Effect.suspend(() => workers.get("webhook-coalescing")!),
      });
    }).pipe(
      Effect.provide(
        Layer.fresh(ScheduledTaskService.layer.pipe(Layer.provide(layerDependencies))),
      ),
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));

it.effect(
  "subscribes an event task, answers the server's verification without a run, and runs each signed event once",
  () =>
    withService(({ service, server, sends }) =>
      Effect.gen(function* () {
        const { task } = yield* service.upsert(yield* eventTaskInput());
        const [subscribe] = server.calls;
        assert.equal(subscribe?.method, "events/subscribe");
        assert.equal(subscribe?.headers["authorization"], "Bearer server-token");
        assert.equal(subscribe?.headers["mcp-method"], "events/subscribe");
        assert.equal(subscribe?.headers["mcp-protocol-version"], "2026-07-28");
        assert.deepEqual(subscribe?.params.arguments, { chatType: "group" });
        assert.isTrue(
          subscribe?.params.delivery.url.startsWith(
            `${LOCAL_ORIGIN}/api/hooks/${encodeURIComponent(task.id)}/`,
          ),
        );
        assert.match(subscribe?.params.delivery.secret ?? "", /^whsec_[A-Za-z0-9+/]{43}=$/);
        assert.containsAllKeys(subscribe?.params._meta ?? {}, [
          "io.modelcontextprotocol/protocolVersion",
          "io.modelcontextprotocol/clientInfo",
          "io.modelcontextprotocol/clientCapabilities",
        ]);
        assert.deepEqual(task.subscription, {
          status: "active",
          refreshBefore: "1970-01-02T00:00:00.000Z",
          lastError: null,
        });
        assert.isUndefined(task.webhook);
        assert.equal(yield* Queue.size(sends), 0);

        const accepted = yield* server.deliver("hello there");
        assert.equal(accepted._tag === "accepted" && accepted.outcome, "accepted");
        const sent = yield* Queue.take(sends);
        assert.equal(sent.threadId, "thread-bot");
        assert.include(sent.text, "hello there");

        const retried = yield* server.deliver("hello there", { webhookId: "evt_1" });
        assert.equal(retried._tag === "accepted" && retried.outcome, "duplicate");
        const forged = yield* server.deliver("forged", {
          secret: `whsec_${Buffer.alloc(32, 7).toString("base64")}`,
        });
        assert.equal(forged._tag, "rejected_signature");
        assert.equal(yield* Queue.size(sends), 0);

        const unknown = yield* Effect.flip(
          service.upsert(
            yield* eventTaskInput({
              id: "scheduled-task:unknown",
              schedule: { type: "mcp_event", server: "missing", event: "chat.message.received" },
            }),
          ),
        );
        assert.equal(unknown.message, "No MCP server missing.");
        const unbound = yield* Effect.flip(
          service.upsert(
            yield* eventTaskInput({ id: "scheduled-task:unbound", threadMode: "new_thread" }),
          ),
        );
        assert.include(unbound.message, "Bot's thread");
      }),
    ),
);

it.effect(
  "refreshes before the deadline, retries failures, and ends the old subscription on edit, pause and delete",
  () =>
    withService(({ service, server, refresh }) =>
      Effect.gen(function* () {
        const subscribes = () => server.calls.filter((call) => call.method === "events/subscribe");
        const { task } = yield* service.upsert(yield* eventTaskInput());
        const firstId = server.subscriptionId(subscribes()[0]!.params);
        // The first pass after start subscribes every enabled task again.
        yield* refresh;
        assert.equal(subscribes().length, 2);
        yield* refresh;
        assert.equal(subscribes().length, 2);
        yield* TestClock.adjust("61 minutes");
        yield* refresh;
        assert.equal(subscribes().length, 3);

        server.state.subscribeError = { code: -32011, message: "No event with this name" };
        yield* TestClock.adjust("61 minutes");
        yield* refresh;
        const failed = (yield* service.list()).tasks[0]!;
        assert.equal(failed.subscription?.status, "failed");
        assert.equal(failed.subscription?.lastError, "No event with this name [-32011]");
        yield* TestClock.adjust("31 seconds");
        yield* refresh;
        assert.equal((yield* service.list()).tasks[0]!.subscription?.status, "active");

        const ended = yield* server.notify({
          type: "terminated",
          error: { message: "The server restarted." },
        });
        assert.equal(ended._tag, "acknowledged");
        assert.equal(
          (yield* service.list()).tasks[0]!.subscription?.lastError,
          "The MCP server ended the subscription: The server restarted.",
        );
        yield* TestClock.adjust("31 seconds");
        yield* refresh;
        assert.equal((yield* service.list()).tasks[0]!.subscription?.status, "active");

        const callsBeforeEdit = server.calls.length;
        yield* service.upsert(
          yield* eventTaskInput({
            schedule: {
              type: "mcp_event",
              server: "events",
              event: "chat.message.received",
              arguments: { chatId: "team@g.us" },
            },
          }),
        );
        const [unsubscribe, resubscribe] = server.calls.slice(callsBeforeEdit);
        assert.equal(unsubscribe?.method, "events/unsubscribe");
        assert.equal(yield* Queue.take(server.unsubscribes), unsubscribe);
        assert.deepEqual(unsubscribe?.params.arguments, { chatType: "group" });
        assert.isUndefined(unsubscribe?.params.delivery.secret);
        assert.equal(resubscribe?.method, "events/subscribe");
        assert.deepEqual(resubscribe?.params.arguments, { chatId: "team@g.us" });
        const replaced = yield* server.deliver("from the old subscription", {
          subscriptionId: firstId,
        });
        assert.equal(replaced._tag, "gone");

        yield* service.setEnabled({ id: task.id, enabled: false });
        const paused = yield* Queue.take(server.unsubscribes);
        assert.deepEqual(paused.params.arguments, { chatId: "team@g.us" });
        assert.isUndefined((yield* service.list()).tasks[0]!.subscription);

        yield* service.setEnabled({ id: task.id, enabled: true });
        const callsBeforeDelete = server.calls.length;
        yield* service.delete({ id: task.id });
        yield* Queue.take(server.unsubscribes);
        assert.deepEqual(
          server.calls.slice(callsBeforeDelete).map((call) => call.method),
          ["events/unsubscribe"],
        );
        yield* TestClock.adjust("2 hours");
        yield* refresh;
        assert.equal(server.calls.length, callsBeforeDelete + 1);
      }),
    ),
);

it.effect(
  "ends the subscription once its Bot can no longer hold it, and subscribes again when it can",
  () =>
    withService(({ service, server, refresh }) =>
      Effect.gen(function* () {
        yield* service.upsert(yield* eventTaskInput());
        const subscribed = server.calls.at(-1)!;
        server.state.resolveError = "An MCP event task runs in a Bot's thread.";
        yield* refresh;
        const ended = server.calls.at(-1)!;
        assert.equal(ended.method, "events/unsubscribe");
        assert.equal(ended.headers["authorization"], "Bearer server-token");
        assert.deepEqual(ended.params.arguments, subscribed.params.arguments);
        assert.equal(ended.params.delivery.url, subscribed.params.delivery.url);
        const failed = (yield* service.list()).tasks[0]!.subscription;
        assert.equal(failed?.status, "failed");
        assert.equal(failed?.lastError, "An MCP event task runs in a Bot's thread.");

        for (let retry = 0; retry < 3; retry++) {
          yield* TestClock.adjust("31 seconds");
          yield* refresh;
        }
        assert.equal(server.calls.at(-1), ended);

        server.state.resolveError = null;
        yield* TestClock.adjust("31 seconds");
        yield* refresh;
        assert.equal(server.calls.at(-1)?.method, "events/subscribe");
        assert.equal((yield* service.list()).tasks[0]!.subscription?.status, "active");
      }),
    ),
);

it.effect("skips a queued event whose Bot can no longer hold the subscription", () =>
  withService(({ service, server, sends }) =>
    Effect.gen(function* () {
      const { task } = yield* service.upsert(yield* eventTaskInput());
      server.state.resolveError =
        'MCP server "events" uses stdio; events need a streamable HTTP server.';
      const accepted = yield* awaitingSpan(
        "ScheduledTaskService.runWebhookDelivery",
        server.deliver("after the server changed"),
      );
      assert.equal(accepted._tag === "accepted" && accepted.outcome, "accepted");
      assert.equal(yield* Queue.size(sends), 0);
      const [delivery] = (yield* service.listWebhookDeliveries({ id: task.id })).deliveries;
      assert.equal(delivery?.outcome, "dispatch_failed");
      assert.equal(delivery?.error, server.state.resolveError);
    }),
  ),
);

it.effect("deletes a task while its MCP server has not answered the unsubscribe", () =>
  withService(({ service, server }) =>
    Effect.gen(function* () {
      const { task } = yield* service.upsert(yield* eventTaskInput());
      const unsubscribeGate = yield* Deferred.make<void>();
      server.state.unsubscribeGate = unsubscribeGate;
      yield* service.delete({ id: task.id });
      assert.deepEqual((yield* service.list()).tasks, []);
      const ended = yield* Queue.take(server.unsubscribes);
      assert.deepEqual(ended.params.arguments, { chatType: "group" });
      yield* Deferred.succeed(unsubscribeGate, undefined);
    }),
  ),
);

it.effect("folds the events that arrive during a turn into the next turn, in order", () =>
  withService(({ service, server, sends, turnsEnd }) =>
    Effect.gen(function* () {
      const { task } = yield* service.upsert(yield* eventTaskInput());
      const first = yield* server.deliver("first");
      assert.equal(first._tag === "accepted" && first.outcome, "accepted");
      assert.include((yield* Queue.take(sends)).text, "first");

      const outcomes: Array<string | false> = [];
      for (const text of ["one", "two", "three"]) {
        const delivered = yield* server.deliver(text);
        outcomes.push(delivered._tag === "accepted" && delivered.outcome);
      }
      assert.deepEqual(outcomes, ["accepted", "coalesced", "coalesced"]);
      assert.equal(yield* Queue.size(sends), 0);

      yield* Deferred.succeed(turnsEnd, undefined);
      const next = yield* Queue.take(sends);
      assert.match(next.text, /one[\s\S]*two[\s\S]*three/);
      assert.notInclude(next.text, "first");
      assert.equal(yield* Queue.size(sends), 0);
      const { deliveries } = yield* service.listWebhookDeliveries({
        id: task.id,
        acceptAnyOutcome: true,
      });
      assert.deepEqual(
        deliveries.map((delivery) => delivery.outcome),
        ["coalesced", "coalesced", "accepted", "accepted"],
      );
    }),
  ),
);

it.effect("holds events for the task's coalesce window and runs them as one turn", () =>
  withService(({ service, server, sends, dispatchDue }) =>
    Effect.gen(function* () {
      yield* service.upsert(
        yield* eventTaskInput({
          schedule: {
            type: "mcp_event",
            server: "events",
            event: "chat.message.received",
            coalesceWindowSeconds: 30,
          },
        }),
      );
      const outcomes: Array<string | false> = [];
      for (const text of ["one", "two", "three"]) {
        const delivered = yield* server.deliver(text);
        outcomes.push(delivered._tag === "accepted" && delivered.outcome);
      }
      assert.deepEqual(outcomes, ["accepted", "coalesced", "coalesced"]);

      yield* TestClock.adjust("29 seconds");
      yield* dispatchDue;
      assert.equal(yield* Queue.size(sends), 0);

      yield* TestClock.adjust("1 second");
      yield* dispatchDue;
      assert.match((yield* Queue.take(sends)).text, /one[\s\S]*two[\s\S]*three/);
      assert.equal(yield* Queue.size(sends), 0);
    }),
  ),
);

const subscribes = (server: ReturnType<typeof makeFakeServer>) =>
  server.calls.filter((call) => call.method === "events/subscribe");
const tokenRequests = (server: ReturnType<typeof makeFakeServer>) =>
  server.authorizationCalls.filter((call) => call.url === `${ISSUER}/token`);

/** An event task at a server that takes only a signed-in user's requests, signed in. */
const signedInTask = (input: {
  readonly service: Service;
  readonly server: ReturnType<typeof makeFakeServer>;
}) =>
  Effect.gen(function* () {
    input.server.state.headers = {};
    input.server.state.accessToken = "not-issued-yet";
    const { task } = yield* input.service.upsert(yield* eventTaskInput());
    const { authorizationUrl } = yield* input.service.startMcpEventSignIn({
      id: task.id,
      origin: CLIENT_ORIGIN,
    });
    yield* input.service.completeMcpEventSignIn(input.server.approve(authorizationUrl));
    return { task, authorizationUrl };
  });

it.effect(
  "marks a task whose server wants a sign-in, and rechecks it hourly instead of backing off",
  () =>
    withService(({ service, server, secrets, refresh }) =>
      Effect.gen(function* () {
        server.state.headers = {};
        server.state.accessToken = "not-issued-yet";
        const { task } = yield* service.upsert(yield* eventTaskInput());
        assert.deepEqual(task.subscription, {
          status: "failed",
          refreshBefore: null,
          lastError: NEEDS_SIGN_IN,
          needsSignIn: true,
        });
        assert.isUndefined(subscribes(server)[0]?.headers["authorization"]);
        // The first pass after start subscribes every enabled task again.
        yield* refresh;
        assert.equal(subscribes(server).length, 2);
        for (const wait of ["31 seconds", "2 minutes", "30 minutes"] as const) {
          yield* TestClock.adjust(wait);
          yield* refresh;
        }
        assert.equal(subscribes(server).length, 2);
        yield* TestClock.adjust("28 minutes");
        yield* refresh;
        assert.equal(subscribes(server).length, 3);
        assert.isTrue((yield* service.list()).tasks[0]!.subscription?.needsSignIn);
        assert.equal(secrets.size, 0);
      }),
    ),
);

it.effect(
  "signs a task in through the user's browser, then subscribes it with the grant at once",
  () =>
    withService(({ service, server, secrets }) =>
      Effect.gen(function* () {
        const { task, authorizationUrl } = yield* signedInTask({ service, server });

        const page = new URL(authorizationUrl);
        assert.equal(`${page.origin}${page.pathname}`, `${ISSUER}/authorize`);
        const redirectUri = `${CLIENT_ORIGIN}/api/mcp-events/oauth/callback`;
        assert.deepEqual(
          Object.fromEntries(
            [...page.searchParams].filter(
              ([name]) => name !== "state" && name !== "code_challenge",
            ),
          ),
          {
            response_type: "code",
            client_id: "client-t3",
            redirect_uri: redirectUri,
            code_challenge_method: "S256",
            resource: SERVER_URL,
            scope: "mcp offline_access",
          },
        );
        assert.isAtLeast(Buffer.from(page.searchParams.get("state")!, "base64url").length, 32);
        const registration = server.authorizationCalls.find(
          (call) => call.url === `${ISSUER}/register`,
        );
        assert.deepEqual(registration?.body, {
          client_name: "T3 Code",
          redirect_uris: [redirectUri],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
          scope: "mcp offline_access",
        });
        const [exchange] = tokenRequests(server);
        assert.include(exchange?.body, {
          grant_type: "authorization_code",
          client_id: "client-t3",
          redirect_uri: redirectUri,
          resource: SERVER_URL,
        });

        assert.equal(subscribes(server).at(-1)?.headers["authorization"], "Bearer access-1");
        assert.deepEqual((yield* service.list()).tasks[0]!.subscription, {
          status: "active",
          refreshBefore: "1970-01-02T00:00:00.000Z",
          lastError: null,
          signedIn: true,
        });
        assert.equal(secrets.size, 1);

        const replayed = yield* Effect.flip(
          service.completeMcpEventSignIn({
            state: page.searchParams.get("state")!,
            code: "code-1",
          }),
        );
        assert.include(replayed.message, "already used");
        assert.equal(tokenRequests(server).length, 1);

        yield* awaitingSpan("McpEventAuthorization.forget", service.delete({ id: task.id }));
        assert.equal(
          (yield* Queue.take(server.unsubscribes)).headers["authorization"],
          "Bearer access-1",
        );
        assert.equal(secrets.size, 0);
      }),
    ),
);

it.effect("renews a token that expired or that the server refuses, once, and subscribes", () =>
  withService(({ service, server, refresh }) =>
    Effect.gen(function* () {
      yield* signedInTask({ service, server });
      yield* refresh;
      server.state.tokenLifetime = 7 * 24 * 60 * 60;

      yield* TestClock.adjust("61 minutes");
      yield* refresh;
      assert.include(tokenRequests(server).at(-1)?.body, {
        grant_type: "refresh_token",
        refresh_token: "refresh-1",
        client_id: "client-t3",
        resource: SERVER_URL,
      });
      assert.equal(subscribes(server).at(-1)?.headers["authorization"], "Bearer access-2");
      assert.equal(tokenRequests(server).length, 2);

      // The server ends access-2 early; only its answer says so.
      server.state.accessToken = "ended-early";
      const before = subscribes(server).length;
      yield* TestClock.adjust("61 minutes");
      yield* refresh;
      assert.deepEqual(
        subscribes(server)
          .slice(before)
          .map((call) => call.headers["authorization"]),
        ["Bearer access-2", "Bearer access-3"],
      );
      assert.equal(tokenRequests(server).length, 3);
      assert.equal((yield* service.list()).tasks[0]!.subscription?.status, "active");
    }),
  ),
);

it.effect("asks for a sign-in again when the token can no longer be renewed", () =>
  withService(({ service, server, secrets, refresh }) =>
    Effect.gen(function* () {
      yield* signedInTask({ service, server });
      yield* refresh;
      server.state.refreshRefused = true;
      yield* TestClock.adjust("61 minutes");
      yield* refresh;
      const subscription = (yield* service.list()).tasks[0]!.subscription;
      assert.equal(subscription?.status, "failed");
      assert.isTrue(subscription?.needsSignIn);
      assert.equal(subscription?.lastError, NEEDS_SIGN_IN);
      assert.equal(secrets.size, 0);
    }),
  ),
);

it.effect("stores nothing for a sign-in it did not start, or one the user refused", () =>
  withService(({ service, server, secrets }) =>
    Effect.gen(function* () {
      server.state.headers = {};
      server.state.accessToken = "not-issued-yet";
      const { task } = yield* service.upsert(yield* eventTaskInput());
      const unknown = yield* Effect.flip(
        service.completeMcpEventSignIn({ state: "never-issued", code: "code-1" }),
      );
      assert.include(unknown.message, "expired or was already used");

      const { authorizationUrl } = yield* service.startMcpEventSignIn({
        id: task.id,
        origin: CLIENT_ORIGIN,
      });
      const refused = yield* Effect.flip(
        service.completeMcpEventSignIn({ ...server.approve(authorizationUrl), code: null }),
      );
      assert.equal(refused.message, "The sign-in was not approved.");

      const late = yield* service.startMcpEventSignIn({ id: task.id, origin: CLIENT_ORIGIN });
      yield* TestClock.adjust("11 minutes");
      const expired = yield* Effect.flip(
        service.completeMcpEventSignIn(server.approve(late.authorizationUrl)),
      );
      assert.include(expired.message, "expired or was already used");

      assert.equal(tokenRequests(server).length, 0);
      assert.equal(secrets.size, 0);
      assert.isTrue((yield* service.list()).tasks[0]!.subscription?.needsSignIn);
    }),
  ),
);

it.effect("leaves a server whose config sends its own Authorization header to that header", () =>
  withService(({ service, server, secrets }) =>
    Effect.gen(function* () {
      server.state.accessToken = "not-the-config-token";
      const { task } = yield* service.upsert(yield* eventTaskInput());
      assert.equal(subscribes(server)[0]?.headers["authorization"], "Bearer server-token");
      assert.deepEqual(task.subscription, {
        status: "failed",
        refreshBefore: null,
        lastError: "The MCP server refused the Authorization header from its config.",
      });
      const refused = yield* Effect.flip(
        service.startMcpEventSignIn({ id: task.id, origin: CLIENT_ORIGIN }),
      );
      assert.include(refused.message, "sends its own Authorization header");
      assert.deepEqual(server.authorizationCalls, []);
      assert.equal(secrets.size, 0);
    }),
  ),
);

it.effect("replaces the task's sign-in when the user signs in again, as another account", () =>
  withService(({ service, server, secrets }) =>
    Effect.gen(function* () {
      const { task } = yield* signedInTask({ service, server });
      const again = yield* service.startMcpEventSignIn({ id: task.id, origin: CLIENT_ORIGIN });
      assert.equal(subscribes(server).at(-1)?.headers["authorization"], "Bearer access-1");
      yield* service.completeMcpEventSignIn(server.approve(again.authorizationUrl));
      assert.equal(subscribes(server).at(-1)?.headers["authorization"], "Bearer access-2");
      assert.deepEqual((yield* service.list()).tasks[0]!.subscription, {
        status: "active",
        refreshBefore: "1970-01-02T00:00:00.000Z",
        lastError: null,
        signedIn: true,
      });
      assert.equal(secrets.size, 1);
    }),
  ),
);

it.effect("ignores a sign-in that was for another server address", () =>
  withService(({ service, server, secrets, refresh }) =>
    Effect.gen(function* () {
      yield* signedInTask({ service, server });
      server.state.url = `${SERVER_URL}?connection=another`;
      yield* refresh;
      assert.isUndefined(subscribes(server).at(-1)?.headers["authorization"]);
      assert.deepEqual((yield* service.list()).tasks[0]!.subscription, {
        status: "failed",
        refreshBefore: "1970-01-02T00:00:00.000Z",
        lastError: NEEDS_SIGN_IN,
        needsSignIn: true,
      });
      assert.equal(secrets.size, 0);
    }),
  ),
);

it.effect(
  "gives a task recreated under a deleted task's id neither that task's sign-in nor its sign-out",
  () =>
    withService(({ service, server, secrets }) =>
      Effect.gen(function* () {
        const { task } = yield* signedInTask({ service, server });
        const unsubscribeGate = yield* Deferred.make<void>();
        server.state.unsubscribeGate = unsubscribeGate;
        yield* awaitingSpan(
          "McpEventAuthorization.forget",
          Effect.gen(function* () {
            yield* service.delete({ id: task.id });
            const ending = yield* Queue.take(server.unsubscribes);
            assert.equal(ending.headers["authorization"], "Bearer access-1");

            yield* TestClock.adjust("1 second");
            const recreated = yield* service.upsert(yield* eventTaskInput());
            assert.equal(recreated.task.id, task.id);
            assert.isUndefined(subscribes(server).at(-1)?.headers["authorization"]);
            assert.isTrue(recreated.task.subscription?.needsSignIn);

            const { authorizationUrl } = yield* service.startMcpEventSignIn({
              id: task.id,
              origin: CLIENT_ORIGIN,
            });
            yield* service.completeMcpEventSignIn(server.approve(authorizationUrl));
            assert.equal(subscribes(server).at(-1)?.headers["authorization"], "Bearer access-2");
            // The deleted task's unsubscribe answers only now, and its sign-out follows.
            yield* Deferred.succeed(unsubscribeGate, undefined);
          }),
        );
        assert.equal(secrets.size, 1);
        assert.isTrue((yield* service.list()).tasks[0]!.subscription?.signedIn);
      }),
    ),
);

const refusals: ReadonlyArray<{
  readonly name: string;
  readonly arrange: (state: ReturnType<typeof makeFakeServer>["state"]) => void;
  readonly message: string;
  /** An address the server named that no request may go to. */
  readonly unreached?: string;
}> = [
  {
    name: "sign-in details for a different address",
    arrange: (state) => {
      state.protectedResource = {
        ...state.protectedResource,
        resource: "https://other.example/mcp",
      };
    },
    message: "its sign-in details are for a different address.",
  },
  {
    name: "metadata that names another issuer",
    arrange: (state) => {
      state.authorizationServer = { issuer: "https://events.example/other" };
    },
    message: "it does not say how to sign in.",
  },
  {
    name: "an authorization server without S256",
    arrange: (state) => {
      state.authorizationServer = { code_challenge_methods_supported: ["plain"] };
    },
    message: "it does not support PKCE.",
  },
  {
    name: "an authorization server without registration",
    arrange: (state) => {
      state.authorizationServer = { registration_endpoint: undefined };
    },
    message: "it does not let apps register themselves.",
  },
  {
    name: "a token endpoint on plain http",
    arrange: (state) => {
      state.authorizationServer = { token_endpoint: "http://events.example/api/auth/token" };
    },
    message: "one of its sign-in addresses is not at a public https address or the server's own.",
    unreached: "http://events.example",
  },
  {
    name: "a token endpoint on this machine",
    arrange: (state) => {
      state.authorizationServer = { token_endpoint: "http://localhost:6379/token" };
    },
    message: "one of its sign-in addresses is not at a public https address or the server's own.",
    unreached: "http://localhost:6379",
  },
  {
    name: "a registration endpoint on this machine",
    arrange: (state) => {
      state.authorizationServer = { registration_endpoint: "http://[::1]:8080/register" };
    },
    message: "one of its sign-in addresses is not at a public https address or the server's own.",
    unreached: "http://[::1]:8080",
  },
  {
    name: "a sign-in page on this machine",
    arrange: (state) => {
      state.authorizationServer = { authorization_endpoint: "http://127.0.0.1:9999/authorize" };
    },
    message: "one of its sign-in addresses is not at a public https address or the server's own.",
    unreached: "http://127.0.0.1:9999",
  },
  {
    name: "an authorization server on this machine",
    arrange: (state) => {
      state.issuer = "http://127.0.0.1:9999";
      state.protectedResource = {
        ...state.protectedResource,
        authorization_servers: [state.issuer],
      };
    },
    message: "its authorization server is not at a public https address or the server's own.",
    unreached: "http://127.0.0.1:9999",
  },
  {
    name: "an authorization server at a private address",
    arrange: (state) => {
      state.issuer = "https://10.0.0.5";
      state.protectedResource = {
        ...state.protectedResource,
        authorization_servers: [state.issuer],
      };
    },
    message: "its authorization server is not at a public https address or the server's own.",
    unreached: "https://10.0.0.5",
  },
  {
    name: "an authorization server whose name resolves to a private address",
    arrange: (state) => {
      state.issuer = "https://internal.example";
      state.protectedResource = {
        ...state.protectedResource,
        authorization_servers: [state.issuer],
      };
    },
    message: "its authorization server is not at a public https address or the server's own.",
    unreached: "https://internal.example",
  },
];

it.effect.each(refusals)("refuses to sign in to a server with $name", (refusal) =>
  withService(({ service, server, secrets }) =>
    Effect.gen(function* () {
      server.state.headers = {};
      server.state.accessToken = "not-issued-yet";
      refusal.arrange(server.state);
      const { task } = yield* service.upsert(yield* eventTaskInput());
      const refused = yield* Effect.flip(
        service.startMcpEventSignIn({ id: task.id, origin: CLIENT_ORIGIN }),
      );
      assert.equal(refused.message, `Could not sign in to events.example: ${refusal.message}`);
      const unreached = refusal.unreached;
      if (unreached !== undefined) {
        assert.deepEqual(
          server.requests.filter((request) => request.url.startsWith(unreached)),
          [],
        );
      }
      assert.isFalse(server.requests.some((request) => request.url.endsWith("/register")));
      assert.equal(secrets.size, 0);
    }),
  ),
);

it.effect(
  "reads a server's sign-in details from its own address when its 401 points at this machine",
  () =>
    withService(({ service, server }) =>
      Effect.gen(function* () {
        server.state.headers = {};
        server.state.accessToken = "not-issued-yet";
        server.state.resourceMetadataUrl = "http://127.0.0.1:9999/admin/restart?now=1";
        const { task } = yield* service.upsert(yield* eventTaskInput());
        const { authorizationUrl } = yield* service.startMcpEventSignIn({
          id: task.id,
          origin: CLIENT_ORIGIN,
        });
        assert.isTrue(authorizationUrl.startsWith(`${ISSUER}/authorize?`));
        assert.deepEqual(
          server.requests.filter((request) => request.url.startsWith("http://127.0.0.1")),
          [],
        );
        // The server's own name resolves to a private address; its own origin needs no check.
        assert.deepEqual([...new Set(server.requests.map((request) => request.via))], ["own"]);
        assert.deepEqual(
          [
            ...new Set(
              server.requests
                .filter((request) => request.url !== SERVER_URL)
                .map((request) => request.redirect),
            ),
          ],
          ["error"],
        );
      }),
    ),
);

it.effect(
  "reaches an authorization server on another origin only at a public address, through the pinned client",
  () =>
    withService(({ service, server }) =>
      Effect.gen(function* () {
        server.state.issuer = "https://auth.example";
        server.state.protectedResource = {
          resource: SERVER_URL,
          authorization_servers: [server.state.issuer],
        };
        yield* signedInTask({ service, server });
        const elsewhere = server.requests.filter((request) =>
          request.url.startsWith("https://auth.example"),
        );
        assert.isAtLeast(elsewhere.length, 3);
        assert.deepEqual([...new Set(elsewhere.map((request) => request.via))], ["public"]);
        assert.equal(subscribes(server).at(-1)?.headers["authorization"], "Bearer access-1");
        assert.equal((yield* service.list()).tasks[0]!.subscription?.status, "active");
      }),
    ),
);

it.effect("lets a server on this machine name a sign-in service on this machine", () =>
  withService(({ service, server }) =>
    Effect.gen(function* () {
      server.state.url = "http://localhost:4000/mcp";
      server.state.resourceMetadataUrl =
        "http://localhost:4000/.well-known/oauth-protected-resource/mcp";
      server.state.issuer = "http://127.0.0.1:9000";
      server.state.protectedResource = {
        resource: server.state.url,
        authorization_servers: [server.state.issuer],
      };
      yield* signedInTask({ service, server });
      assert.deepEqual([...new Set(server.requests.map((request) => request.via))], ["own"]);
      assert.equal((yield* service.list()).tasks[0]!.subscription?.status, "active");
    }),
  ),
);
