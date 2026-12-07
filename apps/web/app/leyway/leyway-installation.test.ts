import { BACKOFFICE_PERMISSION } from "@fragno-dev/backoffice-api/v0/shared/permissions";
import { backofficeScopePathSegment } from "@fragno-dev/backoffice-api/v0/shared/scope";
import { describe, expect, it } from "vite-plus/test";

import { FakeLeyway, MemoryLeywayStore } from "./fake-leyway.test-support";
import {
  LeywayConfigurationError,
  LeywayUnavailableError,
  trustedOrigin,
  withDeadline,
  type LeywayConfig,
} from "./leyway-client.server";
import {
  completeLeywayInstall,
  connectToLeyway,
  LEYWAY_CALLBACK_PATH,
  leywayOrganizationScope,
  leywayWorkspaceScope,
  startLeywayInstall,
  type InstallResult,
  type LeywayInstallationStore,
} from "./leyway-installation.server";
import { LEYWAY_REQUESTED_PERMISSIONS, missingLeywayPermissions } from "./leyway-permissions";

const SITE = "https://new.is3a.nl";
const ADMIN = "admin_1";
const IS3A_ORG = { kind: "org", orgId: "org_is3a" } as const;

/** Clicks "Connect to Leyway", then follows Leyway's redirect back with what `respond` adds. */
async function connect(
  config: Readonly<LeywayConfig>,
  store: Readonly<LeywayInstallationStore>,
  respond: (state: string) => string,
  options: Readonly<{ callbackAdmin?: string; cookie?: string }> = {},
): Promise<InstallResult> {
  const started = startLeywayInstall(config, {
    requestUrl: `${SITE}/dashboard/admin/leyway`,
    adminUserId: ADMIN,
  });
  const state = new URL(started.location).searchParams.get("state") ?? "";
  const cookie = options.cookie ?? started.setCookie.split(";")[0];
  return completeLeywayInstall(config, store, {
    callbackUrl: `${SITE}${LEYWAY_CALLBACK_PATH}?${respond(state)}`,
    cookieHeader: `theme=dark; ${cookie}`,
    adminUserId: options.callbackAdmin ?? ADMIN,
  });
}

function approved(code: string): (state: string) => string {
  return (state) => new URLSearchParams({ code, state }).toString();
}

describe("Connecting IS3A to a Leyway organization", () => {
  it("sends the admin to Leyway's install page with a callback on this site and a one-time state", () => {
    const leyway = new FakeLeyway();
    const { location, setCookie } = startLeywayInstall(leyway.config(), {
      requestUrl: `${SITE}/dashboard/admin/leyway`,
      adminUserId: ADMIN,
    });
    const url = new URL(location);
    expect(`${url.origin}${url.pathname}`).toBe(`${leyway.origin}/backoffice/apps/install`);
    expect(url.searchParams.get("client_id")).toBe(leyway.clientId);
    expect(url.searchParams.get("redirect_uri")).toBe(`${SITE}${LEYWAY_CALLBACK_PATH}`);
    expect(url.searchParams.get("state")).toMatch(/^[0-9a-f-]{36}$/u);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain(`Path=${LEYWAY_CALLBACK_PATH}`);
    // Neither the browser redirect nor its cookie carries IS3A's secret.
    expect(`${location} ${setCookie}`).not.toContain(leyway.clientSecret);
  });

  it("reopens the install page on the organization IS3A is linked to", async () => {
    const leyway = new FakeLeyway();
    const store = new MemoryLeywayStore();
    await connect(leyway.config(), store, approved(leyway.approve(IS3A_ORG)));
    const record = store.records.get(leyway.clientId);
    const first = startLeywayInstall(leyway.config(), {
      requestUrl: `${SITE}/dashboard/admin/leyway`,
      adminUserId: ADMIN,
    });
    const review = startLeywayInstall(leyway.config(), {
      requestUrl: `${SITE}/dashboard/admin/leyway`,
      adminUserId: ADMIN,
      linkedOwner: record?.owner,
    });

    expect(new URL(first.location).searchParams.has("owner")).toBe(false);
    // The value the install page gives that organization's option.
    expect(new URL(review.location).searchParams.get("owner")).toBe(
      backofficeScopePathSegment({ kind: "org", orgId: IS3A_ORG.orgId, jurisdiction: "eu" }),
    );
  });

  it("links the organization an admin approves and then acts there as the installation", async () => {
    const leyway = new FakeLeyway();
    const store = new MemoryLeywayStore();
    const code = leyway.approve(IS3A_ORG, {
      grantedPermissions: [BACKOFFICE_PERMISSION.org.read],
    });

    await expect(connect(leyway.config(), store, approved(code))).resolves.toBe("connected");

    const record = store.records.get(leyway.clientId);
    expect(record).toMatchObject({
      leywayOrigin: leyway.origin,
      appId: leyway.appId,
      owner: { kind: "org", orgId: IS3A_ORG.orgId },
      grantedPermissions: [BACKOFFICE_PERMISSION.org.read],
      resourceScope: { kind: "owner" },
      activation: 1,
      status: "connected",
      connectedByUserId: ADMIN,
    });
    expect(JSON.stringify(record)).not.toContain(leyway.clientSecret);
    expect(leyway.linkedAccount(IS3A_ORG)).toBe("is3a");

    const connection = await connectToLeyway(leyway.config(), store, leywayOrganizationScope);
    expect(connection.status).toBe("issued");
  });

  it("links nothing when the state is forged, missing, or another admin's", async () => {
    const leyway = new FakeLeyway();
    const store = new MemoryLeywayStore();
    const code = leyway.approve(IS3A_ORG);
    const results = [
      await connect(leyway.config(), store, () =>
        new URLSearchParams({ code, state: "forged" }).toString(),
      ),
      await connect(leyway.config(), store, approved(code), { cookie: "is3a_leyway_install=" }),
      await connect(leyway.config(), store, approved(code), { callbackAdmin: "admin_2" }),
    ];

    expect(results).toEqual(["invalid-state", "invalid-state", "invalid-state"]);
    expect(store.records.size).toBe(0);
    // The code was never redeemed, so it cannot have been claimed for IS3A.
    expect(leyway.requests).not.toContain("/api/backoffice/app-installations/claim");
    expect(leyway.linkedAccount(IS3A_ORG)).toBeUndefined();
  });

  it("links nothing when the admin cancels in Leyway", async () => {
    const leyway = new FakeLeyway();
    const store = new MemoryLeywayStore();
    const result = await connect(leyway.config(), store, (state) =>
      new URLSearchParams({ error: "access_denied", state }).toString(),
    );
    expect(result).toBe("cancelled");
    expect(store.records.size).toBe(0);
    expect(leyway.requests).toEqual([]);
  });

  it("refuses an installation for someone's personal account", async () => {
    const leyway = new FakeLeyway();
    const store = new MemoryLeywayStore();
    const code = leyway.approve({ kind: "user", userId: "user_wilco" });
    await expect(connect(leyway.config(), store, approved(code))).resolves.toBe("personal");
    expect(store.records.size).toBe(0);
  });

  it("reports expired codes and installations linked to another site", async () => {
    const leyway = new FakeLeyway();
    const store = new MemoryLeywayStore();
    await expect(connect(leyway.config(), store, approved("code_expired"))).resolves.toBe(
      "invalid-code",
    );

    const code = leyway.approve(IS3A_ORG);
    leyway.linkElsewhere(IS3A_ORG, "other-site");

    await expect(connect(leyway.config(), store, approved(code))).resolves.toBe("already-claimed");
    expect(store.records.size).toBe(0);
  });

  it("works within the projects an owner approved instead of the whole organization", async () => {
    const leyway = new FakeLeyway();
    const store = new MemoryLeywayStore();
    const code = leyway.approve(IS3A_ORG, { projectIds: ["project_ai"] });
    await expect(connect(leyway.config(), store, approved(code))).resolves.toBe("connected");
    expect(store.records.get(leyway.clientId)?.resourceScope).toEqual({
      kind: "projects",
      projectIds: ["project_ai"],
    });

    const organization = await connectToLeyway(leyway.config(), store, leywayOrganizationScope);
    expect(organization.status).toBe("refused");
    const workspace = await connectToLeyway(leyway.config(), store, leywayWorkspaceScope);
    expect(workspace.status).toBe("issued");
    expect(store.records.get(leyway.clientId)?.status).toBe("connected");
  });

  it("marks the tenant disconnected on uninstall and restores the same tenant on reconnecting", async () => {
    const leyway = new FakeLeyway();
    const store = new MemoryLeywayStore();
    await connect(leyway.config(), store, approved(leyway.approve(IS3A_ORG)));
    const first = store.records.get(leyway.clientId);

    leyway.uninstall(IS3A_ORG);
    const refused = await connectToLeyway(leyway.config(), store, leywayOrganizationScope);
    expect(refused.status).toBe("disconnected");
    expect(store.records.get(leyway.clientId)).toMatchObject({
      status: "disconnected",
      installationId: first?.installationId,
    });
    // Disconnected stays disconnected without asking Leyway again.
    const before = leyway.requests.length;
    const again = await connectToLeyway(leyway.config(), store, leywayOrganizationScope);
    expect(again.status).toBe("disconnected");
    expect(leyway.requests).toHaveLength(before);

    const reinstalled = leyway.approve(IS3A_ORG);
    await expect(connect(leyway.config(), store, approved(reinstalled))).resolves.toBe("connected");
    expect(store.records.get(leyway.clientId)).toMatchObject({
      status: "connected",
      installationId: first?.installationId,
      activation: 2,
    });
    const restored = await connectToLeyway(leyway.config(), store, leywayOrganizationScope);
    expect(restored.status).toBe("issued");
  });

  it("stops using an installation IS3A did not claim, until an admin connects again", async () => {
    const leyway = new FakeLeyway();
    const store = new MemoryLeywayStore();
    await connect(leyway.config(), store, approved(leyway.approve(IS3A_ORG)));

    // The owner reinstalls IS3A in Leyway without connecting from IS3A: Leyway issues credentials
    // for the new activation, which IS3A never claimed.
    leyway.uninstall(IS3A_ORG);
    const unclaimed = leyway.approve(IS3A_ORG);
    const stale = await connectToLeyway(leyway.config(), store, leywayOrganizationScope);
    expect(stale.status).toBe("stale");
    expect(store.records.get(leyway.clientId)).toMatchObject({
      status: "disconnected",
      activation: 1,
    });

    await expect(connect(leyway.config(), store, approved(unclaimed))).resolves.toBe("connected");
    const restored = await connectToLeyway(leyway.config(), store, leywayOrganizationScope);
    expect(restored.status).toBe("issued");
  });

  it("stops using an activation it claimed once another copy of IS3A claimed a newer one", async () => {
    const leyway = new FakeLeyway();
    const store = new MemoryLeywayStore();
    await connect(leyway.config(), store, approved(leyway.approve(IS3A_ORG)));

    // A second database behind the same client, such as a restored backup, links the reinstall.
    leyway.uninstall(IS3A_ORG);
    const otherCopy = new MemoryLeywayStore();
    await connect(leyway.config(), otherCopy, approved(leyway.approve(IS3A_ORG)));

    const stale = await connectToLeyway(leyway.config(), store, leywayWorkspaceScope);
    expect(stale.status).toBe("stale");
    const current = await connectToLeyway(leyway.config(), otherCopy, leywayWorkspaceScope);
    expect(current.status).toBe("issued");
  });

  it("stops using an installation another site claimed, even where the owner's scope is refused", async () => {
    const leyway = new FakeLeyway();
    const store = new MemoryLeywayStore();
    const code = leyway.approve(IS3A_ORG, { projectIds: ["project_1"] });
    await connect(leyway.config(), store, approved(code));
    leyway.linkElsewhere(IS3A_ORG, "another-site");

    const stale = await connectToLeyway(leyway.config(), store, leywayOrganizationScope);
    expect(stale.status).toBe("stale");
    expect(store.records.get(leyway.clientId)?.status).toBe("disconnected");
  });

  it("names the requested permissions an organization has not granted", () => {
    expect(missingLeywayPermissions([])).toEqual(LEYWAY_REQUESTED_PERMISSIONS);
    expect(missingLeywayPermissions([BACKOFFICE_PERMISSION.events.emit])).toEqual([]);
  });

  it("surfaces a rejected client secret instead of retrying forever", async () => {
    const leyway = new FakeLeyway();
    const store = new MemoryLeywayStore();
    const code = leyway.approve(IS3A_ORG);
    await expect(
      connect(leyway.config("wrong-secret"), store, approved(code)),
    ).rejects.toBeInstanceOf(LeywayConfigurationError);
    expect(store.records.size).toBe(0);
  });

  it("treats Leyway being down as unknown, not as an uninstall", async () => {
    const leyway = new FakeLeyway();
    const store = new MemoryLeywayStore();
    await connect(leyway.config(), store, approved(leyway.approve(IS3A_ORG)));
    leyway.reachable = false;

    await expect(
      connectToLeyway(leyway.config(), store, leywayOrganizationScope),
    ).rejects.toBeInstanceOf(LeywayUnavailableError);
    expect(store.records.get(leyway.clientId)?.status).toBe("connected");
  });

  it("keeps the link on a 403 that is not Leyway's refusal, or a credential it cannot read", async () => {
    const leyway = new FakeLeyway();
    const store = new MemoryLeywayStore();
    await connect(leyway.config(), store, approved(leyway.approve(IS3A_ORG)));

    leyway.exchangeFault = "intermediary-403";
    await expect(
      connectToLeyway(leyway.config(), store, leywayOrganizationScope),
    ).rejects.toBeInstanceOf(LeywayUnavailableError);
    leyway.exchangeFault = "opaque-token";
    await expect(connectToLeyway(leyway.config(), store, leywayOrganizationScope)).rejects.toThrow(
      SyntaxError,
    );
    expect(store.records.get(leyway.clientId)?.status).toBe("connected");
  });

  it("gives up on a stalled Leyway instead of waiting for it", async () => {
    const leyway = new FakeLeyway();
    const store = new MemoryLeywayStore();
    await connect(leyway.config(), store, approved(leyway.approve(IS3A_ORG)));

    leyway.exchangeFault = "hang";
    const stalled = leyway.config(leyway.clientSecret, (fetch) => withDeadline(fetch, 20));
    await expect(connectToLeyway(stalled, store, leywayOrganizationScope)).rejects.toBeInstanceOf(
      LeywayUnavailableError,
    );
    expect(store.records.get(leyway.clientId)?.status).toBe("connected");
  });

  it("leaves a claim saved since the refusal connected", async () => {
    const leyway = new FakeLeyway();
    const store = new MemoryLeywayStore();
    await connect(leyway.config(), store, approved(leyway.approve(IS3A_ORG)));
    const refused = store.records.get(leyway.clientId);

    // Another organization's installation, which also starts at activation 1, is linked meanwhile.
    const otherOrg = { kind: "org", orgId: "org_other" } as const;
    await connect(leyway.config(), store, approved(leyway.approve(otherOrg)));
    if (refused !== undefined) {
      await store.markDisconnected(refused);
    }
    expect(store.records.get(leyway.clientId)).toMatchObject({
      status: "connected",
      owner: otherOrg,
      activation: 1,
    });
  });

  it("sends IS3A's secret only over HTTPS, or to this machine", () => {
    expect(trustedOrigin("https://leyway.com/path", "LEYWAY_URL")).toBe("https://leyway.com");
    expect(trustedOrigin("http://127.0.0.1:5173", "LEYWAY_URL")).toBe("http://127.0.0.1:5173");
    expect(() => trustedOrigin("http://leyway.com", "LEYWAY_URL")).toThrow(
      LeywayConfigurationError,
    );
  });
});
