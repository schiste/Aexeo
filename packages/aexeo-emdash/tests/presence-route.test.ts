import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FACTS_KEY, type SandboxCtx } from "../src/plugin.js";
import { checkAllSources, type SourceResult } from "../src/presence-check.js";
import { handlePresenceRoute } from "../src/presence-route.js";

vi.mock("../src/presence-check.js", async importOriginal => ({
  ...await importOriginal<typeof import("../src/presence-check.js")>(),
  checkAllSources: vi.fn(),
}));

const original = { name: "Example", website: "https://example.org", aliases: ["Example Ltd"] };
const observed = (label: string): SourceResult[] => [
  { source: "wikipedia", status: "found", checkedAt: "2030-01-01T00:00:00.000Z", label },
];
const now = Date.parse("2030-01-01T00:00:00.000Z");
const key = "presence:current";
const changes = [
  { name: "New organization" }, { website: "https://changed.example" }, { aliases: ["Changed"] },
];

function host(values = new Map<string, unknown>([[FACTS_KEY, { organization: original }]])) {
  const unused = async (): Promise<never> => { throw new Error("Unexpected host call"); };
  const ctx: SandboxCtx = {
    kv: {
      get: async <T>(key: string) => (values.get(key) ?? null) as T | null,
      set: async (key, value) => { values.set(key, value); },
      list: unused, delete: unused,
    },
    http: { fetch: unused },
    content: { list: unused, getPublicUrl: unused, getTranslations: unused },
  };
  const refresh = () => handlePresenceRoute({ ...ctx, input: { kind: "refresh" } });
  const data = () => handlePresenceRoute({ ...ctx, input: { kind: "data" } });
  return { values, refresh, data };
}

function signal() {
  let release = () => {};
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { release, wait };
}

beforeEach(() => {
  vi.mocked(checkAllSources).mockReset();
  vi.setSystemTime(now);
});
afterEach(() => { vi.useRealTimers(); });

describe("presence cache reads", () => {
  it.each(changes)("requires all checked entity attributes %o", async change => {
    const { values, refresh, data } = host();
    vi.mocked(checkAllSources).mockResolvedValue(observed("cached"));
    await refresh();
    const updated = { ...original, ...change };
    values.set(FACTS_KEY, { organization: updated });
    expect(await data()).toEqual({
      state: "empty", entityName: updated.name, results: [], generatedAt: null, ageMinutes: null,
    });
    expect(checkAllSources).toHaveBeenCalledTimes(1);
  });

  it("misses legacy, unknown-version and future records without contacting sources", async () => {
    const { values, refresh, data } = host();
    values.set(key, { entityName: original.name, generatedAt: new Date().toISOString(), results: observed("legacy") });
    expect(await data()).toMatchObject({ state: "empty", results: [] });
    vi.mocked(checkAllSources).mockResolvedValue(observed("current"));
    await refresh();
    const entry = values.get(key) as Record<string, unknown>;
    const future = new Date(now + 1).toISOString();
    for (const change of [
      { version: 999 }, { generatedAt: future }, { generatedAt: "invalid" },
      { results: [{ ...observed("future")[0], checkedAt: future }] },
    ]) {
      values.set(key, { ...entry, ...change });
      expect(await data()).toMatchObject({ state: "empty", results: [] });
    }
    expect(checkAllSources).toHaveBeenCalledTimes(1);
  });

  it.each([
    { status: "not_found", minutes: 24 * 60 },
    { status: "unreachable", minutes: 15 },
  ] as const)("marks a batch with $status stale after $minutes minutes without refreshing", async ({ status, minutes }) => {
    const { data, refresh } = host();
    const results = [...observed("current"), { source: "github", status, checkedAt: new Date().toISOString() }];
    vi.mocked(checkAllSources).mockResolvedValue(results);
    await refresh();
    vi.setSystemTime(now + minutes * 60_000 - 1);
    expect(await data()).toMatchObject({ state: "fresh", ageMinutes: minutes - 1, results });
    vi.setSystemTime(now + minutes * 60_000);
    expect(await data()).toMatchObject({ state: "stale", ageMinutes: minutes, results });
    expect(checkAllSources).toHaveBeenCalledTimes(1);
  });
});

describe("presence refresh commits", () => {
  it.each(changes)("rejects observations for superseded entity attributes %o", async change => {
    const { values, refresh } = host();
    const updated = { ...original, ...change };
    vi.mocked(checkAllSources).mockImplementationOnce(async () => {
      values.set(FACTS_KEY, { organization: updated });
      return observed("obsolete");
    });
    expect(await refresh()).toMatchObject({ state: "empty", entityName: updated.name, results: [] });
    expect(values.has(key)).toBe(false);
  });

  it("shares one cold batch, isolates caller mutations and accepts a later manual refresh", async () => {
    const { data, refresh } = host();
    vi.mocked(checkAllSources).mockResolvedValueOnce(observed("shared")).mockResolvedValueOnce(observed("later"));
    const [first, ...others] = await Promise.all(Array.from({ length: 10 }, refresh));
    expect(checkAllSources).toHaveBeenCalledTimes(1);
    const expected = {
      state: "fresh", entityName: original.name, generatedAt: new Date().toISOString(),
      ageMinutes: 0, results: observed("shared"),
    };
    expect(first).toEqual(expected);
    function mutate(response: unknown) {
      const { results } = response as { results: SourceResult[] };
      for (const result of results) result.label = "changed";
      results.push(...observed("added"));
    }
    mutate(first);
    for (const result of others) expect(result).toEqual(expected);
    mutate(await data());
    expect(await data()).toEqual(expected);
    expect(await refresh()).toMatchObject({ results: observed("later") });
    expect(checkAllSources).toHaveBeenCalledTimes(2);
  });

  it("does not share in-flight checks between namespaces for the same entity", async () => {
    const a = host();
    const b = host();
    vi.mocked(checkAllSources).mockResolvedValueOnce(observed("a")).mockResolvedValueOnce(observed("b"));
    await Promise.all([a.refresh(), b.refresh()]);
    expect(checkAllSources).toHaveBeenCalledTimes(2);
    expect(await a.data()).toMatchObject({ results: observed("a") });
    expect(await b.data()).toMatchObject({ results: observed("b") });
  });

  it("shares an immediate failure and releases the check for retry", async () => {
    const { refresh, values } = host();
    vi.mocked(checkAllSources).mockRejectedValueOnce(new Error("failed")).mockResolvedValueOnce(observed("retry"));
    const failures = await Promise.allSettled(Array.from({ length: 10 }, refresh));
    expect(checkAllSources).toHaveBeenCalledTimes(1);
    for (const result of failures) expect(result).toMatchObject({ status: "rejected", reason: new Error("failed") });
    expect(values.has(key)).toBe(false);
    expect(await refresh()).toMatchObject({ results: observed("retry") });
    expect(checkAllSources).toHaveBeenCalledTimes(2);
  });

  it("preserves the newest observation while ten earlier generations finish late", async () => {
    const { values, refresh } = host();
    const waiting = signal();
    const older = [];
    for (let generation = 0; generation < 10; generation++) {
      const started = signal();
      vi.mocked(checkAllSources).mockImplementationOnce(async () => {
        started.release();
        await waiting.wait;
        return observed("obsolete");
      });
      values.set(key, { generation });
      older.push(refresh());
      await started.wait;
    }
    values.delete(key);
    vi.mocked(checkAllSources).mockResolvedValueOnce(observed("current"));
    try {
      expect(await refresh()).toMatchObject({ state: "fresh", results: observed("current") });
    } finally {
      waiting.release();
    }
    for (const result of await Promise.all(older)) expect(result).toMatchObject({ results: observed("current") });
    expect(values.get(key)).toMatchObject({ results: observed("current") });
  });

  it("supersedes a pending check even when the manifest switches back before it finishes", async () => {
    const { values, refresh } = host();
    const started = signal();
    const waiting = signal();
    vi.mocked(checkAllSources).mockImplementationOnce(async () => {
      started.release();
      await waiting.wait;
      return observed("obsolete");
    });
    const first = refresh();
    await started.wait;
    values.set(FACTS_KEY, { organization: { ...original, aliases: ["Other"] } });
    vi.mocked(checkAllSources).mockImplementationOnce(async () => {
      values.set(FACTS_KEY, { organization: original });
      return observed("other");
    });
    expect(await refresh()).toMatchObject({ state: "empty" });
    waiting.release();
    expect(await first).toMatchObject({ state: "empty" });
    expect(values.has(key)).toBe(false);
  });

  it("does not overwrite a cache entry replaced through a separate client", async () => {
    const { values, refresh } = host();
    const other = host(values);
    vi.mocked(checkAllSources).mockImplementationOnce(async () => {
      await other.refresh();
      return observed("obsolete");
    }).mockResolvedValueOnce(observed("current"));
    expect(await refresh()).toMatchObject({ results: observed("current") });
    expect(values.get(key)).toMatchObject({ results: observed("current") });
  });
});
