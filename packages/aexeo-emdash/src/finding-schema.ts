import { isObject, parseJson } from "./json.js";
import { LAYERS_ORDERED, type Finding, type SiteIntelligenceScore } from "./types.js";

export function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function isPath(value: unknown): value is Array<string | number> {
  return Array.isArray(value) && value.every(part => typeof part === "string" || isCount(part));
}

export function isSourceLocation(value: unknown): boolean {
  return isObject(value) && isCount(value.block_index) && isCount(value.span_index) && isCount(value.utf16_offset);
}

function isLayer(value: unknown): boolean {
  return LAYERS_ORDERED.some(layer => layer === value);
}

/** Legacy findings lack layers and source coordinates. Keep unknown extension fields intact. */
export function isFinding(value: unknown): value is Finding {
  if (!isObject(value)) return false;
  const { layers, aexeo_cms_location: cms, aexeo_source_location: source } = value;
  return typeof value.rule_id === "string" && typeof value.message === "string" && typeof value.path === "string"
    && isCount(value.line) && isCount(value.column)
    && (value.severity === "error" || value.severity === "warning")
    && (value.scope === "page" || value.scope === "template" || value.scope === "sitewide")
    && (value.suggestion === null || typeof value.suggestion === "string")
    && (value.aexeo_origin === undefined || value.aexeo_origin === "content_preset")
    && (source === undefined || isSourceLocation(source))
    && (cms === undefined || (isObject(cms) && isPath(cms.path) && isCount(cms.utf16_offset)))
    && (layers === undefined || (isObject(layers) && isLayer(layers.primary)
      && Array.isArray(layers.secondaries) && layers.secondaries.every(isLayer)));
}

function isScore(value: unknown): boolean {
  return value === null || (isCount(value) && value <= 100);
}

function isSiteScore(value: unknown): value is SiteIntelligenceScore {
  if (!isObject(value)) return false;
  const { answer_pack: pack, structured_truth_source: source } = value;
  return isScore(value.citation_readiness_score) && isScore(value.truth_consistency_score)
    && isScore(value.external_trust_alignment_score)
    && isObject(pack) && isCount(pack.routes_analyzed) && isCount(pack.routes_with_answer_blocks)
    && isCount(pack.routes_with_coverage_gaps) && isCount(pack.answer_blocks)
    && (source === undefined || source === "manifest" || source === "schema" || source === "schema_and_manifest" || source === "none")
    && Array.isArray(value.route_scores) && Array.isArray(value.blockers)
    && value.blockers.every(item => isObject(item) && typeof item.message === "string"
      && (item.rule_id === undefined || typeof item.rule_id === "string")
      && (item.route === undefined || typeof item.route === "string")
      && (item.severity === undefined || typeof item.severity === "string"));
}

export function parseSiteScore(raw: string): SiteIntelligenceScore {
  const value = parseJson(raw);
  // Rust serializes Option<String> as null and severity as u8. Normalize
  // those two fields on the newly decoded object for the legacy widget.
  if (isObject(value) && Array.isArray(value.blockers)) {
    for (const item of value.blockers) {
      if (!isObject(item)) continue;
      if (item.route === null) delete item.route;
      if (isCount(item.severity) && item.severity <= 255) item.severity = String(item.severity);
    }
  }
  if (!isSiteScore(value)) throw new TypeError("WASM returned an invalid site score");
  return value;
}
