import { isObject } from "../json.js";
import { isCount, isFinding } from "../finding-schema.js";
import { isDocumentAssessment } from "../content-schema.js";
import { isMetadataCoverage, isUnmappedComponents } from "../coverage-schema.js";
import { LAYERS_ORDERED } from "../types.js";
import type { FindingsPayload } from "../data-route.js";
import type { RefreshSummary } from "../plugin.js";

function isRoute(value: unknown): boolean {
  return isObject(value)
    && [value.route, value.title, value.status, value.collection, value.id,
      value.editUrl, value.publishedUrl].every(item => typeof item === "string")
    && [value.findingCount, value.errorCount, value.warningCount].every(isCount)
    && (value.assessment === undefined || isDocumentAssessment(value.assessment))
    && (value.body_coverage === undefined || value.body_coverage === "complete"
      || value.body_coverage === "partial" || value.body_coverage === "unavailable")
    && (value.body_projected_blocks === undefined || isCount(value.body_projected_blocks))
    && (value.metadata_coverage === undefined || isMetadataCoverage(value.metadata_coverage))
    && (value.body_unmapped_components === undefined || isUnmappedComponents(value.body_unmapped_components));
}

export function isFindingsData(value: unknown): value is FindingsPayload {
  if (!isObject(value) || !isObject(value.totals)) return false;
  const { totals } = value;
  return [totals.routes, totals.findings, totals.errors, totals.warnings, totals.documentsIndexed].every(isCount)
    && (totals.routesWithFindings === undefined || isCount(totals.routesWithFindings))
    && (totals.documentsWithoutFindings === undefined || isCount(totals.documentsWithoutFindings))
    && Array.isArray(value.routes) && value.routes.every(isRoute)
    && Array.isArray(value.findings) && value.findings.every((item: unknown) =>
      isObject(item) && typeof item.route === "string" && isFinding(item))
    && Array.isArray(value.sitewideFindings) && value.sitewideFindings.every(isFinding)
    && (value.sitewideAssessment === undefined || isDocumentAssessment(value.sitewideAssessment))
    && Array.isArray(value.layerBreakdown) && value.layerBreakdown.every((item: unknown) =>
      isObject(item) && LAYERS_ORDERED.some(layer => layer === item.layer)
      && [item.total, item.errors, item.warnings].every(isCount));
}

export function isRefreshData(value: unknown): value is {
  payload: FindingsPayload;
  summary: RefreshSummary | null;
} {
  if (!isObject(value) || !isFindingsData(value.payload)) return false;
  const { summary } = value;
  return summary === null || (isObject(summary)
    && [summary.documentsScanned, summary.routesUpdated, summary.totalFindings].every(isCount)
    && Array.isArray(summary.errors) && summary.errors.every(item => typeof item === "string"));
}
