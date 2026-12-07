import { describe, expect, it } from "vite-plus/test";

import { getFieldTypeConfig } from "./constants";
import { generatedSchemasSchema } from "./form-schema-contracts";
import { generateSchemas } from "./schema-generator";
import { builderKeepsSchemas, hasSettingsBeyondBuilder, parseSchemas } from "./schema-parser";
import type { FormBuilderState, FormField } from "./types";

/** A form written in the JSON editor, with settings the builder shows no control for. */
const handwritten = generatedSchemasSchema.parse({
  dataSchema: {
    type: "object",
    title: "Speaker request",
    properties: {
      code: { type: "string", title: "Code", pattern: "^[A-Z]{3}$", maxLength: 3 },
      age: { type: "integer", title: "Age", minimum: 18, multipleOf: 2 },
      topic: { type: "string", title: "Topic", enum: ["Security", "AI"], default: "AI" },
    },
    required: ["age", "code"],
  },
  uiSchema: {
    type: "VerticalLayout",
    options: { compact: true },
    elements: [
      {
        type: "Control",
        scope: "#/properties/code",
        options: { placeholder: "ABC", trim: true },
        rule: { effect: "HIDE", condition: { scope: "#/properties/age", schema: { const: 0 } } },
      },
      { type: "Label", text: "About you", options: { variant: "heading" } },
      { type: "Control", scope: "#/properties/age" },
      { type: "Control", scope: "#/properties/topic" },
    ],
  },
});

/** What editing in the builder does to a field: `updateField` merges its changes. */
function edited(
  state: FormBuilderState,
  fieldName: string,
  changes: Partial<FormField>,
): FormBuilderState {
  return {
    ...state,
    fields: state.fields.map((field) =>
      field.fieldName === fieldName ? { ...field, ...changes } : field,
    ),
  };
}

describe("editing a form in the builder", () => {
  it("keeps the settings it has no controls for", () => {
    const state = parseSchemas(handwritten);
    expect(state.fields.map((field) => field.fieldType)).toEqual([
      "text",
      "label",
      "integer",
      "select",
    ]);
    expect(hasSettingsBeyondBuilder(state)).toBe(true);

    const regenerated = generateSchemas(state);
    // Required fields come back in field order; which fields are required stays the same.
    expect(regenerated.dataSchema).toEqual({
      ...handwritten.dataSchema,
      required: ["code", "age"],
    });
    expect(regenerated.uiSchema).toEqual(handwritten.uiSchema);
    expect(builderKeepsSchemas(handwritten)).toBe(true);
  });

  it("keeps them while other things about the field change", () => {
    const state = parseSchemas(handwritten);
    const age = state.fields.find((field) => field.fieldName === "age");
    const changed = edited(state, "code", { label: "Country code", required: false });
    const withMinimum = edited(changed, "age", { options: { ...age?.options, minimum: 21 } });
    const { dataSchema, uiSchema } = generateSchemas(withMinimum);

    expect(dataSchema.properties?.code).toEqual({
      type: "string",
      title: "Country code",
      pattern: "^[A-Z]{3}$",
      maxLength: 3,
    });
    expect(dataSchema.properties?.age).toMatchObject({ minimum: 21, multipleOf: 2 });
    expect(dataSchema.required).toEqual(["age"]);
    expect(uiSchema.elements?.[0]).toMatchObject({
      options: { placeholder: "ABC", trim: true },
      rule: { effect: "HIDE" },
    });
  });

  it("drops them with the field's type, which they belong to", () => {
    const state = parseSchemas(handwritten);
    const number = getFieldTypeConfig("number")?.defaultOptions;
    const retyped = edited(state, "code", { fieldType: "number", options: number });
    expect(generateSchemas(retyped).dataSchema.properties?.code).not.toHaveProperty("pattern");
  });

  it("says when it cannot keep a form's layout", () => {
    const nested = generatedSchemasSchema.parse({
      dataSchema: handwritten.dataSchema,
      uiSchema: {
        type: "VerticalLayout",
        elements: [
          {
            type: "Group",
            label: "Code",
            elements: [{ type: "Control", scope: "#/properties/code" }],
          },
          { type: "Control", scope: "#/properties/age" },
          { type: "Control", scope: "#/properties/topic" },
        ],
      },
    });
    expect(builderKeepsSchemas(nested)).toBe(false);

    const hiddenField = generatedSchemasSchema.parse({
      ...handwritten,
      uiSchema: {
        type: "VerticalLayout",
        elements: [{ type: "Control", scope: "#/properties/age" }],
      },
    });
    expect(builderKeepsSchemas(hiddenField)).toBe(false);
  });

  it("finds nothing beyond itself in a form it made", () => {
    const made = generateSchemas({
      fields: [
        { id: "1", fieldName: "email", label: "Email", fieldType: "email", required: true },
        {
          id: "2",
          fieldName: "notes",
          label: "Notes",
          fieldType: "textarea",
          required: false,
          options: { placeholder: "Anything else?" },
        },
      ],
    });
    expect(builderKeepsSchemas(made)).toBe(true);
    expect(hasSettingsBeyondBuilder(parseSchemas(made))).toBe(false);
  });
});
