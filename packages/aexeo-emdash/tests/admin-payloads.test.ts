import { afterEach, describe, expect, it, vi } from "vitest";
import { readData } from "../src/admin/api.js";
import { loadManifest, loadManifestPrompt, loadPresence, saveManifest, validateManifest } from "../src/admin/manifest-api.js";
import {
  isManifestData, isManifestPrompt, isManifestSaved, isPresenceData, isValidationResult,
  isAuditResponse, isReviewResponse, isHistoryResponse,
} from "../src/admin/payloads.js";

function read<T>(guard: (value: unknown) => value is T, data: unknown): Promise<T> {
  return readData(Response.json({ data }), guard);
}

describe("facts and presence responses", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it("preserves manifest commands and the exact draft string", async () => {
    const draft = '{  "name": "Example" }';
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: { present: false, manifest: null } }))
      .mockResolvedValueOnce(Response.json({ data: { prompt: "Describe" } }))
      .mockResolvedValueOnce(Response.json({ data: { saved: true } }))
      .mockResolvedValueOnce(Response.json({ data: { saved: true } }));
    vi.stubGlobal("fetch", request);
    await expect(loadManifest()).resolves.toEqual({ present: false, manifest: null });
    await expect(loadManifestPrompt()).resolves.toEqual({ prompt: "Describe" });
    await expect(validateManifest(draft)).rejects.toThrow("Invalid response data");
    await expect(saveManifest(draft)).resolves.toEqual({ saved: true });
    const url = "/_emdash/api/plugins/aexeo-emdash/facts";
    expect(request.mock.calls.map(([path, init]) => [path, init?.body])).toEqual([
      [url, '{"kind":"data"}'],
      [url, '{"kind":"prompt"}'],
      [url, JSON.stringify({ kind: "validate", manifest_json: draft })],
      [url, JSON.stringify({ kind: "save", manifest_json: draft })],
    ]);
  });

  it("distinguishes cached presence from an explicit refresh", async () => {
    const data = { state: "empty", generatedAt: null, results: [], entityName: null, ageMinutes: null };
    const request = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ data }));
    vi.stubGlobal("fetch", request);
    for (const kind of ["data", "refresh"] as const) {
      await expect(loadPresence(kind)).resolves.toEqual(data);
      expect(request).toHaveBeenLastCalledWith("/_emdash/api/plugins/aexeo-emdash/presence",
        expect.objectContaining({ body: JSON.stringify({ kind }) }));
    }
  });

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

  it.each(["retain_with_explanation", "needs_revision", "not_applicable"])(
    "accepts the published %s decision on recorded reviews", async decision => {
      const review = { decision, explanation: "Check sources" };
      await expect(read(isReviewResponse, { status: "recorded", review })).resolves.toMatchObject({ review });
    },
  );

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
