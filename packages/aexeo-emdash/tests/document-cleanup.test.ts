import { describe, expect, it } from "vitest";
import {
  documentKey, evaluateAndPersistAll, findingsKey, handleAfterDelete, handleAfterSaveConfigured,
  type EvaluatorFn, type KvNamespace, type SandboxCtx,
} from "../src/plugin.js";

const evaluator: EvaluatorFn = async () => ({ ok: true, findings: [] });
const collision = {
  collision_collections: ["pages", "posts"], findings: [],
  assessment: { status: "error", reason: "route_collision", detail: "conflict" },
};

function documentAt(route: string, title: string) {
  return { document: { route, title }, meta: { collection: "pages", id: "a" } };
}

function clients(routes: string[]) {
  const store = new Map<string, unknown>();
  for (const route of routes) {
    store.set(documentKey(route), documentAt(route, "old"));
    store.set(findingsKey(route), { route, findings: [] });
  }
  const other: KvNamespace = {
    get: async <T>(key: string) => (store.get(key) ?? null) as T | null,
    set: async (key, value) => void store.set(key, value),
    delete: async key => store.delete(key),
    list: async <T>(prefix = "") => Array.from(store, ([key, value]) => ({ key, value: value as T }))
      .filter(entry => entry.key.startsWith(prefix)),
  };
  const ctx: SandboxCtx = {
    kv: { ...other },
    content: {
      list: async () => ({ items: [], hasMore: false }),
      getPublicUrl: async () => "https://example.com/new",
      getTranslations: async () => ({ translationGroup: "a", translations: [] }),
    },
    http: { fetch: async () => { throw new Error("unexpected fetch"); } },
  };
  return { store, ctx, other };
}

function clean(ctx: SandboxCtx, operation: string) {
  if (operation === "refresh") return evaluateAndPersistAll(ctx, { collections: ["pages"], evaluator });
  if (operation === "move") return handleAfterSaveConfigured({
    collection: "pages", isNew: false,
    content: { id: "a", type: "pages", slug: "new", status: "published", locale: "en", data: { title: "moved" } },
  }, ctx, evaluator);
  return handleAfterDelete({ id: "a", collection: "pages", permanent: true }, ctx);
}

describe.each(["refresh", "delete", "move"])("%s document cleanup", operation => {
  it("rechecks the full snapshot after deleting an earlier route", async () => {
    const { ctx, store, other } = clients(["/first", "/second"]);
    const replacement = documentAt("/second", "new");
    const findings = { findings: [], body_coverage: "complete" };
    ctx.kv.delete = async key => {
      const deleted = await other.delete(key);
      if (key === documentKey("/first")) {
        await other.set(documentKey("/second"), replacement);
        await other.set(findingsKey("/second"), findings);
      }
      return deleted;
    };
    await clean(ctx, operation);
    expect(store.has(documentKey("/first"))).toBe(false);
    expect(store.get(documentKey("/second"))).toBe(replacement);
    expect(store.get(findingsKey("/second"))).toBe(findings);
    expect(store.has(documentKey("/new"))).toBe(false);
  });

  it.each(["replacement", "collision"])("protects a %s arriving just after the document deletion", async change => {
    const { ctx, store, other } = clients(["/a"]);
    const findings = change === "collision" ? collision : { findings: [], body_coverage: "complete" };
    ctx.kv.delete = async key => {
      const deleted = await other.delete(key);
      if (key === documentKey("/a")) {
        if (change === "replacement") await other.set(key, documentAt("/a", "new"));
        await other.set(findingsKey("/a"), findings);
      }
      return deleted;
    };
    await clean(ctx, operation);
    expect(store.has(documentKey("/a"))).toBe(change === "replacement");
    expect(store.get(findingsKey("/a"))).toBe(findings);
  });

  it("propagates a failed deletion and keeps the original findings", async () => {
    const { ctx, store } = clients(["/a"]);
    ctx.kv.delete = async () => { throw new Error("delete failed"); };
    await expect(clean(ctx, operation)).rejects.toThrow("delete failed");
    expect(store.has(documentKey("/a"))).toBe(true);
    expect(store.has(findingsKey("/a"))).toBe(true);
  });

  it("keeps the original findings if the host declines to delete the document", async () => {
    const { ctx, store } = clients(["/a"]);
    ctx.kv.delete = async key => key === documentKey("/a") ? false : store.delete(key);
    await clean(ctx, operation);
    expect(store.has(documentKey("/a"))).toBe(true);
    expect(store.has(findingsKey("/a"))).toBe(true);
  });
});

it("rechecks the destination after removing a moved document's previous route", async () => {
  const { ctx, store, other } = clients(["/a"]);
  const replacement = documentAt("/new", "replacement");
  replacement.meta.id = "b";
  ctx.kv.delete = async key => {
    const deleted = await other.delete(key);
    if (key === documentKey("/a")) {
      await other.set(documentKey("/new"), replacement);
      await other.set(findingsKey("/new"), collision);
    }
    return deleted;
  };
  await clean(ctx, "move");
  expect(store.get(documentKey("/new"))).toBe(replacement);
  expect(store.get(findingsKey("/new"))).toBe(collision);
});
