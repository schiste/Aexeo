import type { ReviewDecision } from "../review-dispositions.js";
import { post } from "./api.js";
import { isAuditResponse, isHistoryResponse, isReviewResponse } from "./payloads.js";

type ReviewResponse = typeof isReviewResponse extends (value: unknown) => value is infer T ? T : never;

interface Choice {
  gate: string;
  index: number;
}

function reviewKey(auditId: string, choice: Choice) {
  return { audit_id: auditId, gate_id: choice.gate, finding_index: choice.index };
}

export function runRevisionAudit(
  { collection, id, revision }: { collection: string; id: string; revision: string },
  signal?: AbortSignal,
) {
  return post("audit-revision", { collection, id, revision }, isAuditResponse, signal);
}

export function loadRevisionAudit(auditId: string, signal?: AbortSignal) {
  return post("get-revision-audit", { audit_id: auditId }, isAuditResponse, signal);
}

export function loadReview(auditId: string, choice: Choice, signal?: AbortSignal): Promise<ReviewResponse> {
  return post("get-revision-review", reviewKey(auditId, choice), isReviewResponse, signal);
}

export function saveReview(
  auditId: string,
  choice: Choice,
  { decision, explanation }: { decision: ReviewDecision; explanation: string },
  signal?: AbortSignal,
): Promise<ReviewResponse> {
  return post("set-revision-review", { ...reviewKey(auditId, choice), decision, explanation }, isReviewResponse, signal);
}

export function loadReviewHistory(auditId: string, choice: Choice, signal?: AbortSignal) {
  return post("get-revision-review-history", reviewKey(auditId, choice), isHistoryResponse, signal);
}
