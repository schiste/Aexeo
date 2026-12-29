import { isCount, isSourceLocation } from "./finding-schema.js";
import { isObject } from "./json.js";

const capabilities = [
  "text", "source_text", "metadata", "headings", "heading_levels", "section_structure", "structured_lists",
  "classified_paragraphs", "paragraphs", "links", "link_destinations", "link_reachability", "literal_markdown_links",
  "collection_metadata", "site", "extension", "text_and_evidence",
];

// Older local evaluators can omit some gate metadata. Present fields share
// the same contract with the full bridge report and saved assessments.
export function isGateSummary(v: unknown, coverage: "complete" | "partial" = "complete"): boolean {
  const partial = coverage === "partial";
  return isObject(v)
    && ((partial && v.gate_id === undefined) || typeof v.gate_id === "string")
    && (v.status === "passed" || v.status === "failed" || v.status === "not_checked")
    && ((partial && v.blocking === undefined) || typeof v.blocking === "boolean")
    && ((partial && v.scope === undefined) || v.scope === "document" || v.scope === "collection" || v.scope === "site")
    && ((partial && v.required_capability === undefined) || capabilities.some(capability => capability === v.required_capability))
    && ((partial && v.reason === undefined) || v.reason === null || typeof v.reason === "string")
    && (v.measurements === undefined || (isObject(v.measurements) && Object.values(v.measurements).every(isCount)));
}

export function isSourceMapping(v: unknown): boolean {
  return isObject(v) && isCount(v.eligible) && isCount(v.mapped) && isCount(v.unmapped)
    && v.eligible === v.mapped + v.unmapped;
}

export function isIndexedSourceLocation(v: unknown): boolean {
  return isObject(v) && typeof v.gate_id === "string" && isCount(v.finding_index) && isSourceLocation(v);
}
