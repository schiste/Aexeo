import { describe, expect, it, vi } from "vitest";

vi.mock("../src/wasm-init.js", () => ({
  projectContentInput: vi.fn(),
  projectContentAdapter: vi.fn(),
  projectLinkDestinations: vi.fn(async (json: string) => JSON.stringify({ document: JSON.parse(json), destinations: ["https://example.org"] })),
  evaluateContentCollection: vi.fn(async () => JSON.stringify({ preset: "custom", input_id: "collection", applied_fixes: [], gates: [{ gate_id: "unique", scope: "collection", required_capability: "collection_metadata", blocking: true, status: "failed", findings: [], reason: null }] })),
  evaluateContent: vi.fn(async () => JSON.stringify({
    preset: "custom", input_id: "/sample", applied_fixes: [], source_mapping: { eligible: 2, mapped: 1, unmapped: 1 }, source_locations: [{ gate_id: "forbidden", finding_index: 0, block_index: 0, span_index: 1, utf16_offset: 2 }], gates: [{
      gate_id: "forbidden", scope: "document", required_capability: "text", blocking: true, status: "failed", findings: [], reason: null, measurements: { checked_destinations: 2, invalid_destinations: 1 },
    }],
  })),
}));

import { evaluateContent, evaluateContentCollection, projectLinkDestinations, projectContentInput, projectContentAdapter, type ContentGateResult } from "../src/content.js";
import { evaluateContent as evaluateWasm, evaluateContentCollection as evaluateCollectionWasm, projectContentInput as inputWasm, projectContentAdapter as adapterWasm, projectLinkDestinations as linksWasm } from "../src/wasm-init.js";

describe("portable content API", () => {
  const sample = { route: "/sample", title: "Sample", body: [] };

  it("rejects malformed reports before emitting telemetry", async () => {
    const onTelemetry = vi.fn();
    const invalid = JSON.stringify({ preset: "custom", input_id: "/sample", applied_fixes: [],
      gates: [{ gate_id: "id", scope: "document", required_capability: "text", status: ["passed"], blocking: true, reason: null, findings: [] }] });
    vi.mocked(evaluateWasm).mockResolvedValueOnce(invalid);
    vi.mocked(evaluateCollectionWasm).mockResolvedValueOnce(invalid);
    await expect(evaluateContent(sample, "custom", {}, undefined, onTelemetry)).rejects.toThrow(/invalid content report/);
    await expect(evaluateContentCollection([sample], "custom")).rejects.toThrow(/invalid content report/);
    expect(onTelemetry).not.toHaveBeenCalled();
  });

  it.each([-1, 0.1, Number.MAX_SAFE_INTEGER + 1])("rejects invalid bridge measurement count %j", async count => {
    const gate = { gate_id: "id", scope: "document", required_capability: "text", status: "passed", blocking: false, reason: null, findings: [], measurements: { count } };
    vi.mocked(evaluateWasm).mockResolvedValueOnce(JSON.stringify({ preset: "custom", input_id: "/sample", applied_fixes: [], gates: [gate] }));
    await expect(evaluateContent(sample, "custom")).rejects.toThrow(/invalid content report/);
  });

  it("rejects malformed projections before use by external observers", async () => {
    vi.mocked(inputWasm).mockResolvedValueOnce(JSON.stringify({ id: "/sample", text: 42 }));
    vi.mocked(adapterWasm).mockResolvedValueOnce(JSON.stringify({
      schema: "aexeo.content-adapter/v1", text: null, native_source_map: { spans: [{ start: 0, end: 1, path: [false] }] },
    }));
    vi.mocked(linksWasm).mockResolvedValueOnce(JSON.stringify({ document: sample, destinations: [false] }));
    await expect(projectContentInput(sample)).rejects.toThrow(/invalid content input/);
    await expect(projectContentAdapter(sample)).rejects.toThrow(/invalid adapter projection/);
    await expect(projectLinkDestinations(sample)).rejects.toThrow(/invalid link projection/);
    vi.mocked(linksWasm).mockResolvedValueOnce(JSON.stringify({ document: { ...sample, body: [null] }, destinations: [] }));
    await expect(projectLinkDestinations(sample)).rejects.toThrow(/invalid link projection/);
  });

  it("preserves report extensions and rejects inconsistent mapping counts", async () => {
    const report = { preset: "article", input_id: "/sample", gates: [], applied_fixes: [], extra: { version: 2 } };
    vi.mocked(evaluateWasm).mockResolvedValueOnce(JSON.stringify(report));
    expect(await evaluateContent(sample, "article")).toEqual(report);
    vi.mocked(evaluateWasm).mockResolvedValueOnce(JSON.stringify({
      ...report, source_mapping: { eligible: 1, mapped: 1, unmapped: 1 },
    }));
    await expect(evaluateContent(sample, "article")).rejects.toThrow(/invalid content report/);
  });

  it("exposes unavailable reachability as a typed not-checked gate", async () => {
    const gate: ContentGateResult = { gate_id: "external", status: "not_checked", blocking: false,
      scope: "document", required_capability: "link_reachability", findings: [], reason: "observations unavailable" };
    vi.mocked(evaluateWasm).mockResolvedValueOnce(JSON.stringify({ preset: "custom", input_id: "/sample", gates: [gate], applied_fixes: [] }));
    const report = await evaluateContent({ route: "/sample", title: "Sample", body: [] }, "custom");
    expect(report.gates[0]).toEqual(gate);
  });

  it("forwards snapshot-bound link observations and emits aggregate metrics", async () => {
    const document = { route: "/private", title: "Private", body: [] };
    const projection = await projectLinkDestinations(document);
    expect(projection).not.toBeNull();
    const batch = { ...projection!, observations: ["not_found" as const] };
    const gate: ContentGateResult = { gate_id: "external", status: "failed", blocking: false,
      scope: "document", required_capability: "link_reachability", findings: [], reason: null,
      measurements: { checked_destinations: 1, not_found_destinations: 1, unchecked_destinations: 0 } };
    vi.mocked(evaluateWasm).mockResolvedValueOnce(JSON.stringify({ preset: "custom", input_id: "/private", gates: [gate], applied_fixes: [] }));
    const onTelemetry = vi.fn();
    await evaluateContent(document, "custom", {}, undefined, onTelemetry, undefined, batch);
    expect(evaluateWasm).toHaveBeenLastCalledWith(JSON.stringify(document), "custom", "{}", undefined, undefined, JSON.stringify(batch));
    expect(onTelemetry.mock.calls[0]?.[0].link_reachability).toEqual({ checked: 1, not_found: 1, unchecked: 0 });
    expect(JSON.stringify(onTelemetry.mock.calls[0]?.[0])).not.toContain("example.org");
  });

  it("only reports not-applicable coverage when every measured gate supplies it", async () => {
    const gate: ContentGateResult = { gate_id: "external", status: "passed", blocking: false,
      scope: "document", required_capability: "link_reachability", findings: [], reason: null,
      measurements: { checked_destinations: 1, not_found_destinations: 0, unchecked_destinations: 0, not_applicable_destinations: 2 } };
    const older: ContentGateResult = { ...gate, measurements: { checked_destinations: 1, not_found_destinations: 0, unchecked_destinations: 0 } };
    const onTelemetry = vi.fn();
    const document = { route: "/private", title: "Private", body: [] };
    vi.mocked(evaluateWasm).mockResolvedValueOnce(JSON.stringify({ preset: "custom", input_id: "/private", gates: [gate, gate], applied_fixes: [] }));
    await evaluateContent(document, "custom", {}, undefined, onTelemetry);
    expect(onTelemetry.mock.calls[0]?.[0].link_reachability).toEqual({ checked: 2, not_found: 0, unchecked: 0, not_applicable: 4 });
    vi.mocked(evaluateWasm).mockResolvedValueOnce(JSON.stringify({ preset: "custom", input_id: "/private", gates: [gate, older], applied_fixes: [] }));
    await evaluateContent(document, "custom", {}, undefined, onTelemetry);
    expect(onTelemetry.mock.calls[1]?.[0].link_reachability).toEqual({ checked: 2, not_found: 0, unchecked: 0 });
    const incomplete: ContentGateResult = { ...gate, measurements: { not_applicable_destinations: 5 } };
    vi.mocked(evaluateWasm).mockResolvedValueOnce(JSON.stringify({ preset: "custom", input_id: "/private", gates: [gate, incomplete], applied_fixes: [] }));
    await evaluateContent(document, "custom", {}, undefined, onTelemetry);
    expect(onTelemetry.mock.calls[2]?.[0].link_reachability).toEqual({ checked: 1, not_found: 0, unchecked: 0 });
    expect(JSON.stringify(onTelemetry.mock.calls)).not.toContain("private");
  });

  it("types classified paragraphs and aggregates only measured prose coverage", async () => {
    const gate: ContentGateResult = { gate_id: "private-gate", status: "failed", blocking: false,
      scope: "document", required_capability: "classified_paragraphs", findings: [], reason: null,
      measurements: { list_paragraphs_excluded: 2, windows_checked: 3 } };
    const unknown: ContentGateResult = { gate_id: "unknown", status: "not_checked", blocking: false, scope: "document", required_capability: "classified_paragraphs", findings: [], reason: "unavailable" };
    vi.mocked(evaluateWasm).mockResolvedValueOnce(JSON.stringify({ preset: "custom", input_id: "/private", gates: [gate, gate, unknown], applied_fixes: [] }));
    const onTelemetry = vi.fn();
    await evaluateContent({ route: "/private", title: "Private", body: [] }, "custom", {}, undefined, onTelemetry);
    const event = onTelemetry.mock.calls[0]?.[0];
    expect(event.prose_variance).toEqual({ measured_gates: 2, list_paragraphs_excluded: 4, windows_checked: 6 });
    expect(JSON.stringify(event)).not.toContain("private");
    vi.mocked(evaluateWasm).mockResolvedValueOnce(JSON.stringify({ preset: "custom", input_id: "/private", gates: [unknown], applied_fixes: [] }));
    await evaluateContent({ route: "/private", title: "Private", body: [] }, "custom", {}, undefined, onTelemetry);
    expect(onTelemetry.mock.calls[1]?.[0].prose_variance).toBeUndefined();
  });

  it("separates aggregate prose rhythm from variance metrics", async () => {
    const rhythm = { gate_id: "private", blocking: false, scope: "document", reason: null, status: "failed", required_capability: "classified_paragraphs", findings: [], measurements: { list_paragraphs_excluded: 2, windows_assessed: 3 } };
    const variance = { gate_id: "private", blocking: false, scope: "document", reason: null, status: "passed", required_capability: "classified_paragraphs", findings: [], measurements: { list_paragraphs_excluded: 1, windows_checked: 4 } };
    vi.mocked(evaluateWasm).mockResolvedValueOnce(JSON.stringify({ preset: "custom", input_id: "/private", gates: [rhythm, variance], applied_fixes: [] }));
    const onTelemetry = vi.fn();
    await evaluateContent({ route: "/private", title: "Private", body: [] }, "custom", {}, undefined, onTelemetry);
    const event = onTelemetry.mock.calls[0]?.[0];
    expect(event.prose_rhythm).toEqual({ measured_gates: 1, list_paragraphs_excluded: 2, windows_assessed: 3 });
    expect(event.prose_variance).toEqual({ measured_gates: 1, list_paragraphs_excluded: 1, windows_checked: 4 });
    expect(JSON.stringify(event)).not.toContain("private");
  });

  it("passes the document and preset sources to the bridge", async () => {
    const document = { route: "/sample", title: "Sample", body: [] };
    const sources = { custom: "version = 1" };
    const report = await evaluateContent(document, "custom", sources);
    expect(evaluateWasm).toHaveBeenCalledWith(JSON.stringify(document), "custom", JSON.stringify(sources));
    expect(report.gates[0]?.status).toBe("failed");
    expect(report.source_locations?.[0]?.utf16_offset).toBe(2);
  });
  it("emits only aggregate telemetry when explicitly requested", async () => {
    const onTelemetry = vi.fn();
    await evaluateContent({ route: "/private", title: "Private text", body: [] }, "custom", {}, undefined, onTelemetry);
    expect(onTelemetry).toHaveBeenCalledOnce();
    const event = onTelemetry.mock.calls[0]?.[0];
    expect(event.source_locations_mapped).toBe(1);
    expect(event.source_locations_eligible).toBe(2);
    expect(event.source_locations_unmapped).toBe(1);
    expect(event.link_destinations).toEqual({ checked: 2, invalid: 1 });
    expect(event.evaluation_ms).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(event)).not.toContain("Private");
    expect(JSON.stringify(event)).not.toContain("/private");
  });
  it("preserves the report when the telemetry observer throws", async () => {
    const document = { route: "/private", title: "Private", body: [] };
    const expected = await evaluateContent(document, "custom");
    const observer = vi.fn(() => { throw new Error("telemetry failure"); });
    const actual = await evaluateContent(document, "custom", {}, undefined, observer);
    expect(observer).toHaveBeenCalledOnce();
    expect(actual).toEqual(expected);
  });

  it("does not await or leak a rejection from asynchronous telemetry", async () => {
    const document = { route: "/private", title: "Private", body: [] };
    const expected = await evaluateContent(document, "custom");
    let rejectObserver!: (reason: Error) => void;
    const pending = new Promise<void>((_resolve, reject) => { rejectObserver = reject; });
    const observer = vi.fn(async () => pending);
    const actual = await evaluateContent(document, "custom", {}, undefined, observer);
    expect(actual).toEqual(expected);
    expect(observer).toHaveBeenCalledOnce();
    rejectObserver(new Error("asynchronous telemetry failure"));
    // Vitest fails the test run on an unhandled rejection.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });

  it("omits destination telemetry when the gate was not measured", async () => {
    vi.mocked(evaluateWasm).mockResolvedValueOnce(JSON.stringify({ preset: "custom", input_id: "/private", gates: [{ gate_id: "links", scope: "document", required_capability: "links", blocking: false, reason: null, findings: [], status: "not_checked", measurements: {} }], applied_fixes: [] }));
    const onTelemetry = vi.fn();
    await evaluateContent({ route: "/private", title: "Private", body: [] }, "custom", {}, undefined, onTelemetry);
    expect(onTelemetry.mock.calls[0]?.[0].link_destinations).toBeUndefined();
    expect(onTelemetry.mock.calls[0]?.[0].source_locations_unmapped).toBeUndefined();
  });
  it("passes the complete collection to the bridge", async () => {
    const documents = [{ route: "/a", title: "Same", body: [] }, { route: "/b", title: "Same", body: [] }];
    const report = await evaluateContentCollection(documents, "custom", { custom: "version = 1" });
    expect(evaluateCollectionWasm).toHaveBeenCalledWith(JSON.stringify(documents), "custom", JSON.stringify({ custom: "version = 1" }));
    expect(report.gates[0]?.status).toBe("failed");
  });
  it("passes incomplete collection state to the bridge", async () => {
    const documents = [{ route: "/a", title: "Same", body: [] }];
    await evaluateContentCollection(documents, "custom", {}, { complete: false });
    expect(evaluateCollectionWasm).toHaveBeenCalledWith(JSON.stringify({ documents, complete: false }), "custom", "{}");
  });
  it("passes explicitly supplied evidence snapshots to the bridge", async () => {
    const document = { route: "/sample", title: "Sample", body: [] };
    await evaluateContent(document, "custom", {}, { study: "14 participants" });
    expect(evaluateWasm).toHaveBeenCalledWith(JSON.stringify(document), "custom", "{}", JSON.stringify({ study: "14 participants" }));
  });
});
