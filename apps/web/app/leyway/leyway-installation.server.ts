import { appPermissionsSchema } from "@fragno-dev/backoffice-api/v0/apps";
import {
  backofficeContextScopesEqual,
  backofficeScopePathSegment,
  backofficeOrganizationScopeSchema,
  type BackofficeContextScope,
} from "@fragno-dev/backoffice-api/v0/shared/scope";
import { and, eq } from "drizzle-orm";
import { z } from "zod";

import type { DrizzleDatabase } from "../db/postgres/is3a-postgres.ts";
import { leywayInstallation } from "../db/postgres/postgres.schema.ts";
import {
  claimedInstallationSchema,
  claimInstallation,
  connectAsInstallation,
  type DeepReadonly,
  type InstallationBinding,
  type InstallationCredential,
  type LeywayConfig,
} from "./leyway-client.server.ts";

/** IS3A has one tenant: the association itself. Leyway records it as the installation's account. */
export const IS3A_TENANT = { id: "is3a", label: "IS3A" } as const;

export const LEYWAY_CALLBACK_PATH = "/api/leyway/install-callback";
export const LEYWAY_ADMIN_PATH = "/dashboard/admin/leyway";

const STATE_COOKIE = "is3a_leyway_install";
const STATE_TTL_SECONDS = 600;

export type LeywayScope = DeepReadonly<BackofficeContextScope>;

/** IS3A's record of the installation, keyed by the OAuth client that claimed it. */
export const leywayInstallationRecordSchema = claimedInstallationSchema
  .pick({ appId: true, resourceScope: true, activation: true })
  .extend({
    oauthClientId: z.string().min(1),
    leywayOrigin: z.string().min(1),
    installationId: z.string().min(1),
    owner: backofficeOrganizationScopeSchema,
    grantedPermissions: appPermissionsSchema,
    status: z.enum(["connected", "disconnected"]),
    connectedByUserId: z.string().min(1),
    connectedAt: z.date().transform((date) => date.toISOString()),
    updatedAt: z.date().transform((date) => date.toISOString()),
  });
/** Timestamps are ISO strings, so the record stays a plain value. */
export type LeywayInstallationRecord = DeepReadonly<
  z.output<typeof leywayInstallationRecordSchema>
>;

/** Which claim a record holds: the client that made it, and the installation activation it linked. */
export type LeywayClaimIdentity = Pick<
  LeywayInstallationRecord,
  "oauthClientId" | "installationId" | "activation"
>;

export interface LeywayInstallationStore {
  readonly load: (oauthClientId: string) => Promise<LeywayInstallationRecord | undefined>;
  readonly save: (record: LeywayInstallationRecord) => Promise<void>;
  /**
   * Marks that claim disconnected, in one conditional write: a claim saved since `claim` was read,
   * even of another installation with the same activation number, is left alone.
   */
  readonly markDisconnected: (claim: LeywayClaimIdentity) => Promise<void>;
}

export function createLeywayInstallationStore(db: DrizzleDatabase): LeywayInstallationStore {
  async function load(oauthClientId: string): Promise<LeywayInstallationRecord | undefined> {
    const rows = await db
      .select()
      .from(leywayInstallation)
      .where(eq(leywayInstallation.oauthClientId, oauthClientId))
      .limit(1);
    const row = rows.at(0);
    return row === undefined ? undefined : leywayInstallationRecordSchema.parse(row);
  }
  return {
    load,
    async save(record) {
      const values = {
        ...record,
        connectedAt: new Date(record.connectedAt),
        updatedAt: new Date(record.updatedAt),
      };
      await db
        .insert(leywayInstallation)
        .values(values)
        .onConflictDoUpdate({ target: leywayInstallation.oauthClientId, set: values });
    },
    async markDisconnected(claim) {
      await db
        .update(leywayInstallation)
        .set({ status: "disconnected", updatedAt: new Date() })
        .where(
          and(
            eq(leywayInstallation.oauthClientId, claim.oauthClientId),
            eq(leywayInstallation.installationId, claim.installationId),
            eq(leywayInstallation.activation, claim.activation),
            eq(leywayInstallation.status, "connected"),
          ),
        );
    },
  };
}

/** The organization that installed IS3A, where IS3A's work is visible to its members. */
export function leywayOrganizationScope(record: LeywayInstallationRecord): LeywayScope {
  return record.owner;
}

/** IS3A's private workspace in that organization, available whatever resources were approved. */
export function leywayWorkspaceScope(record: LeywayInstallationRecord): LeywayScope {
  return { kind: "app", owner: record.owner, appId: record.appId };
}

function isSecure(url: Readonly<URL>): boolean {
  return url.protocol === "https:";
}

/**
 * Starts linking IS3A to a Leyway organization: the admin picks the organization and approves
 * IS3A's permissions on Leyway's install page. `state` binds the callback to this browser and admin.
 */
/** Where to send the admin, and the cookie that lets the callback recognize them. */
export interface LeywayInstallRedirect {
  readonly location: string;
  readonly setCookie: string;
}

/**
 * `linkedOwner` opens the page on the organization IS3A is linked to, which otherwise defaults to
 * the admin's first organization, where pressing Install would move IS3A's link (LW-103).
 */
export function startLeywayInstall(
  config: Readonly<LeywayConfig>,
  input: Readonly<{
    requestUrl: string;
    adminUserId: string;
    linkedOwner?: LeywayInstallationRecord["owner"] | undefined;
  }>,
): LeywayInstallRedirect {
  const requestUrl = new URL(input.requestUrl);
  const state = crypto.randomUUID();
  const location = new URL("/backoffice/apps/install", config.origin);
  location.searchParams.set("client_id", config.clientId);
  location.searchParams.set("redirect_uri", `${requestUrl.origin}${LEYWAY_CALLBACK_PATH}`);
  location.searchParams.set("state", state);
  if (input.linkedOwner !== undefined) {
    // The install page names owners as API scope path segments, the same codec as `owner` values.
    location.searchParams.set("owner", backofficeScopePathSegment({ ...input.linkedOwner }));
  }
  const cookie = [
    `${STATE_COOKIE}=${encodeURIComponent(`${state}.${input.adminUserId}`)}`,
    `Path=${LEYWAY_CALLBACK_PATH}`,
    `Max-Age=${STATE_TTL_SECONDS}`,
    "HttpOnly",
    // Leyway sends the admin back with a top-level GET navigation, which carries Lax cookies.
    "SameSite=Lax",
    ...(isSecure(requestUrl) ? ["Secure"] : []),
  ];
  return { location: location.toString(), setCookie: cookie.join("; ") };
}

/** Expires the state cookie: each install attempt's state is used once. */
export function clearLeywayInstallCookie(requestUrl: string): string {
  return [
    `${STATE_COOKIE}=`,
    `Path=${LEYWAY_CALLBACK_PATH}`,
    "Max-Age=0",
    "HttpOnly",
    "SameSite=Lax",
    ...(isSecure(new URL(requestUrl)) ? ["Secure"] : []),
  ].join("; ");
}

function readStateCookie(cookieHeader: string): { state: string; adminUserId: string } | undefined {
  for (const part of cookieHeader.split(";")) {
    const prefix = `${STATE_COOKIE}=`;
    const cookie = part.trim();
    if (!cookie.startsWith(prefix)) {
      continue;
    }
    // The state is a UUID, so the first dot ends it and the rest is the admin's user ID.
    const value = decodeURIComponent(cookie.slice(prefix.length));
    const separator = value.indexOf(".");
    if (separator > 0 && separator < value.length - 1) {
      return { state: value.slice(0, separator), adminUserId: value.slice(separator + 1) };
    }
  }
  return undefined;
}

export type InstallResult =
  | "connected"
  | "cancelled"
  | "invalid-state"
  | "invalid-code"
  | "personal"
  | "already-claimed"
  | "stale";

/**
 * Finishes the install page's round trip: checks `state` before anything else, so a code cannot be
 * injected into another admin's flow, then claims the installation and records it.
 */
export async function completeLeywayInstall(
  config: Readonly<LeywayConfig>,
  store: Readonly<LeywayInstallationStore>,
  input: Readonly<{ callbackUrl: string; cookieHeader: string; adminUserId: string }>,
): Promise<InstallResult> {
  const query = new URL(input.callbackUrl).searchParams;
  const expected = readStateCookie(input.cookieHeader);
  const state = query.get("state");
  if (
    expected === undefined ||
    state === null ||
    state !== expected.state ||
    expected.adminUserId !== input.adminUserId
  ) {
    return "invalid-state";
  }
  if (query.get("error") !== null) {
    return "cancelled";
  }
  const code = query.get("code");
  if (code === null || code === "") {
    return "invalid-code";
  }
  const claimed = await claimInstallation(config, { code, externalAccount: IS3A_TENANT });
  if (claimed.status !== "claimed") {
    return claimed.status;
  }
  const { installation } = claimed;
  // IS3A's tenant is an association, so it links to a Leyway organization, not someone's own account.
  if (installation.owner.kind !== "org") {
    return "personal";
  }
  const now = new Date().toISOString();
  const existing = await store.load(config.clientId);
  await store.save({
    oauthClientId: config.clientId,
    leywayOrigin: config.origin,
    installationId: installation.id,
    appId: installation.appId,
    owner: installation.owner,
    grantedPermissions: installation.grantedPermissions,
    resourceScope: installation.resourceScope,
    activation: installation.activation,
    status: "connected",
    connectedByUserId: input.adminUserId,
    connectedAt:
      existing?.installationId === installation.id &&
      existing.activation === installation.activation
        ? existing.connectedAt
        : now,
    updatedAt: now,
  });
  return "connected";
}

/**
 * Whether a credential acts for the installation IS3A claimed. Leyway issues credentials for the
 * owner's installation as it is now: after the owner reinstalls IS3A without connecting from IS3A,
 * that is an activation IS3A never claimed, which may even be linked to another site.
 */
function isBoundTo(record: LeywayInstallationRecord, binding: InstallationBinding): boolean {
  return (
    binding.activation === record.activation &&
    binding.externalAccountId === IS3A_TENANT.id &&
    backofficeContextScopesEqual(binding.owner, record.owner)
  );
}

export type LeywayConnection =
  | { readonly status: "not-connected" }
  | { readonly status: "disconnected"; readonly record: LeywayInstallationRecord }
  /** Leyway's installation is no longer the one IS3A claimed; only connecting again replaces it. */
  | { readonly status: "stale"; readonly record: LeywayInstallationRecord }
  | { readonly status: "refused"; readonly record: LeywayInstallationRecord }
  | {
      readonly status: "issued";
      readonly client: Extract<InstallationCredential, { status: "issued" }>["client"];
      readonly record: LeywayInstallationRecord;
    };

/**
 * Leyway's API as IS3A's installation in `scope`, or why not. A refusal in IS3A's own workspace,
 * which every active installation reaches, means the organization uninstalled IS3A: the record is
 * marked disconnected and kept, so connecting again restores the same tenant. So is a credential
 * for an installation IS3A did not claim, which IS3A never uses.
 */
export async function connectToLeyway(
  config: Readonly<LeywayConfig>,
  store: Readonly<LeywayInstallationStore>,
  pickScope: (record: LeywayInstallationRecord) => LeywayScope,
): Promise<LeywayConnection> {
  const record = await store.load(config.clientId);
  if (record === undefined) {
    return { status: "not-connected" };
  }
  if (record.status === "disconnected") {
    return { status: "disconnected", record };
  }
  const disconnected = { ...record, status: "disconnected" } as const;
  const scope = pickScope(record);
  const credential = await connectAsInstallation(config, scope);
  if (credential.status === "issued") {
    if (isBoundTo(record, credential.binding)) {
      return { status: "issued", client: credential.client, record };
    }
    await store.markDisconnected(record);
    return { status: "stale", record: disconnected };
  }
  const workspaceScope = leywayWorkspaceScope(record);
  const workspace = backofficeContextScopesEqual(scope, workspaceScope)
    ? credential
    : await connectAsInstallation(config, workspaceScope);
  if (workspace.status === "issued" && isBoundTo(record, workspace.binding)) {
    // Still installed; the organization did not approve this scope.
    return { status: "refused", record };
  }
  await store.markDisconnected(record);
  return {
    status: workspace.status === "issued" ? "stale" : "disconnected",
    record: disconnected,
  };
}
