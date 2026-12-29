import { describe, expect, it, vi } from "vitest";
import {
  evaluateAndPersistAll, FACTS_KEY, handleAfterDelete, handleAfterSaveConfigured,
  type EvaluatorFn, type KvNamespace, type SandboxCtx,
} from "../src/plugin.js";
import { persistManifestStateFindings, readManifestStateFindings, saveManifest } from "../src/manifest-state.js";

vi.mock("../src/wasm-init.js", () => ({
  validateFactsManifest: async () => JSON.stringify({
    validation: { valid: true, errors: [] },
    assessment: { mismatches: [{ field: "brand", severity: "error" }] },
  }),
}));

const cacheKey = "meta:facts-findings";
const evaluator: EvaluatorFn = async () => ({ ok: true, findings: [] });
const item = (id: string, title = id) => ({
  id, type: "pages", slug: id, status: "published", locale: "en", data: { title, content: [] },
});
const save = (ctx: SandboxCtx, id: string, title = id) =>
  handleAfterSaveConfigured({ collection: "pages", content: item(id, title), isNew: false }, ctx, evaluator);

async function host() {
  const store = new Map<string, unknown>();
  const kv: KvNamespace = {
    get: async <T>(key: string) => (store.get(key) ?? null) as T | null,
    set: async (key, value) => void store.set(key, value),
    delete: async key => store.delete(key),
    list: async <T>(prefix = "") => Array.from(store, ([key, value]) => ({ key, value: value as T }))
      .filter(entry => entry.key.startsWith(prefix)),
  };
  const ctx: SandboxCtx = {
    kv,
    content: {
      list: async () => ({ items: [], hasMore: false }),
      getPublicUrl: async (_collection, id) => "https://example.com/" + id,
      getTranslations: async () => ({ translationGroup: "a", translations: [] }),
    },
    http: { fetch: async () => { throw new Error("unexpected fetch"); } },
  };
  await save(ctx, "a");
  await saveManifest(kv, { organization: { name: "Original" } });
  expect(await readManifestStateFindings(kv)).toMatchObject([{ rule_id: "FACTS003" }]);
  return { ctx, kv, store };
}

describe("manifest cache invalidation", () => {
  it.each(["create", "edit", "delete", "failed adaptation", "cleanup"])("withdraws obsolete checks before %s", async change => {
    const { ctx, kv, store } = await host();
    const observed: unknown[] = [];
    const write = kv.set;
    kv.set = async (key, value) => {
      if (key.startsWith("document:")) observed.push(store.get(cacheKey));
      await write(key, value);
    };
    kv.delete = async key => {
      if (key.startsWith("document:")) observed.push(store.get(cacheKey));
      return store.delete(key);
    };
    if (change === "cleanup") await evaluateAndPersistAll(ctx, { collections: ["pages"], evaluator });
    else if (change === "delete") await handleAfterDelete({ collection: "pages", id: "a", permanent: true }, ctx);
    else {
      if (change === "failed adaptation") ctx.content.getPublicUrl = async () => { throw new Error("failed"); };
      await save(ctx, change === "create" ? "b" : "a", "new");
    }
    const unavailable = [{ rule_id: "FACTS001", message: expect.stringMatching(/unavailable/i) }];
    expect(observed).toMatchObject([{ findings: unavailable }]);
    expect(await readManifestStateFindings(kv)).toMatchObject(unavailable);
  });

  it("preserves checks for unchanged inputs and invalidates once for a large refresh", async () => {
    const { ctx, kv } = await host();
    const reads = vi.spyOn(kv, "get");
    const writes = vi.spyOn(kv, "set");
    await save(ctx, "a");
    await handleAfterSaveConfigured({
      collection: "pages", content: { ...item("a"), updatedAt: "2026-01-01T00:00:00Z" }, isNew: false,
    }, ctx, evaluator);
    expect(reads).not.toHaveBeenCalledWith(cacheKey);
    expect(await readManifestStateFindings(kv)).toMatchObject([{ rule_id: "FACTS003" }]);
    reads.mockClear();
    ctx.content.list = async () => ({ items: Array.from({ length: 60 }, (_, i) => item(String(i))), hasMore: false });
    await evaluateAndPersistAll(ctx, { collections: ["pages"], evaluator });
    // One check before the inserts and a new check before removing the stale route.
    expect(reads.mock.calls.filter(([key]) => key === cacheKey)).toHaveLength(2);
    expect(writes.mock.calls.filter(([key]) => key === cacheKey)).toHaveLength(1);
    expect(await readManifestStateFindings(kv)).toMatchObject([{ rule_id: "FACTS001" }]);
    await persistManifestStateFindings(kv);
    expect(await readManifestStateFindings(kv)).toMatchObject([{ rule_id: "FACTS003" }]);
  });

  it.each(["document", "manifest", "delete"])("blocks a %s change when invalidation fails", async change => {
    const { ctx, kv, store } = await host();
    const write = kv.set;
    kv.set = async (key, value) => {
      if (key === cacheKey) throw new Error("invalidation failed");
      await write(key, value);
    };
    const mutation = change === "document" ? save(ctx, "a", "changed")
      : change === "delete" ? handleAfterDelete({ collection: "pages", id: "a", permanent: true }, ctx)
        : saveManifest(kv, { organization: { name: "Changed" } });
    await expect(mutation).rejects.toThrow("invalidation failed");
    expect(store.get(FACTS_KEY)).toEqual({ organization: { name: "Original" } });
    expect(store.get("document:/a")).toMatchObject({ document: { title: "a" } });
    expect(await readManifestStateFindings(kv)).toMatchObject([{ rule_id: "FACTS003" }]);
  });

  it("withdraws a fresh validation published between a refresh's insert and deletion phases", async () => {
    const { ctx, kv } = await host();
    ctx.content.list = async () => ({ items: [item("b")], hasMore: false });
    await evaluateAndPersistAll(ctx, {
      collections: ["pages"],
      evaluator: async () => {
        await persistManifestStateFindings(kv);
        return { ok: true, findings: [] };
      },
    });
    expect(await readManifestStateFindings(kv)).toMatchObject([{ message: expect.stringMatching(/unavailable/i) }]);
  });

  it.each(["edit", "delete"])("protects another client's replacement during %s invalidation", async change => {
    const { ctx, kv, store } = await host();
    const replacement = { document: { route: "/a", title: "other" }, meta: { collection: "pages", id: "b" } };
    const result = { findings: [], body_coverage: "complete" };
    const write = kv.set;
    kv.set = async (key, value) => {
      await write(key, value);
      if (key === cacheKey) {
        store.set("document:/a", replacement);
        store.set("findings:/a", result);
      }
    };
    if (change === "edit") await save(ctx, "a", "changed");
    else await handleAfterDelete({ collection: "pages", id: "a", permanent: true }, ctx);
    expect(store.get("document:/a")).toBe(replacement);
    expect(store.get("findings:/a")).toBe(result);
  });

  it("retains the missing-manifest warning across document changes", async () => {
    const { ctx, kv, store } = await host();
    store.delete(FACTS_KEY);
    await persistManifestStateFindings(kv);
    const writes = vi.spyOn(kv, "set");
    await save(ctx, "b");
    expect(writes.mock.calls.filter(([key]) => key === cacheKey)).toHaveLength(0);
    expect(await readManifestStateFindings(kv)).toMatchObject([{ message: expect.stringMatching(/no truth manifest/i) }]);
  });

  it.each(["document:/a", FACTS_KEY])("stays unavailable if the host commits %s then rejects", async input => {
    const { ctx, kv } = await host();
    const write = kv.set;
    kv.set = async (key, value) => {
      await write(key, value);
      if (key === input) throw new Error("unconfirmed");
    };
    const mutation = input === FACTS_KEY ? saveManifest(kv, {}) : save(ctx, "a", "changed");
    await expect(mutation).rejects.toThrow("unconfirmed");
    expect(await readManifestStateFindings(kv)).toMatchObject([{ message: expect.stringMatching(/unavailable/i) }]);
  });
});
