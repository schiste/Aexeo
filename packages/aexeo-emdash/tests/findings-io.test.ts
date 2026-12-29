import { describe, expect, it, vi } from "vitest";
import { handleDataRoute } from "../src/data-route.js";
import { renderDocumentPanel } from "../src/findings-view.js";
import { listStoredFindings, readDocumentRoutes, readRouteMetadata, readStoredFindings } from "../src/stored-records.js";
import type { KvNamespace, SandboxCtx } from "../src/plugin.js";

vi.mock("../src/wasm-init.js", () => ({}));

function host(count: number) {
  const calls: string[] = [];
  let active = 0;
  let peak = 0;
  async function record(key: string) {
    calls.push(key);
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
  }
  async function unexpected(): Promise<never> {
    throw new Error("unexpected host call");
  }
  const kv: KvNamespace = {
    async list<T>(prefix = "") {
      await record(prefix);
      if (prefix !== "findings:") return [];
      return Array.from({ length: count }, (_, i) => ({
        key: prefix + "/" + i, value: { findings: [] } as T,
      }));
    },
    async get(key) {
      await record(key);
      return null;
    },
    set: unexpected, delete: unexpected,
  };
  const ctx: SandboxCtx = {
    kv, http: { fetch: unexpected },
    content: { list: unexpected, getPublicUrl: unexpected, getTranslations: unexpected },
  };
  return {
    calls, kv, peak: () => peak,
    load: () => handleDataRoute(ctx, { refresh: false, collections: [], evaluator: unexpected }),
  };
}

describe("findings read concurrency", () => {
  it.each([1, 200])("uses three overlapping requests for %i routes", async count => {
    const { load, calls, peak } = host(count);
    expect((await load()).payload.routes).toHaveLength(count);
    expect(calls).toEqual(["document:", "findings:", "meta:facts-findings"]);
    expect(peak()).toBe(3);
  });

  it("only starts panel reads after a route is selected", async () => {
    const { kv, calls, peak } = host(0);
    await renderDocumentPanel(kv);
    expect(calls).toEqual([]);
    await renderDocumentPanel(kv, "/selected");
    expect(calls).toEqual(["findings:*", "findings:/selected"]);
    expect(peak()).toBe(2);
  });

  it("preserves document failure precedence when findings fail first", async () => {
    const { kv, load } = host(0);
    const original = new Error("document list");
    kv.list = async prefix => {
      if (prefix === "document:") {
        await Promise.resolve();
        throw original;
      }
      throw new Error("findings list");
    };
    await expect(load()).rejects.toBe(original);
  });
});

describe("findings list projections", () => {
  it("releases draft bodies, paths and fragments while preserving validated metadata, counts and details", async () => {
    const { kv, load } = host(0);
    const draft = "private-body".repeat(20_000);
    const body = [{ children: [{ _type: "span", text: draft, marks: [] }] }];
    const meta = { id: "p1", collection: "pages", title: "Page", status: "draft", publicUrl: null };
    const documents = [
      { route: "/legacy", title: "Legacy", body: [{ children: [{ _type: "span", text: "legacy" }] }] },
      { route: "/invalid", title: "Invalid", body: [7] },
      { document: { route: "/page", title: "P", body }, meta: { ...meta, slug: null, bodySourcePaths: [[draft]] } },
    ];
    const finding = {
      rule_id: "RULE_KEEP", path: "/page", line: 1, column: 1, severity: "error", scope: "page",
      message: "Fix this", suggestion: null, extension: "kept",
    };
    const fragments = [{ field: "intro", preset: "article", status: "evaluated", findings: [],
      report: { preset: "article", input_id: "/page", gates: [], applied_fixes: [draft] } }];
    const record = {
      findings: [finding, { ...finding, severity: "warning" }], fragments, private: draft,
      body_coverage: "complete", body_projected_blocks: 1,
    };
    kv.list = async <T>(prefix?: string) => prefix === "document:"
      ? documents.map((value, i) => ({ key: "document:" + i, value: value as T }))
      : [{ key: "findings:/page", value: record as T }];
    const routes = await readRouteMetadata(kv);
    expect(routes.get("/page")).toEqual(meta);
    expect([...await readDocumentRoutes(kv)]).toEqual(["/legacy", "/page"]);
    const rows = await listStoredFindings(kv);
    const bytes = new TextEncoder().encode(JSON.stringify([[...routes], rows]));
    expect(bytes.byteLength).toBeLessThan(1024);
    expect((await readStoredFindings({ ...kv, get: async <T>() => record as T }, "findings:/page"))?.fragments)
      .toEqual(fragments);
    const { payload } = await load();
    expect(payload.totals).toMatchObject({ documentsIndexed: 2, documentsWithoutFindings: 1, findings: 2 });
    expect(payload.routes).toMatchObject([
      { route: "/page", title: "Page", findingCount: 2, errorCount: 1, warningCount: 1, body_projected_blocks: 1 },
      { route: "/legacy", title: "Legacy", findingCount: 0 },
    ]);
    expect(payload.findings[0]).toMatchObject({ ...finding, route: "/page" });
    expect(JSON.stringify(payload)).not.toContain("private-body");
  });

  it("retains the invalid record signal for malformed fragments", async () => {
    const { kv, load } = host(0);
    kv.list = async <T>(prefix?: string) => prefix === "findings:"
      ? [{ key: "findings:/broken", value: { findings: [], fragments: [null] } as T }] : [];
    expect((await load()).payload.routes[0]?.assessment)
      .toMatchObject({ status: "error", reason: "invalid_stored_record" });
  });
});

it("orders route findings stably by severity while counting sitewide findings separately", async () => {
  const { kv, load } = host(0);
  const records = ["/z", "*", "/a", "/empty"].map(path => ({
    key: "findings:" + path,
    value: {
      findings: path === "/empty" ? [] : ["warning", "error", "warning"].map((severity, index) => ({
        rule_id: "RULE_KEEP", path, line: 1, column: 1, severity, scope: path === "*" ? "sitewide" : "page",
        message: path + index, suggestion: null,
      })),
      body_coverage: "complete",
    },
  }));
  kv.list = async <T>(prefix?: string) => prefix === "findings:"
    ? records.map(({ key, value }) => ({ key, value: value as T })) : [];
  const { payload } = await load();
  expect(payload.findings.map(row => row.message)).toEqual(["/z1", "/a1", "/z0", "/z2", "/a0", "/a2"]);
  expect(payload.sitewideFindings.map(row => row.message)).toEqual(["*0", "*1", "*2"]);
  expect(payload.totals).toMatchObject({ routes: 3, routesWithFindings: 2, findings: 6, errors: 2, warnings: 4 });
});
