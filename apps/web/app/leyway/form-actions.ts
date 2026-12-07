/**
 * The form actions IS3A declares to Leyway, with the validators their handlers parse input with.
 * `backoffice:connect` registers this list and `form-actions.server.ts` serves it, so both describe
 * the same actions, and each declared input schema is generated from its validator. This module
 * imports only zod at runtime, so the setup script can load it with Node.
 */
import type { AppAction } from "@fragno-dev/backoffice-api/v0/apps";
import { z } from "zod";

/** Where Leyway sends IS3A's actions; registration names this path under the site's origin. */
export const LEYWAY_ACTIONS_PATH = "/api/leyway/actions";

/** Field types an action may create; each matches one in the dashboard's form builder. */
export const FORM_FIELD_TYPES = [
  "text",
  "textarea",
  "number",
  "integer",
  "slider",
  "email",
  "boolean",
  "date",
  "time",
  "datetime",
  "select",
  "label",
] as const;

export const FORM_STATUSES = ["draft", "open", "closed"] as const;

const FIELD_NAME_DESCRIPTION =
  "Key of this field's answer in submissions. Defaults to the label in snake_case. Keep a field's name when updating it, or its earlier answers no longer line up.";

/**
 * Names actions accept, which include every name `labelToFieldName` generates, such as
 * `2026_goals`. A form whose names fall outside them is not editable through actions.
 */
export const FIELD_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/u;

/** The forms fragment's limit. */
export const SLUG_MAX_LENGTH = 255;

const fieldInputSchema = z.strictObject({
  name: z.string().regex(FIELD_NAME_PATTERN).describe(FIELD_NAME_DESCRIPTION).optional(),
  label: z.string().min(1).describe("Question shown to the person filling in."),
  type: z
    .enum(FORM_FIELD_TYPES)
    .describe(
      "text, textarea (long text), number (decimals), integer, slider, email, boolean (checkbox), date, time, datetime, select (one of options), or label (a paragraph of text, not a question).",
    ),
  required: z.boolean().describe("Whether an answer is required. Defaults to false.").optional(),
  description: z.string().describe("Help text shown under the field.").optional(),
  options: z
    .array(z.string().min(1))
    .min(1)
    .describe("Choices of a select field, in order.")
    .optional(),
  minimum: z.number().describe("Lowest value of a number, integer, or slider field.").optional(),
  maximum: z.number().describe("Highest value of a number, integer, or slider field.").optional(),
  defaultValue: z.number().describe("Starting value of a slider field.").optional(),
  placeholder: z.string().describe("Hint inside an empty text or textarea field.").optional(),
});
export type FieldInput = z.output<typeof fieldInputSchema>;

const fieldsSchema = z.array(fieldInputSchema).min(1);
const slugSchema = z
  .string()
  .max(SLUG_MAX_LENGTH)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u);
const formId = z.string().min(1);

/** Each action's input, as its handler parses it. */
export const formActionInputSchemas = {
  "forms.list": z.strictObject({}),
  "forms.get": z.strictObject({ formId }),
  "forms.create": z.strictObject({
    title: z.string().min(1),
    slug: slugSchema
      .describe(
        `URL name of the form, at most ${String(SLUG_MAX_LENGTH)} characters. Defaults to the title in kebab-case.`,
      )
      .optional(),
    description: z.string().describe("Introduction shown above the fields.").optional(),
    status: z.enum(FORM_STATUSES).describe("Defaults to draft.").optional(),
    fields: fieldsSchema,
  }),
  "forms.update": z.strictObject({
    formId,
    title: z.string().min(1).optional(),
    slug: slugSchema.optional(),
    description: z.string().nullable().describe("Null removes the description.").optional(),
    status: z.enum(FORM_STATUSES).optional(),
    fields: fieldsSchema.describe("Replaces every field of the form.").optional(),
  }),
  "forms.delete": z.strictObject({ formId }),
  "forms.submissions.list": z.strictObject({
    formId,
    pageSize: z.number().int().min(1).max(100).describe("Defaults to 25.").optional(),
    cursor: z.string().min(1).describe("nextCursor of the previous page.").optional(),
    order: z.enum(["newest", "oldest"]).describe("Defaults to newest.").optional(),
  }),
  "forms.submissions.get": z.strictObject({ submissionId: z.string().min(1) }),
};

export type FormActionId = keyof typeof formActionInputSchemas;

function inputSchema(actionId: FormActionId): AppAction["inputSchema"] {
  return z.toJSONSchema(formActionInputSchemas[actionId], { io: "input" });
}

const fieldProperties = {
  name: { type: "string", description: FIELD_NAME_DESCRIPTION },
  label: { type: "string", minLength: 1, description: "Question shown to the person filling in." },
  required: { type: "boolean", description: "Whether an answer is required. Defaults to false." },
  description: { type: "string", description: "Help text shown under the field." },
  options: {
    type: "array",
    items: { type: "string", minLength: 1 },
    minItems: 1,
    description: "Choices of a select field, in order.",
  },
  minimum: { type: "number", description: "Lowest value of a number, integer, or slider field." },
  maximum: { type: "number", description: "Highest value of a number, integer, or slider field." },
  defaultValue: { type: "number", description: "Starting value of a slider field." },
  placeholder: { type: "string", description: "Hint inside an empty text or textarea field." },
};

const fieldOutputSchema = {
  type: "object",
  required: ["label", "type", "required"],
  properties: {
    ...fieldProperties,
    type: {
      enum: [...FORM_FIELD_TYPES, "unsupported"],
      description:
        "As for input; unsupported is a field the dashboard's raw JSON editor made, which actions cannot change.",
    },
  },
};

const formSummaryProperties = {
  id: { type: "string" },
  title: { type: "string" },
  slug: { type: "string" },
  description: { type: "string" },
  status: {
    enum: [...FORM_STATUSES, "static"],
    description:
      "draft (hidden), open (accepting submissions), closed (visible, not accepting), or static (built into IS3A; read-only).",
  },
  version: { type: "integer", description: "Increases whenever the fields change." },
  url: { type: "string", description: "Public page where people fill in the form." },
  createdAt: { type: "string" },
  updatedAt: { type: "string" },
};
const formSummaryRequired = ["id", "title", "slug", "status", "version", "url"];

const formSchema = {
  type: "object",
  required: [...formSummaryRequired, "fields", "fieldsEditable"],
  properties: {
    ...formSummaryProperties,
    fields: {
      type: "array",
      items: fieldOutputSchema,
      description: "The form's fields, as far as actions can represent them; see fieldsEditable.",
    },
    fieldsEditable: {
      type: "boolean",
      description:
        "False when the form has fields, validation, or layout that actions cannot represent, as forms made in the dashboard's JSON editor can. Its fields may then be incomplete or empty, and forms.update cannot replace them: change them in the IS3A dashboard.",
    },
  },
};

const formResultSchema = {
  type: "object",
  required: ["form"],
  properties: { form: formSchema },
};

const submissionSchema = {
  type: "object",
  required: ["id", "formId", "formVersion", "submittedAt", "data"],
  properties: {
    id: { type: "string" },
    formId: { type: ["string", "null"] },
    formVersion: { type: "integer" },
    submittedAt: { type: "string" },
    data: { type: "object", description: "Answers keyed by field name." },
  },
};

/** The actions IS3A serves at `LEYWAY_ACTIONS_PATH`. */
export const IS3A_LEYWAY_ACTIONS: AppAction[] = [
  {
    id: "forms.list",
    label: "List forms",
    description:
      "Every form on the IS3A site, with its status and public URL. Submissions are listed per form with forms.submissions.list.",
    inputSchema: inputSchema("forms.list"),
    outputSchema: {
      type: "object",
      required: ["forms"],
      properties: {
        forms: {
          type: "array",
          items: {
            type: "object",
            required: formSummaryRequired,
            properties: formSummaryProperties,
          },
        },
      },
    },
  },
  {
    id: "forms.get",
    label: "Get a form",
    description: "One form with its fields, as the IS3A dashboard's form builder shows them.",
    inputSchema: inputSchema("forms.get"),
    outputSchema: formResultSchema,
  },
  {
    id: "forms.create",
    label: "Create a form",
    description:
      "Create a form on the IS3A site from a list of fields. It starts as a draft unless a status is given; open makes it public at its URL. Creating a form with a slug that exists fails, so a repeated call does not create a second form.",
    inputSchema: inputSchema("forms.create"),
    outputSchema: formResultSchema,
  },
  {
    id: "forms.update",
    label: "Update a form",
    description:
      "Change a form's title, slug, description, status, or fields. Fields replace the whole list, so read the form with forms.get first and keep each field's name. Fields can only be replaced when forms.get says fieldsEditable. Built-in (static) forms cannot be changed.",
    inputSchema: inputSchema("forms.update"),
    outputSchema: formResultSchema,
  },
  {
    id: "forms.delete",
    label: "Delete a form",
    description:
      "Delete a form that is not open and has no submissions. Close an open form with forms.update first. A form with submissions keeps them, so it cannot be deleted: leave it closed. Built-in (static) forms cannot be deleted.",
    inputSchema: inputSchema("forms.delete"),
    outputSchema: {
      type: "object",
      required: ["deleted"],
      properties: { deleted: { type: "boolean" } },
    },
  },
  {
    id: "forms.submissions.list",
    label: "List a form's submissions",
    description:
      "One page of a form's submissions with their answers, newest first unless order is oldest. Pass nextCursor back as cursor for the next page.",
    inputSchema: inputSchema("forms.submissions.list"),
    outputSchema: {
      type: "object",
      required: ["submissions", "nextCursor", "hasNextPage"],
      properties: {
        submissions: { type: "array", items: submissionSchema },
        nextCursor: { type: ["string", "null"] },
        hasNextPage: { type: "boolean" },
      },
    },
  },
  {
    id: "forms.submissions.get",
    label: "Get a submission",
    description: "One submission with its answers, such as the one a form.submitted event names.",
    inputSchema: inputSchema("forms.submissions.get"),
    outputSchema: {
      type: "object",
      required: ["submission"],
      properties: { submission: submissionSchema },
    },
  },
];
