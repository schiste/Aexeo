import { describe, expect, it, vi } from "vitest";
import { withContentPreset } from "../src/content-evaluator.js";
import type { EmdashContentItem } from "../src/adapter.js";
import type { EmdashDocument } from "../src/types.js";
import { evaluateFragments } from "../src/fragment-evaluation.js";
import type { BoundLinkObservations, ContentReport } from "../src/content.js";

const item: EmdashContentItem = { id: "one", type: "posts", slug: "one", status: "draft", locale: "en", data: {
  intro: "A brief introduction.", body: "The much longer article.", empty: "",
} };
const document: EmdashDocument = { route: "/one", title: "Title" };
const base = async () => ({ ok: true as const, findings: [] });
const report = { preset: "article", input_id: "/one", gates: [], applied_fixes: [] };

describe("fragment source paths", () => {
  const block = () => ({ _type: "block", children: [{ _type: "span", text: "Sample", marks: [] }] });
  const located: ContentReport = {
    ...report,
    gates: [{ gate_id: "text", required_capability: "text", blocking: false, status: "failed", scope: "document", reason: null,
      findings: [{ scope: "page", path: "/one", rule_id: "text", message: "Check", line: 1, column: 1, severity: "warning", suggestion: null }] }],
    source_locations: [{ gate_id: "text", finding_index: 0, block_index: 0, span_index: 0, utf16_offset: 1 }],
  };
  const paths = async (data: Record<string, unknown>, fields = ["first", "second"]) => {
    const posts = Object.fromEntries(fields.map(field => [field, "fragment"]));
    const results = await evaluateFragments(document, "posts", { ...item, data },
      { name: "article", fragmentFieldsByCollection: { posts } }, async () => located,
      { panel: [{ kind: "richText", field: "rich" }], badge: { inline: [] } });
    return results.map(result => result.status === "evaluated" ? result.findings[0]?.aexeo_cms_location?.path : result.reason);
  };

  it("walks unrelated fields once while retaining original, nested, projected and synthesized locations", async () => {
    const fields = ["first", "second", "inline", "plain", "invalid"];
    const data = {
      first: [block()], second: [{ _type: "panel", _key: "x", rich: [block()] }],
      inline: [{ _type: "block", children: [{ _type: "badge" }, ...block().children] }],
      plain: "Plain", invalid: [{ _type: "block", children: [{ _type: "span", text: "Fixed", marks: 1 }] }],
      extra: { unrelatedProperty: [1, 2, 3] },
    };
    const checks = vi.spyOn(Object, "hasOwn");
    try {
      expect(await paths(data, fields)).toEqual([
        ["data", "first", 0, "children", 0, "text"],
        ["data", "second", 0, "rich", 0, "children", 0, "text"],
        ["data", "inline", 0, "children", 1, "text"],
        undefined, undefined,
      ]);
      expect(checks.mock.calls.filter(([, key]) => key === "unrelatedProperty")).toHaveLength(1);
    } finally {
      checks.mockRestore();
    }
  });

  it.each(["cycle", "alias", "depth", "visits", "accessor"])("keeps per-field stopping points on %s fallback", async kind => {
    const first = { ...block(), extra: {} as unknown };
    const second = block();
    if (kind === "alias") first.extra = second;
    if (kind === "cycle") first.extra = first;
    if (kind === "visits") first.extra = new Array(50_001).fill(null);
    if (kind === "depth") for (let i = 0; i < 65; i++) first.extra = { child: first.extra };
    if (kind === "accessor") first.extra = { get hidden() { throw new Error("private"); } };
    expect(await paths({ first: [first], second: [second] })).toEqual([
      ["data", "first", 0, "children", 0, "text"],
      kind === "accessor" ? "fragment_evaluation_failed" : undefined,
    ]);
  });

  it("does not probe indexed getters under a field skipped by both ordinary walks", async () => {
    let reads = 0;
    const extra = Object.defineProperty([], 0, { get() { reads++; return 0; } });
    const data = { first: [{ ...block(), extra }], second: "Plain" };
    await paths(data, ["first", "missing"]);
    expect(reads).toBe(0);
  });

  it("isolates evaluator mutations and discards the index before a later capture", async () => {
    const data = { first: [block()], second: [block()] };
    const results = await evaluateFragments(document, "posts", { ...item, data },
      { name: "article", fragmentFieldsByCollection: { posts: { first: "one", second: "two" } } },
      async (fragment, name) => {
        if (name === "one") Object.assign(fragment.body?.[0] ?? {}, { cycle: fragment });
        return located;
      });
    expect(() => JSON.stringify(data)).not.toThrow();
    expect(results[1]).toMatchObject({ findings: [{ aexeo_cms_location: { path: ["data", "second", 0, "children", 0, "text"] } }] });
    expect(await paths({ first: data.second, second: data.first })).toEqual([
      ["data", "first", 0, "children", 0, "text"],
      ["data", "second", 0, "children", 0, "text"],
    ]);
  });

  it("rejects cross-field block and span aliases, even with separate configured fields", async () => {
    const shared = block();
    expect(await paths({ first: [shared], second: [shared] })).toEqual([undefined, undefined]);
    const inline = { ...shared, children: [...shared.children, { _type: "badge" }] };
    expect(await paths({ first: [inline], second: [{ ...inline, children: [...inline.children] }] })).toEqual([undefined, undefined]);
  });
});

describe("automatic fragment evaluation", () => {
  it("evaluates explicitly enabled fields independently, including empty and missing fields", async () => {
    const evaluate = vi.fn(async (_document: EmdashDocument, name: string) => ({ ...report, preset: name }));
    const evaluator = withContentPreset(base, { name: "article", autoAuditFragments: true,
      fragmentFieldsByCollection: { posts: { intro: "intro-preset", empty: "empty-preset", missing: "missing-preset" } } }, evaluate);
    const result = await evaluator([document], { collections: ["posts"], sourceItems: [item] });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected evaluation");
    expect(result.fragments?.["/one"]).toMatchObject([
      { field: "intro", preset: "intro-preset", status: "evaluated" },
      { field: "empty", preset: "empty-preset", status: "evaluated" },
      { field: "missing", preset: "missing-preset", status: "not_checked", reason: "fragment_field_unavailable" },
    ]);
    expect(JSON.stringify(evaluate.mock.calls[1])).toContain("A brief introduction.");
    expect(JSON.stringify(evaluate.mock.calls[1])).not.toContain("The much longer article.");
    expect(evaluate).toHaveBeenCalledTimes(3);
  });

  it("attests only explicitly configured fragment fields, separately from whole content", async () => {
    const evaluate = vi.fn(async (_document: EmdashDocument, name: string) => ({ ...report, preset: name }));
    const evaluator = withContentPreset(base, { name: "article", autoAuditFragments: true,
      listStructureCompleteByCollection: ["posts"],
      fragmentListStructureCompleteByCollection: { posts: ["intro"] },
      fragmentFieldsByCollection: { posts: { intro: "fragment", body: "fragment" } } }, evaluate);
    await evaluator([document], { collections: ["posts"], sourceItems: [item] });
    expect(evaluate.mock.calls[0]?.[0].list_structure_complete).toBe(true);
    expect(evaluate.mock.calls[1]?.[0].list_structure_complete).toBe(true);
    expect(evaluate.mock.calls[2]?.[0].list_structure_complete).toBeUndefined();
  });

  it("freezes field data before awaiting the base evaluation", async () => {
    const source = structuredClone(item);
    let resume!: () => void;
    const waiting = new Promise<void>((resolve) => { resume = resolve; });
    const slowBase = async () => { await waiting; return { ok: true as const, findings: [] }; };
    const evaluate = vi.fn(async () => report);
    const pending = withContentPreset(slowBase, { name: "article", autoAuditFragments: true,
      fragmentFieldsByCollection: { posts: { intro: "fragment" } } }, evaluate)([document], { collections: ["posts"], sourceItems: [source] });
    source.data.intro = "Newer content.";
    resume();
    const result = await pending;
    expect(result.ok).toBe(true);
    expect(JSON.stringify(evaluate.mock.calls[1])).toContain("A brief introduction.");
    expect(JSON.stringify(evaluate.mock.calls[1])).not.toContain("Newer content.");
  });

  it("does not turn an invalid preset or fragment evaluator error into a pass", async () => {
    const evaluate = vi.fn(async (_document: EmdashDocument, name: string) => {
      if (name === "broken") throw new Error("private text");
      return report;
    });
    const result = await withContentPreset(base, { name: "article", autoAuditFragments: true,
      fragmentFieldsByCollection: { posts: { intro: "broken", empty: " " } } }, evaluate)([document], { collections: ["posts"], sourceItems: [item] });
    expect(result).toMatchObject({ ok: true, fragments: { "/one": [
      { field: "intro", status: "not_checked", reason: "fragment_evaluation_failed" },
      { field: "empty", status: "not_checked", reason: "fragment_preset_invalid" },
    ] } });
    expect(JSON.stringify(result)).not.toContain("private text");
  });

  it("does not run fragments by default and does not borrow mismatched source items", async () => {
    const evaluate = vi.fn(async () => report);
    const preset = { name: "article", fragmentFieldsByCollection: { posts: { intro: "fragment" } } };
    await withContentPreset(base, preset, evaluate)([document], { collections: ["posts"], sourceItems: [item] });
    expect(evaluate).toHaveBeenCalledTimes(1);
    const result = await withContentPreset(base, { ...preset, autoAuditFragments: true }, evaluate)([document], { collections: ["posts"], sourceItems: [{ ...item, type: "pages" }] });
    expect(result).toMatchObject({ ok: true, fragments: { "/one": [{ field: "intro", status: "not_checked", reason: "fragment_source_unavailable" }] } });
    expect(evaluate).toHaveBeenCalledTimes(2);
  });
  it("observes only opted-in fragment gates and binds observations to their field snapshot", async () => {
    const gate = { gate_id: "links", status: "not_checked" as const, blocking: false, scope: "document" as const,
      required_capability: "link_reachability" as const, findings: [], reason: "unavailable" };
    const evaluate = vi.fn(async (_doc: EmdashDocument, name: string, _sources?: Record<string, string>, _evidence?: Record<string, string>, _telemetry?: unknown, _external?: unknown, observations?: BoundLinkObservations) => ({
      ...report, preset: name, gates: name === "fragment" ? [{ ...gate, status: observations ? "passed" as const : "not_checked" as const }] : [],
    }));
    const provider = vi.fn(async (_request: { destinations: readonly string[]; route: string; locale: string | undefined; preset: string; collection: string | undefined; field: string }) => ["reachable" as const]);
    const project = vi.fn(async (fragment: EmdashDocument) => ({ document: structuredClone(fragment), destinations: ["https://example.test/link"] }));
    const telemetry = vi.fn();
    const preset = { name: "article", autoAuditFragments: true, fragmentFieldsByCollection: { posts: { intro: "fragment", body: "local" } } };
    const run = withContentPreset(base, preset, evaluate, undefined, undefined, undefined, undefined, project, telemetry,
      undefined, undefined, undefined, undefined, undefined, provider);
    const result = await run([document], { collections: ["posts"], sourceItems: [item] });
    expect(provider).toHaveBeenCalledTimes(1);
    expect(provider.mock.calls[0]?.[0]).toMatchObject({ field: "intro", collection: "posts", route: "/one", preset: "fragment", destinations: ["https://example.test/link"] });
    expect(result).toMatchObject({ ok: true, fragments: { "/one": [{ field: "intro", report: { gates: [{ status: "passed" }] } }, { field: "body", status: "evaluated" }] } });
    expect(evaluate.mock.calls[2]?.[6]).toMatchObject({ document: project.mock.calls[0]?.[0], observations: ["reachable"] });
    expect(telemetry).toHaveBeenCalledWith(expect.objectContaining({ status: "success" }));
    expect(JSON.stringify(telemetry.mock.calls)).not.toContain("example.test");
  });

  it.each(["missing", "invalid", "throws"] as const)("keeps fragment link checks unchecked for %s observations", async (mode) => {
    const gate = { gate_id: "links", status: "not_checked" as const, blocking: false, scope: "document" as const,
      required_capability: "link_reachability" as const, findings: [], reason: "unavailable" };
    const evaluate = vi.fn(async (_doc: EmdashDocument, name: string) => ({ ...report, gates: name === "fragment" ? [gate] : [] }));
    const project = vi.fn(async (doc: EmdashDocument) => mode === "missing" ? null : { document: doc, destinations: ["https://private.test"] });
    const provider = vi.fn(async () => { if (mode === "throws") throw new Error("private error"); return []; });
    const telemetry = vi.fn();
    const result = await withContentPreset(base, { name: "article", autoAuditFragments: true, fragmentFieldsByCollection: { posts: { intro: "fragment" } } }, evaluate,
      undefined, undefined, undefined, undefined, project, telemetry, undefined, undefined, undefined, undefined, undefined, provider)([document], { collections: ["posts"], sourceItems: [item] });
    expect(result).toMatchObject({ ok: true, fragments: { "/one": [{ status: "evaluated", report: { gates: [{ status: "not_checked", reason: mode === "missing" ? "fragment link projection unavailable from adapter" : "fragment link observation failed" }] } }] } });
    expect(telemetry).toHaveBeenCalledWith(expect.objectContaining({ status: mode === "missing" ? "unavailable" : "error" }));
    expect(JSON.stringify(result)).not.toContain("private error");
    expect(provider).toHaveBeenCalledTimes(mode === "missing" ? 0 : 1);
  });

});
