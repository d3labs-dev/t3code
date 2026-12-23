// oxlint-disable-next-line effecttsgo/node-builtin-import -- Node's HMAC signs as an outside MCP server would.
import * as NodeCrypto from "node:crypto";

import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { ScheduledTaskUpsertInput } from "@t3tools/contracts/scheduledTask";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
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
import * as McpClientOAuth from "../mcp/McpClientOAuth.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpEventClient from "./McpEventClient.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";

type Service = ScheduledTaskService.ScheduledTaskService["Service"];
type SendInput = Parameters<
  ThreadManagementService.ThreadManagementService["Service"]["sendToThread"]
>[0];

const decodeUpsertInput = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);
const SERVER_URL = "https://events.example/mcp";
const LOCAL_ORIGIN = "http://127.0.0.1:4100";
const ISSUER = "https://events.example/api/auth";
const RESOURCE_METADATA_URL =
  "https://events.example/.well-known/oauth-protected-resource/mcp?elicitation_mode=model";
const RUNS_AS_COMMAND =
  'MCP server "events" runs as a command; events need a streamable HTTP server.';
const NEEDS_SIGN_IN =
  "Sign in to events so this task can receive its events (Settings → Scheduled tasks).";

const eventTaskInput = (overrides: Record<string, unknown> = {}) =>
  decodeUpsertInput({
    id: "scheduled-task:events",
    title: "Group messages",
    prompt: "Answer the new group messages.",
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
  const state = {
    service: undefined as Service | undefined,
    /** Where Settings → Tools says the server is, and how it runs. */
    url: SERVER_URL,
    transport: "http" as "http" | "stdio",
    /** Where the server's 401 says its sign-in details are. */
    resourceMetadataUrl: RESOURCE_METADATA_URL,
    protectedResource: { resource: SERVER_URL, authorization_servers: [ISSUER] } as Record<
      string,
      unknown
    >,
    /** Where the authorization server is, and what its metadata says in place of the usual. */
    issuer: ISSUER,
    authorizationServer: {} as Record<string, unknown>,
    /** What the server's config sends with every request. */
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
    url: string,
    text: string,
  ): { readonly status: number; readonly body: unknown } | undefined => {
    const server = new URL(state.url);
    const issuer = new URL(state.issuer);
    const issuerPath = issuer.pathname === "/" ? "" : issuer.pathname;
    if (
      url === state.resourceMetadataUrl ||
      url === `${server.origin}/.well-known/oauth-protected-resource${server.pathname}`
    ) {
      authorizationCalls.push({ url, body: {} });
      return { status: 200, body: state.protectedResource };
    }
    if (url === `${issuer.origin}/.well-known/oauth-authorization-server${issuerPath}`) {
      authorizationCalls.push({ url, body: {} });
      return {
        status: 200,
        body: {
          issuer: state.issuer,
          authorization_endpoint: `${state.issuer}/authorize`,
          token_endpoint: `${state.issuer}/token`,
          registration_endpoint: `${state.issuer}/register`,
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
          ...state.authorizationServer,
        },
      };
    }
    if (url === `${state.issuer}/register`) {
      const body = JSON.parse(text) as { readonly redirect_uris: ReadonlyArray<string> };
      authorizationCalls.push({ url, body });
      // As Executor: plain HTTP redirects only to this machine (RFC 8252).
      const refused = body.redirect_uris.find((uri) => {
        const redirect = new URL(uri);
        return (
          redirect.protocol === "http:" &&
          !["127.0.0.1", "[::1]", "localhost"].includes(redirect.hostname)
        );
      });
      return refused === undefined
        ? { status: 201, body: { client_id: "client-t3" } }
        : { status: 400, body: { error: "invalid_redirect_uri" } };
    }
    if (url === `${state.issuer}/token`) {
      const form = Object.fromEntries(new URLSearchParams(text));
      authorizationCalls.push({ url, body: form });
      if (form.grant_type === "refresh_token") {
        return state.refreshRefused || form.refresh_token !== `refresh-${state.issuedTokens}`
          ? { status: 400, body: { error: "invalid_grant" } }
          : { status: 200, body: issueToken() };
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
        ? { status: 200, body: issueToken() }
        : { status: 400, body: { error: "invalid_grant" } };
    }
    return undefined;
  };

  /** The authorization server and the MCP server's metadata, as `fetch` reaches them. */
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const answer = authorize(request.url, await request.text());
    return new Response(JSON.stringify(answer?.body ?? { error: "not_found" }), {
      status: answer?.status ?? 404,
      headers: { "content-type": "application/json" },
    });
  };

  /** The user approves the sign-in page; this is the address their browser then lands on. */
  const approve = (authorizationUrl: string) => {
    const page = new URL(authorizationUrl);
    state.approvals += 1;
    const code = `code-${state.approvals}`;
    state.codes.set(code, page.searchParams.get("code_challenge")!);
    const landed = new URL(page.searchParams.get("redirect_uri")!);
    landed.searchParams.set("code", code);
    landed.searchParams.set("state", page.searchParams.get("state")!);
    return landed.href;
  };

  /** The MCP server itself, as T3's subscribe requests reach it. */
  const client = HttpClient.make((request) =>
    Effect.gen(function* () {
      const text =
        request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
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
    unsubscribes,
    state,
    client,
    fetch,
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
    const settings: ServerSettings.ServerSettingsService["Service"]["getSettings"] = Effect.sync(
      () => ({
        ...DEFAULT_SERVER_SETTINGS,
        mcpServers: {
          events: {
            enabled: true,
            transport:
              server.state.transport === "stdio"
                ? { type: "stdio", command: "events", args: [], env: [] }
                : {
                    type: "http",
                    url: server.state.url,
                    headers: Object.entries(server.state.headers).map(([name, value]) => ({
                      name,
                      value,
                      sensitive: true,
                    })),
                  },
          },
        },
      }),
    );
    const layerPublisher = Layer.effect(
      ScheduledTaskService.ScheduledTaskMcpEventPublisher,
      McpEventClient.make(),
    ).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(HttpClient.HttpClient, server.client),
          Layer.mock(ServerSettings.ServerSettingsService)({ getSettings: settings }),
          McpClientOAuth.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                NodePlatformCrypto.layer,
                FetchHttpClient.layer,
                Layer.mock(ServerSecretStore.ServerSecretStore)({
                  get: (name) => Effect.sync(() => Option.fromUndefinedOr(secrets.get(name))),
                  set: (name, value) => Effect.sync(() => void secrets.set(name, value)),
                  remove: (name) => Effect.sync(() => void secrets.delete(name)),
                }),
              ),
            ),
          ),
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
      // McpClientOAuth reaches the authorization server through fetch.
      Effect.provideService(FetchHttpClient.Fetch, server.fetch),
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
        assert.equal(
          unknown.message,
          `"missing" is not one of this project's servers in Settings → Tools, or it is turned off.`,
        );
        const unbound = yield* Effect.flip(
          service.upsert(
            yield* eventTaskInput({ id: "scheduled-task:unbound", threadMode: "new_thread" }),
          ),
        );
        assert.include(unbound.message, "Create it from a thread");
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
  "ends the subscription once its server can no longer hold it, and subscribes again when it can",
  () =>
    withService(({ service, server, refresh }) =>
      Effect.gen(function* () {
        yield* service.upsert(yield* eventTaskInput());
        const subscribed = server.calls.at(-1)!;
        server.state.transport = "stdio";
        yield* refresh;
        const ended = server.calls.at(-1)!;
        assert.equal(ended.method, "events/unsubscribe");
        assert.equal(ended.headers["authorization"], "Bearer server-token");
        assert.deepEqual(ended.params.arguments, subscribed.params.arguments);
        assert.equal(ended.params.delivery.url, subscribed.params.delivery.url);
        const failed = (yield* service.list()).tasks[0]!.subscription;
        assert.equal(failed?.status, "failed");
        assert.equal(failed?.lastError, RUNS_AS_COMMAND);

        for (let retry = 0; retry < 3; retry++) {
          yield* TestClock.adjust("31 seconds");
          yield* refresh;
        }
        assert.equal(server.calls.at(-1), ended);

        server.state.transport = "http";
        yield* TestClock.adjust("31 seconds");
        yield* refresh;
        assert.equal(server.calls.at(-1)?.method, "events/subscribe");
        assert.equal((yield* service.list()).tasks[0]!.subscription?.status, "active");
      }),
    ),
);

it.effect("skips a queued event whose server can no longer hold the subscription", () =>
  withService(({ service, server, sends }) =>
    Effect.gen(function* () {
      const { task } = yield* service.upsert(yield* eventTaskInput());
      server.state.transport = "stdio";
      const accepted = yield* awaitingSpan(
        "ScheduledTaskService.runWebhookDelivery",
        server.deliver("after the server changed"),
      );
      assert.equal(accepted._tag === "accepted" && accepted.outcome, "accepted");
      assert.equal(yield* Queue.size(sends), 0);
      const [delivery] = (yield* service.listWebhookDeliveries({ id: task.id })).deliveries;
      assert.equal(delivery?.outcome, "dispatch_failed");
      assert.equal(delivery?.error, RUNS_AS_COMMAND);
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
      const prompt = "Sweep the chats that got new messages.";
      yield* service.upsert(
        yield* eventTaskInput({
          prompt,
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
      const { text } = yield* Queue.take(sends);
      assert.equal(text.split(prompt).length - 1, 1);
      assert.match(text, /"text": "one"[\s\S]*"text": "two"[\s\S]*"text": "three"/);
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
    const { authorizationUrl } = yield* input.service.startMcpEventSignIn({ id: task.id });
    yield* input.service.completeMcpEventSignIn({
      id: task.id,
      callbackUrl: input.server.approve(authorizationUrl),
    });
    return { task, authorizationUrl };
  });

it.effect(
  "waits on the server's sign-in from the store, then subscribes every task that needed it",
  () =>
    withService(({ service, server, refresh }) =>
      Effect.gen(function* () {
        server.state.headers = {};
        server.state.accessToken = "not-issued-yet";
        const { task: first } = yield* service.upsert(yield* eventTaskInput());
        const { task: second } = yield* service.upsert(
          yield* eventTaskInput({ id: "scheduled-task:events-second" }),
        );
        for (const task of [first, second]) {
          assert.deepEqual(task.subscription, {
            status: "failed",
            refreshBefore: null,
            lastError: NEEDS_SIGN_IN,
            needsSignIn: true,
          });
        }
        assert.isUndefined(subscribes(server)[0]?.headers["authorization"]);
        for (const wait of ["31 seconds", "2 minutes", "2 hours"] as const) {
          yield* TestClock.adjust(wait);
          yield* refresh;
        }
        // Without a sign-in the recheck reads only the store.
        assert.equal(subscribes(server).length, 2);

        const { authorizationUrl } = yield* service.startMcpEventSignIn({ id: first.id });
        yield* service.completeMcpEventSignIn({
          id: first.id,
          callbackUrl: server.approve(authorizationUrl),
        });
        yield* TestClock.adjust("31 seconds");
        yield* refresh;
        const subscriptions = (yield* service.list()).tasks.map((task) => task.subscription);
        assert.deepEqual(
          subscriptions.map((subscription) => subscription?.status),
          ["active", "active"],
        );
        assert.deepEqual(
          subscribes(server)
            .slice(2)
            .map((call) => call.headers["authorization"]),
          ["Bearer access-1", "Bearer access-1"],
        );
      }),
    ),
);

it.effect(
  "signs an event task in with a loopback redirect the user pastes back, then subscribes it",
  () =>
    withService(({ service, server, secrets }) =>
      Effect.gen(function* () {
        const { authorizationUrl } = yield* signedInTask({ service, server });

        const page = new URL(authorizationUrl);
        assert.equal(`${page.origin}${page.pathname}`, `${ISSUER}/authorize`);
        const registration = server.authorizationCalls.find(
          (call) => call.url === `${ISSUER}/register`,
        );
        const [redirectUri] = (registration?.body["redirect_uris"] ?? []) as ReadonlyArray<string>;
        assert.match(redirectUri ?? "", /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
        assert.equal(page.searchParams.get("redirect_uri"), redirectUri);
        assert.equal(subscribes(server).at(-1)?.headers["authorization"], "Bearer access-1");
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
      const refused = yield* Effect.flip(service.startMcpEventSignIn({ id: task.id }));
      assert.include(refused.message, "sends its own Authorization header");
      assert.deepEqual(server.authorizationCalls, []);
      assert.equal(secrets.size, 0);
    }),
  ),
);
