import { backofficeAppInstallationSchema } from "@fragno-dev/backoffice-api/v0/apps";
import {
  createBackofficeApiClient,
  type BackofficeApiClient,
} from "@fragno-dev/backoffice-api/v0/client";
import {
  backofficeContextScopeSchema,
  backofficeScopeRootOwner,
  type BackofficeContextScope,
} from "@fragno-dev/backoffice-api/v0/shared/scope";
import { z } from "zod";

import { readServerEnvironmentVariable } from "../lib/server-environment.ts";

/** Values passed through here are only read. */
export type DeepReadonly<TValue> = TValue extends object
  ? { readonly [TKey in keyof TValue]: DeepReadonly<TValue[TKey]> }
  : TValue;

/** Server-only: the secret never leaves the Worker. */
export interface LeywayConfig {
  readonly origin: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly fetch: typeof globalThis.fetch;
}

/**
 * How long IS3A waits for any one Leyway request. Leyway's calls run in the dispatcher that also
 * runs Stripe's hooks, so a stalled answer must fail, and the durable hook retry, rather than hold it.
 */
export const LEYWAY_REQUEST_TIMEOUT_MS = 10_000;

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * The URL's origin when IS3A may send it secrets or trust what it returns: HTTPS, or plain HTTP to
 * this machine for development. Throws a `LeywayConfigurationError` otherwise.
 */
export function trustedOrigin(url: string, name: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new LeywayConfigurationError(`${name} is not an absolute URL.`);
  }
  const loopback = parsed.protocol === "http:" && LOOPBACK_HOSTNAMES.has(parsed.hostname);
  if (parsed.protocol !== "https:" && !loopback) {
    throw new LeywayConfigurationError(`${name} must use HTTPS unless it is loopback.`);
  }
  return parsed.origin;
}

/** `baseFetch` giving up after `timeoutMs`, as well as when the caller aborts. */
export function withDeadline(
  baseFetch: typeof globalThis.fetch,
  timeoutMs: number,
): typeof globalThis.fetch {
  return async (input, init) => {
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
    return baseFetch(input, { ...init, signal });
  };
}

/**
 * The Leyway client written by `backoffice:connect`; undefined until it has run. Throws a
 * `LeywayConfigurationError` for an origin IS3A must not send its secret to.
 */
export function readLeywayConfig(): LeywayConfig | undefined {
  const url = readServerEnvironmentVariable("LEYWAY_URL");
  const clientId = readServerEnvironmentVariable("LEYWAY_OAUTH_CLIENT_ID");
  const clientSecret = readServerEnvironmentVariable("LEYWAY_OAUTH_CLIENT_SECRET");
  if (url === "" || clientId === "" || clientSecret === "") {
    return undefined;
  }
  return {
    origin: trustedOrigin(url, "LEYWAY_URL"),
    clientId,
    clientSecret,
    // Workers' fetch must be called unbound from globalThis.
    fetch: withDeadline(async (input, init) => fetch(input, init), LEYWAY_REQUEST_TIMEOUT_MS),
  };
}

/** Leyway could not be reached or failed, so what was asked of it may not have happened. */
export class LeywayUnavailableError extends Error {
  public override readonly name = "LeywayUnavailableError";

  public constructor(cause: Readonly<Error> | string) {
    super("Leyway could not be reached. Try again shortly.", { cause });
  }
}

/** Leyway rejected IS3A's own client: the deployment's credentials need repair, not a retry. */
export class LeywayConfigurationError extends Error {
  public override readonly name = "LeywayConfigurationError";

  public constructor(message: string) {
    super(`${message} Run backoffice:connect again, or check LEYWAY_OAUTH_CLIENT_SECRET.`);
  }
}

async function post(
  config: Readonly<LeywayConfig>,
  path: string,
  init: Readonly<{ headers: Readonly<Record<string, string>>; body: string }>,
): Promise<Response> {
  let response: Response;
  try {
    response = await config.fetch(new URL(path, config.origin), {
      method: "POST",
      headers: init.headers,
      body: init.body,
    });
  } catch (error) {
    throw new LeywayUnavailableError(error instanceof Error ? error : String(error));
  }
  // Leyway rate-limits issuing credentials; a refusal for that is issued again later.
  if (response.status >= 500 || response.status === 429) {
    throw new LeywayUnavailableError(`HTTP ${response.status}`);
  }
  return response;
}

/**
 * IS3A's client-credentials tokens while they last, one per isolate and client: Leyway rate-limits
 * issuing them. Tokens, not requests for them, since Workers do not let a request await another's.
 */
const appTokens = new Map<string, { readonly token: string; readonly renewAt: number }>();

/** How long before a token expires IS3A asks for another, so none expires on the way. */
const APP_TOKEN_RENEWAL_MS = 60_000;

function appTokenKey(config: Readonly<LeywayConfig>): string {
  return JSON.stringify([config.origin, config.clientId, config.clientSecret]);
}

const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().int().positive(),
});

/** IS3A's own token, which acts as an installation and never as a person. */
async function requestAppToken(config: Readonly<LeywayConfig>): Promise<string> {
  const key = appTokenKey(config);
  const held = appTokens.get(key);
  if (held !== undefined && held.renewAt > Date.now()) {
    return held.token;
  }
  const response = await post(config, "/api/auth/oauth2/token", {
    headers: {
      authorization: `Basic ${btoa(`${config.clientId}:${config.clientSecret}`)}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      scope: "backoffice",
      resource: config.origin,
    }).toString(),
  });
  if (!response.ok) {
    throw new LeywayConfigurationError(
      `Leyway refused IS3A's OAuth client (HTTP ${response.status}).`,
    );
  }
  const issued = tokenResponseSchema.parse(await response.json());
  appTokens.set(key, {
    token: issued.access_token,
    renewAt: Date.now() + issued.expires_in * 1000 - APP_TOKEN_RENEWAL_MS,
  });
  return issued.access_token;
}

/** Runs `request` with IS3A's token, asking once for a new one if Leyway no longer accepts it. */
async function withAppToken(
  config: Readonly<LeywayConfig>,
  request: (token: string) => Promise<Response>,
): Promise<Response> {
  const response = await request(await requestAppToken(config));
  if (response.status !== 401) {
    return response;
  }
  appTokens.delete(appTokenKey(config));
  const retried = await request(await requestAppToken(config));
  if (retried.status === 401) {
    throw new LeywayConfigurationError("Leyway refused IS3A's own token.");
  }
  return retried;
}

/**
 * Whom a credential acts for: the owner its scope sits under, the installation's activation, and
 * the account that claimed it. Work compares these with IS3A's claim before using the credential,
 * since an exchange succeeds for whatever installation is active now, even one IS3A never claimed.
 */
export interface InstallationBinding {
  readonly owner: DeepReadonly<BackofficeContextScope>;
  readonly activation: number;
  readonly externalAccountId: string | undefined;
}

/**
 * Leyway's API as IS3A's installation in one scope, for 15 minutes. `refused` means Leyway said the
 * scope is not available to the installation: it was uninstalled, or the scope is outside what its
 * owner approved.
 */
export type InstallationCredential =
  | {
      readonly status: "issued";
      readonly client: BackofficeApiClient;
      readonly binding: InstallationBinding;
    }
  | { readonly status: "refused" };

/** Leyway's unversioned endpoints answer errors as `{ error: <code>, message }`. */
const errorCodeSchema = z.object({ error: z.string() });

const executionTokenSchema = z.object({ accessToken: z.string().min(1) });

const claimedAccountSchema = z.object({ id: z.string().min(1) });

/** The claims of an installed app's execution credential that name its installation. */
const executionClaimsSchema = z.object({
  installation: z.object({
    activation: z.number().int().positive(),
    externalAccount: claimedAccountSchema.nullable(),
  }),
  scopeRestriction: backofficeContextScopeSchema,
});

/**
 * Reads the credential's claims without verifying its signature: Leyway returned it to this server
 * over TLS (or loopback; see `trustedOrigin`), in answer to IS3A's own authenticated request. A
 * credential that does not name its installation breaks Leyway's contract, which says nothing
 * about the installation, so this throws rather than reporting it unbound.
 */
function readBinding(accessToken: string): InstallationBinding {
  const payload = accessToken.split(".").at(1) ?? "";
  const base64 = payload.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(base64);
  const bytes = Uint8Array.from(binary, (character) => character.codePointAt(0) ?? 0);
  const claims: unknown = JSON.parse(new TextDecoder().decode(bytes));
  const parsed = executionClaimsSchema.parse(claims);
  const owner = backofficeScopeRootOwner(parsed.scopeRestriction);
  if (owner === null) {
    throw new Error("Leyway issued IS3A a credential outside any owner.");
  }
  return {
    owner,
    activation: parsed.installation.activation,
    externalAccountId: parsed.installation.externalAccount?.id,
  };
}

export async function connectAsInstallation(
  config: Readonly<LeywayConfig>,
  scope: DeepReadonly<BackofficeContextScope>,
): Promise<InstallationCredential> {
  const response = await withAppToken(config, async (token) =>
    post(config, "/api/backoffice/execution-token", {
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ scope }),
    }),
  );
  if (response.status === 403) {
    // Only Leyway's own refusal says the installation lacks the scope; any other 403, such as an
    // intermediary's, says nothing about it.
    const code = errorCodeSchema.safeParse(await response.json().catch(() => "")).data?.error;
    if (code === "scope_unavailable") {
      return { status: "refused" };
    }
    throw new LeywayUnavailableError(`HTTP 403 without Leyway's scope_unavailable code`);
  }
  if (!response.ok) {
    throw new Error(`Leyway's credential exchange failed with HTTP ${response.status}.`);
  }
  const { accessToken } = executionTokenSchema.parse(await response.json());
  return {
    status: "issued",
    client: createBackofficeApiClient({ origin: config.origin, accessToken, fetch: config.fetch }),
    binding: readBinding(accessToken),
  };
}

/** What the claim returns: the app's only record of its installation, since apps cannot read `apps.*`. */
export const claimedInstallationSchema = backofficeAppInstallationSchema._zod.innerType.pick({
  id: true,
  appId: true,
  owner: true,
  grantedPermissions: true,
  resourceScope: true,
  externalAccount: true,
  activation: true,
});
export type ClaimedInstallation = z.output<typeof claimedInstallationSchema>;

export type ClaimOutcome =
  | { readonly status: "claimed"; readonly installation: ClaimedInstallation }
  /** The code expired (after five minutes) or was not issued to IS3A. */
  | { readonly status: "invalid-code" }
  /** The installation is already linked to another account. */
  | { readonly status: "already-claimed" }
  /** A reinstall or uninstall overtook the approval. */
  | { readonly status: "stale" };

/** Links the installation an owner just approved to one of IS3A's tenants. */
export async function claimInstallation(
  config: Readonly<LeywayConfig>,
  input: Readonly<{ code: string; externalAccount: Readonly<{ id: string; label: string }> }>,
): Promise<ClaimOutcome> {
  const response = await withAppToken(config, async (token) =>
    post(config, "/api/backoffice/app-installations/claim", {
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(input),
    }),
  );
  if (response.ok) {
    return {
      status: "claimed",
      installation: claimedInstallationSchema.parse(await response.json()),
    };
  }
  const code = errorCodeSchema.safeParse(await response.json().catch(() => "")).data?.error;
  if (response.status === 400 && code === "invalid_code") {
    return { status: "invalid-code" };
  }
  if (response.status === 409 && code === "app_installation_already_claimed") {
    return { status: "already-claimed" };
  }
  if (
    response.status === 409 &&
    (code === "app_installation_activation_stale" || code === "app_installation_inactive")
  ) {
    return { status: "stale" };
  }
  throw new Error(`Leyway's installation claim failed with HTTP ${response.status}.`);
}
