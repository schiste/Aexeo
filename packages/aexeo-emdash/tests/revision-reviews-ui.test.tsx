import { afterEach, describe, expect, it, vi } from "vitest";
import { reviewView, RevisionReviewInstructions, ReviewHistory } from "../src/admin/RevisionReviews.js";
import { initialHistory, reviewHistory } from "../src/admin/review-history.js";
import { cancelRequest, readLatest, runExclusive } from "../src/admin/requests.js";
import {
  loadRevisionAudit, loadReview, loadReviewHistory, runRevisionAudit, saveReview,
} from "../src/admin/review-api.js";

it("keeps gate-local indices without retaining report details in editor state", () => {
  const finding = {
    rule_id: "r", path: "x".repeat(100_000), line: 1, column: 1, severity: "warning",
    suggestion: null, message: "Same", scope: "page",
  } as const;
  const gate = { scope: "document", required_capability: "text", status: "failed", blocking: false, reason: null } as const;
  const view = reviewView({
    status: "evaluated", audit_id: "a", revision: "r", revision_status: "stale", preset: "p", limitation: "local",
    report: { input_id: "id", preset: "p", applied_fixes: [], gates: [
      { ...gate, gate_id: "one", findings: [finding, finding] },
      { ...gate, gate_id: "two", findings: [finding] },
      { ...gate, gate_id: "three", status: "not_checked", reason: "missing", findings: [] },
    ] },
  });
  expect(view.choices).toEqual([
    { gate: "one", index: 0, text: "Same" }, { gate: "one", index: 1, text: "Same" },
    { gate: "two", index: 0, text: "Same" },
  ]);
  expect(view.gates[2]).toEqual({ gate_id: "three", status: "not_checked", reason: "missing" });
  expect(new TextEncoder().encode(JSON.stringify(view)).length).toBeLessThan(512);
});

describe("revision client", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it("only starts one audit and one submission per ten concurrent attempts", async () => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: { status: "not_checked", reason: "unavailable" } }))
      .mockResolvedValueOnce(Response.json({ data: { status: "unconfirmed", reason: "current_review_write_failed" } }));
    vi.stubGlobal("fetch", request);
    const commands = { current: null };
    const run = () => runExclusive(commands, async signal => {
      await runRevisionAudit({ collection: "posts", id: "p", revision: "r" }, signal);
    });
    const save = () => runExclusive(commands, async signal => {
      const result = await saveReview("a", { gate: "g", index: 0 },
        { decision: "needs_revision", explanation: "Check facts" }, signal);
      expect(result.status).toBe("unconfirmed");
    });
    await Promise.all(Array.from({ length: 10 }, run));
    await Promise.all(Array.from({ length: 10 }, save));
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      "/_emdash/api/plugins/aexeo-emdash/audit-revision",
      "/_emdash/api/plugins/aexeo-emdash/set-revision-review",
    ]);
  });

  it("cancels the review read when the user edits its draft", async () => {
    const review = { decision: "needs_revision", explanation: "Old text" };
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ data: { status: "recorded", review } }));
    vi.stubGlobal("fetch", request);
    const reads = { current: null };
    const deliver = vi.fn();
    const reading = readLatest(reads, signal => loadReview("a", { gate: "g", index: 0 }, signal), deliver, deliver);
    cancelRequest(reads);
    await reading;
    expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(deliver).not.toHaveBeenCalled();
  });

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


describe("review history requests", () => {
  const loading = reviewHistory(initialHistory, { type: "load", version: 1 });
  const finished = { type: "available", version: 1, events: [] } as const;
  const failed = { type: "failed", version: 1, message: "History unavailable: retry" } as const;

  it("distinguishes loading, empty history, and failure, dropping old content on retry", () => {
    expect(loading).toEqual({ status: "loading", version: 1 });
    const empty = reviewHistory(loading, finished);
    expect(empty).toEqual({ status: "available", events: [] });
    const error = reviewHistory(loading, failed);
    expect(error).toEqual({ status: "failed", message: failed.message });
    for (const previous of [empty, error]) {
      expect(reviewHistory(previous, { type: "load", version: 2 })).toEqual({ status: "loading", version: 2 });
      expect(reviewHistory(previous, { type: "clear" })).toEqual(initialHistory);
    }
  });

  it("ignores late successes and failures after a selection change or another request", () => {
    const cleared = reviewHistory(loading, { type: "clear" });
    const retry = reviewHistory(cleared, { type: "load", version: 2 });
    for (const state of [cleared, retry, reviewHistory(retry, { ...finished, version: 2 })]) {
      expect(reviewHistory(state, finished)).toBe(state);
      expect(reviewHistory(state, failed)).toBe(state);
    }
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
