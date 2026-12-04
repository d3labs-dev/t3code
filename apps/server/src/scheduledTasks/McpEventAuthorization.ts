import type { ScheduledTaskId } from "@t3tools/contracts";
import { isLoopbackHost } from "@t3tools/shared/preview";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";

const REQUEST_TIMEOUT = Duration.seconds(15);
const PENDING_SIGN_IN_TTL_MS = 10 * 60_000;
const EXPIRY_SKEW_MS = 60_000;
const CLIENT_NAME = "T3 Code";

export class McpEventSignInError extends Schema.TaggedError<McpEventSignInError>()(
  "McpEventSignInError",
  { message: Schema.String },
) {}

/** What the user's sign-in at an MCP server gave one event task. */
const Grant = Schema.Struct({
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
  readonly taskId: ScheduledTaskId;
  readonly serverUrl: string;
  readonly clientId: string;
  readonly tokenEndpoint: string;
  readonly resource: string;
  readonly redirectUri: string;
  readonly codeVerifier: string;
  readonly expiresAt: number;
}

const parseUrl = (value: string) => (URL.canParse(value) ? new URL(value) : null);

/** Tokens and sign-ins travel only over TLS, or to this machine. */
const secureUrl = (value: string) => {
  const url = parseUrl(value);
  return url !== null &&
    (url.protocol === "https:" || (url.protocol === "http:" && isLoopbackHost(url.hostname)))
    ? url
    : null;
};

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

  const storeFailed = () =>
    new McpEventSignInError({ message: "Could not read or save this task's sign-in." });

  const removeGrant = (taskId: ScheduledTaskId) =>
    grantName(taskId).pipe(Effect.flatMap(secrets.remove), Effect.mapError(storeFailed));

  const saveGrant = (taskId: ScheduledTaskId, grant: Grant) =>
    grantName(taskId).pipe(
      Effect.flatMap((name) => secrets.set(name, new TextEncoder().encode(encodeGrant(grant)))),
      Effect.mapError(storeFailed),
    );

  /** The task's grant, unless it was issued for another server than the task now names. */
  const readGrant = Effect.fnUntraced(function* (taskId: ScheduledTaskId, serverUrl: string) {
    const stored = yield* grantName(taskId).pipe(
      Effect.flatMap(secrets.get),
      Effect.mapError(storeFailed),
    );
    const grant = Option.flatMap(stored, (bytes) => decodeGrant(new TextDecoder().decode(bytes)));
    if (Option.isSome(stored) && !Option.exists(grant, (value) => value.serverUrl === serverUrl)) {
      yield* removeGrant(taskId);
      return Option.none<Grant>();
    }
    return grant;
  });

  // None when the endpoint cannot be reached, takes too long or does not answer in JSON.
  const exchange = (request: HttpClientRequest.HttpClientRequest) =>
    client.execute(request).pipe(
      Effect.flatMap((response) =>
        Effect.map(response.text, (text) => ({ status: response.status, text })),
      ),
      Effect.scoped,
      // A redirect could send a code, a token or the request itself to another host.
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.timeoutOption(REQUEST_TIMEOUT),
      Effect.catchTags({
        HttpClientError: () => Effect.succeed(Option.none<{ status: number; text: string }>()),
      }),
      Effect.map(
        Option.flatMap(({ status, text }) =>
          Option.map(decodeJson(text), (body) => ({ status, body })),
        ),
      ),
    );

  const getJson = (url: string): Effect.Effect<Option.Option<unknown>> =>
    secureUrl(url) === null
      ? Effect.succeedNone
      : exchange(
          HttpClientRequest.get(url).pipe(
            HttpClientRequest.setHeader("accept", "application/json"),
          ),
        ).pipe(
          Effect.map(
            Option.flatMap(({ status, body }) =>
              status === 200 ? Option.some(body) : Option.none(),
            ),
          ),
        );

  const firstDecoded = Effect.fnUntraced(function* <A>(
    urls: ReadonlyArray<string>,
    decode: (body: unknown) => Option.Option<A>,
  ) {
    for (const url of urls) {
      const found = Option.flatMap(yield* getJson(url), decode);
      if (Option.isSome(found)) return found;
    }
    return Option.none<A>();
  });

  const requestToken = Effect.fnUntraced(function* (
    tokenEndpoint: string,
    parameters: Record<string, string>,
  ) {
    const answer = yield* exchange(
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
    taskId: ScheduledTaskId,
    serverUrl: string,
    stale: string,
  ) {
    const lock = yield* lockFor(taskId);
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const grant = yield* readGrant(taskId, serverUrl);
        if (Option.isNone(grant)) return Option.none<string>();
        if (grant.value.accessToken !== stale) return Option.some(grant.value.accessToken);
        if (grant.value.refreshToken === null) {
          yield* removeGrant(taskId);
          return Option.none<string>();
        }
        const renewed = yield* requestToken(grant.value.tokenEndpoint, {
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
          yield* removeGrant(taskId);
          return Option.none<string>();
        }
        yield* saveGrant(taskId, {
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
    taskId: ScheduledTaskId,
    serverUrl: string,
  ) {
    const grant = yield* readGrant(taskId, serverUrl);
    if (Option.isNone(grant)) return Option.none<string>();
    const now = yield* Clock.currentTimeMillis;
    return grant.value.expiresAt !== null && grant.value.expiresAt - EXPIRY_SKEW_MS <= now
      ? yield* refresh(taskId, serverUrl, grant.value.accessToken)
      : Option.some(grant.value.accessToken);
  });

  /** Keeps what a 401 said about where to sign in, for the sign-in that follows it. */
  const challenged = (taskId: ScheduledTaskId, wwwAuthenticate: string | null) =>
    Ref.update(challenges, (current) =>
      new Map(current).set(taskId, parseChallenge(wwwAuthenticate)),
    );

  const randomToken = random.randomBytes(32).pipe(
    Effect.map(base64Url),
    Effect.mapError(() => new McpEventSignInError({ message: "Could not start the sign-in." })),
  );

  /** Registers T3 Code at the server's authorization server and returns the page to sign in on. */
  const start = Effect.fn("McpEventAuthorization.start")(function* (input: {
    readonly taskId: ScheduledTaskId;
    readonly serverUrl: string;
    readonly redirectUri: string;
  }) {
    const server = secureUrl(input.serverUrl);
    if (server === null) {
      return yield* new McpEventSignInError({
        message: "T3 Code signs in only to MCP servers on https, or on this machine.",
      });
    }
    const host = server.host;
    const unsupported = (detail: string) =>
      new McpEventSignInError({ message: `Could not sign in to ${host}: ${detail}` });
    const challenge = (yield* Ref.get(challenges)).get(input.taskId);
    const protectedResource = yield* firstDecoded(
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
    const issuerUrl = secureUrl(issuer);
    if (issuerUrl === null) {
      return yield* unsupported("its authorization server is not on https.");
    }
    const metadata = yield* firstDecoded(authorizationServerUrls(issuerUrl), (body) =>
      Option.filter(
        decodeAuthorizationServer(body),
        (found) => withoutTrailingSlash(found.issuer) === withoutTrailingSlash(issuer),
      ),
    );
    if (Option.isNone(metadata)) {
      return yield* unsupported("it does not say how to sign in.");
    }
    const { authorization_endpoint, token_endpoint, registration_endpoint } = metadata.value;
    const authorizationUrl = secureUrl(authorization_endpoint);
    if (authorizationUrl === null || secureUrl(token_endpoint) === null) {
      return yield* unsupported("its sign-in addresses are not on https.");
    }
    if (metadata.value.code_challenge_methods_supported?.includes("S256") !== true) {
      return yield* unsupported("it does not support PKCE.");
    }
    if (registration_endpoint === undefined || secureUrl(registration_endpoint) === null) {
      return yield* unsupported("it does not let apps register themselves.");
    }
    const scope =
      challenge?.scope ??
      Option.getOrUndefined(protectedResource)?.scopes_supported?.join(" ") ??
      null;
    const registration = yield* exchange(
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
        [...current].filter(([, entry]) => entry.taskId !== input.taskId && entry.expiresAt > now),
      );
      return next.set(state, {
        taskId: input.taskId,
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

  /** Ends the sign-in `state` names, which works once, and stores the grant its code buys. */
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
    const issued = yield* requestToken(signIn.tokenEndpoint, {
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
    yield* saveGrant(signIn.taskId, {
      serverUrl: signIn.serverUrl,
      clientId: signIn.clientId,
      tokenEndpoint: signIn.tokenEndpoint,
      resource: signIn.resource,
      accessToken: issued.accessToken,
      refreshToken: issued.refreshToken,
      expiresAt: issued.expiresAt,
    });
    return signIn.taskId;
  });

  /** Signs the task out: its grant, and any sign-in still under way, are gone. */
  const forget = Effect.fn("McpEventAuthorization.forget")(function* (taskId: ScheduledTaskId) {
    const without = <A>(current: ReadonlyMap<ScheduledTaskId, A>) => {
      const next = new Map(current);
      next.delete(taskId);
      return next;
    };
    yield* Ref.update(challenges, without);
    yield* Ref.update(locks, without);
    yield* Ref.update(
      pending,
      (current) => new Map([...current].filter(([, entry]) => entry.taskId !== taskId)),
    );
    yield* removeGrant(taskId);
  });

  return { accessToken, refresh, challenged, start, complete, forget };
});
