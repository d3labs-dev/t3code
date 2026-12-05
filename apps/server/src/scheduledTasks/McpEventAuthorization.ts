import type { ScheduledTask, ScheduledTaskId } from "@t3tools/contracts";
import { isLoopbackHost } from "@t3tools/shared/preview";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as McpWebhookTransport from "../mcp/McpWebhookTransport.ts";

const REQUEST_TIMEOUT = Duration.seconds(15);
const PENDING_SIGN_IN_TTL_MS = 10 * 60_000;
const EXPIRY_SKEW_MS = 60_000;
const CLIENT_NAME = "T3 Code";

export class McpEventSignInError extends Schema.TaggedError<McpEventSignInError>()(
  "McpEventSignInError",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

/**
 * Reaches the addresses an MCP server names that are not its own. `check` passes public
 * addresses only, and `client` resolves again as it connects, to an address it checks.
 */
export class McpEventPublicTransport extends Context.Service<
  McpEventPublicTransport,
  {
    readonly check: (url: URL) => Effect.Effect<void, McpWebhookTransport.WebhookAddressRejected>;
    readonly client: HttpClient.HttpClient;
  }
>()("t3/scheduledTasks/McpEventAuthorization/McpEventPublicTransport") {}

/** The task a sign-in belongs to. A task recreated under an id is another task. */
export type McpEventTask = Pick<ScheduledTask, "id" | "createdAt">;

/** What the user's sign-in at an MCP server gave one event task. */
const Grant = Schema.Struct({
  taskCreatedAt: Schema.String,
  serverUrl: Schema.String,
  clientId: Schema.String,
  tokenEndpoint: Schema.String,
  resource: Schema.String,
  accessToken: Schema.String,
  refreshToken: Schema.NullOr(Schema.String),
  /** Epoch milliseconds, or null when the server named no lifetime. */
  expiresAt: Schema.NullOr(Schema.Number),
});
type Grant = typeof Grant.Type;
const decodeGrant = Schema.decodeUnknownOption(Schema.fromJsonString(Grant));
const encodeGrant = Schema.encodeSync(Schema.fromJsonString(Grant));

const ProtectedResourceMetadata = Schema.Struct({
  resource: Schema.optional(Schema.String),
  authorization_servers: Schema.optional(Schema.Array(Schema.String)),
  scopes_supported: Schema.optional(Schema.Array(Schema.String)),
});
const decodeProtectedResource = Schema.decodeUnknownOption(ProtectedResourceMetadata);

const AuthorizationServerMetadata = Schema.Struct({
  issuer: Schema.String,
  authorization_endpoint: Schema.String,
  token_endpoint: Schema.String,
  registration_endpoint: Schema.optional(Schema.String),
  code_challenge_methods_supported: Schema.optional(Schema.Array(Schema.String)),
});
const decodeAuthorizationServer = Schema.decodeUnknownOption(AuthorizationServerMetadata);

const RegisteredClient = Schema.Struct({ client_id: Schema.String });
const decodeRegisteredClient = Schema.decodeUnknownOption(RegisteredClient);

const TokenResponse = Schema.Struct({
  access_token: Schema.String,
  token_type: Schema.optional(Schema.String),
  expires_in: Schema.optional(Schema.Number),
  refresh_token: Schema.optional(Schema.String),
});
const decodeTokenResponse = Schema.decodeUnknownOption(TokenResponse);

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

interface Challenge {
  readonly resourceMetadata: string | null;
  readonly scope: string | null;
}

interface PendingSignIn {
  readonly task: McpEventTask;
  readonly serverUrl: string;
  readonly clientId: string;
  readonly tokenEndpoint: string;
  readonly resource: string;
  readonly redirectUri: string;
  readonly codeVerifier: string;
  readonly expiresAt: number;
}

const parseUrl = (value: string) => (URL.canParse(value) ? new URL(value) : null);

const isLoopback = (url: URL) =>
  (url.protocol === "https:" || url.protocol === "http:") && isLoopbackHost(url.hostname);

/** A sign-in is for a server on TLS or on this machine: its tokens travel nowhere else. */
const configuredServer = (value: string) => {
  const url = parseUrl(value);
  return url !== null && (url.protocol === "https:" || isLoopback(url)) ? url : null;
};

/**
 * Whether a URL the server named sits where the user already sends that server's requests: on
 * its origin, or on this machine when the server is. Any other URL is the server's word alone.
 */
const isServersOwn = (server: URL, url: URL) =>
  url.origin === server.origin || (isLoopback(server) && isLoopback(url));

const withoutTrailingSlash = (value: string) => value.replace(/\/+$/, "");

const parseChallenge = (header: string | null): Challenge => {
  const parameters = new Map(
    [...(header ?? "").matchAll(/([a-z_]+)=(?:"([^"]*)"|([^\s,]+))/gi)].map((match) => [
      match[1]!.toLowerCase(),
      match[2] ?? match[3] ?? "",
    ]),
  );
  return {
    resourceMetadata: parameters.get("resource_metadata") ?? null,
    scope: parameters.get("scope") ?? null,
  };
};

const protectedResourceUrls = (server: URL, challenge: Challenge | undefined) => {
  const path = withoutTrailingSlash(server.pathname);
  return [
    ...(challenge?.resourceMetadata == null ? [] : [challenge.resourceMetadata]),
    ...(path === "" ? [] : [`${server.origin}/.well-known/oauth-protected-resource${path}`]),
    `${server.origin}/.well-known/oauth-protected-resource`,
  ];
};

const authorizationServerUrls = (issuer: URL) => {
  const path = withoutTrailingSlash(issuer.pathname);
  return path === ""
    ? [
        `${issuer.origin}/.well-known/oauth-authorization-server`,
        `${issuer.origin}/.well-known/openid-configuration`,
      ]
    : [
        `${issuer.origin}/.well-known/oauth-authorization-server${path}`,
        `${issuer.origin}/.well-known/openid-configuration${path}`,
        `${issuer.origin}${path}/.well-known/openid-configuration`,
      ];
};

/** RFC 8707: the resource a server names must cover the URL its tokens are sent to. */
const coversServer = (resource: URL, server: URL) => {
  const prefix = resource.pathname.endsWith("/") ? resource.pathname : `${resource.pathname}/`;
  const path = server.pathname.endsWith("/") ? server.pathname : `${server.pathname}/`;
  return resource.origin === server.origin && path.startsWith(prefix);
};

const base64Url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");

/**
 * Holds one OAuth grant per event task, so T3 Code's own subscribe calls reach an MCP server that
 * accepts only a signed-in user. The agent's sign-in lives with its provider and is never read.
 */
export const make = Effect.fn("McpEventAuthorization.make")(function* () {
  const client = yield* HttpClient.HttpClient;
  const publicTransport = yield* McpEventPublicTransport;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const challenges = yield* Ref.make<ReadonlyMap<ScheduledTaskId, Challenge>>(new Map());
  const pending = yield* Ref.make<ReadonlyMap<string, PendingSignIn>>(new Map());
  const locks = yield* Ref.make<ReadonlyMap<ScheduledTaskId, Semaphore.Semaphore>>(new Map());

  // Task ids can carry text from outside the server; a digest is a file name on every platform.
  const grantName = (taskId: ScheduledTaskId) =>
    digest
      .digestHex(Digest.sha256, new TextEncoder().encode(taskId))
      .pipe(Effect.map((hash) => `mcp-event-grant-${hash}`));

  const storeFailed = (cause: ServerSecretStore.SecretStoreError) =>
    new McpEventSignInError({ message: "Could not read or save this task's sign-in.", cause });

  const removeGrant = (taskId: ScheduledTaskId) =>
    grantName(taskId).pipe(Effect.flatMap(secrets.remove), Effect.mapError(storeFailed));

  const saveGrant = (taskId: ScheduledTaskId, grant: Grant) =>
    grantName(taskId).pipe(
      Effect.flatMap((name) => secrets.set(name, new TextEncoder().encode(encodeGrant(grant)))),
      Effect.mapError(storeFailed),
    );

  /** The grant kept under a task id, whichever task of that id it was issued to. */
  const storedGrant = (taskId: ScheduledTaskId) =>
    grantName(taskId).pipe(
      Effect.flatMap(secrets.get),
      Effect.mapError(storeFailed),
      Effect.map(Option.flatMap((bytes) => decodeGrant(new TextDecoder().decode(bytes)))),
    );

  /**
   * The task's grant for this server. One issued to another task of the same id stays where it
   * is, since that task may still be ending its subscription with it.
   */
  const readGrant = Effect.fnUntraced(function* (task: McpEventTask, serverUrl: string) {
    const grant = yield* storedGrant(task.id);
    if (Option.isNone(grant) || grant.value.taskCreatedAt !== task.createdAt) {
      return Option.none<Grant>();
    }
    if (grant.value.serverUrl !== serverUrl) {
      yield* removeGrant(task.id);
      return Option.none<Grant>();
    }
    return grant;
  });

  /**
   * The client for a URL the MCP server named, or none when the URL may not be reached. A server
   * can name any address, so one outside its own must be https at a public address: otherwise
   * signing in would let it aim this machine's requests at the user's private network.
   */
  const reach = Effect.fnUntraced(function* (server: URL, value: string) {
    const url = parseUrl(value);
    if (url === null) return Option.none<HttpClient.HttpClient>();
    if (isServersOwn(server, url)) return Option.some(client);
    if (url.protocol !== "https:") return Option.none<HttpClient.HttpClient>();
    return yield* publicTransport.check(url).pipe(
      Effect.match({
        onFailure: () => Option.none<HttpClient.HttpClient>(),
        onSuccess: () => Option.some(publicTransport.client),
      }),
    );
  });

  // None when the URL may not be reached, does not answer in time or does not answer in JSON.
  const exchange = (
    server: URL,
    request: HttpClientRequest.HttpClientRequest,
  ): Effect.Effect<Option.Option<{ readonly status: number; readonly body: unknown }>> =>
    reach(server, request.url).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.succeedNone,
          onSome: (via) =>
            via.execute(request).pipe(
              Effect.flatMap((response) =>
                Effect.map(response.text, (text) =>
                  Option.map(decodeJson(text), (body) => ({ status: response.status, body })),
                ),
              ),
              Effect.scoped,
              // A redirect could send a code, a token or the request itself to another host.
              Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
              Effect.catchTags({ HttpClientError: () => Effect.succeedNone }),
            ),
        }),
      ),
      Effect.timeoutOption(REQUEST_TIMEOUT),
      Effect.map(Option.flatten),
    );

  const firstDecoded = Effect.fnUntraced(function* <A>(
    server: URL,
    urls: ReadonlyArray<string>,
    decode: (body: unknown) => Option.Option<A>,
  ) {
    for (const url of urls) {
      const answer = yield* exchange(
        server,
        HttpClientRequest.get(url).pipe(HttpClientRequest.setHeader("accept", "application/json")),
      );
      const found = Option.flatMap(answer, ({ status, body }) =>
        status === 200 ? decode(body) : Option.none(),
      );
      if (Option.isSome(found)) return found;
    }
    return Option.none<A>();
  });

  const requestToken = Effect.fnUntraced(function* (
    server: URL,
    tokenEndpoint: string,
    parameters: Record<string, string>,
  ) {
    const answer = yield* exchange(
      server,
      HttpClientRequest.post(tokenEndpoint).pipe(
        HttpClientRequest.setHeader("accept", "application/json"),
        HttpClientRequest.bodyUrlParams(parameters),
      ),
    );
    if (Option.isNone(answer)) return { _tag: "unavailable" } as const;
    const token = decodeTokenResponse(answer.value.body);
    // RFC 6749 refuses a grant with 400 and a client with 401; any other failure may pass.
    if (answer.value.status === 400 || answer.value.status === 401) {
      return { _tag: "refused" } as const;
    }
    if (
      answer.value.status !== 200 ||
      Option.isNone(token) ||
      (token.value.token_type ?? "bearer").toLowerCase() !== "bearer"
    ) {
      return { _tag: "unavailable" } as const;
    }
    const now = yield* Clock.currentTimeMillis;
    return {
      _tag: "issued",
      accessToken: token.value.access_token,
      refreshToken: token.value.refresh_token ?? null,
      expiresAt: token.value.expires_in === undefined ? null : now + token.value.expires_in * 1_000,
    } as const;
  });

  const lockFor = (taskId: ScheduledTaskId) =>
    Ref.modify(locks, (current) => {
      const existing = current.get(taskId);
      if (existing !== undefined) return [existing, current] as const;
      const created = Semaphore.makeUnsafe(1);
      return [created, new Map(current).set(taskId, created)] as const;
    });

  /**
   * A new access token for the grant whose token `stale` no longer works, or none when the user
   * has to sign in again. One refresh runs per task; a caller that waited gets its result.
   */
  const refresh = Effect.fn("McpEventAuthorization.refresh")(function* (
    task: McpEventTask,
    serverUrl: string,
    stale: string,
  ) {
    const lock = yield* lockFor(task.id);
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const grant = yield* readGrant(task, serverUrl);
        const server = parseUrl(serverUrl);
        if (Option.isNone(grant) || server === null) return Option.none<string>();
        if (grant.value.accessToken !== stale) return Option.some(grant.value.accessToken);
        if (grant.value.refreshToken === null) {
          yield* removeGrant(task.id);
          return Option.none<string>();
        }
        const renewed = yield* requestToken(server, grant.value.tokenEndpoint, {
          grant_type: "refresh_token",
          refresh_token: grant.value.refreshToken,
          client_id: grant.value.clientId,
          resource: grant.value.resource,
        });
        if (renewed._tag === "unavailable") {
          return yield* new McpEventSignInError({
            message: `Could not reach ${new URL(grant.value.tokenEndpoint).host} to renew the sign-in.`,
          });
        }
        if (renewed._tag === "refused") {
          yield* removeGrant(task.id);
          return Option.none<string>();
        }
        yield* saveGrant(task.id, {
          ...grant.value,
          accessToken: renewed.accessToken,
          refreshToken: renewed.refreshToken ?? grant.value.refreshToken,
          expiresAt: renewed.expiresAt,
        });
        return Option.some(renewed.accessToken);
      }),
    );
  });

  /** The task's access token for this server, renewed first when it is about to expire. */
  const accessToken = Effect.fn("McpEventAuthorization.accessToken")(function* (
    task: McpEventTask,
    serverUrl: string,
  ) {
    const grant = yield* readGrant(task, serverUrl);
    if (Option.isNone(grant)) return Option.none<string>();
    const now = yield* Clock.currentTimeMillis;
    return grant.value.expiresAt !== null && grant.value.expiresAt - EXPIRY_SKEW_MS <= now
      ? yield* refresh(task, serverUrl, grant.value.accessToken)
      : Option.some(grant.value.accessToken);
  });

  /** Whether the task holds a sign-in for this server, working or not. */
  const signedIn = (task: McpEventTask, serverUrl: string) =>
    readGrant(task, serverUrl).pipe(Effect.map(Option.isSome));

  /** Keeps what a 401 said about where to sign in, for the sign-in that follows it. */
  const challenged = (taskId: ScheduledTaskId, wwwAuthenticate: string | null) =>
    Ref.update(challenges, (current) =>
      new Map(current).set(taskId, parseChallenge(wwwAuthenticate)),
    );

  const randomToken = random.randomBytes(32).pipe(
    Effect.map(base64Url),
    Effect.mapError(
      (cause) => new McpEventSignInError({ message: "Could not start the sign-in.", cause }),
    ),
  );

  /** Registers T3 Code at the server's authorization server and returns the page to sign in on. */
  const start = Effect.fn("McpEventAuthorization.start")(function* (input: {
    readonly task: McpEventTask;
    readonly serverUrl: string;
    readonly redirectUri: string;
  }) {
    const server = configuredServer(input.serverUrl);
    if (server === null) {
      return yield* new McpEventSignInError({
        message: "T3 Code signs in only to MCP servers on https, or on this machine.",
      });
    }
    const host = server.host;
    const unsupported = (detail: string) =>
      new McpEventSignInError({ message: `Could not sign in to ${host}: ${detail}` });
    const reachable = (urls: ReadonlyArray<string>) =>
      Effect.forEach(urls, (url) => reach(server, url)).pipe(
        Effect.map((routes) => routes.every(Option.isSome)),
      );
    const elsewhere = "is not at a public https address or the server's own.";
    const challenge = (yield* Ref.get(challenges)).get(input.task.id);
    const protectedResource = yield* firstDecoded(
      server,
      protectedResourceUrls(server, challenge),
      decodeProtectedResource,
    );
    const named = Option.getOrUndefined(protectedResource)?.resource;
    const namedResource = named === undefined ? null : parseUrl(named);
    if (named !== undefined && (namedResource === null || !coversServer(namedResource, server))) {
      return yield* unsupported("its sign-in details are for a different address.");
    }
    const ownAddress = new URL(server);
    ownAddress.hash = "";
    const resource = named ?? ownAddress.href;
    // Servers from before protected resource metadata are their own authorization server.
    const issuer =
      Option.getOrUndefined(protectedResource)?.authorization_servers?.[0] ?? server.origin;
    const issuerUrl = parseUrl(issuer);
    if (issuerUrl === null || !(yield* reachable([issuer]))) {
      return yield* unsupported(`its authorization server ${elsewhere}`);
    }
    const metadata = yield* firstDecoded(server, authorizationServerUrls(issuerUrl), (body) =>
      Option.filter(
        decodeAuthorizationServer(body),
        (found) => withoutTrailingSlash(found.issuer) === withoutTrailingSlash(issuer),
      ),
    );
    if (Option.isNone(metadata)) {
      return yield* unsupported("it does not say how to sign in.");
    }
    const { authorization_endpoint, token_endpoint, registration_endpoint } = metadata.value;
    const authorizationUrl = parseUrl(authorization_endpoint);
    if (
      authorizationUrl === null ||
      !(yield* reachable([
        authorization_endpoint,
        token_endpoint,
        ...(registration_endpoint === undefined ? [] : [registration_endpoint]),
      ]))
    ) {
      return yield* unsupported(`one of its sign-in addresses ${elsewhere}`);
    }
    if (metadata.value.code_challenge_methods_supported?.includes("S256") !== true) {
      return yield* unsupported("it does not support PKCE.");
    }
    if (registration_endpoint === undefined) {
      return yield* unsupported("it does not let apps register themselves.");
    }
    const scope =
      challenge?.scope ??
      Option.getOrUndefined(protectedResource)?.scopes_supported?.join(" ") ??
      null;
    const registration = yield* exchange(
      server,
      HttpClientRequest.post(registration_endpoint).pipe(
        HttpClientRequest.setHeader("accept", "application/json"),
        HttpClientRequest.bodyJsonUnsafe({
          client_name: CLIENT_NAME,
          redirect_uris: [input.redirectUri],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
          ...(scope === null ? {} : { scope }),
        }),
      ),
    );
    const registered = Option.flatMap(registration, ({ status, body }) =>
      status === 200 || status === 201 ? decodeRegisteredClient(body) : Option.none(),
    );
    if (Option.isNone(registered)) {
      return yield* unsupported("it did not register T3 Code.");
    }
    const codeVerifier = yield* randomToken;
    const state = yield* randomToken;
    const codeChallenge = base64Url(
      yield* digest.digest(Digest.sha256, new TextEncoder().encode(codeVerifier)),
    );
    const now = yield* Clock.currentTimeMillis;
    yield* Ref.update(pending, (current) => {
      const next = new Map(
        [...current].filter(
          ([, entry]) => entry.task.id !== input.task.id && entry.expiresAt > now,
        ),
      );
      return next.set(state, {
        task: input.task,
        serverUrl: input.serverUrl,
        clientId: registered.value.client_id,
        tokenEndpoint: token_endpoint,
        resource,
        redirectUri: input.redirectUri,
        codeVerifier,
        expiresAt: now + PENDING_SIGN_IN_TTL_MS,
      });
    });
    authorizationUrl.searchParams.set("response_type", "code");
    authorizationUrl.searchParams.set("client_id", registered.value.client_id);
    authorizationUrl.searchParams.set("redirect_uri", input.redirectUri);
    authorizationUrl.searchParams.set("state", state);
    authorizationUrl.searchParams.set("code_challenge", codeChallenge);
    authorizationUrl.searchParams.set("code_challenge_method", "S256");
    authorizationUrl.searchParams.set("resource", resource);
    if (scope !== null) authorizationUrl.searchParams.set("scope", scope);
    return authorizationUrl.href;
  });

  /**
   * Ends the sign-in `state` names, which works once, and stores the grant its code buys in
   * place of any the task held.
   */
  const complete = Effect.fn("McpEventAuthorization.complete")(function* (input: {
    readonly state: string;
    readonly code: string | null;
  }) {
    const now = yield* Clock.currentTimeMillis;
    const signIn = yield* Ref.modify(pending, (current) => {
      const next = new Map(current);
      next.delete(input.state);
      return [current.get(input.state), next] as const;
    });
    if (signIn === undefined || signIn.expiresAt <= now) {
      return yield* new McpEventSignInError({
        message: "This sign-in has expired or was already used. Start it again from T3 Code.",
      });
    }
    if (input.code === null) {
      return yield* new McpEventSignInError({ message: "The sign-in was not approved." });
    }
    const issued = yield* requestToken(new URL(signIn.serverUrl), signIn.tokenEndpoint, {
      grant_type: "authorization_code",
      code: input.code,
      redirect_uri: signIn.redirectUri,
      client_id: signIn.clientId,
      code_verifier: signIn.codeVerifier,
      resource: signIn.resource,
    });
    if (issued._tag !== "issued") {
      return yield* new McpEventSignInError({
        message: `${new URL(signIn.tokenEndpoint).host} did not complete the sign-in. Start it again from T3 Code.`,
      });
    }
    yield* saveGrant(signIn.task.id, {
      taskCreatedAt: signIn.task.createdAt,
      serverUrl: signIn.serverUrl,
      clientId: signIn.clientId,
      tokenEndpoint: signIn.tokenEndpoint,
      resource: signIn.resource,
      accessToken: issued.accessToken,
      refreshToken: issued.refreshToken,
      expiresAt: issued.expiresAt,
    });
    return signIn.task.id;
  });

  /**
   * Signs out the task of this id created at `createdAt`, or whichever task holds the id when
   * that is null. A task created later under the id keeps its sign-in.
   */
  const forget = Effect.fn("McpEventAuthorization.forget")(function* (task: {
    readonly id: ScheduledTaskId;
    readonly createdAt: string | null;
  }) {
    const { createdAt } = task;
    const isLater = (other: string) =>
      createdAt !== null && Date.parse(other) > Date.parse(createdAt);
    if (Option.exists(yield* storedGrant(task.id), (grant) => isLater(grant.taskCreatedAt))) {
      return;
    }
    const without = <A>(current: ReadonlyMap<ScheduledTaskId, A>) => {
      const next = new Map(current);
      next.delete(task.id);
      return next;
    };
    yield* Ref.update(challenges, without);
    yield* Ref.update(locks, without);
    yield* Ref.update(
      pending,
      (current) =>
        new Map(
          [...current].filter(
            ([, entry]) => entry.task.id !== task.id || isLater(entry.task.createdAt),
          ),
        ),
    );
    yield* removeGrant(task.id);
  });

  return { accessToken, refresh, signedIn, challenged, start, complete, forget };
});

/** Public addresses only, with no host allowed past the check. */
export const layerPublicTransport = Layer.effect(
  McpEventPublicTransport,
  Effect.gen(function* () {
    const transport = McpWebhookTransport.make([]);
    const context = yield* Layer.build(transport.layerClient);
    return { check: transport.check, client: Context.get(context, HttpClient.HttpClient) };
  }),
);
