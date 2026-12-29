import { describe, expect, it, vi } from "vitest";
import { handleDataRoute } from "../src/data-route.js";
import { renderDocumentPanel } from "../src/findings-view.js";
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
