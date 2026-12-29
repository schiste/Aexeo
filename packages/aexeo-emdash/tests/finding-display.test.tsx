import { expect, it } from "vitest";
import type { FindingRow, RouteSummary } from "../src/data-route.js";
import { FindingTable } from "../src/admin/finding-display.js";

const finding: FindingRow = {
  route: "/page", rule_id: "SEO001", severity: "warning", message: "Warning", suggestion: "Fix this",
  path: "/page", line: 1, column: 1, scope: "page", aexeo_origin: "content_preset",
  layers: { primary: "accessibility", secondaries: ["retrievability"] },
};
const route: RouteSummary = {
  route: finding.route, title: "Page", status: "published", collection: "pages", id: "1",
  editUrl: "/admin/edit/1", publishedUrl: "https://example.test/page", findingCount: 1,
  errorCount: 0, warningCount: 1,
};

it.each(["pillar", "overview"] as const)("preserves safe route links, draft badges and missing metadata in %s", view => {
  function render(routes: RouteSummary[]) {
    return JSON.stringify(FindingTable({ view, findings: [finding], routes }));
  }
  const published = render([route]);
  expect(published).toContain(route.editUrl);
  expect(published).toContain(route.publishedUrl);
  expect(published).toContain("noopener noreferrer");
  expect(published).toContain("Fix this");
  expect(published.includes("Also affects")).toBe(view === "pillar");
  expect(published.includes("Projected location unavailable")).toBe(view === "overview");
  const draft = render([{ ...route, publishedUrl: "", status: "draft" }]);
  expect(draft).toContain("draft");
  expect(draft).not.toContain("live");
  expect(render([])).toContain(finding.route);
  expect(render([])).not.toContain("href");
});
