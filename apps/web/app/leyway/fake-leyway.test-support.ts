import { appActionBodySha256 } from "@fragno-dev/backoffice-api/v0/app-actions";
import type { BackofficePermissionRequirement } from "@fragno-dev/backoffice-api/v0/shared/permissions";
import {
  backofficeContextScopeSchema,
  backofficeScopePathSegment,
  backofficeScopeRootOwner,
  parseBackofficeScopePathSegment,
  type BackofficeContextScope,
} from "@fragno-dev/backoffice-api/v0/shared/scope";
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from "jose";
import { z } from "zod";

import type { FormJsonValue } from "~/components/ui/form-builder/types";

import { claimedInstallationSchema, type LeywayConfig } from "./leyway-client.server";
import type {
  LeywayClaimIdentity,
  LeywayInstallationRecord,
  LeywayInstallationStore,
} from "./leyway-installation.server";

type Owner = { kind: "org"; orgId: string } | { kind: "user"; userId: string };

interface FakeInstallation {
  readonly id: string;
  readonly owner: Owner;
  status: "active" | "uninstalled";
  activation: number;
  grantedPermissions: BackofficePermissionRequirement[];
  resourceScope: { kind: "owner" } | { kind: "projects"; projectIds: string[] };
  externalAccount: { id: string; label: string } | undefined;
}

const claimBodySchema = z.strictObject({
  code: z.string().min(1),
  externalAccount: z.strictObject({ id: z.string().min(1), label: z.string().min(1) }),
});
const exchangeBodySchema = z.strictObject({ scope: backofficeContextScopeSchema });
const payloadValueSchema = z.union([z.string(), z.number(), z.null()]);
const fireBodySchema = z.strictObject({
  eventType: z.string().min(1),
  payload: z.record(z.string(), payloadValueSchema).optional(),
  occurredAt: z.iso.datetime().optional(),
  idempotencyKey: z.string().min(1).max(256).optional(),
});

/** An event IS3A fired, as Leyway stored it. */
export type FiredEvent = z.output<typeof fireBodySchema> & {
  readonly eventId: string;
  readonly scope: BackofficeContextScope;
};

/** What Leyway posts to an app's action endpoint. */
export type ActionRequestBody =
  | { readonly type: "ping" }
  | { readonly type: "action"; readonly actionId: string; readonly input: FormJsonValue };

/** How a signed action request departs from a valid one. */
export interface ActionRequestOptions {
  readonly audience?: string;
  /** Signs a token that expired a minute ago. */
  readonly expired?: boolean;
  readonly activation?: number;
  readonly orgId?: string;
  readonly externalAccountId?: string;
  /** Sends a different body than the token signs. */
  readonly tamperedBody?: string;
}

let fakeCount = 0;

/**
 * A Leyway that keeps the public contract IS3A uses: client-credentials tokens, the install page's
 * codes, claims, and scoped exchanges. Responses are checked against the published schemas.
 */
export class FakeLeyway {
  public readonly appId = "app_is3a";
  public readonly origin: string;
  public readonly clientId = "client_is3a";
  public readonly clientSecret = "secret_is3a";
  public reachable = true;
  /** How the credential exchange misbehaves, if it does. */
  public exchangeFault: "intermediary-403" | "opaque-token" | "hang" | undefined;
  public readonly requests: string[] = [];
  private readonly installations = new Map<string, FakeInstallation>();
  private readonly codes = new Map<string, { ownerKey: string; activation: number }>();
  private readonly tokens = new Set<string>();
  private readonly executionTokens = new Map<string, BackofficeContextScope>();
  public readonly events: FiredEvent[] = [];
  #signingKey: Promise<{ privateKey: CryptoKey; jwk: JWK }> | undefined;

  public constructor() {
    fakeCount += 1;
    this.origin = `https://leyway-${fakeCount}.test`;
  }

  public config(
    clientSecret: string = this.clientSecret,
    wrapFetch: (fetch: typeof globalThis.fetch) => typeof globalThis.fetch = (fetch) => fetch,
  ): LeywayConfig {
    return {
      origin: this.origin,
      clientId: this.clientId,
      clientSecret,
      fetch: wrapFetch(async (input, init) =>
        this.handle(
          input instanceof Request ? input.url : input.toString(),
          new Headers(init?.headers),
          await new Response(init?.body).text(),
          init?.signal ?? undefined,
        ),
      ),
    };
  }

  /** What the install page does when an owner approves: install, or reinstall, and issue a code. */
  public approve(
    owner: Readonly<Owner>,
    access: Readonly<{
      grantedPermissions?: readonly BackofficePermissionRequirement[];
      projectIds?: readonly string[];
    }> = {},
  ): string {
    const key = ownerKey(owner);
    const existing = this.installations.get(key);
    const resourceScope =
      access.projectIds === undefined
        ? ({ kind: "owner" } as const)
        : { kind: "projects" as const, projectIds: [...access.projectIds] };
    const grantedPermissions = [...(access.grantedPermissions ?? [])];
    if (existing === undefined) {
      this.installations.set(key, {
        id: `inst_${key}`,
        owner: owner.kind === "org" ? { ...owner } : { ...owner },
        status: "active",
        activation: 1,
        grantedPermissions,
        resourceScope,
        externalAccount: undefined,
      });
    } else {
      if (existing.status === "uninstalled") {
        existing.activation += 1;
        existing.status = "active";
      }
      existing.grantedPermissions = grantedPermissions;
      existing.resourceScope = resourceScope;
    }
    const code = `code_${crypto.randomUUID()}`;
    this.codes.set(code, {
      ownerKey: key,
      activation: this.installations.get(key)?.activation ?? 1,
    });
    return code;
  }

  /** The owner uninstalls IS3A in Leyway, which also clears the linked account. */
  public uninstall(owner: Readonly<Owner>): void {
    const installation = this.installations.get(ownerKey(owner));
    if (installation !== undefined) {
      installation.status = "uninstalled";
      installation.grantedPermissions = [];
      installation.externalAccount = undefined;
    }
  }

  /** Another app account claimed the installation first. */
  public linkElsewhere(owner: Readonly<Owner>, accountId: string): void {
    const installation = this.installations.get(ownerKey(owner));
    if (installation !== undefined) {
      installation.externalAccount = { id: accountId, label: accountId };
    }
  }

  public linkedAccount(owner: Readonly<Owner>): string | undefined {
    return this.installations.get(ownerKey(owner))?.externalAccount?.id;
  }

  /** Leyway's signing key, published at /api/auth/jwks like the real one. */
  private async signingKey(): Promise<{ privateKey: CryptoKey; jwk: JWK }> {
    this.#signingKey ??= generateKeyPair("ES256").then(async ({ privateKey, publicKey }) => ({
      privateKey,
      jwk: { ...(await exportJWK(publicKey)), kid: "fake-leyway", alg: "ES256", use: "sig" },
    }));
    return this.#signingKey;
  }

  /**
   * The request Leyway sends IS3A's action endpoint for the org's installation, signed for `body`
   * and addressed to `endpointUrl`, unless `options` says otherwise.
   */
  public async actionRequest(
    endpointUrl: string,
    orgId: string,
    body: ActionRequestBody,
    options: ActionRequestOptions = {},
  ): Promise<Request> {
    const installation = this.installations.get(`org:${options.orgId ?? orgId}`);
    const text = JSON.stringify(body);
    const now = Math.floor(Date.now() / 1000);
    const signingKey = await this.signingKey();
    const bodySha256 = await appActionBodySha256(text);
    const token = await new SignJWT({
      jti: crypto.randomUUID(),
      sub: this.appId,
      actor: { kind: "user", userId: "leyway_user_1" },
      installation: {
        appId: this.appId,
        activation: options.activation ?? installation?.activation ?? 1,
        externalAccount: {
          id: options.externalAccountId ?? installation?.externalAccount?.id ?? "none",
          label: "IS3A",
        },
      },
      scopeRestriction: { kind: "org", orgId: options.orgId ?? orgId, jurisdiction: "eu" },
      bodySha256,
    })
      .setProtectedHeader({ alg: "ES256", kid: "fake-leyway" })
      .setIssuer("fragno-backoffice-auth")
      .setAudience(options.audience ?? endpointUrl)
      .setIssuedAt(options.expired === true ? now - 120 : now)
      .setExpirationTime(options.expired === true ? now - 60 : now + 60)
      .sign(signingKey.privateKey);
    return new Request(endpointUrl, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: options.tamperedBody ?? text,
    });
  }

  private async handle(
    href: string,
    headers: Readonly<Headers>,
    body: string,
    signal: Readonly<AbortSignal> | undefined,
  ): Promise<Response> {
    const url = new URL(href);
    this.requests.push(url.pathname);
    if (!this.reachable) {
      throw new TypeError("fetch failed");
    }
    if (url.pathname === "/api/auth/jwks") {
      const key = await this.signingKey();
      return Response.json({ keys: [key.jwk] });
    }
    if (url.pathname === "/api/auth/oauth2/token") {
      return this.issueToken(headers, body);
    }
    const versioned = /^\/api\/v0\/scopes\/([^/]+)\/([a-z.]+)$/u.exec(url.pathname);
    if (versioned !== null) {
      return this.callOperation(headers, decodeURIComponent(versioned[1]), versioned[2], body);
    }
    if (!this.tokens.has(headers.get("authorization")?.replace(/^Bearer /u, "") ?? "")) {
      return Response.json({ error: "authentication_failed" }, { status: 401 });
    }
    if (url.pathname === "/api/backoffice/app-installations/claim") {
      return this.claim(claimBodySchema.parse(JSON.parse(body)));
    }
    if (url.pathname === "/api/backoffice/execution-token") {
      if (this.exchangeFault !== undefined) {
        return this.faultyExchange(this.exchangeFault, signal);
      }
      return this.exchange(exchangeBodySchema.parse(JSON.parse(body)).scope);
    }
    return new Response("Not Found", { status: 404 });
  }

  private issueToken(headers: Readonly<Headers>, body: string): Response {
    const form = new URLSearchParams(body);
    const expected = `Basic ${btoa(`${this.clientId}:${this.clientSecret}`)}`;
    if (
      headers.get("authorization") !== expected ||
      form.get("grant_type") !== "client_credentials" ||
      form.get("scope") !== "backoffice" ||
      form.get("resource") !== this.origin
    ) {
      return Response.json({ error: "invalid_client" }, { status: 401 });
    }
    const token = `token_${crypto.randomUUID()}`;
    this.tokens.add(token);
    return Response.json({ access_token: token, token_type: "Bearer", expires_in: 3600 });
  }

  private claim(input: Readonly<z.output<typeof claimBodySchema>>): Response {
    const code = this.codes.get(input.code);
    const installation = code === undefined ? undefined : this.installations.get(code.ownerKey);
    if (code === undefined || installation === undefined) {
      return Response.json({ error: "invalid_code", message: "Invalid code." }, { status: 400 });
    }
    if (installation.status !== "active") {
      return Response.json({ error: "app_installation_inactive" }, { status: 409 });
    }
    if (installation.activation !== code.activation) {
      return Response.json({ error: "app_installation_activation_stale" }, { status: 409 });
    }
    if (
      installation.externalAccount !== undefined &&
      installation.externalAccount.id !== input.externalAccount.id
    ) {
      return Response.json({ error: "app_installation_already_claimed" }, { status: 409 });
    }
    installation.externalAccount = { ...input.externalAccount };
    const owner =
      installation.owner.kind === "org"
        ? { kind: "org" as const, orgId: installation.owner.orgId, jurisdiction: "eu" as const }
        : {
            kind: "user" as const,
            userId: installation.owner.userId,
            jurisdiction: "eu" as const,
          };
    return Response.json(
      claimedInstallationSchema.parse({
        id: installation.id,
        appId: this.appId,
        owner,
        grantedPermissions: installation.grantedPermissions,
        resourceScope: installation.resourceScope,
        externalAccount: installation.externalAccount,
        activation: installation.activation,
      }),
    );
  }

  private async faultyExchange(
    fault: NonNullable<FakeLeyway["exchangeFault"]>,
    signal: Readonly<AbortSignal> | undefined,
  ): Promise<Response> {
    if (fault === "intermediary-403") {
      return new Response("<h1>Forbidden</h1>", { status: 403 });
    }
    if (fault === "opaque-token") {
      return Response.json({ accessToken: "opaque", expiresAt: "", scope: {} });
    }
    // Answers nothing until the caller gives up, as a stalled connection does.
    return new Promise((_resolve, reject) => {
      signal?.addEventListener("abort", () => {
        reject(new Error("The request was aborted.", { cause: signal.reason }));
      });
    });
  }

  /** Issues an execution credential as Leyway does: a JWT naming the installation it acts as. */
  private async exchange(
    scope: Readonly<z.output<typeof backofficeContextScopeSchema>>,
  ): Promise<Response> {
    const refused = Response.json(
      // Leyway's unversioned endpoints answer errors flat, unlike the versioned API.
      { error: "scope_unavailable", message: "Unavailable." },
      { status: 403 },
    );
    const root = scope.kind === "app" ? scope.owner : scope;
    if (root.kind !== "org" && root.kind !== "user") {
      return refused;
    }
    const installation = this.installations.get(ownerKey(root));
    if (installation?.status !== "active") {
      return refused;
    }
    const inWorkspace = scope.kind === "app" && scope.appId === this.appId;
    if (
      !inWorkspace &&
      installation.resourceScope.kind === "projects" &&
      scope.kind !== "project"
    ) {
      return refused;
    }
    const signingKey = await this.signingKey();
    const accessToken = await new SignJWT({
      jti: crypto.randomUUID(),
      sub: this.appId,
      actor: { kind: "installation" },
      installation: {
        appId: this.appId,
        activation: installation.activation,
        // oxlint-disable-next-line unicorn/no-null -- COMPATIBILITY: Leyway's credential names no account with null until one claims the installation.
        externalAccount: installation.externalAccount ?? null,
      },
      scopeRestriction: scope,
    })
      .setProtectedHeader({ alg: "ES256", kid: "fake-leyway" })
      .setIssuer("fragno-backoffice-auth")
      .setAudience("fragno-backoffice-installed-app")
      .setIssuedAt()
      .setExpirationTime("15m")
      .sign(signingKey.privateKey);
    this.executionTokens.set(accessToken, scope);
    return Response.json({
      accessToken,
      expiresAt: new Date(Date.now() + 900_000).toISOString(),
      scope,
    });
  }

  /** The versioned API, as far as IS3A uses it: events.fire, as the installation. */
  private callOperation(
    headers: Readonly<Headers>,
    segment: string,
    operationId: string,
    body: string,
  ): Response {
    const issuedFor = this.executionTokens.get(
      headers.get("authorization")?.replace(/^Bearer /u, "") ?? "",
    );
    const scope = parseBackofficeScopePathSegment(segment);
    if (issuedFor === undefined) {
      return Response.json(
        { error: { code: "authentication_failed", message: "Unknown credential." } },
        { status: 401 },
      );
    }
    if (backofficeScopePathSegment(issuedFor) !== segment || operationId !== "events.fire") {
      return Response.json({ error: { code: "not_found", message: "Not here." } }, { status: 404 });
    }
    const owner = backofficeScopeRootOwner(scope);
    const installation = owner === null ? undefined : this.installations.get(ownerKey(owner));
    if (
      installation?.status !== "active" ||
      !installation.grantedPermissions.some(
        ({ namespace, permission }) => namespace === "events" && permission === "emit",
      )
    ) {
      return Response.json(
        { error: { code: "forbidden", message: "events.emit is not granted." } },
        { status: 403 },
      );
    }
    const input = fireBodySchema.parse(JSON.parse(body));
    const earlier = this.events.find(
      (event) =>
        input.idempotencyKey !== undefined && event.idempotencyKey === input.idempotencyKey,
    );
    const event = earlier ?? { ...input, eventId: `evt_${crypto.randomUUID()}`, scope };
    if (earlier === undefined) {
      this.events.push(event);
    }
    return Response.json({
      accepted: true,
      eventId: event.eventId,
      scope,
      source: `app:${this.appId}`,
      eventType: event.eventType,
    });
  }
}

function ownerKey(owner: Readonly<Owner>): string {
  return owner.kind === "org" ? `org:${owner.orgId}` : `user:${owner.userId}`;
}

/** IS3A's table, in memory. */
export class MemoryLeywayStore implements LeywayInstallationStore {
  public readonly records = new Map<string, LeywayInstallationRecord>();

  public async load(oauthClientId: string): Promise<LeywayInstallationRecord | undefined> {
    await Promise.resolve();
    return this.records.get(oauthClientId);
  }

  public async save(record: LeywayInstallationRecord): Promise<void> {
    await Promise.resolve();
    this.records.set(record.oauthClientId, record);
  }

  public async markDisconnected(claim: LeywayClaimIdentity): Promise<void> {
    await Promise.resolve();
    const record = this.records.get(claim.oauthClientId);
    if (
      record?.installationId === claim.installationId &&
      record.activation === claim.activation &&
      record.status === "connected"
    ) {
      this.records.set(claim.oauthClientId, { ...record, status: "disconnected" });
    }
  }
}
