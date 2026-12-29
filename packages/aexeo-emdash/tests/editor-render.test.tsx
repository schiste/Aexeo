// @vitest-environment jsdom
import { act } from "react";
import { expect, it, vi } from "vitest";
import { RevisionReviews } from "../src/admin/RevisionReviews.js";
import { Facts } from "../src/admin/Facts.js";
import { loadRevisionAudit, loadReviewHistory, saveReview } from "../src/admin/review-api.js";
import { loadManifest, loadManifestPrompt, validateManifest } from "../src/admin/manifest-api.js";
import { mount } from "./admin-dom.js";

vi.mock("../src/admin/review-api.js", () => ({
  loadRevisionAudit: vi.fn(), loadReviewHistory: vi.fn(), saveReview: vi.fn(),
}));
vi.mock("../src/admin/manifest-api.js", () => ({
  loadManifest: vi.fn(), loadManifestPrompt: vi.fn(), validateManifest: vi.fn(),
}));

const ids = Array.from({ length: 201 }, (_, i) => i + 1);

async function click(label: string) {
  const button = Array.from(document.querySelectorAll("button")).find(el =>
    (el.getAttribute("aria-label") ?? el.textContent) === label);
  if (!button) throw new Error(`Missing button: ${label}`);
  await act(async () => button.click());
}

async function edit(field: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) {
  await act(async () => {
    // Use the native setter so React observes the edit on the subsequent input event.
    const prototype = Object.getPrototypeOf(field);
    Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(field, value);
    field.dispatchEvent(new Event(field instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
}

it("preserves gate-local keys and drafts across pages without updating the selector or history on edits", async () => {
  const finding = {
    rule_id: "r", path: "/", line: 1, column: 1, severity: "warning", suggestion: null, message: "Same", scope: "page",
  } as const;
  const gate = { scope: "document", required_capability: "text", status: "failed", blocking: false, reason: null } as const;
  vi.mocked(loadRevisionAudit).mockResolvedValueOnce({
    status: "evaluated", audit_id: "a", revision: "r", revision_status: "draft", preset: "p", limitation: "local",
    report: { input_id: "id", preset: "p", applied_fixes: [], gates: [
      { ...gate, gate_id: "one", findings: [finding] },
      { ...gate, gate_id: "two", findings: ids.slice(1).map(() => finding) },
      ...ids.slice(2).map(i => ({ ...gate, gate_id: `check-${i}`, findings: [] })),
    ] },
  });
  let eventReads = 0;
  vi.mocked(loadReviewHistory).mockResolvedValueOnce({
    status: "available", completeness: "not_guaranteed",
    events: ids.map(id => Object.freeze({
      event_id: String(id), recorded_at: "2026-01-01", decision: "needs_revision", actor: { kind: "unattributed" },
      get explanation() { eventReads++; return `submission-${id}`; },
    } as const)),
  });
  const review = { decision: "needs_revision", explanation: "Check facts" } as const;
  vi.mocked(saveReview).mockResolvedValueOnce({ status: "recorded", review });
  const root = await mount(<RevisionReviews />);
  await edit(root.querySelectorAll("input")[3]!, "a");
  await click("Load audit");
  expect(root.querySelectorAll("ul li")).toHaveLength(100);
  await click("Next revision checks");
  expect(root.querySelector("ul li")?.textContent).toContain("check-101");
  const selector = root.querySelector("select")!;
  expect(selector.options).toHaveLength(101);
  expect(selector.options[1]?.textContent).toBe("one: Same");
  expect(selector.options[2]?.textContent).toBe("two: Same");
  await click("Next review findings");
  const options = vi.spyOn(selector, "options", "get");
  await edit(selector, "100");
  expect(options).toHaveBeenCalled();
  options.mockClear();
  await click("Load review history");
  expect(root.querySelectorAll("ol li")).toHaveLength(100);
  await edit(root.querySelectorAll("select")[1]!, review.decision);
  const draft = root.querySelector("textarea")!;
  await edit(draft, "Check");
  await edit(draft, review.explanation);
  expect(options).not.toHaveBeenCalled();
  options.mockRestore();
  expect(eventReads).toBe(100);

  await click("Next review history");
  expect(root.querySelector("ol")?.start).toBe(101);
  await click("Next review history");
  expect(root.querySelector("ol li")?.textContent).toContain("submission-201");
  expect(eventReads).toBe(201);
  await click("Next review findings");
  expect(selector.value).toBe("100");
  expect(selector.selectedOptions[0]?.textContent).toContain("two: Same");
  expect(draft.value).toBe(review.explanation);
  await click("Save review");
  expect(vi.mocked(saveReview).mock.calls[0]?.slice(0, 3)).toEqual([
    "a", { gate: "two", index: 99, text: "Same" }, review,
  ]);
  expect(root.querySelector("ol")).toBeNull();
  await edit(selector, "200");
  expect(draft.value).toBe("");
  expect(selector.value).toBe("200");
  expect(root.querySelectorAll("select")[1]?.value).toBe("retain_with_explanation");
});

it.each(["unconfirmed", "transport", "switch"])("invalidates history before a %s save outcome", async outcome => {
  const finding = {
    rule_id: "r", path: "/", line: 1, column: 1, severity: "warning", suggestion: null, message: "Edit", scope: "page",
  } as const;
  vi.mocked(loadRevisionAudit).mockResolvedValueOnce({
    status: "evaluated", audit_id: "a", revision: "r", revision_status: "draft", preset: "p", limitation: "local",
    report: { input_id: "id", preset: "p", applied_fixes: [], gates: [{
      gate_id: "g", scope: "document", required_capability: "text", status: "failed",
      blocking: false, reason: null, findings: [finding, finding],
    }] },
  });
  const history = {
    status: "available", completeness: "not_guaranteed",
    events: [{ event_id: "1", recorded_at: "2026-01-01", decision: "needs_revision", explanation: "old submission",
      actor: { kind: "unattributed" } } as const],
  } as const;
  let finishRead!: () => void;
  let finishWrite!: () => void;
  vi.mocked(loadReviewHistory).mockImplementationOnce(() => new Promise(resolve => {
    finishRead = () => resolve({ ...history, events: [...history.events] });
  }));
  vi.mocked(saveReview).mockImplementationOnce(() => new Promise((resolve, reject) => {
    finishWrite = () => outcome === "transport" ? reject(new Error("offline"))
      : resolve({ status: "unconfirmed", reason: "readback failure" });
  }));
  const root = await mount(<RevisionReviews />);
  await edit(root.querySelectorAll("input")[3]!, "a");
  await click("Load audit");
  const select = root.querySelector("select")!;
  await edit(select, "0");
  await edit(root.querySelector("textarea")!, "unsaved");
  await click("Load review history");
  await click("Save review");
  expect(vi.mocked(loadReviewHistory).mock.calls.at(-1)?.[2]?.aborted).toBe(true);
  if (outcome === "switch") {
    await edit(select, "1");
    await edit(select, "0");
    await edit(root.querySelector("textarea")!, "new draft");
  }
  const historyButton = Array.from(root.querySelectorAll("button")).find(button => button.textContent === "Load review history");
  expect(historyButton?.disabled).toBe(true);
  await act(async () => { finishRead(); finishWrite(); });
  expect(root.textContent).not.toContain("old submission");
  expect(historyButton?.disabled).toBe(false);
  expect(root.querySelector("textarea")?.value).toBe(outcome === "switch" ? "new draft" : "unsaved");
  if (outcome !== "switch") expect(root.textContent).toContain("Could not confirm the save");
  vi.mocked(loadReviewHistory).mockResolvedValueOnce({ ...history, events: [...history.events] });
  await click("Load review history");
  expect(root.textContent).toContain("old submission");
});

it("partitions validation once, pages all four lists independently and discards results on edit", async () => {
  vi.mocked(loadManifest).mockResolvedValueOnce({ manifest: { version: 1 }, present: true });
  vi.mocked(loadManifestPrompt).mockRejectedValueOnce(new Error("offline"));
  let severityReads = 0;
  let observedReads = 0;
  vi.mocked(validateManifest).mockResolvedValueOnce({
    validation: {
      valid: false, errors: ids.map(i => `error-${i}`), warnings: ids.map(i => `warning-${i}`),
      organization_present: true, product_count: 7, preferred_term_count: 2, forbidden_term_count: 1,
    },
    assessment: {
      score: 60, score_ceiling: 79, pages_analyzed: 321, pages_with_schema: 8, structured_truth_source: "manifest",
      mismatches: ids.flatMap(i => (["error", "warning"] as const).map(severity => Object.freeze({
        route: `/${severity}/${i}`, field: "name", expected: "a", source: "schema",
        get observed() { observedReads++; return "b"; },
        get severity() { severityReads++; return severity; },
      }))),
    },
  });
  const root = await mount(<Facts />);
  await click("Validate");
  expect(root.textContent).toContain("321 pages, 8 with schema.org");
  expect(root.querySelectorAll("li")).toHaveLength(400);
  expect(severityReads).toBe(402);
  expect(observedReads).toBe(200);
  await click("Copy prompt");
  expect(root.textContent).toContain("offline");
  expect(observedReads).toBe(200);
  for (const [label, expected] of [
    ["schema errors", "error-201"], ["schema warnings", "warning-201"],
    ["site mismatch errors", "/error/201"], ["site mismatch warnings", "/warning/201"],
  ] as const) {
    await click(`Next ${label}`);
    await click(`Next ${label}`);
    expect(root.textContent).toContain(expected);
  }
  expect(root.querySelectorAll("li")).toHaveLength(4);
  expect(severityReads).toBe(402);
  expect(observedReads).toBe(402);
  await edit(root.querySelector("textarea")!, "{}");
  expect(root.textContent).not.toContain("Validation result");
});
