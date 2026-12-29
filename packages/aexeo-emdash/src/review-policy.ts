export const REVIEW_DECISIONS = ["retain_with_explanation", "needs_revision", "not_applicable"] as const;
export type ReviewDecision = (typeof REVIEW_DECISIONS)[number];

export const EXPLANATION_LIMIT = 2000;

export function isReviewDecision(value: unknown): value is ReviewDecision {
  return REVIEW_DECISIONS.some(decision => decision === value);
}
