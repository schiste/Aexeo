// @vitest-environment jsdom
import { act } from "react";
import { expect, it, vi } from "vitest";
import { Findings } from "../src/admin/Findings.js";
import { loadFindings, refreshFindings } from "../src/admin/api.js";
import type { FindingsPayload } from "../src/data-route.js";
import { mount } from "./admin-dom.js";

vi.mock("../src/admin/api.js", () => ({ loadFindings: vi.fn(), refreshFindings: vi.fn() }));

function snapshot(length: number) {
  const reads = { route: 0, findingRoute: 0, message: 0, sitewide: 0, coverage: 0 };
  const ids = Array.from({ length }, (_, i) => i + 1);
  const finding = { rule_id: "r", path: "/", line: 1, column: 1, severity: "warning", suggestion: null } as const;
  const gates = ids.map(id => Object.freeze({
    gate_id: `check-${id}`, status: "passed", blocking: false, scope: "document", required_capability: "text", reason: null,
  } as const));
  const payload: FindingsPayload = {
    totals: { routes: length, findings: length * 2, warnings: length * 2, errors: 0, documentsIndexed: length },
    layerBreakdown: [],
    routes: ids.map(id => Object.freeze({
      get route() { reads.route++; return `/p${id}`; },
      get body_coverage() { reads.coverage++; return "partial" as const; },
      title: "Page", status: "published", collection: "pages", id: String(id),
      editUrl: `/edit/${id}`, publishedUrl: `https://example.test/p${id}`, findingCount: 1, errorCount: 0, warningCount: 1,
      ...(id === 1 ? { assessment: { status: "evaluated", preset: "article", gates } as const } : {}),
    })),
    findings: ids.map(id => Object.freeze({
      ...finding, scope: "page" as const,
      get route() { reads.findingRoute++; return `/p${id}`; },
      get message() { reads.message++; return `document-${id}`; },
    })),
    sitewideFindings: ids.map(id => Object.freeze({
      ...finding, scope: "sitewide" as const,
      get message() { reads.sitewide++; return `site-${id}`; },
    })),
  };
  Object.freeze(payload.findings);
  Object.freeze(payload.routes);
  Object.freeze(payload.sitewideFindings);
  return { payload: Object.freeze(payload), reads };
}

it("keeps unchanged rows and indexes across refresh and failure, and pages each list independently", async () => {
  const { payload, reads } = snapshot(201);
  vi.mocked(loadFindings).mockResolvedValueOnce(payload);
  let failRefresh: (error: Error) => void;
  vi.mocked(refreshFindings).mockReturnValueOnce(new Promise((_, reject) => { failRefresh = reject; }));
  const root = await mount(<Findings />);
  const button = (label: string) => {
    const target = root.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
    if (!target) throw new Error(`Missing button: ${label}`);
    return target;
  };
  const click = async (label: string) => act(async () => button(label).click());
  const refresh = async () => act(async () => root.querySelector<HTMLButtonElement>("header button")?.click());
  expect(root.textContent).toContain("402 findings across 201 routes");
  expect(root.textContent).toContain("recorded for 200 document(s)");
  expect(root.textContent).toContain("201 configured checks: 201 passed");
  expect(root.querySelectorAll("section > strong")).toHaveLength(100);
  expect(root.querySelectorAll("details li")).toHaveLength(100);
  expect(root.querySelectorAll("tbody tr")).toHaveLength(100);
  expect(reads).toMatchObject({ message: 100, sitewide: 100 });
  expect(button("Previous document findings").disabled).toBe(true);

  const firstRender = { ...reads };
  await refresh();
  expect(root.textContent).toContain("Refreshing…");
  expect(reads).toEqual(firstRender);
  await act(async () => failRefresh(new Error("offline")));
  expect(root.textContent).toContain("Refresh failed: offline");
  expect(reads).toEqual(firstRender);

  await click("Next document findings");
  expect(root.querySelector("tbody a")?.getAttribute("href")).toBe("/edit/101");
  await click("Next document findings");
  expect(button("Next document findings").disabled).toBe(true);
  expect(root.querySelectorAll("tbody tr")).toHaveLength(1);
  expect(root.querySelector("tbody")?.textContent).toContain("document-201");
  expect(reads).toEqual({ ...firstRender, findingRoute: firstRender.findingRoute + 101, message: 201 });
  await click("Next sitewide findings");
  expect(root.textContent).toContain("site-101");
  await click("Next configured checks for /p1");
  expect(root.querySelector("details li")?.textContent).toContain("check-101");
  await click("Next route details");
  expect(root.querySelector("section > strong")?.textContent).toBe("/p101");

  vi.mocked(refreshFindings).mockResolvedValueOnce({ payload: snapshot(110).payload, summary: null });
  await refresh();
  expect(root.textContent).toContain("220 findings across 110 routes");
  expect(root.querySelectorAll("tbody tr")).toHaveLength(10);
  expect(root.querySelector("tbody")?.textContent).toContain("document-110");
  expect(button("Next document findings").disabled).toBe(true);
  await click("Previous document findings");
  expect(root.querySelector("tbody a")?.getAttribute("href")).toBe("/edit/1");
});
