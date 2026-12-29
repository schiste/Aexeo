import { beforeEach, describe, expect, it, vi } from "vitest";
import { FACTS_KEY, type SandboxCtx } from "../src/plugin.js";
import { checkAllSources, type SourceResult } from "../src/presence-check.js";
import { handlePresenceRoute } from "../src/presence-route.js";

vi.mock("../src/presence-check.js", async importOriginal => ({
  ...await importOriginal<typeof import("../src/presence-check.js")>(),
  checkAllSources: vi.fn(),
}));

const original = { name: "Example", website: "https://example.org", aliases: ["Example Ltd"] };
const observed = (label: string): SourceResult[] => [
  { source: "wikipedia", status: "found", checkedAt: "2030-01-01T00:00:00Z", label },
];

function host() {
  const values = new Map<string, unknown>([[FACTS_KEY, { organization: original }]]);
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
  return { values, refresh };
}

beforeEach(() => { vi.mocked(checkAllSources).mockReset(); });

describe("presence refresh commits", () => {
  it.each([
    { name: "New organization" }, { website: "https://changed.example" }, { aliases: ["Changed"] },
  ])("rejects observations for superseded entity attributes %o", async change => {
    const { values, refresh } = host();
    const updated = { ...original, ...change };
    vi.mocked(checkAllSources).mockImplementationOnce(async () => {
      values.set(FACTS_KEY, { organization: updated });
      return observed("obsolete");
    });
    expect(await refresh()).toMatchObject({ state: "empty", entityName: updated.name, results: [] });
    expect(values.has("presence:current")).toBe(false);
  });

  it("preserves the newest observation while ten earlier checks finish late", async () => {
    const { values, refresh } = host();
    let release = () => {};
    let start = () => {};
    const waiting = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { start = resolve; });
    let count = 0;
    vi.mocked(checkAllSources).mockImplementation(async () => {
      if (++count > 10) return observed("current");
      if (count === 10) start();
      await waiting;
      return observed("obsolete");
    });
    const older = Promise.all(Array.from({ length: 10 }, refresh));
    await started;
    try {
      expect(await refresh()).toMatchObject({ state: "fresh", results: observed("current") });
    } finally {
      release();
    }
    for (const result of await older) expect(result).toMatchObject({ results: observed("current") });
    expect(values.get("presence:current")).toMatchObject({ results: observed("current") });
  });

  it("does not overwrite a cache entry replaced through a separate client", async () => {
    const { values, refresh } = host();
    const winner = { entityName: original.name, generatedAt: new Date().toISOString(), results: observed("current") };
    vi.mocked(checkAllSources).mockImplementationOnce(async () => {
      values.set("presence:current", winner);
      return observed("obsolete");
    });
    expect(await refresh()).toMatchObject({ results: winner.results });
    expect(values.get("presence:current")).toEqual(winner);
  });
});
