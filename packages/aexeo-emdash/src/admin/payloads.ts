import { isFactValidationResult } from "../facts-schema.js";
import { isCount } from "../finding-schema.js";
import { isObject } from "../json.js";
import { isSourceResult, type SourceResult } from "../presence-check.js";

export interface ManifestData {
  manifest: unknown | null;
  present: boolean;
}

export interface ValidationResult {
  validation: {
    valid: boolean;
    errors: string[];
    warnings: string[];
    organization_present: boolean;
    product_count: number;
    preferred_term_count: number;
    forbidden_term_count: number;
  };
  assessment: {
    score: number;
    score_ceiling: number;
    pages_analyzed: number;
    pages_with_schema: number;
    structured_truth_source: string;
    mismatches: Array<{
      route: string;
      field: string;
      expected: string;
      observed: string;
      source: string;
      severity: "error" | "warning";
    }>;
  };
}

export function isManifestData(value: unknown): value is ManifestData {
  return isObject(value) && ((value.present === false && value.manifest === null)
    || (value.present === true && isObject(value.manifest)));
}

export function isManifestPrompt(value: unknown): value is { prompt: string } {
  return isObject(value) && typeof value.prompt === "string";
}

export function isManifestSaved(value: unknown): value is { saved: true } {
  return isObject(value) && value.saved === true;
}

export function isValidationResult(value: unknown): value is ValidationResult {
  if (!isFactValidationResult(value)) return false;
  const validation: Record<string, unknown> = value.validation;
  const assessment: Record<string, unknown> = value.assessment;
  return typeof validation.organization_present === "boolean"
    && Array.isArray(validation.warnings) && validation.warnings.every(warning => typeof warning === "string")
    && isCount(validation.product_count) && isCount(validation.preferred_term_count) && isCount(validation.forbidden_term_count)
    && isCount(assessment.score) && isCount(assessment.score_ceiling)
    && isCount(assessment.pages_analyzed) && isCount(assessment.pages_with_schema)
    && typeof assessment.structured_truth_source === "string"
    && value.assessment.mismatches.every((item: Record<string, unknown>) => typeof item.route === "string"
      && typeof item.expected === "string" && typeof item.observed === "string" && typeof item.source === "string");
}

type PresenceState =
  | "no_manifest"
  | "no_organization"
  | "empty"
  | "fresh"
  | "stale";

export interface PresenceData {
  state: PresenceState;
  results: SourceResult[];
  generatedAt: string | null;
  entityName: string | null;
  ageMinutes: number | null;
}

export function isPresenceData(value: unknown): value is PresenceData {
  if (!isObject(value)) return false;
  const { state, results, ageMinutes, generatedAt, entityName } = value;
  return (state === "no_manifest" || state === "no_organization" || state === "empty" || state === "fresh" || state === "stale")
    && Array.isArray(results) && results.every(isSourceResult)
    && (entityName === null || typeof entityName === "string")
    && (ageMinutes === null || isCount(ageMinutes))
    && (generatedAt === null || (typeof generatedAt === "string" && Number.isFinite(Date.parse(generatedAt))));
}
