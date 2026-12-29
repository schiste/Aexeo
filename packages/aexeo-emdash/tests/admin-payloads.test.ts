import { describe, expect, it } from "vitest";
import { readData } from "../src/admin/api.js";
import {
  isManifestData, isManifestPrompt, isManifestSaved, isPresenceData, isValidationResult,
  isAuditResponse, isReviewResponse, isHistoryResponse,
} from "../src/admin/payloads.js";

function read<T>(guard: (value: unknown) => value is T, data: unknown): Promise<T> {
  return readData(Response.json({ data }), guard);
}

describe("facts and presence responses", () => {
  it("distinguishes empty state, authoring, validation and confirmed saves", async () => {
    await expect(read(isManifestData, { manifest: null, present: false })).resolves.toMatchObject({ present: false });
    await expect(read(isManifestData, { present: true })).rejects.toThrow(/Invalid response data/);
    await expect(read(isManifestPrompt, { prompt: ["text"] })).rejects.toThrow(/Invalid response data/);
    await expect(read(isManifestSaved, { saved: false })).rejects.toThrow(/Invalid response data/);
    const validation = {
      valid: true, errors: [], warnings: [], organization_present: true,
      product_count: 0, preferred_term_count: 0, forbidden_term_count: 0,
    };
    const assessment = {
      score: 60, score_ceiling: 79, pages_analyzed: 1, pages_with_schema: 0,
      structured_truth_source: "manifest", mismatches: [],
    };
    await expect(read(isValidationResult, { validation, assessment })).resolves.toEqual({ validation, assessment });
    await expect(read(isValidationResult, { validation, assessment: { ...assessment, mismatches: [null] } }))
      .rejects.toThrow(/Invalid response data/);
    await expect(read(isValidationResult, { validation: { ...validation, warnings: null }, assessment }))
      .rejects.toThrow(/Invalid response data/);
  });

  it("checks source results before rendering a presence card", async () => {
    const generatedAt = "2026-01-01T10:00:00Z";
    const source = { source: "github", status: "found", checkedAt: generatedAt, url: "https://github.com/example" };
    const data = { state: "fresh", generatedAt, results: [source], entityName: "Example", ageMinutes: 0 };
    await expect(read(isPresenceData, data)).resolves.toEqual(data);
    await expect(read(isPresenceData, { ...data, results: [{ ...source, url: "data:text/plain,foo" }] }))
      .rejects.toThrow(/Invalid response data/);
    await expect(read(isPresenceData, { ...data, ageMinutes: "0" })).rejects.toThrow(/Invalid response data/);
  });
});

describe("revision review responses", () => {
  it("checks evaluated reports before listing their findings", async () => {
    const report = { preset: "article", input_id: "/sample", applied_fixes: [], gates: [] };
    const audit = {
      status: "evaluated", audit_id: "one", revision: "two", revision_status: "draft",
      preset: "article", limitation: "Advisory", report,
    };
    await expect(read(isAuditResponse, audit)).resolves.toEqual(audit);
    await expect(read(isAuditResponse, { ...audit, report: { ...report, gates: [null] } }))
      .rejects.toThrow(/Invalid response data/);
    const unavailable = { status: "not_checked", reason: "audit_unavailable" };
    await expect(read(isAuditResponse, unavailable)).resolves.toEqual(unavailable);
  });

  it("requires a review to confirm the recorded status and checks actor attribution", async () => {
    const review = { decision: "needs_revision", explanation: "Check sources" };
    const event = { ...review, event_id: "one", recorded_at: "2026-04-04", actor: { kind: "unattributed" } };
    const history = { status: "available", completeness: "not_guaranteed", events: [event] };
    await expect(read(isReviewResponse, { status: "recorded", review })).resolves.toMatchObject({ review });
    await expect(read(isReviewResponse, { status: "not_recorded" })).resolves.toEqual({ status: "not_recorded" });
    await expect(read(isReviewResponse, { status: "recorded" })).rejects.toThrow(/Invalid response data/);
    await expect(read(isReviewResponse, { status: "recorded", review: { ...review, decision: "invalid" } }))
      .rejects.toThrow(/Invalid response data/);
    await expect(read(isHistoryResponse, history)).resolves.toEqual(history);
    await expect(read(isHistoryResponse, { ...history, events: [{ ...event, actor: { kind: "authenticated_account" } }] }))
      .rejects.toThrow(/Invalid response data/);
  });
});
