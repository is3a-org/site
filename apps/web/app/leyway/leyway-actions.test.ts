import { BACKOFFICE_PERMISSION } from "@fragno-dev/backoffice-api/v0/shared/permissions";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { InMemoryAdapter } from "@fragno-dev/db";
import { createFormsFragment } from "@fragno-dev/forms";

import { formJsonObjectSchema } from "~/components/ui/form-builder/form-schema-contracts";
import type { FormJsonObject } from "~/components/ui/form-builder/types";
import { membershipRequestForm } from "~/fragno/membership-request-form";

import {
  FakeLeyway,
  MemoryLeywayStore,
  type ActionRequestOptions,
} from "./fake-leyway.test-support";
import { formActionInputSchemas, IS3A_LEYWAY_ACTIONS, LEYWAY_ACTIONS_PATH } from "./form-actions";
import { answerFormAction } from "./form-actions.server";
import {
  handleLeywayAction,
  MAX_ACTION_REQUEST_BYTES,
  type LeywayActionContext,
} from "./leyway-actions.server";
import {
  completeLeywayInstall,
  LEYWAY_CALLBACK_PATH,
  startLeywayInstall,
} from "./leyway-installation.server";

const SITE = "https://new.is3a.nl";
const ENDPOINT = `${SITE}${LEYWAY_ACTIONS_PATH}`;
const ORG = "org_is3a";

interface ActionAnswer {
  readonly status: number;
  readonly body: FormJsonObject;
}

interface Harness {
  readonly leyway: FakeLeyway;
  readonly store: MemoryLeywayStore;
  readonly forms: ReturnType<typeof createFormsFragment>;
  /** How many verified calls reached the actions. */
  readonly ran: { count: number };
  readonly context: LeywayActionContext;
  readonly call: (
    actionId: string,
    input: FormJsonObject,
    options?: ActionRequestOptions,
  ) => Promise<ActionAnswer>;
  readonly status: (
    actionId: string,
    input: FormJsonObject,
    options?: ActionRequestOptions,
  ) => Promise<number>;
}

const idSchema = z.object({ id: z.string() });

/** IS3A with real forms in memory, linked to a Leyway organization that granted events.emit. */
async function linkedSite(): Promise<Harness> {
  const leyway = new FakeLeyway();
  const store = new MemoryLeywayStore();
  const forms = createFormsFragment(
    { staticForms: [membershipRequestForm] },
    { databaseAdapter: new InMemoryAdapter() },
  );
  const code = leyway.approve(
    { kind: "org", orgId: ORG },
    { grantedPermissions: [BACKOFFICE_PERMISSION.events.emit] },
  );
  const started = startLeywayInstall(leyway.config(), {
    requestUrl: `${SITE}/dashboard/admin/leyway`,
    adminUserId: "admin_1",
  });
  const state = new URL(started.location).searchParams.get("state") ?? "";
  const linked = await completeLeywayInstall(leyway.config(), store, {
    callbackUrl: `${SITE}${LEYWAY_CALLBACK_PATH}?${new URLSearchParams({ code, state }).toString()}`,
    cookieHeader: started.setCookie.split(";")[0],
    adminUserId: "admin_1",
  });
  expect(linked).toBe("connected");
  const ran = { count: 0 };
  const context: LeywayActionContext = {
    config: leyway.config(),
    endpointUrl: ENDPOINT,
    store,
    // What the route does through the Durable Object, on in-memory forms.
    runAction: async (actionId, input) => {
      ran.count += 1;
      return answerFormAction(forms, SITE, actionId, JSON.stringify(input));
    },
  };
  async function call(
    actionId: string,
    input: FormJsonObject,
    options?: ActionRequestOptions,
  ): Promise<ActionAnswer> {
    const request = await leyway.actionRequest(
      ENDPOINT,
      ORG,
      { type: "action", actionId, input },
      options,
    );
    const response = await handleLeywayAction(request, context);
    const body = formJsonObjectSchema.parse(await response.json());
    if (response.ok) {
      // Leyway checks every answer against the declared output schema; so does this test.
      const declared = IS3A_LEYWAY_ACTIONS.find((action) => action.id === actionId);
      z.fromJSONSchema(declared?.outputSchema ?? { not: {} }).parse(body);
    }
    return { status: response.status, body };
  }
  return {
    leyway,
    store,
    forms,
    ran,
    context,
    call,
    status: async (actionId, input, options) => {
      const answer = await call(actionId, input, options);
      return answer.status;
    },
  };
}

const contactFields: readonly FormJsonObject[] = [
  { label: "Your name", type: "text", required: true },
  { label: "Email", type: "email", required: true },
  { label: "Topic", type: "select", options: ["Security", "AI"] },
  { label: "Tell us more", type: "label" },
  { label: "Abstract", type: "textarea", placeholder: "A few sentences" },
];

const contactForm: FormJsonObject = {
  title: "Speaker request",
  description: "Propose a talk.",
  status: "open",
  fields: contactFields,
};

describe("Leyway calling IS3A's form actions", () => {
  it("declares input and output schemas Leyway can compile", () => {
    for (const action of IS3A_LEYWAY_ACTIONS) {
      expect(() => z.fromJSONSchema(action.inputSchema)).not.toThrow();
      expect(() => z.fromJSONSchema(action.outputSchema)).not.toThrow();
    }
  });

  it("declares each action's input from the validator its handler parses with", () => {
    expect(IS3A_LEYWAY_ACTIONS.map((action) => action.id).toSorted()).toEqual(
      Object.keys(formActionInputSchemas).toSorted(),
    );
    const create = IS3A_LEYWAY_ACTIONS.find((action) => action.id === "forms.create");
    const declared = z.fromJSONSchema(create?.inputSchema ?? { not: {} });
    const samples: readonly FormJsonObject[] = [
      contactForm,
      { title: "No fields", fields: [] },
      { ...contactForm, owner: "someone" },
      { ...contactForm, fields: [{ label: "Upload", type: "file" }] },
      { ...contactForm, slug: "Not A Slug" },
    ];
    for (const sample of samples) {
      expect(declared.safeParse(sample).success).toBe(
        formActionInputSchemas["forms.create"].safeParse(sample).success,
      );
    }
    expect(declared.safeParse(contactForm).success).toBe(true);
  });

  it("answers a ping from the linked installation", async () => {
    const site = await linkedSite();
    const request = await site.leyway.actionRequest(ENDPOINT, ORG, { type: "ping" });
    const response = await handleLeywayAction(request, site.context);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  it("creates a form the dashboard builder can edit, and reads it back", async () => {
    const site = await linkedSite();
    const created = await site.call("forms.create", contactForm);
    expect(created.status).toBe(200);
    expect(created.body.form).toMatchObject({
      slug: "speaker-request",
      url: `${SITE}/forms/speaker-request`,
      status: "open",
      description: "Propose a talk.",
      fields: [
        { name: "your_name", label: "Your name", type: "text", required: true },
        { name: "email", label: "Email", type: "email", required: true },
        {
          name: "topic",
          label: "Topic",
          type: "select",
          required: false,
          options: ["Security", "AI"],
        },
        { label: "Tell us more", type: "label", required: false },
        {
          name: "abstract",
          label: "Abstract",
          type: "textarea",
          required: false,
          placeholder: "A few sentences",
        },
      ],
    });

    const listed = await site.call("forms.list", {});
    const slugs = z
      .array(z.object({ slug: z.string(), status: z.string() }))
      .parse(listed.body.forms);
    expect(slugs).toContainEqual({ slug: "speaker-request", status: "open" });
    expect(slugs).toContainEqual({ slug: membershipRequestForm.slug, status: "static" });

    // A repeated create, as after a lost answer, does not make a second form.
    expect(await site.status("forms.create", contactForm)).toBe(409);
  });

  it("updates fields by name, keeps built-in forms read-only, and rejects bad input", async () => {
    const site = await linkedSite();
    const created = await site.call("forms.create", contactForm);
    const formId = idSchema.parse(created.body.form).id;

    const duplicate = await site.call("forms.update", {
      formId,
      fields: [...contactFields, { name: "your_name", label: "Full name", type: "text" }],
    });
    expect(duplicate).toMatchObject({
      status: 400,
      body: { message: 'Two fields are named "your_name".' },
    });

    const renamed = await site.call("forms.update", {
      formId,
      status: "closed",
      fields: [{ name: "your_name", label: "Full name", type: "text", required: true }],
    });
    expect(renamed.status).toBe(200);
    expect(renamed.body.form).toMatchObject({
      status: "closed",
      version: 2,
      fields: [{ name: "your_name", label: "Full name", type: "text", required: true }],
    });

    const builtIn = { formId: membershipRequestForm.id, title: "Mine" };
    expect(await site.status("forms.update", builtIn)).toBe(403);
    expect(await site.status("forms.update", { formId })).toBe(400);
    expect(await site.status("forms.create", { title: "No fields", fields: [] })).toBe(400);
    expect(await site.status("forms.get", { formId: "missing" })).toBe(404);
  });

  it("reads submissions without the submitter's IP address, and only deletes empty forms", async () => {
    const site = await linkedSite();
    const created = await site.call("forms.create", contactForm);
    const formId = idSchema.parse(created.body.form).id;
    const submitted = await site.forms.callRoute("POST", "/:slug/submit", {
      pathParams: { slug: "speaker-request" },
      headers: { "CF-Connecting-IP": "203.0.113.7", "User-Agent": "Test" },
      body: { data: { your_name: "Ada", email: "ada@example.com" } },
    });
    expect(submitted.type).toBe("json");

    const page = await site.call("forms.submissions.list", { formId, pageSize: 10 });
    expect(page.status).toBe(200);
    const [submission] = z.array(formJsonObjectSchema).parse(page.body.submissions);
    expect(submission).toMatchObject({
      formId,
      data: { your_name: "Ada", email: "ada@example.com" },
    });
    expect(submission).not.toHaveProperty("ip");
    expect(submission).not.toHaveProperty("userAgent");

    const submissionId = idSchema.parse(submission).id;
    const one = await site.call("forms.submissions.get", { submissionId });
    expect(one.body.submission).toEqual(submission);

    // Open forms may still receive submissions, so they are closed before deleting.
    const refusal = z.object({ message: z.string() });
    const open = await site.call("forms.delete", { formId });
    expect(open.status).toBe(409);
    expect(refusal.parse(open.body).message).toContain("open");
    await site.call("forms.update", { formId, status: "closed" });
    const withSubmissions = await site.call("forms.delete", { formId });
    expect(withSubmissions.status).toBe(409);
    expect(refusal.parse(withSubmissions.body).message).toContain("submissions");

    const empty = await site.call("forms.create", { ...contactForm, title: "Empty form" });
    const emptyId = idSchema.parse(empty.body.form).id;
    expect(await site.status("forms.delete", { formId: emptyId })).toBe(409);
    await site.call("forms.update", { formId: emptyId, status: "closed" });
    const deleted = await site.call("forms.delete", { formId: emptyId });
    expect(deleted).toEqual({ status: 200, body: { deleted: true } });
    expect(await site.status("forms.get", { formId: emptyId })).toBe(404);
  });

  it("names fields as the dashboard builder does, and takes back every name it returns", async () => {
    const site = await linkedSite();
    const created = await site.call("forms.create", {
      title: "Goals",
      fields: [
        { label: "2026 goals", type: "textarea" },
        { label: "Email", type: "email" },
        { label: "Email", type: "email" },
      ],
    });
    const form = z
      .object({
        id: z.string(),
        fieldsEditable: z.boolean(),
        fields: z.array(formJsonObjectSchema),
      })
      .parse(created.body.form);
    expect(form.fieldsEditable).toBe(true);
    expect(form.fields.map((field) => field.name)).toEqual(["2026_goals", "email", "email_1"]);

    const updated = await site.call("forms.update", { formId: form.id, fields: form.fields });
    expect(updated.status).toBe(200);
    expect(updated.body.form).toMatchObject({ fieldsEditable: true, version: 2 });
  });

  it("refuses to replace fields it cannot represent, and keeps them through other changes", async () => {
    const site = await linkedSite();
    const handmade = async (slug: string, dataSchema: FormJsonObject): Promise<string> => {
      const response = await site.forms.callRoute("POST", "/admin/forms", {
        body: { title: slug, slug, status: "draft", dataSchema: { ...dataSchema } },
      });
      return z.string().parse(response.type === "json" ? response.data : undefined);
    };
    const patterned = await handmade("patterned", {
      type: "object",
      properties: { code: { type: "string", title: "Code", pattern: "^[A-Z]{3}$" } },
      required: ["code"],
    });
    const unreadable = await handmade("unreadable", { type: "array", items: { type: "string" } });

    for (const formId of [patterned, unreadable]) {
      const read = await site.call("forms.get", { formId });
      expect(read.body.form).toMatchObject({ fieldsEditable: false });
      const replace = await site.call("forms.update", {
        formId,
        fields: [{ name: "code", label: "Code", type: "text" }],
      });
      expect(replace.status).toBe(409);
    }

    expect(await site.status("forms.update", { formId: patterned, title: "Renamed" })).toBe(200);
    const stored = await site.forms.callRoute("GET", "/admin/forms/:id", {
      pathParams: { id: patterned },
    });
    expect(stored.type === "json" ? stored.data.dataSchema : undefined).toMatchObject({
      properties: { code: { pattern: "^[A-Z]{3}$" } },
    });
  });

  it("keeps slugs within the fragment's limit, given or made from the title", async () => {
    const site = await linkedSite();
    const fields = [{ label: "Name", type: "text" }];
    const longTitle = await site.call("forms.create", { title: "word ".repeat(60), fields });
    expect(longTitle.status).toBe(400);
    const longSlug = await site.call("forms.create", { title: "T", slug: "a".repeat(256), fields });
    expect(longSlug.status).toBe(400);
    const titled = await site.call("forms.create", {
      title: "word ".repeat(60),
      slug: "short",
      fields,
    });
    expect(titled.status).toBe(200);
  });

  it("refuses oversized requests before reading them whole, declared or streamed", async () => {
    const site = await linkedSite();
    const oversized = "x".repeat(MAX_ACTION_REQUEST_BYTES + 1);
    const declared = new Request(ENDPOINT, { method: "POST", body: oversized });
    const declaredAnswer = await handleLeywayAction(declared, site.context);
    expect(declaredAnswer.status).toBe(413);

    const chunk = new TextEncoder().encode("x".repeat(64 * 1024));
    let sent = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller): void {
        sent += chunk.byteLength;
        controller.enqueue(chunk);
      },
    });
    // Node requires `duplex` for a streamed body; the Workers types this project uses lack it.
    const streamedInit = { method: "POST", body: endless, duplex: "half" };
    const streamed = new Request(ENDPOINT, streamedInit);
    expect(streamed.headers.get("content-length")).toBeNull();
    const streamedAnswer = await handleLeywayAction(streamed, site.context);
    expect(streamedAnswer.status).toBe(413);
    expect(sent).toBeLessThan(MAX_ACTION_REQUEST_BYTES * 2);
    expect(site.leyway.requests).not.toContain("/api/auth/jwks");
  });

  it("refuses requests that are tampered, expired, misaddressed, or for another installation", async () => {
    const site = await linkedSite();
    const tamperedBody = JSON.stringify({
      type: "action",
      actionId: "forms.delete",
      input: { formId: "x" },
    });
    const cases: [ActionRequestOptions, number][] = [
      [{ tamperedBody }, 401],
      [{ expired: true }, 401],
      [{ audience: `${SITE}/somewhere-else` }, 401],
      [{ orgId: "org_other" }, 403],
      [{ activation: 7 }, 403],
      [{ externalAccountId: "other-site" }, 403],
    ];
    for (const [options, expected] of cases) {
      expect(await site.status("forms.list", {}, options)).toBe(expected);
    }
    // None of them reached the actions.
    expect(site.ran.count).toBe(0);
    expect(await site.status("forms.nonexistent", {})).toBe(404);
  });

  it("refuses every call once IS3A is no longer linked", async () => {
    const site = await linkedSite();
    const record = await site.store.load(site.leyway.clientId);
    expect(record).toBeDefined();
    if (record !== undefined) {
      await site.store.markDisconnected(record);
    }
    expect(await site.status("forms.list", {})).toBe(403);
  });
});
