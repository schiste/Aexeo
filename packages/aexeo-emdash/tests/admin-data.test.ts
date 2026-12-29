import { describe, expect, it } from "vitest";
import { readData } from "../src/admin/api.js";
import { isFindingsData, isRefreshData } from "../src/admin/findings-data.js";

const payload = {
  routes: [], findings: [], layerBreakdown: [], sitewideFindings: [],
  totals: { routes: 0, findings: 0, errors: 0, warnings: 0, documentsIndexed: 0 },
};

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
