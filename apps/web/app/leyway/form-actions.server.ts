import { z } from "zod";

import type { createFormsFragment, UpdateForm } from "@fragno-dev/forms";

import {
  formJsonObjectSchema,
  formJsonValueSchema,
  generatedSchemasSchema,
} from "~/components/ui/form-builder/form-schema-contracts";
import {
  ensureUniqueFieldName,
  generateSchemas,
  labelToFieldName,
} from "~/components/ui/form-builder/schema-generator";
import {
  builderKeepsSchemas,
  hasSettingsBeyondBuilder,
  parseSchemas,
} from "~/components/ui/form-builder/schema-parser";
import type {
  FieldType,
  FormField,
  FormJsonObject,
  FormJsonValue,
  GeneratedSchemas,
} from "~/components/ui/form-builder/types";

import {
  FIELD_NAME_PATTERN,
  FORM_STATUSES,
  formActionInputSchemas,
  SLUG_MAX_LENGTH,
  type FieldInput,
  type FormActionId,
} from "./form-actions";
import type { DeepReadonly } from "./leyway-client.server";

type FormsFragment = ReturnType<typeof createFormsFragment>;

/** The forms fragment's admin routes, called as trusted server code. */
export interface FormsRoutes {
  readonly callRoute: FormsFragment["callRoute"];
}

/** An action's answer: output Leyway checks against the declared schema, or why it failed. */
export type FormActionResult =
  | { readonly ok: true; readonly output: FormActionOutput }
  | { readonly ok: false; readonly status: 400 | 403 | 404 | 409; readonly message: string };
type FormActionFailure = Extract<FormActionResult, { ok: false }>;

/** A field as actions read and write it; the dashboard builder's model, minus its internals. */
interface ActionField {
  name?: string;
  label: string;
  type: FieldType;
  required: boolean;
  description?: string;
  options?: readonly string[];
  minimum?: number;
  maximum?: number;
  defaultValue?: number;
  placeholder?: string;
}

interface FormSummary {
  readonly id: string;
  readonly title: string;
  readonly slug: string;
  readonly description?: string;
  readonly status: StoredForm["status"];
  readonly version: number;
  readonly url: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface SubmissionOutput {
  readonly id: string;
  readonly formId: string | null;
  readonly formVersion: number;
  readonly submittedAt: string;
  readonly data: FormJsonObject;
}

type FormActionOutput =
  | { readonly forms: readonly FormSummary[] }
  | {
      readonly form: FormSummary & {
        readonly fields: readonly ActionField[];
        readonly fieldsEditable: boolean;
      };
    }
  | { readonly deleted: true }
  | {
      readonly submissions: readonly SubmissionOutput[];
      readonly nextCursor: string | null;
      readonly hasNextPage: boolean;
    }
  | { readonly submission: SubmissionOutput };

/** The fragment answers dates as Date objects in process and as ISO strings over HTTP. */
const isoTimestamp = z
  .union([z.date(), z.string()])
  .transform((value) => new Date(value).toISOString());

const storedFormSchema = z.object({
  id: z.string(),
  title: z.string(),
  slug: z.string(),
  description: z.string().nullish(),
  status: z.enum([...FORM_STATUSES, "static"]),
  version: z.number(),
  dataSchema: formJsonObjectSchema,
  // Stored as null when a form was saved without a layout.
  uiSchema: formJsonObjectSchema.nullish().transform((uiSchema) => uiSchema ?? undefined),
  createdAt: isoTimestamp,
  updatedAt: isoTimestamp,
});
/** Shallow: its JSON schemas are `FormJsonObject`s, which are readonly already. */
type StoredForm = Readonly<z.output<typeof storedFormSchema>>;

const submissionSchema = z.object({
  id: z.string(),
  formId: z.string().nullable(),
  formVersion: z.number(),
  submittedAt: isoTimestamp,
  data: formJsonObjectSchema,
});
type ParsedSubmission = Readonly<z.output<typeof submissionSchema>>;

type Built<TValue> =
  | { readonly ok: true; readonly value: TValue }
  | { readonly ok: false; readonly error: string };

function failure(status: FormActionFailure["status"], message: string): FormActionFailure {
  return { ok: false, status, message };
}

/** Builds the dashboard builder's fields, so the form opens in IS3A's editor like any other. */
function toBuilderFields(inputs: readonly DeepReadonly<FieldInput>[]): Built<FormField[]> {
  const fields: FormField[] = [];
  const names = new Set<string>();
  for (const input of inputs) {
    if (input.type === "select" && input.options === undefined) {
      return { ok: false, error: `Select field "${input.label}" needs options.` };
    }
    if (input.type !== "label" && input.name !== undefined && names.has(input.name)) {
      return { ok: false, error: `Two fields are named "${input.name}".` };
    }
    // The dashboard builder's naming, so actions and the builder name fields alike.
    const base =
      input.type === "label"
        ? `label_${String(fields.length + 1)}`
        : (input.name ?? labelToFieldName(input.label));
    const name = ensureUniqueFieldName(base, [...names]);
    names.add(name);
    fields.push({
      id: crypto.randomUUID(),
      fieldName: name,
      label: input.label,
      description: input.description,
      fieldType: input.type,
      required: input.type !== "label" && input.required === true,
      options: {
        enumValues: input.options,
        minimum: input.minimum,
        maximum: input.maximum,
        defaultValue: input.defaultValue,
        placeholder: input.placeholder,
      },
    });
  }
  return { ok: true, value: fields };
}

function fromBuilderField(field: Readonly<FormField>): ActionField {
  const result: ActionField = {
    label: field.label,
    type: field.fieldType,
    required: field.required,
  };
  if (field.fieldType !== "label") {
    result.name = field.fieldName;
  }
  if (field.description !== undefined && field.description !== "") {
    result.description = field.description;
  }
  const options = field.options;
  if (options?.enumValues !== undefined) {
    result.options = options.enumValues;
  }
  if (options?.minimum !== undefined) {
    result.minimum = options.minimum;
  }
  if (options?.maximum !== undefined) {
    result.maximum = options.maximum;
  }
  if (options?.defaultValue !== undefined) {
    result.defaultValue = options.defaultValue;
  }
  if (options?.placeholder !== undefined) {
    result.placeholder = options.placeholder;
  }
  return result;
}

/** A form's fields as the dashboard builder reads them, and whether actions may replace them. */
interface ReadFields {
  readonly fields: readonly FormField[];
  /**
   * Whether the builder's fields describe the stored schema exactly. Otherwise replacing them would
   * drop what they leave out, such as a pattern or a custom layout from the JSON editor.
   */
  readonly editable: boolean;
}

function readFields(form: StoredForm): ReadFields {
  const schemas = generatedSchemasSchema.safeParse({
    dataSchema: form.dataSchema,
    uiSchema: form.uiSchema ?? { type: "VerticalLayout", elements: [] },
  });
  if (!schemas.success) {
    return { fields: [], editable: false };
  }
  const state = parseSchemas(schemas.data);
  // Actions describe fields without the settings the builder keeps but does not model, such as a
  // pattern, so replacing fields that have them would drop them.
  const representable =
    !hasSettingsBeyondBuilder(state) &&
    state.fields.every(
      (field) =>
        field.fieldType !== "unsupported" &&
        (field.fieldType === "label" || FIELD_NAME_PATTERN.test(field.fieldName)),
    );
  return {
    fields: state.fields,
    editable: representable && builderKeepsSchemas(schemas.data),
  };
}

function summary(form: StoredForm, siteOrigin: string): FormSummary {
  return {
    id: form.id,
    title: form.title,
    slug: form.slug,
    // JSON leaves undefined out, as the output schema expects when a form has no description.
    description: form.description ?? undefined,
    status: form.status,
    version: form.version,
    url: new URL(`/forms/${form.slug}`, siteOrigin).toString(),
    createdAt: form.createdAt,
    updatedAt: form.updatedAt,
  };
}

/** Answers without the submitter's IP address and browser, which agents do not need. */
function submissionOutput(parsed: ParsedSubmission): SubmissionOutput {
  return {
    id: parsed.id,
    formId: parsed.formId,
    formVersion: parsed.formVersion,
    submittedAt: parsed.submittedAt,
    data: parsed.data,
  };
}

async function loadForm(forms: FormsRoutes, formId: string): Promise<StoredForm | undefined> {
  const response = await forms.callRoute("GET", "/admin/forms/:id", { pathParams: { id: formId } });
  if (response.type === "json") {
    return storedFormSchema.parse(response.data);
  }
  if (response.type === "error" && response.status === 404) {
    return undefined;
  }
  throw new Error(`Reading form ${formId} failed with HTTP ${response.status}.`);
}

interface FragnoRefusal {
  readonly type: string;
  readonly status: number;
  readonly error?: Readonly<{ code: string; message: string }>;
}

/** Maps the fragment's refusals; anything else is a bug and throws. */
function refusal(response: FragnoRefusal): FormActionFailure {
  const code = response.error?.code ?? "";
  const message = response.error?.message ?? `HTTP ${response.status}`;
  switch (code) {
    case "NOT_FOUND": {
      return failure(404, "Form not found.");
    }
    case "SLUG_ALREADY_EXISTS": {
      return failure(409, message);
    }
    case "STATIC_FORM_READ_ONLY": {
      return failure(403, "Built-in forms cannot be changed or deleted.");
    }
    case "INVALID_JSON_SCHEMA":
    case "INVALID_CURSOR":
    case "FRAGNO_VALIDATION_ERROR": {
      return failure(400, message);
    }
    default: {
      throw new Error(
        `The forms fragment answered ${code || response.type} (HTTP ${response.status}): ${message}`,
      );
    }
  }
}

async function readForm(
  forms: FormsRoutes,
  formId: string,
  siteOrigin: string,
): Promise<FormActionResult> {
  const form = await loadForm(forms, formId);
  if (form === undefined) {
    return failure(404, "Form not found.");
  }
  const { fields, editable } = readFields(form);
  const output = {
    ...summary(form, siteOrigin),
    fields: fields.map((field) => fromBuilderField(field)),
    fieldsEditable: editable,
  };
  return { ok: true, output: { form: output } };
}

function schemasFor(fields: readonly DeepReadonly<FieldInput>[]): Built<GeneratedSchemas> {
  const built = toBuilderFields(fields);
  return built.ok ? { ok: true, value: generateSchemas({ fields: built.value }) } : built;
}

/** Leyway's action input, checked against the declared schema; each action parses it again. */
export type FormActionInput = FormJsonValue;

type FormActionHandler = (
  forms: FormsRoutes,
  siteOrigin: string,
  input: FormActionInput,
) => Promise<FormActionResult>;

/**
 * Parses the caller's input with the action's validator before running it. Only that parse can
 * blame the caller: a 400 here; contract failures inside the handler, such as an unexpected
 * fragment answer after a change committed, throw and surface as server errors.
 */
function withInput<TSchema extends z.ZodType>(
  schema: TSchema,
  handler: (
    forms: FormsRoutes,
    siteOrigin: string,
    input: z.output<TSchema>,
  ) => Promise<FormActionResult>,
): FormActionHandler {
  return async (forms, siteOrigin, input) => {
    const parsed = schema.safeParse(input);
    if (!parsed.success) {
      return failure(400, z.prettifyError(parsed.error));
    }
    return handler(forms, siteOrigin, parsed.data);
  };
}

/** The slug a form gets from its title, or why it cannot have one. */
function slugFromTitle(title: string): Built<string> {
  const slug = labelToFieldName(title).replaceAll("_", "-");
  return slug.length <= SLUG_MAX_LENGTH
    ? { ok: true, value: slug }
    : {
        ok: false,
        error: `The title makes a slug longer than ${String(SLUG_MAX_LENGTH)} characters; give a shorter slug.`,
      };
}

const handlers = {
  "forms.list": withInput(
    formActionInputSchemas["forms.list"],
    async (forms, siteOrigin): Promise<FormActionResult> => {
      const response = await forms.callRoute("GET", "/admin/forms");
      if (response.type !== "json") {
        return refusal(response);
      }
      const list = z.array(storedFormSchema).parse(response.data);
      return {
        ok: true,
        output: { forms: list.map((form) => summary(form, siteOrigin)) },
      };
    },
  ),
  "forms.get": withInput(
    formActionInputSchemas["forms.get"],
    async (forms, siteOrigin, input): Promise<FormActionResult> =>
      readForm(forms, input.formId, siteOrigin),
  ),
  "forms.create": withInput(
    formActionInputSchemas["forms.create"],
    async (forms, siteOrigin, input): Promise<FormActionResult> => {
      const schemas = schemasFor(input.fields);
      if (!schemas.ok) {
        return failure(400, schemas.error);
      }
      const slug: Built<string> =
        input.slug === undefined ? slugFromTitle(input.title) : { ok: true, value: input.slug };
      if (!slug.ok) {
        return failure(400, slug.error);
      }
      const response = await forms.callRoute("POST", "/admin/forms", {
        body: {
          title: input.title,
          slug: slug.value,
          description: input.description,
          status: input.status ?? "draft",
          dataSchema: { ...schemas.value.dataSchema },
          uiSchema: { ...schemas.value.uiSchema },
        },
      });
      if (response.type !== "json") {
        return refusal(response);
      }
      return readForm(forms, z.string().parse(response.data), siteOrigin);
    },
  ),
  "forms.update": withInput(
    formActionInputSchemas["forms.update"],
    async (forms, siteOrigin, input): Promise<FormActionResult> => {
      const { formId, fields, ...changes } = input;
      const body: UpdateForm = { ...changes };
      if (fields !== undefined) {
        const current = await loadForm(forms, formId);
        if (current === undefined) {
          return failure(404, "Form not found.");
        }
        if (!readFields(current).editable) {
          return failure(
            409,
            "This form has fields, validation, or layout that actions cannot represent, which replacing its fields would drop. Change its fields in the IS3A dashboard.",
          );
        }
        const schemas = schemasFor(fields);
        if (!schemas.ok) {
          return failure(400, schemas.error);
        }
        body.dataSchema = { ...schemas.value.dataSchema };
        body.uiSchema = { ...schemas.value.uiSchema };
      }
      if (Object.keys(body).length === 0) {
        return failure(400, "Name at least one thing to change.");
      }
      const response = await forms.callRoute("PUT", "/admin/forms/:id", {
        pathParams: { id: formId },
        body,
      });
      if (response.type !== "json") {
        return refusal(response);
      }
      return readForm(forms, formId, siteOrigin);
    },
  ),
  "forms.delete": withInput(
    formActionInputSchemas["forms.delete"],
    async (forms, _siteOrigin, input): Promise<FormActionResult> => {
      const form = await loadForm(forms, input.formId);
      if (form === undefined) {
        return failure(404, "Form not found.");
      }
      // Only a form that accepts no submissions can be checked for them reliably: the fragment
      // neither rechecks on delete nor ties submissions to forms, so one arriving between the check
      // and the delete would be orphaned.
      if (form.status === "open") {
        return failure(
          409,
          "This form is open, so submissions may still arrive. Close it with forms.update, then delete it.",
        );
      }
      const submissions = await forms.callRoute("GET", "/admin/forms/:id/submissions", {
        pathParams: { id: input.formId },
        query: { pageSize: "1" },
      });
      if (submissions.type !== "json") {
        return refusal(submissions);
      }
      if (submissions.data.submissions.length > 0) {
        return failure(
          409,
          "This form has submissions, which deleting it would orphan. Leave it closed instead.",
        );
      }
      const response = await forms.callRoute("DELETE", "/admin/forms/:id", {
        pathParams: { id: input.formId },
      });
      if (response.type !== "json") {
        return refusal(response);
      }
      return { ok: true, output: { deleted: true } };
    },
  ),
  "forms.submissions.list": withInput(
    formActionInputSchemas["forms.submissions.list"],
    async (forms, _siteOrigin, input): Promise<FormActionResult> => {
      if ((await loadForm(forms, input.formId)) === undefined) {
        return failure(404, "Form not found.");
      }
      const query = new URLSearchParams({
        sortOrder: input.order === "oldest" ? "asc" : "desc",
        pageSize: String(input.pageSize ?? 25),
      });
      if (input.cursor !== undefined) {
        query.set("cursor", input.cursor);
      }
      const response = await forms.callRoute("GET", "/admin/forms/:id/submissions", {
        pathParams: { id: input.formId },
        query,
      });
      if (response.type !== "json") {
        return refusal(response);
      }
      const submissions = z.array(submissionSchema).parse(response.data.submissions);
      return {
        ok: true,
        output: {
          submissions: submissions.map((parsedSubmission) => submissionOutput(parsedSubmission)),
          nextCursor: response.data.nextCursor,
          hasNextPage: response.data.hasNextPage,
        },
      };
    },
  ),
  "forms.submissions.get": withInput(
    formActionInputSchemas["forms.submissions.get"],
    async (forms, _siteOrigin, input): Promise<FormActionResult> => {
      const response = await forms.callRoute("GET", "/admin/submissions/:id", {
        pathParams: { id: input.submissionId },
      });
      if (response.type === "error" && response.status === 404) {
        return failure(404, "Submission not found.");
      }
      if (response.type !== "json") {
        return refusal(response);
      }
      const output = submissionOutput(submissionSchema.parse(response.data));
      return { ok: true, output: { submission: output } };
    },
  ),
} satisfies Record<FormActionId, FormActionHandler>;

export function isFormActionId(actionId: string): actionId is FormActionId {
  return Object.hasOwn(handlers, actionId);
}

/**
 * Runs one of IS3A's declared form actions. `siteOrigin` builds each form's public URL. The caller
 * has verified Leyway's signature and the tenant. Invalid input answers 400; anything else that
 * fails throws, as a server error.
 */
export async function runFormAction(
  forms: FormsRoutes,
  siteOrigin: string,
  actionId: FormActionId,
  input: FormActionInput,
): Promise<FormActionResult> {
  const handler: FormActionHandler = handlers[actionId];
  return handler(forms, siteOrigin, input);
}

/**
 * An action's answer as HTTP carries it: a status and a JSON body, the action's output or
 * `{ message }`. Text, so it crosses the Durable Object's RPC boundary as is.
 */
export interface FormActionResponse {
  readonly status: number;
  readonly body: string;
}

function failedAction(status: number, message: string): FormActionResponse {
  return { status, body: JSON.stringify({ message }) };
}

/**
 * Runs the action named `actionId` with its input as JSON text, and answers as HTTP would. This is
 * what `StripeFragmentDurableObject` serves, on the forms fragment it hosts.
 */
export async function answerFormAction(
  forms: FormsRoutes,
  siteOrigin: string,
  actionId: string,
  inputJson: string,
): Promise<FormActionResponse> {
  if (!isFormActionId(actionId)) {
    return failedAction(404, `IS3A has no action '${actionId}'.`);
  }
  const json: unknown = JSON.parse(inputJson);
  const result = await runFormAction(forms, siteOrigin, actionId, formJsonValueSchema.parse(json));
  return result.ok
    ? { status: 200, body: JSON.stringify(result.output) }
    : failedAction(result.status, result.message);
}
