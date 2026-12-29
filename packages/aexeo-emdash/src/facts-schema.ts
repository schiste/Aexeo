import { isObject, parseJson } from "./json.js";

// The host validates and caches a subset of the fields rendered in the UI.
interface FactValidationResult {
  validation: { valid: boolean; errors: string[] };
  assessment: {
    mismatches: Array<{ field: string; severity: "error" | "warning" }>;
  };
}

export function isFactValidationResult(value: unknown): value is FactValidationResult {
  if (!isObject(value)) return false;
  const { validation, assessment } = value;
  return isObject(validation) && typeof validation.valid === "boolean"
    && Array.isArray(validation.errors) && validation.errors.every(error => typeof error === "string")
    && isObject(assessment) && Array.isArray(assessment.mismatches)
    && assessment.mismatches.every(item => isObject(item) && typeof item.field === "string"
      && (item.severity === "error" || item.severity === "warning"));
}

// Shape validation is independent of mismatches against the current site.
export function passesManifestShape(validation: FactValidationResult["validation"]): boolean {
  return validation.valid && validation.errors.length === 0;
}

export function parseFactValidationResult(raw: string): FactValidationResult {
  const value = parseJson(raw);
  if (!isFactValidationResult(value)) throw new TypeError("Invalid manifest validation response");
  return value;
}
