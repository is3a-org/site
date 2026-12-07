import { BACKOFFICE_PERMISSION } from "@fragno-dev/backoffice-api/v0/shared/permissions";
import type { BackofficePermissionRequirement } from "@fragno-dev/backoffice-api/v0/shared/permissions";
import { createDurableHooksProcessor } from "@fragno-dev/db/dispatchers/node";
import { describe, expect, it } from "vite-plus/test";

import { InMemoryAdapter } from "@fragno-dev/db";
import { createFormsFragment } from "@fragno-dev/forms";

import { FakeLeyway, MemoryLeywayStore } from "./fake-leyway.test-support";
import { fireLeywayFormEvent, leywayFormHooks, type LeywayFormEvent } from "./form-events.server";
import { LeywayUnavailableError } from "./leyway-client.server";
import {
  completeLeywayInstall,
  LEYWAY_CALLBACK_PATH,
  startLeywayInstall,
} from "./leyway-installation.server";

const SITE = "https://new.is3a.nl";
const ORG = { kind: "org", orgId: "org_is3a" } as const;

const EMIT = { grantedPermissions: [BACKOFFICE_PERMISSION.events.emit] };

async function linked(
  access: Readonly<{
    grantedPermissions?: readonly BackofficePermissionRequirement[];
    projectIds?: readonly string[];
  }>,
): Promise<{ leyway: FakeLeyway; store: MemoryLeywayStore }> {
  const leyway = new FakeLeyway();
  const store = new MemoryLeywayStore();
  const code = leyway.approve(ORG, access);
  const started = startLeywayInstall(leyway.config(), {
    requestUrl: `${SITE}/dashboard/admin/leyway`,
    adminUserId: "admin_1",
  });
  const state = new URL(started.location).searchParams.get("state") ?? "";
  await completeLeywayInstall(leyway.config(), store, {
    callbackUrl: `${SITE}${LEYWAY_CALLBACK_PATH}?${new URLSearchParams({ code, state }).toString()}`,
    cookieHeader: started.setCookie.split(";")[0],
    adminUserId: "admin_1",
  });
  return { leyway, store };
}

const submitted: LeywayFormEvent = {
  eventType: "form.submitted",
  payload: { submissionId: "sub_1", formId: "form_1", formVersion: 1 },
  occurredAt: "2026-12-07T10:00:00.000Z",
  idempotencyKey: "is3a:onResponseSubmitted:tx_1",
};

describe("IS3A telling Leyway about its forms", () => {
  it("fires real form hooks into the linked organization once each, without answers", async () => {
    const { leyway, store } = await linked(EMIT);
    const forms = createFormsFragment(
      { ...leywayFormHooks(() => ({ config: leyway.config(), store })) },
      { databaseAdapter: new InMemoryAdapter() },
    );
    const hooks = createDurableHooksProcessor([forms]);

    const created = await forms.callRoute("POST", "/admin/forms", {
      body: {
        title: "Speaker request",
        slug: "speaker-request",
        status: "open",
        dataSchema: {
          type: "object",
          properties: { email: { type: "string" } },
          required: ["email"],
        },
      },
    });
    expect(created.type).toBe("json");
    await forms.callRoute("POST", "/:slug/submit", {
      pathParams: { slug: "speaker-request" },
      body: { data: { email: "ada@example.com" } },
    });
    await hooks.drain();

    // Hooks run concurrently, so Leyway may store them in either order; occurredAt orders them.
    expect(leyway.events.map((event) => event.eventType).toSorted()).toEqual([
      "form.created",
      "form.submitted",
    ]);
    const createdEvent = leyway.events.find((event) => event.eventType === "form.created");
    const submittedEvent = leyway.events.find((event) => event.eventType === "form.submitted");
    expect(createdEvent).toMatchObject({
      scope: { kind: "org", orgId: ORG.orgId },
      payload: { title: "Speaker request", slug: "speaker-request", status: "open" },
    });
    expect(Object.keys(submittedEvent?.payload ?? {}).toSorted()).toEqual([
      "formId",
      "formVersion",
      "submissionId",
    ]);
    expect(JSON.stringify(leyway.events)).not.toContain("ada@example.com");
    expect(submittedEvent?.idempotencyKey).toMatch(/^is3a:onResponseSubmitted:/u);
    expect(submittedEvent?.occurredAt).toBeDefined();

    // Leyway answers a retried hook with the first event's receipt and stores nothing new.
    await fireLeywayFormEvent(leyway.config(), store, {
      eventType: "form.submitted",
      payload: { ...submittedEvent?.payload },
      occurredAt: submittedEvent?.occurredAt ?? "",
      idempotencyKey: submittedEvent?.idempotencyKey ?? "",
    });
    expect(leyway.events).toHaveLength(2);
  });

  it("skips quietly when IS3A is not linked, and stops after an uninstall", async () => {
    const unlinked = new FakeLeyway();
    await expect(
      fireLeywayFormEvent(unlinked.config(), new MemoryLeywayStore(), submitted),
    ).resolves.toBe("not-connected");
    expect(unlinked.requests).toEqual([]);

    const { leyway, store } = await linked(EMIT);
    leyway.uninstall(ORG);
    await expect(fireLeywayFormEvent(leyway.config(), store, submitted)).resolves.toBe(
      "not-connected",
    );
    const record = await store.load(leyway.clientId);
    expect(record?.status).toBe("disconnected");
    expect(leyway.events).toEqual([]);
  });

  it("fires nothing into an installation IS3A did not claim", async () => {
    const { leyway, store } = await linked(EMIT);
    leyway.uninstall(ORG);
    // Reinstalled with events.emit granted, but nobody connected from IS3A.
    leyway.approve(ORG, EMIT);
    await expect(fireLeywayFormEvent(leyway.config(), store, submitted)).resolves.toBe(
      "not-connected",
    );
    expect(leyway.events).toEqual([]);
  });

  it("reports what the organization did not approve", async () => {
    const withoutEmit = await linked({ grantedPermissions: [] });
    await expect(
      fireLeywayFormEvent(withoutEmit.leyway.config(), withoutEmit.store, submitted),
    ).resolves.toBe("not-permitted");

    const projectsOnly = await linked({
      grantedPermissions: [BACKOFFICE_PERMISSION.events.emit],
      projectIds: ["project_1"],
    });
    await expect(
      fireLeywayFormEvent(projectsOnly.leyway.config(), projectsOnly.store, submitted),
    ).resolves.toBe("scope-refused");
  });

  it("throws while Leyway is down, so the durable hook retries", async () => {
    const { leyway, store } = await linked(EMIT);
    leyway.reachable = false;
    await expect(fireLeywayFormEvent(leyway.config(), store, submitted)).rejects.toBeInstanceOf(
      LeywayUnavailableError,
    );
    const record = await store.load(leyway.clientId);
    expect(record?.status).toBe("connected");
  });
});
