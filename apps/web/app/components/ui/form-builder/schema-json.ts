import { formJsonObjectSchema } from "./form-schema-contracts";
import type { FormJsonObject, FormJsonValue, JsonSchemaObject, UiSchemaElement } from "./types";

/** A schema or element as the JSON it is stored as: keys holding undefined disappear. */
export function asJsonObject(
  value: Readonly<JsonSchemaObject> | Readonly<UiSchemaElement> | FormJsonObject,
): FormJsonObject {
  const text = JSON.stringify(value);
  const json: unknown = JSON.parse(text);
  return formJsonObjectSchema.parse(json);
}

/** The entries of `original` whose keys `owned` does not have, or undefined when there are none. */
export function extraEntries(
  original: FormJsonObject,
  owned: FormJsonObject,
): FormJsonObject | undefined {
  const extras = Object.entries(original).filter(([key]) => !Object.hasOwn(owned, key));
  return extras.length === 0 ? undefined : Object.fromEntries(extras);
}

function asObject(value: FormJsonValue): FormJsonObject | undefined {
  const parsed = formJsonObjectSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function asArray(value: FormJsonValue): readonly FormJsonValue[] | undefined {
  return Array.isArray(value) ? value : undefined;
}

/**
 * Whether `copy` keeps everything `original` says: every key of an object with a value that keeps
 * it, and every array item in order. `copy` may add keys, such as a title the builder fills in.
 */
export function jsonKeeps(original: FormJsonValue, copy: FormJsonValue | undefined): boolean {
  if (copy === undefined) {
    return false;
  }
  const originalArray = asArray(original);
  if (originalArray !== undefined) {
    const copyArray = asArray(copy);
    return (
      copyArray?.length === originalArray.length &&
      originalArray.every((item, index) => jsonKeeps(item, copyArray[index]))
    );
  }
  const originalObject = asObject(original);
  if (originalObject !== undefined) {
    const copyObject = asObject(copy);
    return (
      copyObject !== undefined &&
      Object.entries(originalObject).every(([key, value]) => jsonKeeps(value, copyObject[key]))
    );
  }
  return original === copy;
}
