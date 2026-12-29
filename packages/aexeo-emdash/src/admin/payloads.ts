import type { ContentReport } from "../content.js";
import { isContentReport } from "../content-schema.js";
import type { ReviewDecision } from "../review-dispositions.js";
import { isFactValidationResult } from "../facts-schema.js";
import { isCount } from "../finding-schema.js";
import { isObject } from "../json.js";
import { isSourceResult } from "../presence-schema.js";
import type { SourceResult } from "../presence-check.js";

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

export interface Audit {
  status: "evaluated";
  audit_id: string;
  revision: string;
  revision_status: "draft" | "published" | "stale" | "unknown";
  preset: string;
  limitation: string;
  report: ContentReport;
}
export type AuditResponse = Audit | { status: "not_checked"; reason: string };

export function isAuditResponse(value: unknown): value is AuditResponse {
  if (!isObject(value)) return false;
  if (value.status === "not_checked") return typeof value.reason === "string";
  const revision = value.revision_status;
  return value.status === "evaluated" && typeof value.audit_id === "string" && typeof value.revision === "string"
    && (revision === "draft" || revision === "published" || revision === "stale" || revision === "unknown")
    && typeof value.preset === "string" && typeof value.limitation === "string" && isContentReport(value.report);
}

interface Review {
  decision: ReviewDecision;
  explanation: string;
}
type ReviewResponse =
  | { status: "recorded"; review: Review }
  | { status: "not_recorded"; reason?: string }
  | { status: "unconfirmed" | "not_available"; reason: string };

export function isReviewDecision(value: unknown): value is ReviewDecision {
  return value === "retain_with_explanation" || value === "needs_revision" || value === "not_applicable";
}

function isReview(value: unknown): value is Review {
  return isObject(value) && isReviewDecision(value.decision) && typeof value.explanation === "string";
}

export function isReviewResponse(value: unknown): value is ReviewResponse {
  if (!isObject(value)) return false;
  if (value.status === "recorded") return isReview(value.review);
  if (value.status === "not_recorded") return value.reason === undefined || typeof value.reason === "string";
  return (value.status === "not_available" || value.status === "unconfirmed") && typeof value.reason === "string";
}

export interface HistoryEvent extends Review {
  event_id: string;
  recorded_at: string;
  actor: { kind: "authenticated_account"; id: string } | { kind: "unattributed" };
}
type HistoryResponse =
  | { status: "available"; completeness: "not_guaranteed"; events: HistoryEvent[] }
  | { status: "not_available"; reason: string };

export function isHistoryResponse(value: unknown): value is HistoryResponse {
  if (!isObject(value)) return false;
  if (value.status === "not_available") return typeof value.reason === "string";
  return value.status === "available" && value.completeness === "not_guaranteed"
    && Array.isArray(value.events) && value.events.every(event =>
      isObject(event) && typeof event.event_id === "string" && typeof event.recorded_at === "string"
      && isObject(event.actor) && (event.actor.kind === "unattributed"
        || (event.actor.kind === "authenticated_account" && typeof event.actor.id === "string"))
      && isReview(event));
}
