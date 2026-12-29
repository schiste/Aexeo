// @vitest-environment jsdom
import { act } from "react";
import { expect, it, vi } from "vitest";
import { pages } from "../src/admin.js";
import { loadFindings } from "../src/admin/api.js";
import { loadPresence } from "../src/admin/manifest-api.js";
import { mount } from "./admin-dom.js";

const Page = pages["/findings"];
function response(label: string) {
  return Response.json({ data: {
    totals: { routes: 0, findings: 0, errors: 0, warnings: 0, documentsIndexed: 0 },
    layerBreakdown: [], routes: [], findings: [],
    sitewideFindings: [{ rule_id: "r", path: "", scope: "sitewide", line: 1, column: 1,
      severity: "warning", suggestion: null, message: label }],
  } });
}

async function click(root: HTMLElement, label: string) {
  const button = Array.from(root.querySelectorAll("button")).find(node => node.textContent === label);
  if (!button) throw new Error("Missing " + label);
  await act(async () => button.click());
}

it.each([401, 403])("drops private data on HTTP %i and reads from scratch on retry", async status => {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(response("private A"))
    .mockResolvedValueOnce(new Response("internal credentials", { status }))
    .mockResolvedValueOnce(response("private B"));
  vi.stubGlobal("fetch", fetch);
  const root = await mount(<Page />);
  expect(root.textContent).toContain("private A");
  await click(root, "Refresh");
  expect(root.textContent).not.toContain("private A");
  expect(root.textContent).not.toContain("internal credentials");
  expect(root.querySelector("input")).toBeNull();
  await click(root, "Retry");
  expect(root.textContent).toContain("private B");
  expect(root.textContent).not.toContain("private A");
  expect(fetch.mock.calls[2]?.[0]).toMatch(/\/data$/);
});

it("purges a restored browser page and aborts work before the next session", async () => {
  let finish!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { finish = resolve; });
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(response("first user"))
    .mockReturnValueOnce(pending)
    .mockResolvedValueOnce(response("second user"));
  vi.stubGlobal("fetch", fetch);
  const root = await mount(<Page />);
  await click(root, "Refresh");
  const signal = fetch.mock.calls[1]?.[1]?.signal;
  await act(async () => { window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })); });
  expect(signal?.aborted).toBe(true);
  expect(root.textContent).not.toContain("first user");
  await click(root, "Retry");
  await act(async () => finish(new Response(null, { status: 401 })));
  expect(root.textContent).toContain("second user");
});

it("drops a mounted page on a denied read and never uses a private error body", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(response("restricted"))
    .mockResolvedValueOnce(Response.json({ error: { message: "private" } }, { status: 401 }));
  vi.stubGlobal("fetch", fetch);
  const root = await mount(<Page />);
  await act(async () => { await expect(loadFindings()).rejects.toThrow("HTTP 401"); });
  expect(root.textContent).not.toContain("restricted");
  expect(root.querySelector('[role="alert"]')).not.toBeNull();
});

it("a management-only denial clears the facts page while preserving readable findings", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(response("permitted"))
    .mockResolvedValueOnce(Response.json({ data: { manifest: { version: 1, title: "private facts" }, present: true } }))
    .mockResolvedValueOnce(new Response("forbidden", { status: 403 }));
  vi.stubGlobal("fetch", fetch);
  const FactsPage = pages["/facts"];
  const root = await mount(<><Page /><FactsPage /></>);
  expect(root.querySelector("textarea")?.value).toContain("private facts");
  await act(async () => { await expect(loadPresence("data")).rejects.toThrow("HTTP 403"); });
  expect(root.querySelector("textarea")).toBeNull();
  expect(root.textContent).toContain("permitted");
});
