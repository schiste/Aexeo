import { beforeEach, describe, expect, it, vi } from "vitest";

import { FACTS_KEY, type KvNamespace, type SandboxCtx } from "../src/plugin.js";

const bridge = vi.hoisted(() => ({
  generateFactsPrompt: vi.fn(),
  validateFactsManifest: vi.fn(),
}));
vi.mock("../src/wasm-init.js", () => bridge);

const { handleDataRoute } = await import("../src/data-route.js");
const { renderDocumentPanel } = await import("../src/findings-view.js");
const { handleFactsRoute } = await import("../src/facts-route.js");

const VALID = {
  validation: { valid: true, errors: [] },
  assessment: { mismatches: [] },
};

function ctxWith(
  initial: Record<string, unknown> = {},
): { ctx: SandboxCtx; store: Map<string, unknown> } {
  const store = new Map(Object.entries(initial));
  const kv: KvNamespace = {
    get: async <T>(key: string) => (store.get(key) ?? null) as T | null,
    set: async (key, value) => void store.set(key, value),
    delete: async (key) => store.delete(key),
    list: async <T>(prefix = "") =>
      [...store]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, value]) => ({ key, value: value as T })),
  };
  return { ctx: { kv } as unknown as SandboxCtx, store };
}

const call = (ctx: SandboxCtx, input: unknown) =>
  handleFactsRoute({ ...ctx, input } as never);

const DOCUMENT = {
  "document:/a": {
    document: { route: "/a", title: "A" },
    meta: { id: "a", collection: "pages", slug: "a", status: "published", title: "A", publicUrl: null },
  },
};

beforeEach(() => {
  bridge.generateFactsPrompt.mockReset();
  bridge.validateFactsManifest.mockReset();
  bridge.validateFactsManifest.mockResolvedValue(JSON.stringify(VALID));
});

describe("facts route", () => {
  it.each([[{ kind: "nope" }], [{}], [undefined]])(
    "rejects the unknown operation %j",
    async (input) => {
      const { ctx } = ctxWith();
      await expect(call(ctx, input)).rejects.toThrow(/unknown facts route kind/);
    },
  );

  it("reports whether a manifest is stored", async () => {
    expect(await call(ctxWith().ctx, { kind: "data" })).toEqual({
      manifest: null,
      present: false,
    });
    const manifest = { organization: { name: "Acme" } };
    expect(
      await call(ctxWith({ [FACTS_KEY]: manifest }).ctx, { kind: "data" }),
    ).toEqual({ manifest, present: true });
  });

  it("needs indexed documents to generate a prompt", async () => {
    await expect(call(ctxWith().ctx, { kind: "prompt" })).rejects.toThrow(
      /no documents indexed/,
    );
    expect(bridge.generateFactsPrompt).not.toHaveBeenCalled();
  });

  it("generates a prompt from the stored documents", async () => {
    bridge.generateFactsPrompt.mockResolvedValue("the prompt");
    expect(await call(ctxWith(DOCUMENT).ctx, { kind: "prompt" })).toEqual({
      prompt: "the prompt",
    });
    expect(JSON.parse(bridge.generateFactsPrompt.mock.calls[0]?.[0])).toEqual([
      { route: "/a", title: "A" },
    ]);
  });

  it.each(["validate", "save"])("%s needs a manifest", async (kind) => {
    const { ctx, store } = ctxWith();
    for (const input of [{ kind }, { kind, manifest_json: "" }]) {
      await expect(call(ctx, input)).rejects.toThrow(/manifest_json/);
    }
    expect(store.has(FACTS_KEY)).toBe(false);
  });

  it("returns the validation result without storing anything", async () => {
    const { ctx, store } = ctxWith();
    expect(await call(ctx, { kind: "validate", manifest_json: "{}" })).toEqual(VALID);
    expect(store.has(FACTS_KEY)).toBe(false);
  });

  it("reports a bridge failure as a bad request", async () => {
    bridge.validateFactsManifest.mockRejectedValue(new Error("not json"));
    await expect(
      call(ctxWith().ctx, { kind: "validate", manifest_json: "{" }),
    ).rejects.toThrow(/not json/);
  });

  it("saves a valid manifest and re-derives its findings", async () => {
    const { ctx, store } = ctxWith();
    const manifest = { organization: { name: "Acme" } };
    expect(
      await call(ctx, { kind: "save", manifest_json: JSON.stringify(manifest) }),
    ).toEqual({ saved: true });
    expect(store.get(FACTS_KEY)).toEqual(manifest);
    expect([...store.keys()].some((key) => key !== FACTS_KEY)).toBe(true);
  });

  it("does not save a manifest that fails validation", async () => {
    bridge.validateFactsManifest.mockResolvedValue(
      JSON.stringify({
        validation: { valid: false, errors: ["missing organization"] },
        assessment: { mismatches: [] },
      }),
    );
    const { ctx, store } = ctxWith();
    await expect(
      call(ctx, { kind: "save", manifest_json: "{}" }),
    ).rejects.toThrow(/missing organization/);
    expect(store.has(FACTS_KEY)).toBe(false);
  });
});

describe("runtime validation at administrative boundaries", () => {
  it.each(["validate", "save"])("rejects malformed %s responses before rendering or writing", async kind => {
    const { ctx, store } = ctxWith();
    for (const invalid of [
      { ...VALID, validation: { valid: "false", errors: [] } },
      { ...VALID, validation: { valid: true, errors: [false] } },
      { ...VALID, assessment: { mismatches: [{ field: "brand", severity: "unknown" }] } },
    ]) {
      bridge.validateFactsManifest.mockResolvedValue(JSON.stringify(invalid));
      await expect(call(ctx, { kind, manifest_json: "{}" })).rejects.toThrow(/invalid.*validation/i);
      expect(store.size).toBe(0);
    }
  });

  it("requires an object even if the bridge accepts a scalar", async () => {
    const { ctx, store } = ctxWith();
    await expect(call(ctx, { kind: "save", manifest_json: "null" })).rejects.toThrow(/manifest/i);
    expect(store.size).toBe(0);
  });

  it("reports unusable stored findings as an evaluation error in both views", async () => {
    const { ctx } = ctxWith({ ...DOCUMENT, "findings:/a": { route: "/a", findings: [null] } });
    const { payload } = await handleDataRoute(ctx, {
      refresh: false, collections: ["pages"], evaluator: async () => ({ ok: true, findings: [] }),
    });
    expect(payload.layerBreakdown.map(entry => entry.layer)).toEqual([
      "retrievability", "citability", "absorbability", "entity_legitimacy",
    ]);
    expect(payload.routes[0]?.assessment).toMatchObject({ status: "error", reason: "invalid_stored_record" });
    expect(JSON.stringify(await renderDocumentPanel(ctx.kv, "/a"))).toContain("Evaluation failed");
  });
});

describe("manifest evaluation failures", () => {
  const evaluation = { collections: ["pages"], evaluator: async () => ({ ok: true as const, findings: [] }) };

  it.each(["bridge", "decoder"])("records an unavailable check after a %s failure and recovers", async (failure) => {
    const { ctx } = ctxWith({ [FACTS_KEY]: { organization: { name: "Acme" } } });
    ctx.content = {
      list: async () => ({ items: [{ id: "a", type: "pages", status: "published", slug: "a", locale: "en", data: { title: "A", content: [] } }], hasMore: false }),
      getPublicUrl: async () => "https://example.com/a",
      getTranslations: async () => ({ translationGroup: "a", translations: [] }),
    };
    if (failure === "bridge") bridge.validateFactsManifest.mockRejectedValueOnce(new Error("private diagnostic"));
    else bridge.validateFactsManifest.mockResolvedValueOnce('{"private diagnostic":true}');
    const refresh = await handleDataRoute(ctx, { refresh: true, ...evaluation });
    expect(refresh.summary?.errors).toContainEqual(expect.stringMatching(/manifest.*unavailable/i));
    const read = await handleDataRoute(ctx, { refresh: false, ...evaluation });
    expect(read.payload.sitewideFindings).toMatchObject([
      { rule_id: "FACTS001", severity: "warning", message: expect.stringMatching(/manifest.*unavailable/i) },
    ]);
    expect(JSON.stringify([refresh, read])).not.toContain("private diagnostic");
    const recovered = await handleDataRoute(ctx, { refresh: true, ...evaluation });
    expect(recovered.payload.sitewideFindings).toEqual([]);
  });

  it("reports invalid cached checks instead of an empty result", async () => {
    const { ctx } = ctxWith({ "meta:facts-findings": { findings: [null] } });
    const read = await handleDataRoute(ctx, { refresh: false, ...evaluation });
    expect(read.payload.sitewideFindings[0]?.message).toMatch(/manifest.*unavailable/i);
  });

  it.each(["validate", "save"])("keeps bridge errors out of %s responses", async (kind) => {
    const { ctx, store } = ctxWith();
    bridge.validateFactsManifest.mockRejectedValue(new Error("private diagnostic"));
    await expect(call(ctx, { kind, manifest_json: "{}" })).rejects.toMatchObject({
      status: 400, message: expect.stringMatching(/^Invalid manifest validation response/),
    });
    expect(store.has(FACTS_KEY)).toBe(false);
  });

  it("keeps JSON parser input snippets out of a save error", async () => {
    const { ctx, store } = ctxWith();
    await expect(call(ctx, { kind: "save", manifest_json: "private diagnostic" })).rejects.toMatchObject({
      status: 400, message: expect.stringMatching(/not json/),
    });
    expect(store.has(FACTS_KEY)).toBe(false);
  });

  it("reports a prompt failure without exposing the bridge exception", async () => {
    bridge.generateFactsPrompt.mockRejectedValue(new Error("private diagnostic"));
    await expect(call(ctxWith(DOCUMENT).ctx, { kind: "prompt" })).rejects.toMatchObject({
      status: 500, message: expect.stringMatching(/prompt.*unavailable/i),
    });
  });
});

describe("manifest cache commit ordering", () => {
  function pauseValidation() {
    let entered = () => {};
    let release = () => {};
    const started = new Promise<void>(resolve => { entered = resolve; });
    const waiting = new Promise<void>(resolve => { release = resolve; });
    bridge.validateFactsManifest.mockImplementationOnce(async () => {
      entered();
      await waiting;
      return JSON.stringify(VALID);
    });
    return { started, release };
  }

  it("keeps the newest mismatch while ten saves overlap a slow validator", async () => {
    const { saveManifest, readManifestStateFindings } = await import("../src/manifest-state.js");
    const { ctx, store } = ctxWith(DOCUMENT);
    const paused = pauseValidation();
    const first = saveManifest(ctx.kv, { organization: { name: "Original" } });
    await paused.started;
    bridge.validateFactsManifest.mockResolvedValue(JSON.stringify({
      ...VALID, assessment: { mismatches: [{ field: "brand", severity: "error" }] },
    }));
    try {
      await Promise.all(Array.from({ length: 10 }, (_, index) =>
        saveManifest(ctx.kv, { organization: { name: `Updated ${index}` } })));
    } finally {
      paused.release();
    }
    await first;
    expect(store.get(FACTS_KEY)).toEqual({ organization: { name: "Updated 9" } });
    expect(await readManifestStateFindings(ctx.kv)).toMatchObject([{ rule_id: "FACTS003" }]);
  });

  it.each(["manifest", "documents"])("discards a refresh if another client changed the %s", async (input) => {
    const { persistManifestStateFindings } = await import("../src/manifest-state.js");
    const { ctx, store } = ctxWith({ ...DOCUMENT, [FACTS_KEY]: { organization: { name: "Original" } } });
    const paused = pauseValidation();
    const refreshing = persistManifestStateFindings(ctx.kv);
    await paused.started;
    if (input === "manifest") store.set(FACTS_KEY, { organization: { name: "Updated" } });
    else store.delete("document:/a");
    paused.release();
    expect(await refreshing).toMatch(/changed/i);
    expect(store.has("meta:facts-findings")).toBe(false);
  });
});
