import { afterEach, expect, it, vi } from "vitest";
import { PillarView, pillarRequests, selectPillar } from "../src/admin/PillarView.js";
import type { FindingsPayload } from "../src/data-route.js";

const large = "x".repeat(100_000);
const finding = {
  rule_id: "r", path: large, line: 1, column: 1,
  severity: "error", message: "one", scope: "page", suggestion: null,
} as const;
const route = {
  title: large, collection: "pages", id: "1", status: "draft", editUrl: "/edit", publishedUrl: "",
  findingCount: 1, errorCount: 1, warningCount: 0,
};
const payload: FindingsPayload = {
  totals: { routes: 2, documentsIndexed: 2, findings: 3, errors: 2, warnings: 1 },
  routes: [{ ...route, route: "/a" }, { ...route, route: "/b" }],
  layerBreakdown: [
    { layer: "citability", total: 2, errors: 1, warnings: 1 },
    { layer: "retrievability", total: 0, errors: 0, warnings: 0 },
    { layer: "absorbability", total: 0, errors: 0, warnings: 0 },
    { layer: "entity_legitimacy", total: 0, errors: 0, warnings: 0 },
  ],
  findings: [
    { ...finding, route: "/a", layers: { primary: "accessibility", secondaries: [] } },
    { ...finding, route: "/b", severity: "warning", layers: { primary: "citability", secondaries: ["accessibility"] } },
    { ...finding, route: "/legacy" },
  ],
  sitewideFindings: [
    { ...finding, severity: "warning", scope: "sitewide", layers: { primary: "accessibility", secondaries: [] } },
  ],
};

afterEach(() => vi.unstubAllGlobals());

it("counts primary route and sitewide accessibility findings when the wire only has four buckets", () => {
  const view = selectPillar(payload, "accessibility");
  expect(view.breakdown).toEqual({ layer: "accessibility", total: 2, errors: 1, warnings: 1 });
  expect(view.routes).toEqual([{ route: "/a", status: "draft", editUrl: "/edit", publishedUrl: "" }]);
  const citation = selectPillar(payload, "citability");
  expect(citation.findings.map(row => row.route)).toEqual(["/b", "/legacy"]);
  expect(citation.findings[0]?.layers?.secondaries).toEqual(["accessibility"]);
  expect(PillarView({ layer: "accessibility" }).key).not.toEqual(PillarView({ layer: "citability" }).key);
});

it("retains under 1 KiB on both reads while preserving the original refresh total", async () => {
  vi.stubGlobal("fetch", vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ data: payload }))
    .mockResolvedValueOnce(Response.json({ data: { payload, summary: null } })));
  const { signal } = new AbortController();
  const client = pillarRequests("accessibility");
  const data = await client.load(signal);
  expect(new TextEncoder().encode(JSON.stringify(data)).length).toBeLessThan(1024);
  expect(await client.update(signal)).toEqual({ data, notice: "Refreshed 2 routes" });
});
