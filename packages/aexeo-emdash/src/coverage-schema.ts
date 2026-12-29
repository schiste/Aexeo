import type { UnmappedComponents } from "./adapter.js";
import type { CmsMetadataCoverage } from "./cms-coverage.js";
import { isCount } from "./finding-schema.js";
import { isObject } from "./json.js";

export function isUnmappedComponents(value: unknown): value is UnmappedComponents {
  return isObject(value) && typeof value.truncated === "boolean" && Array.isArray(value.entries)
    && value.entries.every(entry => isObject(entry) && (entry.kind === "block" || entry.kind === "inline")
      && typeof entry.type === "string" && isCount(entry.occurrences));
}

function strings(value: unknown): boolean {
  return Array.isArray(value) && value.every(item => typeof item === "string");
}

export function isMetadataCoverage(value: unknown): value is CmsMetadataCoverage {
  return isObject(value) && strings(value.observed_fields) && strings(value.supplied_fields)
    && strings(value.unavailable_fields) && typeof value.description_source_observed === "boolean"
    && typeof value.description_value_supplied === "boolean";
}
