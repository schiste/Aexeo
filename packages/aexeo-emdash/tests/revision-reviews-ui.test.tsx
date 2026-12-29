import { afterEach, describe, expect, it, vi } from "vitest";
import { RevisionReviewInstructions, ReviewHistory } from "../src/admin/RevisionReviews.js";
import {
  loadRevisionAudit, loadReview, loadReviewHistory, runRevisionAudit, saveReview,
} from "../src/admin/review-api.js";

describe("revision client", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it("binds review commands to the exact audit, gate and finding without sending display text", async () => {
    const revision = { collection: "posts", id: "p", revision: "r" };
    const audit = { status: "not_checked", reason: "unavailable" };
    const choice = { gate: "g", index: 0, text: "Display only" };
    const key = { audit_id: "a", gate_id: "g", finding_index: 0 };
    const review = { decision: "needs_revision", explanation: "Check facts" } as const;
    const history = { status: "available", completeness: "not_guaranteed", events: [] };
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: audit }))
      .mockResolvedValueOnce(Response.json({ data: audit }))
      .mockResolvedValueOnce(Response.json({ data: { status: "not_recorded" } }))
      .mockResolvedValueOnce(Response.json({ data: { status: "recorded", review } }))
      .mockResolvedValueOnce(Response.json({ data: history }));
    vi.stubGlobal("fetch", request);
    await expect(runRevisionAudit(revision)).resolves.toEqual(audit);
    await expect(loadRevisionAudit("a")).resolves.toEqual(audit);
    await expect(loadReview("a", choice)).resolves.toEqual({ status: "not_recorded" });
    await expect(saveReview("a", choice, review)).resolves.toEqual({ status: "recorded", review });
    await expect(loadReviewHistory("a", choice)).resolves.toEqual(history);
    const base = "/_emdash/api/plugins/aexeo-emdash/";
    expect(request.mock.calls.map(([url, init]) => [url, init?.body])).toEqual([
      [base + "audit-revision", JSON.stringify(revision)],
      [base + "get-revision-audit", JSON.stringify({ audit_id: "a" })],
      [base + "get-revision-review", JSON.stringify(key)],
      [base + "set-revision-review", JSON.stringify({ ...key, ...review })],
      [base + "get-revision-review-history", JSON.stringify(key)],
    ]);
  });
});

describe("revision review UI", () => {
  it("explains that reviews do not suppress findings or carry over", () => {
    const view = JSON.stringify(RevisionReviewInstructions());
    expect(view).toContain("Revision audit and editorial review");
    expect(view).toContain("never suppress them");
    expect(view).toContain("another audit");
  });
});


describe("review history presentation", () => {
  it("labels incomplete, attributed and unattributed submissions without implying publication approval", () => {
    const view = JSON.stringify(ReviewHistory({ events: [
      { event_id: "1", recorded_at: "2026-01-01", decision: "retain_with_explanation", explanation: "Intentional.", actor: { kind: "authenticated_account", id: "editor" } },
      { event_id: "2", recorded_at: "2026-01-02", decision: "needs_revision", explanation: "Revise.", actor: { kind: "unattributed" } },
    ] }));
    expect(view).toContain("History may be incomplete");
    expect(view).toContain("not publication approvals");
    expect(view).toContain("Account: editor");
    expect(view).toContain("Unattributed");
    expect(view).toContain("Intentional.");
  });
  it("distinguishes no recorded submissions from an unavailable history", () => {
    expect(JSON.stringify(ReviewHistory({ events: [] }))).toContain("No recorded submissions");
  });
});
