import { describe, expect, it, vi } from "vitest";
import { contentPresetFindings } from "../../aexeo-crawl-worker/src/content-presets.js";
import { evaluateViaSidecar } from "../src/sidecar.js";

describe("sandbox content presets", () => {
  it("uses configured collection presets and falls back to the default", async () => {
    const evaluate = vi.fn((_doc: string, name: string) => JSON.stringify({ gates: [{ gate_id: name, status: "passed", reason: null, findings: [{ rule_id: name }] }] }));
    const findings = await contentPresetFindings([{}, {}], ["glossary", "posts"], { CONTENT_PRESET: "article", CONTENT_PRESET_BY_COLLECTION_JSON: '{"glossary":"glossary"}' }, evaluate);
    expect(findings).toEqual([{ rule_id: "glossary" }, { rule_id: "article" }]);
  });
  it("rejects missing collection data and incomplete gates", async () => {
    await expect(contentPresetFindings([{}], undefined, { CONTENT_PRESET_BY_COLLECTION_JSON: '{"posts":"article"}' }, () => "{}")).rejects.toThrow("collection names");
    await expect(contentPresetFindings([{}], undefined, { CONTENT_PRESET: "article" }, () => JSON.stringify({ gates: [{ gate_id: "site", status: "not_checked", reason: "missing", findings: [] }] }))).rejects.toThrow("incomplete");
  });
  it("returns partial findings with per-document assessment to upgraded clients", async () => {
    const assessments: Record<string, unknown> = Object.create(null);
    const evaluate = () => JSON.stringify({ source_mapping: { eligible: 1, mapped: 1, unmapped: 0 }, source_locations: [{ gate_id: "words", finding_index: 0, block_index: 1, span_index: 2, utf16_offset: 3 }], gates: [
      { gate_id: "words", status: "failed", blocking: false, scope: "document", required_capability: "text", reason: null, measurements: { word_count: 0, min_words: 1 }, findings: [{ rule_id: "words" }] },
      { gate_id: "headings", status: "not_checked", blocking: true, scope: "document", required_capability: "headings", reason: "unavailable", findings: [] },
    ] });
    const findings = await contentPresetFindings([{ route: "/article" }], ["posts"], { CONTENT_PRESET: "article" }, evaluate, undefined, assessments);
    expect(findings).toEqual([{ rule_id: "words", aexeo_origin: "content_preset", aexeo_source_location: { block_index: 1, span_index: 2, utf16_offset: 3 } }]);
    expect(assessments["/article"]).toEqual({ status: "evaluated", preset: "article", source_mapping: { eligible: 1, mapped: 1, unmapped: 0 }, gates: [
      { gate_id: "words", status: "failed", blocking: false, scope: "document", required_capability: "text", reason: null, measurements: { word_count: 0, min_words: 1 } },
      { gate_id: "headings", status: "not_checked", blocking: true, scope: "document", required_capability: "headings", reason: "unavailable" },
    ] });
  });
  it("accepts the new sidecar envelope and rejects malformed coverage", async () => {
    const gate = { gate_id: "headings", status: "not_checked", blocking: true, scope: "document", required_capability: "headings", reason: "unavailable" };
    const assessment = { status: "evaluated", preset: "article", gates: [gate] };
    const fetch = vi.fn(async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ findings: [], assessments: { "/article": assessment } }) }));
    const result = await evaluateViaSidecar({ fetch }, { url: "https://example.test", authToken: "secret" }, []);
    expect(result).toEqual({ ok: true, findings: [], assessments: { "/article": assessment } });
    expect(JSON.parse((fetch.mock.calls[0] as unknown as [string, { body: string }])[1].body).responseFormat).toBe(2);
    const invalid = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ findings: [], assessments: { "/article": { ...assessment, gates: [{ ...gate, status: "mystery" }] } } }) });
    expect(await evaluateViaSidecar({ fetch: invalid }, { url: "https://example.test", authToken: "secret" }, [])).toMatchObject({ ok: false, reason: "invalid_response" });
    const invalidLocation = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ findings: [{ aexeo_source_location: { block_index: -1, span_index: 0, utf16_offset: 0 } }], assessments: {} }) });
    expect(await evaluateViaSidecar({ fetch: invalidLocation }, { url: "https://example.test", authToken: "secret" }, [])).toMatchObject({ ok: false, reason: "invalid_response" });
    const invalidCoverage = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ findings: [], assessments: { "/article": { ...assessment, source_mapping: { eligible: 2, mapped: 2, unmapped: 1 } } } }) });
    expect(await evaluateViaSidecar({ fetch: invalidCoverage }, { url: "https://example.test", authToken: "secret" }, [])).toMatchObject({ ok: false, reason: "invalid_response" });
    const invalidMeasurements = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ findings: [], assessments: { "/article": { ...assessment, gates: [{ ...gate, measurements: { count: "zero" } }] } } }) });
    expect(await evaluateViaSidecar({ fetch: invalidMeasurements }, { url: "https://example.test", authToken: "secret" }, [])).toMatchObject({ ok: false, reason: "invalid_response" });
  });
  it("passes configured evidence snapshots to the bridge", async () => {
    const evaluate = vi.fn((_doc: string, _name: string, _sources?: string | null, _evidence?: string | null) => JSON.stringify({ gates: [] }));
    await contentPresetFindings([{}], undefined, { CONTENT_PRESET: "article", CONTENT_EVIDENCE_SOURCES_JSON: '{"study":"14 participants"}' }, evaluate);
    expect(evaluate).toHaveBeenCalledWith("{}", "article", "{}", '{"study":"14 participants"}');
  });
  it("never forwards invalid collection values or non-object projections", async () => {
    const fetch = vi.fn(async (_url: string, init: RequestInit) => {
      expect(init.body).toBe(JSON.stringify({ input: {}, preset: "article", collection: null }));
      return new Response("[]");
    });
    const env = { CONTENT_PRESET: "article", CONTENT_GATE_PROVIDER: { fetch } };
    const evaluate = (_doc: string, _name: string, _sources?: string | null, _evidence?: string | null, extensions?: string | null) =>
      JSON.stringify({ gates: extensions ? [] : [{ required_capability: "extension" }] });
    await contentPresetFindings([{}], [{ private: true }], env, evaluate, () => "{}");
    await expect(contentPresetFindings([{}], [], env, evaluate, () => "[]")).rejects.toThrow("invalid content projection");
    expect(fetch).toHaveBeenCalledOnce();
  });
  it.each([{ measurements: { count: -1 } }, { measurements: { count: 0.1 } }, { required_capability: "other" }])("uses the same gate contract on both sides of the wire for %j", async invalid => {
    const gate = { gate_id: "words", status: "passed", blocking: false, scope: "document", required_capability: "text", reason: null, ...invalid };
    const assessment = { status: "evaluated", preset: "article", gates: [gate] };
    const fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ findings: [], assessments: { "/page": assessment } }) });
    expect(await evaluateViaSidecar({ fetch }, { url: "https://example.test", authToken: "secret" }, [])).toMatchObject({ ok: false, reason: "invalid_response" });
    await expect(contentPresetFindings([{ route: "/page" }], [], { CONTENT_PRESET: "article" },
      () => JSON.stringify({ gates: [{ ...gate, findings: [] }] }), undefined, {})).rejects.toThrow("invalid content report");
  });
  it("rejects malformed bridge data before publishing assessments", async () => {
    const gate = { gate_id: "words", status: "passed", blocking: false, scope: "document", required_capability: "text", findings: [] };
    for (const report of [
      { gates: [{ ...gate, findings: [null] }] },
      { gates: [{ ...gate, status: "mystery" }] },
      { gates: [{ ...gate, measurements: { word_count: "zero" } }] },
      { gates: [gate], source_mapping: { eligible: 2, mapped: 1, unmapped: 0 } },
      { gates: [gate], source_locations: [{ gate_id: "words", finding_index: 0, block_index: -1, span_index: 0, utf16_offset: 1 }] },
    ]) {
      const assessments = {};
      await expect(contentPresetFindings([{ route: "/page" }], [], { CONTENT_PRESET: "article" },
        () => JSON.stringify(report), undefined, assessments)).rejects.toThrow("invalid content report");
      expect(assessments).toEqual({});
    }
  });
  it("preserves successful results if provider telemetry throws", async () => {
    const logger = vi.spyOn(console, "info").mockImplementation(() => { throw new Error("broken logger"); });
    try {
      const fetch = async () => new Response("[]");
      const env = { CONTENT_PRESET: "article", CONTENT_GATE_PROVIDER: { fetch }, CONTENT_GATE_TELEMETRY: "true" };
      await expect(contentPresetFindings([{}], undefined, env, (_d, _n, _s, _e, extensions) =>
        extensions ? '{"gates":[]}' : '{"gates":[{"required_capability":"extension"}]}', () => "{}")).resolves.toEqual([]);
    } finally {
      logger.mockRestore();
    }
  });
  it("passes projected input through an explicitly bound provider", async () => {
    const input = { id: "/page", text: "draft" };
    const results = [{ extension: "example", input, parameters: {}, diagnostics: [] }];
    const fetch = vi.fn(async () => new Response(JSON.stringify(results)));
    const evaluate = vi.fn((_doc: string, _name: string, _sources?: string | null, _evidence?: string | null, extensions?: string | null) => JSON.stringify({ gates: extensions ? [] : [{ required_capability: "extension" }] }));
    const project = vi.fn(() => JSON.stringify(input));
    await contentPresetFindings([{}], ["pages"], { CONTENT_PRESET: "article", CONTENT_GATE_PROVIDER: { fetch } }, evaluate, project);
    const request = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(request[1].body as string)).toEqual({ input, preset: "article", collection: "pages" });
    expect(evaluate).toHaveBeenCalledWith("{}", "article", "{}", undefined, JSON.stringify(results));
  });
  it("does not send private content to a provider when the selected preset has no custom gate", async () => {
    const fetch = vi.fn();
    const project = vi.fn();
    const evaluate = vi.fn(() => JSON.stringify({ gates: [] }));
    await contentPresetFindings([{ route: "/private" }], ["pages"], { CONTENT_PRESET: "article", CONTENT_GATE_PROVIDER: { fetch } }, evaluate, project);
    expect(project).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(evaluate).toHaveBeenCalledTimes(1);
  });
  it("rejects provider failures and invalid results instead of silently passing", async () => {
    const evaluate = () => JSON.stringify({ gates: [{ required_capability: "extension" }] });
    const project = () => "{}";
    const failed = { fetch: async () => new Response("", { status: 503 }) };
    await expect(contentPresetFindings([{}], undefined, { CONTENT_PRESET: "article", CONTENT_GATE_PROVIDER: failed }, evaluate, project)).rejects.toThrow("HTTP 503");
    const invalid = { fetch: async () => new Response("{}") };
    await expect(contentPresetFindings([{}], undefined, { CONTENT_PRESET: "article", CONTENT_GATE_PROVIDER: invalid }, evaluate, project)).rejects.toThrow("must return an array");
    const malformed = { fetch: async () => new Response("private content {") };
    await expect(contentPresetFindings([{}], undefined, { CONTENT_PRESET: "article", CONTENT_GATE_PROVIDER: malformed }, evaluate, project)).rejects.toThrow("returned invalid JSON");
    const oversized = { fetch: async () => new Response("x".repeat(2 * 1024 * 1024 + 1)) };
    await expect(contentPresetFindings([{}], undefined, { CONTENT_PRESET: "article", CONTENT_GATE_PROVIDER: oversized }, evaluate, project)).rejects.toThrow("too large");
  });
  it("retains findings and reports failed providers as unchecked for modern clients", async () => {
    const assessments: Record<string, unknown> = Object.create(null);
    const gate = { gate_id: "external", status: "not_checked", blocking: true, scope: "document", required_capability: "extension", reason: "missing", findings: [] };
    const finding = { rule_id: "words" };
    const evaluate = () => JSON.stringify({ gates: [{ ...gate, gate_id: "words", required_capability: "text", status: "failed", findings: [finding] }, gate] });
    const fetch = async () => new Response("private", { status: 503 });
    const findings = await contentPresetFindings([{ route: "/page" }], ["pages"], { CONTENT_PRESET: "article", CONTENT_GATE_PROVIDER: { fetch } }, evaluate, () => "{}", assessments);
    expect(findings).toEqual([{ ...finding, aexeo_origin: "content_preset" }]);
    expect(assessments["/page"]).toMatchObject({ gates: [{ gate_id: "words", status: "failed" }, { gate_id: "external", blocking: true, status: "not_checked", reason: "external gate provider failed" }] });
    expect(JSON.stringify(assessments)).not.toContain("private");
  });
  it("emits only optional provider timing and status", async () => {
    const logger = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const fetch = async () => new Response("[]");
      await contentPresetFindings([{}], undefined, { CONTENT_PRESET: "article", CONTENT_GATE_PROVIDER: { fetch }, CONTENT_GATE_TELEMETRY: "true" }, (_doc, _name, _sources, _evidence, extensions) => extensions ? '{"gates":[]}' : '{"gates":[{"required_capability":"extension"}]}', () => '{"text":"private"}');
      expect(logger).toHaveBeenCalledOnce();
      const event = JSON.parse(logger.mock.calls[0]![0] as string);
      expect(event).toEqual({ event: "external_gate_provider", status: "success", duration_ms: expect.any(Number) });
      expect(JSON.stringify(event)).not.toContain("private");
    } finally { logger.mockRestore(); }
  });
  it("emits opt-in aggregate prose metrics once after provider reevaluation", async () => {
    const logger = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const gate = { gate_id: "private", status: "passed", required_capability: "classified_paragraphs", findings: [], measurements: { list_paragraphs_excluded: 2, windows_checked: 3, threshold: 42 } };
      const evaluate = (_doc: string, _name: string, _sources?: string | null, _evidence?: string | null, extensions?: string | null) => JSON.stringify({ gates: extensions ? [gate] : [gate, { required_capability: "extension" }] });
      const env = { CONTENT_PRESET: "article", CONTENT_GATE_PROVIDER: { fetch: async () => new Response("[]") } };
      await contentPresetFindings([{ route: "/private", text: "secret" }], undefined, env, evaluate, () => "{}");
      expect(logger).not.toHaveBeenCalled();
      await contentPresetFindings([{ route: "/private", text: "secret" }], undefined, { ...env, CONTENT_PROSE_VARIANCE_TELEMETRY: "true" }, evaluate, () => "{}");
      expect(logger).toHaveBeenCalledOnce();
      expect(JSON.parse(logger.mock.calls[0]![0] as string)).toEqual({ event: "content_prose_variance", status: "success", prose_variance: { measured_gates: 1, list_paragraphs_excluded: 2, windows_checked: 3 } });
      logger.mockClear();
      const rhythm = { required_capability: "classified_paragraphs", status: "failed", findings: [], measurements: { list_paragraphs_excluded: 4, windows_assessed: 5 } };
      await contentPresetFindings([{ route: "/private" }], undefined, { CONTENT_PRESET: "article", CONTENT_PROSE_VARIANCE_TELEMETRY: "true" }, () => JSON.stringify({ gates: [gate, rhythm] }), undefined, {});
      expect(JSON.parse(logger.mock.calls[0]![0] as string)).toEqual({ event: "content_prose_variance", status: "success", prose_variance: { measured_gates: 1, list_paragraphs_excluded: 2, windows_checked: 3 }, prose_rhythm: { measured_gates: 1, list_paragraphs_excluded: 4, windows_assessed: 5 } });
      logger.mockClear();
      await contentPresetFindings([{ route: "/private" }], undefined, { CONTENT_PRESET: "article", CONTENT_PROSE_VARIANCE_TELEMETRY: "true" }, () => JSON.stringify({ gates: [{ required_capability: "classified_paragraphs", status: "not_checked", findings: [] }] }), undefined, {});
      expect(JSON.parse(logger.mock.calls[0]![0] as string)).toEqual({ event: "content_prose_variance", status: "success" });
      logger.mockImplementation(() => { throw new Error("logger unavailable"); });
      await expect(contentPresetFindings([{}], undefined, { CONTENT_PRESET: "article", CONTENT_PROSE_VARIANCE_TELEMETRY: "true" }, () => '{"gates":[]}')).resolves.toEqual([]);
    } finally { logger.mockRestore(); }
  });
  it("fails closed when an older worker cannot honor observed metadata coverage", async () => {
    const doc = { route: "/page", title: "Page", observed_metadata_fields: ["title"] };
    const response = (value: unknown) => ({ fetch: async () => ({ ok: true, status: 200, text: async () => JSON.stringify(value) }) });
    const config = { url: "https://example.test", authToken: "secret" };
    const old = await evaluateViaSidecar(response({ findings: [], assessments: {} }), config, [doc]);
    expect(old).toMatchObject({ ok: false, reason: "invalid_response" });
    const current = await evaluateViaSidecar(response({ findings: [], assessments: {}, capabilities: ["observed_metadata_fields_v1"] }), config, [doc]);
    expect(current).toMatchObject({ ok: true });
    const legacy = await evaluateViaSidecar(response([]), config, [{ route: "/legacy", title: "Legacy" }]);
    expect(legacy).toMatchObject({ ok: true });
  });
  it("passes collection context to the sidecar", async () => {
    const fetch = vi.fn(async () => ({ ok: true, status: 200, text: async () => "[]" }));
    await evaluateViaSidecar({ fetch }, { url: "https://example.test", authToken: "secret" }, [], ["posts"]);
    const request = fetch.mock.calls[0] as unknown as [string, { body: string }];
    expect(JSON.parse(request[1].body).collections).toEqual(["posts"]);
  });
});
