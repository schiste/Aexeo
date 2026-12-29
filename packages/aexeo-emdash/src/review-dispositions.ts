import { EXPLANATION_LIMIT, isReviewDecision, type ReviewDecision } from "./review-policy.js";
import { isObject } from "./json.js";
import { hasAuditIdentity } from "./revision-audit.js";
import type { KvNamespace } from "./plugin.js";

export type { ReviewDecision } from "./review-policy.js";
export interface ReviewRequest {
  audit_id: string;
  gate_id: string;
  finding_index: number;
  decision: ReviewDecision;
  explanation: string;
}
type ReviewKey = Pick<ReviewRequest, "audit_id" | "gate_id" | "finding_index">;
type AuditId = string & { readonly auditId: unique symbol };
type GateId = string & { readonly gateId: unique symbol };
type CheckedKey = ReviewKey & { audit_id: AuditId; gate_id: GateId };
type AuditBinding = { collection: string; id: string; revision: string };
type ReviewActor = { kind: "authenticated_account"; id: string } | { kind: "unattributed" };
type StoredReview = ReviewRequest & AuditBinding & { actor?: ReviewActor; recorded_at: string };
type ReviewEvent = StoredReview & { actor: ReviewActor; event_id: string };

const key = (request: CheckedKey) =>
  `revision-review:${request.audit_id}:${encodeURIComponent(request.gate_id)}:${request.finding_index}`;
const historyPrefix = (request: CheckedKey) =>
  `revision-review-history:${request.audit_id}:${encodeURIComponent(request.gate_id)}:${request.finding_index}:`;

function isKey(value: ReviewKey): value is CheckedKey {
  return typeof value.audit_id === "string" && value.audit_id.length > 0 && !value.audit_id.includes(":")
    && typeof value.gate_id === "string" && value.gate_id.length > 0 && value.gate_id.length <= 128
    && !/[\ud800-\udfff]/u.test(value.gate_id)
    && Number.isSafeInteger(value.finding_index) && value.finding_index >= 0;
}

async function findingBinding(kv: KvNamespace, request: CheckedKey): Promise<AuditBinding | undefined> {
  const audit = await kv.get(`revision-audit:${request.audit_id}`);
  if (!isObject(audit) || !hasAuditIdentity(audit) || audit.status !== "evaluated" || audit.audit_id !== request.audit_id
      || !isObject(audit.report) || !Array.isArray(audit.report.gates)) return;
  const gates = audit.report.gates.filter((gate: unknown) => isObject(gate) && gate.gate_id === request.gate_id);
  const gate: unknown = gates[0];
  if (gates.length !== 1 || !isObject(gate) || !Array.isArray(gate.findings)) return;
  const finding: unknown = gate.findings[request.finding_index];
  if (!isObject(finding) || typeof finding.message !== "string") return;
  return { collection: audit.collection, id: audit.id, revision: audit.revision };
}

function isActor(value: unknown): value is ReviewActor {
  return isObject(value) && (value.kind === "unattributed" ||
    (value.kind === "authenticated_account" && typeof value.id === "string" && value.id.trim() !== ""));
}

function isReview(value: unknown, request: CheckedKey, audit: AuditBinding): value is StoredReview {
  return isObject(value) && value.audit_id === request.audit_id && value.gate_id === request.gate_id
    && value.finding_index === request.finding_index && value.revision === audit.revision
    && value.collection === audit.collection && value.id === audit.id && isReviewDecision(value.decision)
    && typeof value.explanation === "string" && value.explanation.trim() !== "" && value.explanation.length <= EXPLANATION_LIMIT
    && typeof value.recorded_at === "string" && Number.isFinite(Date.parse(value.recorded_at))
    // Current reviews predate actor attribution. History always includes it.
    && (value.actor === undefined || isActor(value.actor));
}

function isEvent(value: unknown, request: CheckedKey, audit: AuditBinding): value is ReviewEvent {
  return isReview(value, request, audit) && value.actor !== undefined
    && "event_id" in value && typeof value.event_id === "string" && value.event_id.length > 0;
}

// Only return submission fields. Stored actor objects can carry account
// metadata that the editor does not need, even for unattributed reviews.
function reviewFields(review: StoredReview): Omit<StoredReview, "actor"> {
  const { audit_id, gate_id, finding_index, decision, explanation, collection, id, revision, recorded_at } = review;
  return { audit_id, gate_id, finding_index, decision, explanation, collection, id, revision, recorded_at };
}

function reviewActor(actor: ReviewActor): ReviewActor {
  return actor.kind === "authenticated_account" ? { kind: actor.kind, id: actor.id } : { kind: actor.kind };
}

/** Review records annotate an audit finding; they never suppress findings. */
export async function setReviewDisposition(kv: KvNamespace, input: ReviewRequest, user?: { id?: unknown }) {
  // Snapshot the validated identity and decision before the first KV read.
  const request = { ...input };
  const explanation = typeof request.explanation === "string" ? request.explanation.trim() : "";
  if (!explanation || explanation.length > EXPLANATION_LIMIT || !isKey(request) || !isReviewDecision(request.decision)) {
    return { status: "not_recorded", reason: "invalid_review" } as const;
  }
  // The host may reuse its user object while the audit read is pending.
  const actorId = user?.id;
  const actor: ReviewActor = typeof actorId === "string" && actorId.trim()
    ? { kind: "authenticated_account", id: actorId } : { kind: "unattributed" };
  let audit: AuditBinding | undefined;
  try {
    audit = await findingBinding(kv, request);
  } catch {
    return { status: "not_recorded", reason: "audit_read_failed" } as const;
  }
  if (!audit) return { status: "not_recorded", reason: "finding_unavailable" } as const;
  const record: StoredReview & { actor: ReviewActor } = {
    audit_id: request.audit_id, gate_id: request.gate_id, finding_index: request.finding_index,
    decision: request.decision, explanation, actor, ...audit,
    recorded_at: new Date().toISOString() };
  // These writes are not transactional. History captures a stored submission,
  // including one whose subsequent current-record update might have failed.
  let event_id: string;
  try {
    event_id = crypto.randomUUID();
  } catch {
    return { status: "not_recorded", reason: "review_id_unavailable" } as const;
  }
  try {
    await kv.set(`${historyPrefix(request)}${event_id}`, { ...record, event_id });
  } catch {
    // A failed call can still have persisted the event; do not retry automatically.
    return { status: "unconfirmed", reason: "history_write_failed", event_id } as const;
  }
  try {
    await kv.set(key(request), record);
  } catch {
    // The history write succeeded; the current write may also have persisted.
    return { status: "unconfirmed", reason: "current_review_write_failed", event_id } as const;
  }
  return { status: "recorded", review: record } as const;
}

export async function getReviewDisposition(kv: KvNamespace, input: ReviewKey) {
  const request = { ...input };
  const unavailable = { status: "not_available", reason: "review_read_failed" } as const;
  if (!isKey(request)) return unavailable;
  try {
    const review = await kv.get(key(request));
    if (review == null) return { status: "not_recorded" } as const;
    const audit = await findingBinding(kv, request);
    if (!audit || !isReview(review, request, audit)) return unavailable;
    const projected: StoredReview = {
      ...reviewFields(review),
      ...(review.actor === undefined ? {} : { actor: reviewActor(review.actor) }),
    };
    return { status: "recorded", review: projected } as const;
  } catch {
    return unavailable;
  }
}

/** History is advisory: the host KV is mutable and earlier overwrites are unavailable. */
export async function getReviewHistory(kv: KvNamespace, input: ReviewKey) {
  const request = { ...input };
  if (!isKey(request)) return { status: "not_available", reason: "invalid_finding" } as const;
  let audit: AuditBinding | undefined;
  try {
    audit = await findingBinding(kv, request);
  } catch {
    return { status: "not_available", reason: "audit_read_failed" } as const;
  }
  if (!audit) return { status: "not_available", reason: "finding_unavailable" } as const;
  const unavailable = { status: "not_available", reason: "history_read_failed" } as const;
  const events: ReviewEvent[] = [];
  try {
    const prefix = historyPrefix(request);
    const entries = await kv.list(prefix);
    if (!Array.isArray(entries)) return unavailable;
    for (const entry of entries) {
      if (!isObject(entry) || !isEvent(entry.value, request, audit) || entry.key !== prefix + entry.value.event_id) return unavailable;
      const { actor, event_id } = entry.value;
      events.push({ ...reviewFields(entry.value), actor: reviewActor(actor), event_id });
    }
  } catch {
    return unavailable;
  }
  events.sort((a, b) => a.recorded_at.localeCompare(b.recorded_at) || a.event_id.localeCompare(b.event_id));
  return { status: "available", completeness: "not_guaranteed", events } as const;
}
