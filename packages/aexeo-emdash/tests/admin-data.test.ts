import { afterEach, describe, expect, it, vi } from "vitest";
import { loadFindings, post, readData, refreshFindings } from "../src/admin/api.js";
import { isFindingsData, isRefreshData } from "../src/admin/findings-data.js";

const payload = {
  routes: [], findings: [], layerBreakdown: [], sitewideFindings: [],
  totals: { routes: 0, findings: 0, errors: 0, warnings: 0, documentsIndexed: 0 },
};

describe("admin client", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it("uses the private host routes and keeps data and refresh envelopes distinct", async () => {
    const refreshed = { payload, summary: null };
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: payload }))
      .mockResolvedValueOnce(Response.json({ data: refreshed }))
      .mockResolvedValueOnce(Response.json({ data: payload }));
    vi.stubGlobal("fetch", request);
    const { signal } = new AbortController();
    await expect(loadFindings(signal)).resolves.toEqual(payload);
    await expect(refreshFindings()).resolves.toEqual(refreshed);
    const init = {
      method: "POST", body: "{}",
      headers: { "Content-Type": "application/json", "X-EmDash-Request": "1" },
    };
    expect(request).toHaveBeenNthCalledWith(1, "/_emdash/api/plugins/aexeo-emdash/data", { ...init, signal });
    expect(request).toHaveBeenNthCalledWith(2, "/_emdash/api/plugins/aexeo-emdash/refresh", init);
    await expect(refreshFindings()).rejects.toThrow("Invalid response data");
  });

  it("propagates cancellation and host failures without rewriting them", async () => {
    const aborted = new DOMException("Cancelled", "AbortError");
    const request = vi.fn<typeof fetch>().mockRejectedValueOnce(aborted)
      .mockResolvedValueOnce(Response.json({ error: { code: "busy", message: "Retry" } }, { status: 409 }));
    vi.stubGlobal("fetch", request);
    await expect(post("data", {}, isFindingsData)).rejects.toBe(aborted);
    await expect(refreshFindings()).rejects.toThrow("busy: Retry");
  });
});

describe("findings responses", () => {
  it("keeps successful legacy payloads and null refresh summaries", async () => {
    const data = { ...payload, extension: true };
    expect(await readData(Response.json({ data }), isFindingsData)).toEqual(data);
    expect(isRefreshData({ payload, summary: null })).toBe(true);
  });

  it("rejects unsuccessful responses even with well-formed data", async () => {
    await expect(readData(Response.json({ data: payload }, { status: 500 }), isFindingsData)).rejects.toThrow("HTTP 500");
    await expect(readData(Response.json({ error: { code: "busy", message: "Retry" } }), isFindingsData)).rejects.toThrow("busy: Retry");
  });

  it("does not render malformed findings, counts or coverage", async () => {
    for (const data of [
      null, { ...payload, totals: { ...payload.totals, findings: -1 } },
      { ...payload, routes: [null] }, { ...payload, findings: [{ route: "/" }] },
      { ...payload, layerBreakdown: [{ layer: "unknown", total: 0, errors: 0, warnings: 0 }] },
      { ...payload, sitewideFindings: [null] },
      { ...payload, sitewideAssessment: { status: "evaluated", gates: null } },
    ]) {
      await expect(readData(Response.json({ data }), isFindingsData)).rejects.toThrow("Invalid response data");
    }
    expect(isRefreshData({ payload, summary: { errors: "bad" } })).toBe(false);
  });
});
