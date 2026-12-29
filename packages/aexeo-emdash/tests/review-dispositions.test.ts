import { describe, expect, it, vi } from "vitest";
vi.mock("../src/wasm-init.js", () => ({}));
import type { KvNamespace } from "../src/plugin.js";
import { getReviewDisposition, getReviewHistory, setReviewDisposition } from "../src/review-dispositions.js";

function store() {
  const entries = new Map<string, unknown>();
  const kv = { get: async (key: string) => entries.get(key), set: async (key: string, value: unknown) => { entries.set(key, value); }, list: async (prefix = "") => [...entries].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })) };
  entries.set("revision-audit:a", { status: "evaluated", audit_id: "a", collection: "posts", id: "one", revision: "r1", report: { gates: [{ gate_id: "style", findings: [{ message: "review" }] }] } });
  entries.set("revision-audit:b", { status: "evaluated", audit_id: "b", collection: "posts", id: "one", revision: "r2", report: { gates: [{ gate_id: "style", findings: [{ message: "review" }] }] } });
  return kv;
}
const request = { audit_id: "a", gate_id: "style", finding_index: 0, decision: "retain_with_explanation" as const, explanation: "  The causal clause is intentional.  " };
describe("revision-bound editorial review", () => {
  it.each(["retain_with_explanation", "needs_revision", "not_applicable"] as const)(
    "stores %s at the 2000-character limit after trimming", async decision => {
      const kv = { ...store(), delete: async () => false } as KvNamespace;
      const explanation = "x".repeat(2000);
      await expect(setReviewDisposition(kv, { ...request, decision, explanation: ` ${explanation} ` }))
        .resolves.toMatchObject({ status: "recorded", review: { explanation, decision } });
      await expect(setReviewDisposition(kv, { ...request, decision, explanation: explanation + "x" }))
        .resolves.toEqual({ status: "not_recorded", reason: "invalid_review" });
      await expect(getReviewDisposition(kv, request))
        .resolves.toMatchObject({ status: "recorded", review: { explanation, decision } });
    },
  );

  it.each(["editor", undefined])("projects stored review and history fields for %s", async id => {
    const kv = { ...store(), delete: async () => false } as KvNamespace;
    const saved = await setReviewDisposition(kv, request, { id });
    if (saved.status !== "recorded") throw new Error("missing review");
    const history = await getReviewHistory(kv, request);
    if (history.status !== "available" || !history.events[0]) throw new Error("missing history");
    const event = history.events[0];
    const extra = { internal_note: "private", actor: { id: "hidden", ...saved.review.actor, email: "private" } };
    const key = "revision-review:a:style:0";
    await kv.set(key, { ...saved.review, ...extra });
    await kv.set("revision-review-history:a:style:0:" + event.event_id, { ...event, ...extra });
    expect(await getReviewDisposition(kv, request)).toStrictEqual(saved);
    expect(await getReviewHistory(kv, request)).toStrictEqual(history);
    const { actor: _actor, ...legacy } = saved.review;
    await kv.set(key, legacy);
    expect(await getReviewDisposition(kv, request)).toStrictEqual({ status: "recorded", review: legacy });
  });

  it("keeps the host actor for each of ten concurrent submissions", async () => {
    const kv = { ...store(), delete: async () => false } as KvNamespace;
    const user = { id: "" };
    const submissions = Array.from({ length: 10 }, (_, index) => {
      user.id = `editor-${index}`;
      return setReviewDisposition(kv, { ...request, explanation: `note-${index}` }, user);
    });
    user.id = "next-request";
    const results = await Promise.all(submissions);
    const history = await getReviewHistory(kv, request);
    const current = await getReviewDisposition(kv, request);
    if (history.status !== "available" || current.status !== "recorded") throw new Error("Missing review records");
    expect(new Set(history.events.map(event => event.event_id)).size).toBe(10);
    for (const [index, result] of results.entries()) {
      const expected = { explanation: `note-${index}`, actor: { kind: "authenticated_account", id: `editor-${index}` } };
      expect(result).toMatchObject({ status: "recorded", review: expected });
      expect(history.events).toContainEqual(expect.objectContaining(expected));
    }
    expect(history.events).toContainEqual(expect.objectContaining(current.review));
  });

  it("keeps the validated finding identity while awaiting the audit", async () => {
    const kv = store();
    const input = { ...request };
    const pending = setReviewDisposition(kv as never, input);
    input.audit_id = "b";
    expect(await pending).toMatchObject({ status: "recorded", review: { audit_id: "a" } });
    expect(await getReviewDisposition(kv as never, request)).toMatchObject({ status: "recorded" });
    expect(await getReviewDisposition(kv as never, input)).toEqual({ status: "not_recorded" });
  });
  it("rejects malformed or misbound current records and history without exposing their values", async () => {
    const kv = store();
    const saved = await setReviewDisposition(kv as never, request);
    if (saved.status !== "recorded") throw new Error("review was not saved");
    const [entry] = await kv.list("revision-review-history:");
    if (!entry || !entry.value || typeof entry.value !== "object") throw new Error("missing history");
    for (const patch of [
      { audit_id: "b" }, { gate_id: "other" }, { finding_index: 1 }, { revision: "r2" },
      { id: "another" }, { collection: "private" }, { decision: "approve" }, { explanation: 42 },
      { recorded_at: "invalid" }, { actor: { kind: "authenticated_account" } },
    ]) {
      await kv.set("revision-review:a:style:0", { ...saved.review, ...patch });
      await kv.set(entry.key, { ...entry.value, ...patch });
      expect(await getReviewDisposition(kv as never, request)).toEqual({ status: "not_available", reason: "review_read_failed" });
      expect(await getReviewHistory(kv as never, request)).toEqual({ status: "not_available", reason: "history_read_failed" });
    }
    await kv.set(entry.key, { ...entry.value, event_id: "different" });
    expect(await getReviewHistory(kv as never, request)).toEqual({ status: "not_available", reason: "history_read_failed" });
  });
  it("refuses a malformed stored audit without writing review data", async () => {
    const kv = store();
    await kv.set("revision-audit:a", { status: "evaluated", audit_id: "a", report: { gates: [null] } });
    expect(await setReviewDisposition(kv as never, request)).toEqual({ status: "not_recorded", reason: "finding_unavailable" });
    expect(await getReviewHistory(kv as never, request)).toEqual({ status: "not_available", reason: "finding_unavailable" });
    expect(await kv.list("revision-review")).toEqual([]);
  });
  it("retains the reason for the exact finding without suppressing it or carrying it to another audit", async () => {
    const kv = store();
    expect(await setReviewDisposition(kv as never, request)).toMatchObject({ status: "recorded", review: { revision: "r1", explanation: "The causal clause is intentional." } });
    expect(await getReviewDisposition(kv as never, request)).toMatchObject({ status: "recorded" });
    expect(await getReviewDisposition(kv as never, { ...request, audit_id: "b" })).toEqual({ status: "not_recorded" });
    expect(await kv.get("revision-audit:a")).toMatchObject({ report: { gates: [{ findings: [{ message: "review" }] }] } });
  });
  it("records attributed and unattributed submissions without erasing prior notes", async () => {
    const kv = store();
    await setReviewDisposition(kv as never, request, { id: "account-1" });
    await setReviewDisposition(kv as never, { ...request, decision: "needs_revision", explanation: "Revise." });
    const history = await getReviewHistory(kv as never, request);
    expect(history).toMatchObject({ status: "available", completeness: "not_guaranteed" });
    if (history.status !== "available") throw new Error("missing history");
    expect(history.events).toHaveLength(2);
    expect(history.events).toEqual(expect.arrayContaining([
      expect.objectContaining({ actor: { kind: "authenticated_account", id: "account-1" }, revision: "r1" }),
      expect.objectContaining({ actor: { kind: "unattributed" }, revision: "r1" }),
    ]));
    expect(await getReviewDisposition(kv as never, request)).toMatchObject({ review: { decision: "needs_revision" } });
    expect(await getReviewHistory(kv as never, { ...request, audit_id: "missing" })).toMatchObject({ status: "not_available" });
  });
  it("retains a submission if the separate current record write fails", async () => {
    const kv = store();
    const set = kv.set;
    kv.set = async (key, value) => { if (key.startsWith("revision-review:")) throw new Error("write failed"); await set(key, value); };
    expect(await setReviewDisposition(kv as never, request)).toMatchObject({ status: "unconfirmed", reason: "current_review_write_failed", event_id: expect.any(String) });
    expect(await getReviewDisposition(kv as never, request)).toEqual({ status: "not_recorded" });
    expect(await getReviewHistory(kv as never, request)).toMatchObject({ status: "available", events: [expect.anything()] });
  });
  it("does not conflate read errors with missing reviews or expose storage errors", async () => {
    const kv = store();
    kv.get = async () => { throw new Error("private storage details"); };
    expect(await setReviewDisposition(kv as never, request)).toEqual({ status: "not_recorded", reason: "audit_read_failed" });
    expect(await getReviewDisposition(kv as never, request)).toEqual({ status: "not_available", reason: "review_read_failed" });
    expect(await getReviewHistory(kv as never, request)).toEqual({ status: "not_available", reason: "audit_read_failed" });
    const listFailure = store();
    listFailure.list = async () => { throw new Error("private list details"); };
    expect(await getReviewHistory(listFailure as never, request)).toEqual({ status: "not_available", reason: "history_read_failed" });
  });
  it("does not claim no history exists when a history write fails after persisting", async () => {
    const kv = store();
    const set = kv.set;
    kv.set = async (key, value) => { await set(key, value); if (key.startsWith("revision-review-history:")) throw new Error("private write details"); };
    const result = await setReviewDisposition(kv as never, request);
    expect(result).toMatchObject({ status: "unconfirmed", reason: "history_write_failed", event_id: expect.any(String) });
    expect(JSON.stringify(result)).not.toContain("private");
    expect(await getReviewDisposition(kv as never, request)).toEqual({ status: "not_recorded" });
    expect(await getReviewHistory(kv as never, request)).toMatchObject({ status: "available", events: [expect.anything()] });
  });
  it("leaves the current write unconfirmed even if it persisted before failing", async () => {
    const kv = store();
    const set = kv.set;
    kv.set = async (key, value) => { await set(key, value); if (key.startsWith("revision-review:")) throw new Error("private write details"); };
    const result = await setReviewDisposition(kv as never, request);
    expect(result).toMatchObject({ status: "unconfirmed", reason: "current_review_write_failed", event_id: expect.any(String) });
    expect(await getReviewDisposition(kv as never, request)).toMatchObject({ status: "recorded" });
    expect(await getReviewHistory(kv as never, request)).toMatchObject({ status: "available", events: [expect.objectContaining({ event_id: "event_id" in result ? result.event_id : "missing" })] });
  });
  it("does not write when the event identifier cannot be generated", async () => {
    const kv = store();
    const set = vi.spyOn(kv, "set");
    const uuid = vi.spyOn(crypto, "randomUUID").mockImplementation(() => { throw new Error("private random error"); });
    try {
      expect(await setReviewDisposition(kv as never, request)).toEqual({ status: "not_recorded", reason: "review_id_unavailable" });
      expect(set).not.toHaveBeenCalled();
    } finally { uuid.mockRestore(); }
  });
  it("rejects missing explanations and nonexistent findings", async () => {
    const kv = store();
    expect(await setReviewDisposition(kv as never, { ...request, explanation: " " })).toMatchObject({ reason: "invalid_review" });
    expect(await setReviewDisposition(kv as never, { ...request, finding_index: 1 })).toMatchObject({ reason: "finding_unavailable" });
    expect(await setReviewDisposition(kv as never, { ...request, audit_id: "missing" })).toMatchObject({ reason: "finding_unavailable" });
  });
});

describe("review route and MCP contract", () => {
  it("registers validated read and write tools with distinct permissions", async () => {
    const { createPlugin } = await import("../src/configured.js");
    const plugin = createPlugin({}) as { routes: Record<string, { permission: string; handler(ctx: unknown): Promise<unknown> }>; mcp: { tools: Record<string, { route: string; input: { safeParse(value: unknown): { success: boolean } } }> } };
    expect(plugin.routes["set-revision-review"]?.permission).toBe("plugins:manage");
    expect(plugin.routes["get-revision-review"]?.permission).toBe("plugins:read");
    expect(plugin.mcp.tools.set_review?.route).toBe("set-revision-review");
    expect(plugin.mcp.tools.get_review?.route).toBe("get-revision-review");
    expect(plugin.mcp.tools.get_review_history?.route).toBe("get-revision-review-history");
    expect(plugin.routes["get-revision-review-history"]?.permission).toBe("plugins:read");
    expect(plugin.mcp.tools.set_review?.input.safeParse({ ...request, audit_id: crypto.randomUUID(), actor: { id: "spoof" } }).success).toBe(false);
    expect(plugin.mcp.tools.set_review?.input.safeParse({ ...request, audit_id: crypto.randomUUID(), explanation: " " }).success).toBe(false);
    const kv = store();
    expect(await plugin.routes["set-revision-review"]!.handler({ kv, input: request, user: { id: "host-account" } })).toMatchObject({ status: "recorded", review: { actor: { kind: "authenticated_account", id: "host-account" } } });
    expect(await plugin.routes["get-revision-review"]!.handler({ kv, input: request })).toMatchObject({ status: "recorded", review: { revision: "r1" } });
    expect(await plugin.routes["get-revision-review-history"]!.handler({ kv, input: request })).toMatchObject({ status: "available", events: [expect.objectContaining({ actor: { kind: "authenticated_account", id: "host-account" } })] });
    const info = vi.fn();
    expect(await plugin.routes["audit-revision"]!.handler({ kv, content: {}, input: { collection: "secret", id: "private", revision: "hidden" }, log: { info } })).toMatchObject({ status: "not_checked" });
    expect(info).toHaveBeenCalledWith("aexeo.revision_audit", { status: "not_checked", reason: "revision_access_unavailable", scope: "content", duration_ms: expect.any(Number), gates: 0 });
    expect(JSON.stringify(info.mock.calls)).not.toContain("private");
  });
  it("logs only aggregate read outcomes and ignores logging failures", async () => {
    const { createPlugin } = await import("../src/configured.js");
    const plugin = createPlugin({}) as { routes: Record<string, { handler(ctx: unknown): Promise<unknown> }> };
    const kv = store();
    const info = vi.fn();
    expect(await plugin.routes["get-revision-review"]!.handler({ kv, input: request, log: { info } })).toEqual({ status: "not_recorded" });
    expect(await plugin.routes["get-revision-review-history"]!.handler({ kv, input: request, log: { info } })).toMatchObject({ status: "available" });
    expect(info).toHaveBeenCalledWith("aexeo.review_read", { status: "not_recorded", duration_ms: expect.any(Number) });
    expect(info).toHaveBeenCalledWith("aexeo.review_history_read", { status: "available", duration_ms: expect.any(Number) });
    expect(JSON.stringify(info.mock.calls)).not.toContain(request.explanation.trim());
    expect(JSON.stringify(info.mock.calls)).not.toContain(request.gate_id);
    info.mockImplementation(() => { throw new Error("telemetry unavailable"); });
    expect(await plugin.routes["get-revision-review"]!.handler({ kv, input: request, log: { info } })).toEqual({ status: "not_recorded" });
  });
});
