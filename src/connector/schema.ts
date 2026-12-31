// The part of JSON Schema the tools use, checked by hand so the server has no dependencies.
import { isObject } from "../util.ts";

export type Schema =
  | { type: "string"; description?: string; enum?: readonly string[]; pattern?: string; minLength?: number; maxLength?: number }
  | { type: "integer"; description?: string; minimum?: number; maximum?: number }
  | { type: "boolean"; description?: string }
  | { type: "array"; description?: string; items: Schema; maxItems?: number }
  | ObjectSchema;

export interface ObjectSchema {
  type: "object";
  description?: string;
  properties: Record<string, Schema>;
  required?: readonly string[];
  additionalProperties: false;
}

/** The first problem found, as a sentence the model can act on, or null. */
export function check(schema: Schema, value: unknown, at = "arguments"): string | null {
  switch (schema.type) {
    case "string":
      if (typeof value !== "string") return `${at} must be a string`;
      if (schema.enum && !schema.enum.includes(value)) return `${at} must be one of: ${schema.enum.join(", ")}`;
      if (schema.minLength !== undefined && value.length < schema.minLength) return `${at} is empty or too short`;
      if (schema.maxLength !== undefined && value.length > schema.maxLength) return `${at} is longer than ${schema.maxLength} characters`;
      if (schema.pattern && !new RegExp(schema.pattern).test(value)) return `${at} does not match ${schema.pattern}`;
      return null;
    case "integer":
      if (typeof value !== "number" || !Number.isInteger(value)) return `${at} must be a whole number`;
      if (schema.minimum !== undefined && value < schema.minimum) return `${at} must be at least ${schema.minimum}`;
      if (schema.maximum !== undefined && value > schema.maximum) return `${at} must be at most ${schema.maximum}`;
      return null;
    case "boolean":
      return typeof value === "boolean" ? null : `${at} must be true or false`;
    case "array": {
      if (!Array.isArray(value)) return `${at} must be a list`;
      if (schema.maxItems !== undefined && value.length > schema.maxItems) return `${at} has more than ${schema.maxItems} items`;
      for (const [i, v] of value.entries()) {
        const p = check(schema.items, v, `${at}[${i}]`);
        if (p) return p;
      }
      return null;
    }
    case "object": {
      if (!isObject(value)) return `${at} must be an object`;
      for (const k of schema.required ?? []) if (value[k] === undefined) return `${k} is required`;
      for (const [k, v] of Object.entries(value)) {
        if (!Object.hasOwn(schema.properties, k)) return `${k} is not a known argument`;
        const p = v === undefined ? null : check(schema.properties[k]!, v, k);
        if (p) return p;
      }
      return null;
    }
  }
}
