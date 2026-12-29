import { describe, expect, it, vi } from "vitest";

// The data route imports the WASM bridge; this suite tests storage and views.
vi.mock("../src/wasm-init.js", () => ({}));

import type { EmdashContentItem } from "../src/adapter.js";
import {
  CONFIG_URL_KEY,
  SETTINGS_BLOCK_MAPPINGS_KEY,
  SETTINGS_CONTENT_FIELDS_KEY,
  SETTINGS_DESCRIPTION_FIELDS_KEY,
  SETTINGS_METADATA_FIELDS_KEY,
  SETTINGS_TOKEN_KEY,
  handleAfterSave,
  readSandboxBlockMappings,
  readSandboxMetadataFields,
  readAllStoredDocuments,
  readAssessment,
  documentKey,
  evaluateAndPersistAll,
  type EvaluatorFn,
  findingsKey,
  handleAfterDelete,
  handleAfterSaveConfigured,
  type KvNamespace,
  type SandboxCtx,
} from "../src/plugin.js";
import type { Finding } from "../src/types.js";
import { readAllFindings, renderDocumentPanel, renderFindingsPage } from "../src/findings-view.js";
import { handleDataRoute } from "../src/data-route.js";

const OLD = "2030-01-01T00:00:00.000Z";
const NEW = "2030-01-02T00:00:00.000Z";

function item(id: string, updatedAt: string, title = id): EmdashContentItem {
  return {
    id,
    type: "pages",
    slug: id,
    status: "published",
    locale: "en",
    updatedAt,
    data: { title },
  };
}

function finding(path: string, ruleId: string): Finding {
  return {
    rule_id: ruleId,
    message: ruleId,
    path,
    line: 1,
    column: 1,
    severity: "warning",
    suggestion: null,
    scope: "page",
  };
}

// `listed` is what the CMS returns; a test can change it mid-sweep.
function host(listed: EmdashContentItem[] = []) {
  const store = new Map<string, unknown>();
  const kv: KvNamespace = {
    get: async <T>(key: string) => (store.get(key) ?? null) as T | null,
    set: async (key, value) => void store.set(key, value),
    delete: async (key) => store.delete(key),
    list: async <T>(prefix = "") =>
      [...store]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, value]) => ({ key, value: value as T })),
  };
  const ctx = {
    kv,
    content: {
      list: async () => ({ items: listed, hasMore: false }),
      getPublicUrl: async (_collection: string, id: string) =>
        `https://example.com/${id}`,
      getTranslations: async () => ({ translationGroup: "x", translations: [] }),
    },
  } as unknown as SandboxCtx;
  return { ctx, store };
}

const titleAt = (store: Map<string, unknown>, route: string) =>
  (store.get(documentKey(route)) as { document: { title: string } } | undefined)
    ?.document.title;

const rulesAt = (store: Map<string, unknown>, route: string) =>
  (store.get(findingsKey(route)) as { findings: Finding[] } | undefined)?.findings.map(
    (entry) => entry.rule_id,
  );

const save = (ctx: SandboxCtx, content: EmdashContentItem, evaluator: EvaluatorFn) =>
  handleAfterSaveConfigured(
    { content, collection: "pages", isNew: false },
    ctx,
    evaluator,
  );

const returning =
  (...rules: string[]): EvaluatorFn =>
  async (documents) => ({
    ok: true,
    findings: documents.flatMap((document) =>
      rules.map((rule) => finding(document.route, rule)),
    ),
  });

// An evaluator that stays pending until the test releases it.
function gated(...rules: string[]): { evaluator: EvaluatorFn; release: () => void } {
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const inner = returning(...rules);
  return {
    release: () => release(),
    evaluator: async (documents) => {
      await gate;
      return inner(documents);
    },
  };
}

describe("refresh host reads", () => {
  const translation = (id: string, locale: string, status = "published") =>
    ({ id, locale, status, slug: id, updatedAt: OLD });

  it("overlaps URL and translation reads, bounds nested reads and expires shared URLs at the cursor", async () => {
    const first = Array.from({ length: 100 }, (_, index) => item(String(index), OLD));
    const { ctx } = host();
    const pages: unknown[] = [];
    const urls = new Map<string, number>();
    let active = 0;
    let peak = 0;
    let overlap = 0;
    const resolving = new Set<string>();
    const read = async () => {
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active--;
    };
    ctx.content.list = async (_collection, options) => {
      pages.push({ options, active, resolved: urls.size });
      return options?.cursor
        ? { items: [item("last", OLD)], hasMore: false }
        : { items: first, hasMore: true, cursor: "next" };
    };
    ctx.content.getPublicUrl = async (_collection, id) => {
      resolving.add(id);
      urls.set(id, (urls.get(id) ?? 0) + 1);
      await read();
      resolving.delete(id);
      return `https://example.com/${id}`;
    };
    ctx.content.getTranslations = async (_collection, id) => {
      if (resolving.has(id)) overlap++;
      await read();
      return {
        translationGroup: id,
        translations: [
          translation(id, "en"), translation("shared", "de"), translation("shared", "fr"),
          translation("private", "it", "draft"), translation("unknown", ""),
          ...Array.from({ length: 10 }, (_, n) => translation(`${id}-${n}`, "de")),
        ],
      };
    };
    const evaluator = vi.fn(returning());
    const summary = await evaluateAndPersistAll(ctx, { collections: ["pages"], evaluator });
    expect(summary.documentsScanned).toBe(101);
    expect(overlap).toBe(101);
    expect(peak).toBe(8);
    expect(pages).toEqual([
      { options: { limit: 100 }, active: 0, resolved: 0 },
      { options: { limit: 100, cursor: "next" }, active: 0, resolved: 1101 },
    ]);
    expect(urls.get("shared")).toBe(2);
    urls.delete("shared");
    expect(urls.size).toBe(101 * 11);
    expect([...urls.values()].every(count => count === 1)).toBe(true);
    expect(evaluator.mock.calls[0]?.[0][0]?.alternates).toEqual([
      { lang: "en", href: "https://example.com/0" },
      { lang: "de", href: "https://example.com/0-9" },
      { lang: "fr", href: "https://example.com/shared" },
    ]);
  });

  it("snapshots waiting rows and folds failures and successes in listing order", async () => {
    const last = item("last", OLD);
    const { ctx, store } = host([
      item("first", OLD), item("bad-url", OLD), item("", OLD), item("bad-snapshot", OLD),
      item("middle", OLD), item("bad-translation", OLD), last,
    ]);
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const finished: string[] = [];
    ctx.content.getPublicUrl = async (_collection, id) => {
      if (id === "first") {
        last.data.title = "mutated";
        await pending;
      }
      if (id === "bad-url") throw new Error("private URL");
      if (id === "last") release();
      finished.push(id);
      return `https://example.com/${id}`;
    };
    ctx.content.getTranslations = async (_collection, id) => {
      if (id === "bad-translation") throw new Error("private translation");
      return { translationGroup: id, translations: [] };
    };
    const evaluator = vi.fn(returning("LOCAL"));
    const captureSourceItem = (source: EmdashContentItem) => {
      if (source.id === "bad-snapshot") throw new Error("private source");
      return structuredClone(source);
    };
    const summary = await evaluateAndPersistAll(ctx, {
      collections: ["pages"], evaluator: Object.assign(evaluator, { captureSourceItem }),
    });
    expect(finished).toEqual(["middle", "bad-translation", "last", "first"]);
    expect(summary.errors).toEqual([
      "pages: content adaptation failed", "pages: invalid content listing item",
      "pages: content adaptation failed", "pages: content adaptation failed",
    ]);
    const call = evaluator.mock.calls.at(0);
    expect(call?.[0].map(document => document.title)).toEqual(["first", "middle", "last"]);
    expect(call?.[1]?.sourceItems?.map(source => source?.data.title)).toEqual(["first", "middle", "last"]);
    expect(store.get(findingsKey("*"))).toMatchObject({ assessment: { reason: "inventory_incomplete" } });
  });

  it("drains the other alternate read on failure before reusing a row worker", async () => {
    const failed = Array.from({ length: 10 }, (_, index) => item(String(index), OLD));
    const { ctx } = host([...failed, { ...item("draft", OLD), status: "draft" }]);
    let active = 0;
    let peak = 0;
    ctx.content.getTranslations = async (_collection, id) => ({
      translationGroup: id,
      translations: id === "draft" ? [] : [translation("bad-" + id, "en"), translation("slow-" + id, "fr")],
    });
    const getPublicUrl = vi.fn(async (_collection: string, id: string) => {
      if (id.startsWith("bad-")) throw new Error("private alternate");
      if (id.startsWith("slow-")) {
        peak = Math.max(peak, ++active);
        await new Promise(resolve => setTimeout(resolve, 0));
        active--;
      }
      return "https://example.com/" + id;
    });
    ctx.content.getPublicUrl = getPublicUrl;
    const evaluator = vi.fn(returning());
    const summary = await evaluateAndPersistAll(ctx, { collections: ["pages"], evaluator });
    expect(peak).toBe(4);
    expect(active).toBe(0);
    expect(summary.errors).toEqual(failed.map(() => "pages: content adaptation failed"));
    expect(getPublicUrl).not.toHaveBeenCalledWith("pages", "draft");
    expect(evaluator.mock.calls[0]?.[0]).toMatchObject([{ route: "/pages/draft" }]);
  });

  it.each([3, 35])("uses a fresh collision preflight and rechecks ownership at write time for %i rows", async size => {
    const items = Array.from({ length: size }, (_, index) => item(String(index), OLD));
    const { ctx, store } = host(items);
    const marker = {
      collision_collections: ["pages"], findings: [],
      assessment: { status: "error", reason: "route_collision" },
    };
    ctx.content.list = async () => {
      store.set(findingsKey("/0"), marker);
      return { items, hasMore: false };
    };
    const lists = vi.spyOn(ctx.kv, "list");
    const gets = vi.spyOn(ctx.kv, "get");
    ctx.kv.set = async (key, value) => {
      store.set(key, value);
      if (key === findingsKey("*")) store.set(findingsKey("/1"), marker);
    };
    const evaluator = vi.fn(returning("LOCAL"));
    await evaluateAndPersistAll(ctx, { collections: ["pages"], evaluator });
    expect(evaluator.mock.calls[0]?.[0].map(doc => doc.route)).toEqual(items.slice(1).map(row => "/" + row.id));
    expect(store.has(documentKey("/0"))).toBe(false);
    expect(store.get(findingsKey("/0"))).toBe(marker);
    expect(store.get(findingsKey("/1"))).toBe(marker);
    expect(rulesAt(store, "/2")).toEqual(["LOCAL"]);
    const preflightGets = size <= 16 ? size : 0;
    // The conflict already invalidated global coverage. Only the initial read
    // and (for large batches) fresh preflight need a full findings list.
    expect(store.get(findingsKey("*"))).toMatchObject({ assessment: { reason: "inventory_incomplete" } });
    expect(lists.mock.calls.filter(([prefix]) => prefix === "findings:")).toHaveLength(size <= 16 ? 1 : 2);
    expect(gets.mock.calls.filter(([key]) => key.startsWith("findings:"))).toHaveLength(preflightGets + size - 1);
  });
});

describe("ownership of overlapping refreshes", () => {
  it.each(["success", "failure"])("keeps the newest identical snapshot after late %s", async outcome => {
    const { ctx, store } = host([item("a", OLD)]);
    let release = (): void => {};
    let start = (): void => {};
    const stalled = new Promise<void>(resolve => { release = resolve; });
    const running = new Promise<void>(resolve => { start = resolve; });
    const earlier = evaluateAndPersistAll(ctx, {
      collections: ["pages"],
      evaluator: async (documents, context) => {
        start();
        await stalled;
        if (outcome === "failure") return { ok: false, reason: "unavailable", detail: "STALE" };
        return returning("STALE")(documents, context);
      },
    });
    await running;
    await evaluateAndPersistAll(ctx, { collections: ["pages"], evaluator: returning("NEW") });
    release();
    const outdated = await earlier;
    expect(rulesAt(store, "/a")).toEqual(["NEW"]);
    expect(outdated.routesUpdated).toBe(0);
    expect(outdated.errors.join(" ")).toContain("superseded");
  });
});

describe("ownership of overlapping commits", () => {
  it("does not resurrect a record deleted while its initial read is pending", async () => {
    const { ctx, store } = host();
    const pending = save(ctx, item("a", OLD), returning("STALE"));
    await handleAfterDelete({ id: "a", collection: "pages", permanent: true }, ctx);
    await pending;
    expect(store.has(documentKey("/a"))).toBe(false);
    expect(store.has(findingsKey("/a"))).toBe(false);
  });

  it("keeps the newest of ten writes when the first document commit stalls", async () => {
    const { ctx, store } = host();
    const write = ctx.kv.set;
    let release = (): void => {};
    let start = (): void => {};
    const stalled = new Promise<void>(resolve => { release = resolve; });
    const writing = new Promise<void>(resolve => { start = resolve; });
    let first = true;
    ctx.kv.set = async (key, value) => {
      if (first && key === documentKey("/a")) {
        first = false;
        start();
        await stalled;
      }
      await write(key, value);
    };
    const pending = save(ctx, item("a", OLD), returning("OLD"));
    await writing;
    const updates = Array.from({ length: 9 }, (_, i) =>
      save(ctx, item("a", NEW, "current" + i), returning("CURRENT" + i)));
    await new Promise(resolve => setTimeout(resolve, 0));
    release();
    await Promise.all([pending, ...updates]);
    expect(titleAt(store, "/a")).toBe("current8");
    expect(rulesAt(store, "/a")).toEqual(["CURRENT8"]);
  });

  it("keeps a later save cancellable when an old evaluation finally unwinds", async () => {
    const { ctx, store } = host();
    const first = gated("FIRST");
    const old = save(ctx, item("a", OLD), first.evaluator);
    await new Promise(resolve => setTimeout(resolve, 0));
    await save(ctx, item("a", OLD), returning("SECOND"));
    const third = gated("THIRD");
    const pending = save(ctx, item("a", OLD), third.evaluator);
    await new Promise(resolve => setTimeout(resolve, 0));
    first.release();
    await old;
    await save(ctx, item("a", OLD), returning("LAST"));
    third.release();
    await pending;
    expect(rulesAt(store, "/a")).toEqual(["LAST"]);
  });

  it("ignores an obsolete completion even for identical document snapshots", async () => {
    const { ctx, store } = host();
    const slow = gated("STALE");
    const pending = save(ctx, item("a", OLD), slow.evaluator);
    await new Promise(resolve => setTimeout(resolve, 0));
    await save(ctx, item("a", OLD), returning("CURRENT"));
    slow.release();
    await pending;
    expect(rulesAt(store, "/a")).toEqual(["CURRENT"]);
  });
});

describe("concurrent saves", () => {
  it("ignores a save older than the stored revision", async () => {
    const { ctx, store } = host();
    await save(ctx, item("a", NEW, "newer"), returning("NEWER"));
    await save(ctx, item("a", OLD, "older"), returning("OLDER"));
    expect(titleAt(store, "/a")).toBe("newer");
    expect(rulesAt(store, "/a")).toEqual(["NEWER"]);
  });

  it("does not let a slow evaluation overwrite a newer save's findings", async () => {
    const { ctx, store } = host();
    const slow = gated("OLDER");
    const older = save(ctx, item("a", OLD, "older"), slow.evaluator);
    await new Promise((resolve) => setTimeout(resolve));
    await save(ctx, item("a", NEW, "newer"), returning("NEWER"));
    slow.release();
    await older;
    expect(titleAt(store, "/a")).toBe("newer");
    expect(rulesAt(store, "/a")).toEqual(["NEWER"]);
  });

  it.each(["equal", "missing"])("does not overwrite a changed document when revisions are %s", async (revisions) => {
    const { ctx, store } = host();
    const first = item("a", OLD, "first");
    const second = item("a", OLD, "second");
    if (revisions === "missing") {
      delete first.updatedAt;
      delete second.updatedAt;
    }
    const slow = gated("STALE");
    const pending = save(ctx, first, slow.evaluator);
    await new Promise((resolve) => setTimeout(resolve));
    await save(ctx, second, returning("CURRENT"));
    slow.release();
    await pending;
    expect(titleAt(store, "/a")).toBe("second");
    expect(rulesAt(store, "/a")).toEqual(["CURRENT"]);
  });

  it("does not overwrite newer findings when an older evaluation fails at the same revision", async () => {
    const { ctx, store } = host();
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const pending = save(ctx, item("a", OLD, "first"), async () => {
      await gate;
      return { ok: false, reason: "unavailable", detail: "test" };
    });
    await new Promise((resolve) => setTimeout(resolve));
    await save(ctx, item("a", OLD, "second"), returning("CURRENT"));
    release();
    await pending;
    expect(rulesAt(store, "/a")).toEqual(["CURRENT"]);
  });

  it("does not resurrect findings for an entry deleted during evaluation", async () => {
    const { ctx, store } = host();
    const slow = gated("LATE");
    const saving = save(ctx, item("a", OLD), slow.evaluator);
    await new Promise((resolve) => setTimeout(resolve));
    await handleAfterDelete({ id: "a", collection: "pages", permanent: true }, ctx);
    slow.release();
    await saving;
    expect(store.size).toBe(0);
  });

  it("still applies a later save, and one with no revision to compare", async () => {
    const { ctx, store } = host();
    await save(ctx, item("a", OLD, "first"), returning("FIRST"));
    await save(ctx, item("a", NEW, "second"), returning("SECOND"));
    expect(rulesAt(store, "/a")).toEqual(["SECOND"]);
    const { updatedAt: _dropped, ...withoutRevision } = item("a", OLD, "third");
    await save(ctx, withoutRevision, returning("THIRD"));
    expect(rulesAt(store, "/a")).toEqual(["THIRD"]);
  });
});

describe("document cache replacement", () => {
  const previous = {
    route: "/a", findings: [finding("/a", "OLD"), finding("/a", "LNK003")],
    assessment: { status: "evaluated", preset: "article", gates: [] },
    body_coverage: "complete", body_projected_blocks: 2,
    metadata_coverage: { observed_fields: ["title"], supplied_fields: ["title"], unavailable_fields: [],
      description_source_observed: false, description_value_supplied: false },
    fragments: [{ field: "intro", preset: "fragment", status: "not_checked", reason: "fragment_field_unavailable" }],
  };

  it.each(["save", "refresh", "reassign"])("withdraws prior results before a %s publishes the document", async operation => {
    const next = item(operation === "reassign" ? "b" : "a", OLD, "replacement");
    next.data.content = [];
    const { ctx, store } = host([next]);
    ctx.content.getPublicUrl = async () => "https://example.com/a";
    await save(ctx, item("a", OLD), returning());
    store.set(findingsKey("/a"), previous);
    const records: unknown[] = [];
    const write = ctx.kv.set;
    ctx.kv.set = async (key, value) => {
      if (key === documentKey("/a")) records.push(store.get(findingsKey("/a")));
      await write(key, value);
    };
    const slow = gated("CURRENT");
    let started!: () => void;
    const evaluating = new Promise<void>(resolve => { started = resolve; });
    const evaluator: EvaluatorFn = async documents => { started(); return slow.evaluator(documents); };
    const pending = operation === "save" ? save(ctx, next, evaluator)
      : evaluateAndPersistAll(ctx, { collections: ["pages"], evaluator });
    await evaluating;
    records.push(store.get(findingsKey("/a")));
    slow.release();
    await pending;
    expect(titleAt(store, "/a")).toBe("replacement");
    const interim = operation === "reassign" ? undefined : { route: "/a", findings: [finding("/a", "LNK003")] };
    expect(records).toEqual([interim, interim]);
    expect(rulesAt(store, "/a")).toEqual(operation === "save" ? ["CURRENT", "LNK003"] : ["CURRENT"]);
  });

  it.each(["save", "refresh"])("leaves no stale results if the final %s write fails", async operation => {
    const replacement = item("a", NEW, "replacement");
    const { ctx, store } = host([replacement]);
    await save(ctx, item("a", OLD), returning());
    store.set(findingsKey("/a"), previous);
    const write = ctx.kv.set;
    ctx.kv.set = async (key, value) => {
      if (key === findingsKey("/a")) throw new Error("result write failed");
      await write(key, value);
    };
    const pending = operation === "save" ? save(ctx, replacement, returning("CURRENT"))
      : evaluateAndPersistAll(ctx, { collections: ["pages"], evaluator: returning("CURRENT") });
    await expect(pending).rejects.toThrow("result write failed");
    expect(titleAt(store, "/a")).toBe("replacement");
    expect(store.has(findingsKey("/a"))).toBe(false);
  });

  it("does not adopt orphaned graph findings when claiming a route", async () => {
    const { ctx, store } = host();
    store.set(findingsKey("/a"), previous);
    const next = item("a", NEW);
    next.data.content = [];
    await save(ctx, next, returning("CURRENT"));
    expect(rulesAt(store, "/a")).toEqual(["CURRENT"]);
  });

  it("withdraws fragment results even if the projected page has not changed", async () => {
    const { ctx, store } = host();
    await save(ctx, item("a", OLD), returning());
    store.set(findingsKey("/a"), previous);
    const next = item("a", OLD);
    next.data.intro = "new fragment";
    const during = vi.fn();
    await save(ctx, next, async () => {
      during(store.get(findingsKey("/a")));
      return { ok: true, findings: [] };
    });
    expect(during).toHaveBeenCalledWith(undefined);
  });

  it("keeps a second client's replacement during invalidation", async () => {
    const { ctx, store } = host();
    await save(ctx, item("a", OLD), returning("OLD"));
    const other = { ...ctx, kv: { ...ctx.kv } };
    ctx.kv.delete = async key => {
      const deleted = store.delete(key);
      if (key === findingsKey("/a")) await save(other, item("a", NEW, "replacement"), returning("CURRENT"));
      return deleted;
    };
    await save(ctx, item("a", OLD, "stale"), returning("STALE"));
    expect(titleAt(store, "/a")).toBe("replacement");
    expect(rulesAt(store, "/a")).toEqual(["CURRENT"]);
  });
});

describe("CMS route collisions", () => {
  it("ignores an obsolete route claim before changing another owner's findings", async () => {
    const { ctx, store } = host();
    await save(ctx, item("a", NEW), returning("MOVED"));
    await save(ctx, item("b", NEW), returning("OWNER"));
    ctx.content.getPublicUrl = async () => "https://example.com/b";
    await save(ctx, item("a", OLD), returning("OBSOLETE"));
    expect(rulesAt(store, "/a")).toEqual(["MOVED"]);
    expect(rulesAt(store, "/b")).toEqual(["OWNER"]);
  });

  it.each(["save", "refresh"])("retains a collision when owner adaptation fails on %s", async (operation) => {
    const { ctx, store } = host([item("a", NEW)]);
    ctx.content.getPublicUrl = async () => "https://example.com/shared";
    await save(ctx, item("a", OLD), returning("FIRST"));
    await save(ctx, { ...item("b", NEW), type: "posts" }, returning());
    const collision = store.get(findingsKey("/shared"));
    ctx.content.getPublicUrl = async () => { throw new Error("unavailable"); };
    if (operation === "save") await save(ctx, item("a", NEW), returning());
    else await evaluateAndPersistAll(ctx, { collections: ["pages"], evaluator: returning() });
    expect(store.get(findingsKey("/shared"))).toEqual(collision);
    ctx.content.getPublicUrl = async () => "https://example.com/shared";
    await save(ctx, item("a", NEW), returning("UNPROVEN"));
    expect(store.get(findingsKey("/shared"))).toEqual(collision);
  });

  it.each(["save", "refresh"].flatMap(operation => ["resolved", "rejected"].map(outcome => ({ operation, outcome }))))(
    "keeps a collision recorded during a $operation even if its evaluator $outcome",
    async ({ operation, outcome }) => {
      const current = item("a", OLD);
      current.data.content = [];
      const { ctx, store } = host([current]);
      ctx.content.getPublicUrl = async () => "https://example.com/shared";
      const evaluator: EvaluatorFn = async (documents) => {
        await save(ctx, item("b", NEW), returning());
        if (outcome === "rejected") throw new Error("unavailable");
        return returning("OBSOLETE")(documents);
      };
      if (operation === "save") await save(ctx, current, evaluator);
      else await evaluateAndPersistAll(ctx, { collections: ["pages"], evaluator });
      expect(store.get(findingsKey("/shared"))).toMatchObject({
        findings: [], collision_collections: ["pages"], assessment: { reason: "route_collision" },
      });
      if (operation === "refresh" && outcome === "resolved") {
        expect(store.get(findingsKey("*"))).toMatchObject({ assessment: { reason: "changed_during_refresh" } });
      }
    },
  );

  it.each(["resolved", "rejected"])("keeps a newer resolution when the older evaluator %s", async (outcome) => {
    const { ctx, store } = host([item("a", OLD)]);
    ctx.content.getPublicUrl = async () => "https://example.com/shared";
    await save(ctx, item("a", OLD), returning("FIRST"));
    await save(ctx, item("b", NEW), returning());
    const evaluator: EvaluatorFn = async (documents) => {
      await evaluateAndPersistAll(ctx, { collections: ["pages"], evaluator: returning("RECOVERED") });
      if (outcome === "rejected") throw new Error("unavailable");
      return returning("OBSOLETE")(documents);
    };
    await evaluateAndPersistAll(ctx, { collections: ["pages"], evaluator });
    expect(rulesAt(store, "/shared")).toEqual(["RECOVERED"]);
  });

  it("keeps a newly discovered conflict when a covering refresh started before the collision", async () => {
    const { ctx, store } = host();
    ctx.content.getPublicUrl = async () => "https://example.com/shared";
    await save(ctx, item("a", OLD), returning("FIRST"));
    ctx.content.list = async () => {
      await save(ctx, item("b", NEW), returning());
      return { items: [item("a", OLD)], hasMore: false };
    };
    await evaluateAndPersistAll(ctx, { collections: ["pages"], evaluator: returning("OBSOLETE") });
    expect(store.get(findingsKey("/shared"))).toMatchObject({ assessment: { reason: "route_collision" } });
  });

  it("withholds ambiguous route findings while evaluating unrelated records", async () => {
    const { ctx, store } = host([item("a", OLD), item("b", OLD), item("other", OLD)]);
    ctx.content.getPublicUrl = async (_collection, id) => `https://example.com/${id === "other" ? "other" : "shared"}`;
    const events: Array<[string, unknown]> = [];
    ctx.log = { info: (name, data) => events.push([name, data]), warn: () => {}, error: () => {} };
    const seen: string[] = [];
    const evaluator: EvaluatorFn = async (documents) => {
      seen.push(...documents.map((document) => document.route));
      return { ok: true, findings: documents.map((document) => finding(document.route, "EDITORIAL")) };
    };
    store.set(findingsKey("/shared"), { route: "/shared", findings: [finding("/shared", "STALE")] });
    const summary = await evaluateAndPersistAll(ctx, { collections: ["pages"], evaluator });
    expect(summary.documentsScanned).toBe(3);
    expect(summary.errors.join(" ")).toContain("same route");
    expect(seen).toEqual(["/other"]);
    expect(store.has(documentKey("/shared"))).toBe(false);
    expect(store.get(findingsKey("/shared"))).toMatchObject({ findings: [], assessment: { status: "error", reason: "route_collision" } });
    expect(rulesAt(store, "/other")).toEqual(["EDITORIAL"]);
    expect(store.get(findingsKey("*"))).toMatchObject({ assessment: { status: "error", reason: "inventory_incomplete" } });
    expect(events.find(([name]) => name === "aexeo.route_collision")).toEqual(["aexeo.route_collision", { routes: 1, operation: "refresh" }]);
    expect(JSON.stringify(events)).not.toContain("/shared");
  });

  it("retains a collision after an incomplete listing and after deleting one owner", async () => {
    const { ctx, store } = host();
    ctx.content.getPublicUrl = async () => "https://example.com/shared";
    await save(ctx, item("a", OLD), returning("FIRST"));
    await save(ctx, item("b", NEW), returning("WRONG"));
    ctx.content.list = async () => ({ items: [item("a", OLD)], hasMore: true });
    const evaluate = vi.fn(returning("WRONG"));
    await evaluateAndPersistAll(ctx, { collections: ["pages"], evaluator: evaluate });
    expect(evaluate.mock.calls[0]?.[0]).toEqual([]);
    expect(store.get(findingsKey("/shared"))).toMatchObject({ findings: [], assessment: { reason: "route_collision" } });
    await handleAfterDelete({ id: "a", collection: "pages", permanent: true }, ctx);
    expect(store.has(documentKey("/shared"))).toBe(false);
    expect(store.get(findingsKey("/shared"))).toMatchObject({ findings: [], assessment: { reason: "route_collision" } });
    await save(ctx, item("b", NEW), evaluate);
    expect(evaluate).toHaveBeenCalledTimes(1);
  });

  it("requires every known collection to resolve a cross-collection collision", async () => {
    const { ctx, store } = host();
    ctx.content.getPublicUrl = async () => "https://example.com/shared";
    await save(ctx, item("a", OLD), returning("FIRST"));
    await save(ctx, { ...item("b", NEW), type: "posts" }, returning("WRONG"));
    expect(store.get(findingsKey("/shared"))).toMatchObject({ collision_collections: ["pages", "posts"] });
    ctx.content.list = async (collection) => ({ items: collection === "pages" ? [item("a", OLD)] : [], hasMore: false });
    const evaluator = vi.fn(returning("RECOVERED"));
    const partial = await evaluateAndPersistAll(ctx, { collections: ["pages"], evaluator });
    expect(partial.errors.join(" ")).toContain("all affected collections");
    expect(evaluator.mock.calls[0]?.[0]).toEqual([]);
    expect(store.get(findingsKey("/shared"))).toMatchObject({ findings: [], assessment: { reason: "route_collision" } });
    await evaluateAndPersistAll(ctx, { collections: ["pages", "posts"], evaluator });
    expect(rulesAt(store, "/shared")).toEqual(["RECOVERED"]);
  });

  it("clears an orphaned collision marker only after all known collections are scanned", async () => {
    const { ctx, store } = host();
    ctx.content.getPublicUrl = async () => "https://example.com/shared";
    await save(ctx, item("a", OLD), returning("FIRST"));
    await save(ctx, { ...item("b", NEW), type: "posts" }, returning("WRONG"));
    await handleAfterDelete({ id: "a", collection: "pages", permanent: true }, ctx);
    ctx.content.list = async () => ({ items: [], hasMore: false });
    const partial = await evaluateAndPersistAll(ctx, { collections: ["pages"], evaluator: returning() });
    expect(partial.errors.join(" ")).toContain("all affected collections");
    expect(store.get(findingsKey("*"))).toMatchObject({ assessment: { reason: "inventory_incomplete" } });
    expect(store.get(findingsKey("/shared"))).toMatchObject({ assessment: { reason: "route_collision" } });
    await evaluateAndPersistAll(ctx, { collections: ["pages", "posts"], evaluator: returning() });
    expect(store.has(findingsKey("/shared"))).toBe(false);
  });

  it("retains a stale collision when a refresh omits a known owner collection", async () => {
    const { ctx, store } = host();
    ctx.content.getPublicUrl = async () => "https://example.com/shared";
    await save(ctx, item("a", OLD), returning("FIRST"));
    await save(ctx, { ...item("b", NEW), type: "posts" }, returning("WRONG"));
    ctx.content.list = async () => ({ items: [], hasMore: false });
    await evaluateAndPersistAll(ctx, { collections: ["pages"], evaluator: returning() });
    expect(store.get(findingsKey("/shared"))).toMatchObject({ assessment: { reason: "route_collision" } });
    await save(ctx, item("a", NEW), returning("WRONG"));
    expect(store.get(findingsKey("/shared"))).toMatchObject({ assessment: { reason: "route_collision" } });
    await evaluateAndPersistAll(ctx, { collections: ["pages", "posts"], evaluator: returning() });
    expect(store.has(findingsKey("/shared"))).toBe(false);
  });

  it("does not displace an owner from a collection excluded from refresh", async () => {
    const { ctx, store } = host();
    ctx.content.getPublicUrl = async () => "https://example.com/shared";
    await save(ctx, { ...item("a", OLD, "first"), type: "posts" }, returning("FIRST"));
    ctx.content.list = async () => ({ items: [item("b", NEW, "second")], hasMore: false });
    const result = await evaluateAndPersistAll(ctx, { collections: ["pages"], evaluator: returning("WRONG") });
    expect(result.errors.join(" ")).toContain("same route");
    expect(titleAt(store, "/shared")).toBe("first");
    expect(store.get(findingsKey("/shared"))).toMatchObject({ findings: [], collision_collections: ["pages", "posts"], assessment: { reason: "route_collision" } });
  });

  it("does not overwrite another record on save to the same route", async () => {
    const { ctx, store } = host();
    ctx.content.getPublicUrl = async () => "https://example.com/shared";
    await save(ctx, item("a", OLD, "first"), returning("FIRST"));
    const evaluate = vi.fn(returning("WRONG"));
    await save(ctx, item("b", NEW, "second"), evaluate);
    expect(evaluate).not.toHaveBeenCalled();
    expect(titleAt(store, "/shared")).toBe("first");
    expect(store.get(findingsKey("/shared"))).toMatchObject({ findings: [], assessment: { status: "error", reason: "route_collision" } });
    await save(ctx, item("a", NEW, "first revised"), evaluate);
    expect(evaluate).not.toHaveBeenCalled();
    expect(titleAt(store, "/shared")).toBe("first");
    // A complete refresh can establish that the collision is gone.
    ctx.content.list = async () => ({ items: [item("a", NEW, "first revised")], hasMore: false });
    await evaluateAndPersistAll(ctx, { collections: ["pages"], evaluator: returning("RECOVERED") });
    expect(rulesAt(store, "/shared")).toEqual(["RECOVERED"]);
    await save(ctx, item("a", NEW, "first revised"), returning("SAVED"));
    expect(rulesAt(store, "/shared")).toEqual(["SAVED"]);
  });
});

describe("Refresh racing a save", () => {
  it("does not undo a newer move when the listing includes an older revision at the old route", async () => {
    const { ctx, store } = host([item("a", OLD, "obsolete")]);
    await save(ctx, item("a", NEW, "current"), returning("CURRENT"));
    ctx.content.getPublicUrl = async () => "https://example.com/previous";
    const evaluator = vi.fn(returning("OBSOLETE"));
    const summary = await evaluateAndPersistAll(ctx, { collections: ["pages"], evaluator });
    expect(titleAt(store, "/a")).toBe("current");
    expect(rulesAt(store, "/a")).toEqual(["CURRENT"]);
    expect(store.has(documentKey("/previous"))).toBe(false);
    expect(evaluator.mock.calls[0]?.[0]).toEqual([]);
    expect(summary.errors.length).toBeGreaterThan(0);
    expect(store.get(findingsKey("*"))).toMatchObject({ assessment: { reason: "inventory_incomplete" } });
  });

  it("does not compare unrelated owners' timestamps when a complete listing reassigns a route", async () => {
    const { ctx, store } = host([item("b", OLD, "current")]);
    ctx.content.getPublicUrl = async () => "https://example.com/shared";
    await save(ctx, item("a", NEW, "previous"), returning("PREVIOUS"));
    await evaluateAndPersistAll(ctx, { collections: ["pages"], evaluator: returning("CURRENT") });
    expect(titleAt(store, "/shared")).toBe("current");
    expect(rulesAt(store, "/shared")).toEqual(["CURRENT"]);
  });

  const sweep = (ctx: SandboxCtx, evaluator: EvaluatorFn) =>
    evaluateAndPersistAll(ctx, { collections: ["pages"], evaluator });

  it("does not overwrite a save that lands while refresh adapts the same revision", async () => {
    const { ctx, store } = host([item("a", OLD, "listed")]);
    const info = vi.fn();
    ctx.log = { info, warn: vi.fn(), error: vi.fn() };
    await save(ctx, item("a", OLD, "before"), returning("BEFORE"));
    let release!: () => void;
    let started!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const adapting = new Promise<void>((resolve) => { started = resolve; });
    let calls = 0;
    ctx.content.getPublicUrl = async (_collection, id) => {
      if (calls++ === 0) { started(); await blocked; }
      return `https://example.com/${id}`;
    };
    const refreshing = sweep(ctx, returning("SWEPT"));
    await adapting;
    await save(ctx, item("a", OLD, "saved"), returning("SAVED"));
    release();
    await refreshing;
    expect(titleAt(store, "/a")).toBe("saved");
    expect(rulesAt(store, "/a")).toEqual(["SAVED"]);
    expect(info).toHaveBeenCalledWith("aexeo.refresh_concurrent_changes", { routes: 1 });
  });

  it("does not restore a document deleted while refresh adapts it", async () => {
    const { ctx, store } = host([item("a", OLD, "listed")]);
    await save(ctx, item("a", OLD, "before"), returning("BEFORE"));
    let release!: () => void;
    let started!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const adapting = new Promise<void>((resolve) => { started = resolve; });
    ctx.content.getPublicUrl = async (_collection, id) => {
      started();
      await blocked;
      return `https://example.com/${id}`;
    };
    const refreshing = sweep(ctx, returning("SWEPT"));
    await adapting;
    await handleAfterDelete({ id: "a", collection: "pages", permanent: true }, ctx);
    release();
    const result = await refreshing;
    expect(store.has(documentKey("/a"))).toBe(false);
    expect(store.has(findingsKey("/a"))).toBe(false);
    expect(result.errors).toContain("Sitewide checks unavailable: content changed during refresh.");
  });

  it("preserves a route reassigned to another record during refresh", async () => {
    const { ctx, store } = host([item("a", OLD, "listed")]);
    ctx.content.getPublicUrl = async () => "https://example.com/shared";
    await save(ctx, item("a", OLD, "before"), returning("BEFORE"));
    let release!: () => void;
    let started!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const adapting = new Promise<void>((resolve) => { started = resolve; });
    ctx.content.getPublicUrl = async (_collection, id) => {
      if (id === "a") { started(); await blocked; }
      return "https://example.com/shared";
    };
    const refreshing = sweep(ctx, returning("SWEPT"));
    await adapting;
    await handleAfterDelete({ id: "a", collection: "pages", permanent: true }, ctx);
    await save(ctx, item("b", NEW, "replacement"), returning("REPLACEMENT"));
    release();
    await refreshing;
    expect(titleAt(store, "/shared")).toBe("replacement");
    expect(rulesAt(store, "/shared")).toEqual(["REPLACEMENT"]);
  });

  it("keeps a document created after its collection was listed", async () => {
    const { ctx, store } = host([item("a", OLD)]);
    await sweep(ctx, async (documents) => {
      // The sweep has listed content and is evaluating when this save lands.
      await save(ctx, item("created", NEW), returning("CREATED"));
      return returning("SWEPT")(documents);
    });
    expect(titleAt(store, "/created")).toBe("created");
    expect(rulesAt(store, "/created")).toEqual(["CREATED"]);
  });

  it("keeps a document saved during the sweep even if the sweep did not list it", async () => {
    const { ctx, store } = host([item("a", OLD)]);
    await save(ctx, item("b", OLD, "before"), returning("BEFORE"));
    await sweep(ctx, async (documents) => {
      await save(ctx, item("b", NEW, "during"), returning("DURING"));
      return returning("SWEPT")(documents);
    });
    expect(titleAt(store, "/b")).toBe("during");
    expect(rulesAt(store, "/b")).toEqual(["DURING"]);
  });

  it("does not overwrite a newer save with what it listed earlier", async () => {
    const { ctx, store } = host([item("a", OLD, "listed")]);
    await sweep(ctx, async (documents) => {
      await save(ctx, item("a", NEW, "saved"), returning("SAVED"));
      return returning("SWEPT")(documents);
    });
    expect(titleAt(store, "/a")).toBe("saved");
    expect(rulesAt(store, "/a")).toEqual(["SAVED"]);
  });

  it("does not overwrite a concurrent save at the same revision", async () => {
    const { ctx, store } = host([item("a", OLD, "listed")]);
    await sweep(ctx, async (documents) => {
      await save(ctx, item("a", OLD, "saved"), returning("SAVED"));
      return returning("SWEPT")(documents);
    });
    expect(titleAt(store, "/a")).toBe("saved");
    expect(rulesAt(store, "/a")).toEqual(["SAVED"]);
  });

  it("removes a document that is really gone", async () => {
    const { ctx, store } = host([item("a", OLD)]);
    await save(ctx, item("gone", OLD), returning("GONE"));
    await sweep(ctx, returning("SWEPT"));
    expect(store.has(documentKey("/gone"))).toBe(false);
    expect(store.has(findingsKey("/gone"))).toBe(false);
    expect(rulesAt(store, "/a")).toEqual(["SWEPT"]);
  });

  it("removes a legacy entry, which records no collection", async () => {
    const { ctx, store } = host([item("a", OLD)]);
    store.set(documentKey("/legacy"), { route: "/legacy", title: "Legacy" });
    store.set(findingsKey("/legacy"), { route: "/legacy", findings: [] });
    await sweep(ctx, returning("SWEPT"));
    expect(store.has(documentKey("/legacy"))).toBe(false);
    expect(store.has(findingsKey("/legacy"))).toBe(false);
  });

  it("leaves an entry from a collection this sweep did not cover", async () => {
    const { ctx, store } = host([]);
    await save(ctx, { ...item("post", OLD), type: "posts" }, returning("POST"));
    await sweep(ctx, returning("SWEPT"));
    expect(store.has(documentKey("/post"))).toBe(true);
  });
});

describe("targeted CMS identity reads", () => {
  it("skips decoding unrelated bodies on save, failed adaptation and deletion", async () => {
    const { ctx, store } = host();
    const readBody = vi.fn(() => []);
    for (const [collection, id] of [["pages", "b"], ["posts", "a"]] as const) {
      const route = "/" + collection + "/" + id;
      store.set(documentKey(route), {
        document: { route, title: "", get body() { return readBody(); } },
        meta: { collection, id },
      });
    }
    store.set(documentKey("/legacy"), { route: "/legacy", get body() { return readBody(); } });
    const lists = vi.spyOn(ctx.kv, "list");
    await save(ctx, item("a", OLD), returning("OLD"));
    expect(lists.mock.calls).toEqual([["document:"], ["document:"]]);
    ctx.content.getPublicUrl = async () => { throw new Error("unavailable"); };
    await save(ctx, item("a", NEW), returning());
    expect(store.get(findingsKey("/a"))).toMatchObject({ assessment: { reason: "adaptation_failed" } });
    await handleAfterDelete({ id: "a", collection: "pages", permanent: true }, ctx);
    expect(store.has(documentKey("/a"))).toBe(false);
    expect(readBody).not.toHaveBeenCalled();
    expect(await readAllStoredDocuments(ctx.kv)).toHaveLength(3);
    expect(readBody).toHaveBeenCalled();
  });

  it("checks matching bodies before honoring revisions or deleting and retains both legacy identity formats", async () => {
    const { ctx, store } = host();
    const bad = { document: { route: "/bad", body: [null] }, meta: { collection: "pages", id: "a", updatedAt: NEW } };
    store.set(documentKey("/bad"), bad);
    store.set(documentKey("/old"), { document: { route: "/old" }, meta: { collection: "pages", id: "a" } });
    store.set(documentKey("/legacy"), { route: "/legacy" });
    await save(ctx, item("a", OLD), returning("SAVED"));
    expect(rulesAt(store, "/a")).toEqual(["SAVED"]);
    expect(store.has(documentKey("/old"))).toBe(false);
    await handleAfterDelete({ id: "a", collection: "pages", permanent: true }, ctx);
    expect(store.get(documentKey("/bad"))).toBe(bad);
    expect(store.has(documentKey("/legacy"))).toBe(true);
    await handleAfterDelete({ id: "/legacy", collection: "", permanent: true }, ctx);
    expect(store.has(documentKey("/legacy"))).toBe(false);
  });

  it("rechecks moved revisions after URL lookup before taking a route", async () => {
    const { ctx, store } = host();
    ctx.content.getPublicUrl = async () => {
      store.set(documentKey("/moved"), { document: { route: "/moved" }, meta: { collection: "pages", id: "a", updatedAt: NEW } });
      return "https://example.com/a";
    };
    const evaluate = vi.fn(returning("STALE"));
    await save(ctx, item("a", OLD), evaluate);
    expect(evaluate).not.toHaveBeenCalled();
    expect(store.has(documentKey("/a"))).toBe(false);
    expect(store.has(documentKey("/moved"))).toBe(true);
  });
});

describe("content:afterDelete", () => {
  it("removes the entry and its findings", async () => {
    const { ctx, store } = host();
    await save(ctx, item("a", OLD), returning("A"));
    await save(ctx, item("b", OLD), returning("B"));
    await handleAfterDelete({ id: "a", collection: "pages", permanent: false }, ctx);
    expect(store.has(documentKey("/a"))).toBe(false);
    expect(store.has(findingsKey("/a"))).toBe(false);
    expect(rulesAt(store, "/b")).toEqual(["B"]);
  });

  it("does not touch the same id in another collection", async () => {
    const { ctx, store } = host();
    await save(ctx, item("a", OLD), returning("A"));
    await handleAfterDelete({ id: "a", collection: "posts", permanent: true }, ctx);
    expect(store.has(documentKey("/a"))).toBe(true);
  });
});

describe("custom block mappings", () => {
  it("avoids enumerating assessment telemetry without an info logger", async () => {
    const { ctx, store } = host();
    const enumerate = vi.fn(() => []);
    const assessments = new Proxy({}, { ownKeys: enumerate });
    await save(ctx, item("a", OLD), async () => ({ ok: true, findings: [], assessments }));
    expect(enumerate).not.toHaveBeenCalled();
    expect(rulesAt(store, "/a")).toEqual([]);
    ctx.log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    await save(ctx, item("a", NEW), async () => ({ ok: true, findings: [], assessments }));
    expect(enumerate).toHaveBeenCalledTimes(1);
    expect(ctx.log.info).toHaveBeenCalledWith("aexeo.preset_coverage", expect.objectContaining({ missing_assessments: 1 }));
  });

  it("emits aggregate coverage without content or identifiers", async () => {
    const content = item("private-id", NEW, "private title");
    content.data.blocks = [{ _type: "unknown", _key: "one", _version: 1, body: "private text" }];
    const { ctx } = host([content]);
    const events: unknown[] = [];
    ctx.log = { info: (message, data) => { if (message === "aexeo.content_coverage") events.push(data); }, warn: () => {}, error: () => {} };
    await evaluateAndPersistAll(ctx, { collections: ["pages"], evaluator: returning() });
    expect(events).toEqual([{ documents: 1, complete: 0, partial: 0, unavailable: 1 }]);
    expect(JSON.stringify(events)).not.toContain("private");
  });

  it("forwards only explicitly attested sandbox list coverage on save", async () => {
    const content = item("list-sandbox", NEW);
    content.data.body = [{ _type: "block", listItem: "bullet", level: 1, children: [{ _type: "span", text: "List item" }] }];
    const { ctx } = host([content]);
    await ctx.kv.set(CONFIG_URL_KEY, "https://example.org");
    let raw: unknown = '["pages"]';
    ctx.settings = { get: async <T>(key: string) => (key === SETTINGS_TOKEN_KEY ? "token" : key === "list_structure_complete_collections" ? raw : null) as T | null, set: async () => {} };
    const requests: any[] = [];
    ctx.http = { fetch: async (_url, init) => { requests.push(JSON.parse(init?.body ?? "{}")); return { status: 200, ok: true, text: async () => "[]" }; } };
    await handleAfterSave({ content, collection: "pages", isNew: false }, ctx);
    expect(requests[0].documents[0].list_structure_complete).toBe(true);
    raw = '"pages"';
    await handleAfterSave({ content, collection: "pages", isNew: false }, ctx);
    expect(requests[1].documents[0].list_structure_complete).toBeUndefined();
    raw = '["pages"]';
    content.data.body = [...content.data.body as unknown[], { _type: "unknownComponent" }];
    await handleAfterSave({ content, collection: "pages", isNew: false }, ctx);
    expect(requests[2].documents[0].body_capabilities).not.toContain("paragraphs");
  });

  it("forwards sandbox settings into the sidecar document", async () => {
    const content = item("mapped-sandbox", NEW);
    content.data.blocks = [{ _type: "hero", _key: "one", _version: 1, headline: "Mapped" }];
    content.data.introduction = [{ _type: "block", children: [{ _type: "span", text: "Intro", marks: [] }] }];
    content.data.reviewed = "2024-02-28";
    content.data.seo_description = "";
    content.data.excerpt = "Private fallback";
    const { ctx } = host([content]);
    await ctx.kv.set(CONFIG_URL_KEY, "https://example.org");
    ctx.settings = {
      get: async <T>(key: string) => (key === SETTINGS_TOKEN_KEY ? "token" : key === SETTINGS_BLOCK_MAPPINGS_KEY ? JSON.stringify({ hero: [{ kind: "heading", field: "headline" }] }) : key === SETTINGS_CONTENT_FIELDS_KEY ? JSON.stringify({ pages: ["introduction", "blocks"] }) : key === SETTINGS_DESCRIPTION_FIELDS_KEY ? JSON.stringify({ pages: ["seo_description", "excerpt"] }) : key === SETTINGS_METADATA_FIELDS_KEY ? JSON.stringify({ pages: { last_reviewed: "reviewed", missing: "not_loaded" } }) : null) as T | null,
      set: async () => {},
    };
    let captured: unknown;
    const coverage: unknown[] = [];
    ctx.log = { info: (message, data) => { if (message === "aexeo.description_coverage") coverage.push(data); }, warn: () => {}, error: () => {} };
    ctx.http = { fetch: async (_url, init) => {
      captured = JSON.parse(init?.body ?? "{}");
      return { status: 200, ok: true, text: async () => "[]" };
    } };
    await handleAfterSave({ content, collection: "pages", isNew: false }, ctx);
    expect(captured).toMatchObject({ documents: [{ description: "Private fallback", description_source_observed: true, meta: { last_reviewed: "2024-02-28" }, unavailable_metadata_fields: ["missing"], body: [{ children: [{ text: "Intro" }] }, { style: "h2", children: [{ text: "Mapped" }] }] }] });
    expect(coverage).toEqual([{ documents: 1, observed: 1, with_value: 1, unverified: 0 }]);
    expect(JSON.stringify(coverage)).not.toContain("Private fallback");
  });

  it("rejects malformed or reserved sandbox metadata settings without logging their values", async () => {
    const { ctx } = host([]);
    const warnings: string[] = [];
    ctx.log = { info: () => {}, warn: (message) => warnings.push(message), error: () => {} };
    for (const value of ["{private", JSON.stringify({ pages: { title: "private" } }), "null"]) {
      ctx.settings = { get: async <T>() => value as T, set: async () => {} };
      expect(await readSandboxMetadataFields(ctx)).toEqual({ fields: undefined, unavailable: true });
    }
    expect(warnings).toHaveLength(3);
    expect(JSON.stringify(warnings)).not.toContain("private");
  });

  it("records an error instead of evaluating when sandbox metadata settings are invalid", async () => {
    const content = item("invalid-metadata-settings", NEW);
    const { ctx, store } = host([content]);
    await ctx.kv.set(CONFIG_URL_KEY, "https://example.org");
    ctx.settings = { get: async <T>(key: string) => (key === SETTINGS_TOKEN_KEY ? "token" : key === SETTINGS_METADATA_FIELDS_KEY ? "{" : null) as T | null, set: async () => {} };
    let calls = 0;
    ctx.http = { fetch: async () => { calls++; return { status: 200, ok: true, text: async () => "[]" }; } };
    await handleAfterSave({ content, collection: "pages", isNew: false }, ctx);
    expect(calls).toBe(0);
    expect(store.get("findings:/invalid-metadata-settings")).toMatchObject({ findings: [], assessment: { status: "error", reason: "metadata_config_unavailable" } });
  });

  it("keeps observed prose but withholds body coverage when sandbox field settings fail", async () => {
    for (const failure of ["malformed", "throw"] as const) {
      const content = item(`broken-${failure}`, NEW);
      content.data.content = [{ _type: "block", _key: "one", children: [{ _type: "span", text: "Observed prose", marks: [] }] }];
      const { ctx, store } = host([content]);
      await ctx.kv.set(CONFIG_URL_KEY, "https://example.org");
      ctx.settings = {
        get: async <T>(key: string) => {
          if (key === SETTINGS_CONTENT_FIELDS_KEY) {
            if (failure === "throw") throw new Error("private settings error");
            return "{" as T;
          }
          return (key === SETTINGS_TOKEN_KEY ? "token" : null) as T | null;
        },
        set: async () => {},
      };
      let request: { documents: Array<{ body: Array<{ children: Array<{ text: string }> }>; body_capabilities: string[] }> } | undefined;
      ctx.http = { fetch: async (_url, init) => {
        request = JSON.parse(init?.body ?? "{}");
        return { status: 200, ok: true, text: async () => "[]" };
      } };
      const events: unknown[] = [];
      ctx.log = { info: (message, data) => { if (message === "aexeo.content_coverage") events.push(data); }, warn: () => {}, error: () => {} };
      await handleAfterSave({ content, collection: "pages", isNew: false }, ctx);
      expect(request?.documents[0]?.body[0]?.children[0]?.text).toBe("Observed prose");
      expect(request?.documents[0]?.body_capabilities).toEqual([]);
      expect(events).toEqual([{ documents: 1, complete: 0, partial: 0, unavailable: 1 }]);
      expect(JSON.stringify(store.get(documentKey(`/broken-${failure}`)))).toContain('"body_capabilities":[]');
      expect(JSON.stringify(events)).not.toContain("Observed prose");
    }
  });

  it("does not certify malformed sandbox mappings on save or refresh", async () => {
    const content = item("malformed-mapping", NEW);
    content.data.blocks = [
      { _type: "block", _key: "p", children: [{ _type: "span", text: "Known prose", marks: [] }] },
      { _type: "hero", _key: "one", _version: 1, title: "Observed title" },
    ];
    const { ctx } = host([content]);
    await ctx.kv.set(CONFIG_URL_KEY, "https://example.org");
    ctx.settings = {
      get: async <T>(key: string) => (key === SETTINGS_TOKEN_KEY ? "token" : key === SETTINGS_BLOCK_MAPPINGS_KEY ? JSON.stringify({ hero: [{ kind: "paragraph", field: "missing", optional: "false" }] }) : null) as T | null,
      set: async () => {},
    };
    const seen: unknown[] = [];
    const coverage: unknown[] = [];
    ctx.log = { info: (message, data) => { if (message === "aexeo.content_coverage") coverage.push(data); }, warn: () => {}, error: () => {} };
    ctx.http = { fetch: async (_url, init) => {
      seen.push(JSON.parse(init?.body ?? "{}").documents[0]);
      return { status: 200, ok: true, text: async () => "[]" };
    } };
    await handleAfterSave({ content, collection: "pages", isNew: false }, ctx);
    const evaluator: EvaluatorFn = async (documents) => {
      seen.push(documents[0]);
      return { ok: true, findings: [] };
    };
    await evaluateAndPersistAll(ctx, { collections: ["pages"], evaluator, blockMappings: await readSandboxBlockMappings(ctx) });
    expect(seen).toHaveLength(2);
    for (const document of seen) {
      expect(document).toMatchObject({ body_capabilities: [] });
      expect((document as { body: Array<{ children: Array<{ text: string }> }> }).body[0]?.children[0]?.text).toBe("Known prose");
    }
    expect(coverage).toEqual([
      { documents: 1, complete: 0, partial: 0, unavailable: 1 },
      { documents: 1, complete: 0, partial: 0, unavailable: 1 },
    ]);
    expect(JSON.stringify(coverage)).not.toContain("Known prose");
  });

  it("uses the same mapping for afterSave and refresh", async () => {
    const content = item("mapped", NEW);
    content.data.blocks = [{ _type: "hero", _key: "one", _version: 1, headline: "Mapped" }];
    const { ctx } = host([content]);
    const seen: string[] = [];
    const evaluator: EvaluatorFn = async (documents) => {
      seen.push(documents[0]?.body?.[0]?.children[0]?.text ?? "missing");
      expect(documents[0]?.body_capabilities).toBeUndefined();
      return { ok: true, findings: [] };
    };
    const mappings = { hero: [{ kind: "heading" as const, field: "headline" }] };
    await handleAfterSaveConfigured({ content, collection: "pages", isNew: false }, ctx, evaluator, undefined, mappings);
    await evaluateAndPersistAll(ctx, { collections: ["pages"], evaluator, blockMappings: mappings });
    expect(seen).toEqual(["Mapped", "Mapped"]);
  });
});

describe("partial CMS projection visibility", () => {
  it("preserves the count in save, refresh and both editor views without asserting completeness", async () => {
    const subject = item("partial", NEW);
    subject.data.description = "Private supplied description";
    subject.data.body = [
      { _type: "block", children: [{ _type: "span", text: "Before" }] },
      { _type: "unknown", _key: "u" },
      { _type: "block", children: [{ _type: "span", text: "After" }] },
    ];
    const { ctx, store } = host([subject]);
    const events: Array<[string, unknown]> = [];
    ctx.log = { info: (name, data) => events.push([name, data]), warn: () => {}, error: () => {} };
    const evaluator = returning("CNT001");
    const verify = async () => {
      expect(store.get(findingsKey("/partial"))).toMatchObject({ body_coverage: "unavailable", body_projected_blocks: 2, findings: [] });
      const panel = JSON.stringify(await renderDocumentPanel(ctx.kv, "/partial"));
      expect(panel).toContain("2 projected content block(s) were retained");
      expect(panel).toContain("value supplied; source mapping unverified");
      expect(panel).not.toContain("Private supplied description");
      const { payload } = await handleDataRoute(ctx, { refresh: false, collections: ["pages"], evaluator });
      expect(payload.routes.find((route) => route.route === "/partial")).toMatchObject({ body_coverage: "unavailable", body_projected_blocks: 2, metadata_coverage: { description_source_observed: false, description_value_supplied: true } });
      expect(JSON.stringify(payload.routes)).not.toContain("Private supplied description");
    };
    await save(ctx, subject, evaluator);
    await verify();
    await evaluateAndPersistAll(ctx, { collections: ["pages"], evaluator });
    await verify();
    const metrics = events.filter(([name]) => name === "aexeo.cms_projection_coverage").map(([, value]) => value);
    expect(metrics).toEqual([{ documents: 1, incomplete_with_blocks: 1, projected_blocks_in_incomplete: 2 }, { documents: 1, incomplete_with_blocks: 1, projected_blocks_in_incomplete: 2 }]);
    expect(JSON.stringify(metrics)).not.toContain("partial");
  });
});

describe("assessment persistence", () => {
  it.each([
    { body_coverage: "complete", failed: false, expected: ["graph-result", "body-result", "preset-result"] },
    { body_coverage: "complete", failed: true, expected: ["body-result", "preset-result"] },
    { body_coverage: "partial", failed: false, expected: ["preset-result"] },
    { body_coverage: "partial", failed: true, expected: ["preset-result"] },
  ])("aligns finding visibility for $body_coverage bodies and site failure=$failed", async ({ body_coverage, failed, expected }) => {
    const { ctx, store } = host();
    const findings = [
      { ...finding("/a", "LNK003"), message: "graph-result" },
      { ...finding("/a", "CNT006"), message: "body-result" },
      { ...finding("/a", "LNK003"), message: "preset-result", aexeo_origin: "content_preset" },
    ];
    store.set(findingsKey("/a"), { findings, body_coverage });
    if (failed) store.set(findingsKey("*"), {
      findings: [], assessment: { status: "error", reason: "network_error", detail: "Offline" },
    });
    const { payload } = await handleDataRoute(ctx, {
      refresh: false, collections: ["pages"], evaluator: async () => ({ ok: true, findings: [] }),
    });
    expect(payload.findings.map(row => row.message)).toEqual(expected);
    expect((await readAllFindings(ctx.kv)).map(row => row.message)).toEqual(expected);
    const panel = JSON.stringify(await renderDocumentPanel(ctx.kv, "/a"));
    for (const { message } of findings) expect(panel.includes(message)).toBe(expected.includes(message));
  });

  it("retains content-preset findings even when IDs collide with site rules", async () => {
    const { ctx, store } = host();
    const presetFindings = ["SEO004", "LNK003", "CNT005"].map((id) => ({ ...finding("/a", id), aexeo_origin: "content_preset" as const }));
    const evaluator: EvaluatorFn = async () => ({ ok: true, findings: [...presetFindings, finding("/a", "SEO004")] });
    await save(ctx, item("a", NEW), evaluator);
    expect(store.get(findingsKey("/a"))).toMatchObject({ findings: presetFindings });
    const panel = JSON.stringify(await renderDocumentPanel(ctx.kv, "/a"));
    for (const id of ["SEO004", "LNK003", "CNT005"]) expect(panel).toContain(id);
    const { payload } = await handleDataRoute(ctx, { refresh: false, collections: ["pages"], evaluator });
    expect(payload.findings.map((entry) => entry.rule_id)).toEqual(["SEO004", "LNK003", "CNT005"]);
  });
  it("persists and displays snapshot locations without inventing missing ones", async () => {
    const { ctx } = host();
    const events: Array<[string, unknown]> = [];
    ctx.log = { info: (name, data) => events.push([name, data]), warn: () => {}, error: () => {} };
    const located = { ...finding("/a", "words"), aexeo_origin: "content_preset" as const, aexeo_source_location: { block_index: 1, span_index: 2, utf16_offset: 3 } };
    const unlocated = { ...finding("/a", "missing"), aexeo_origin: "content_preset" as const };
    await save(ctx, item("a", NEW), async () => ({ ok: true, findings: [located, unlocated], assessments: { "/a": { status: "evaluated", preset: "p", gates: [], source_mapping: { eligible: 2, mapped: 1, unmapped: 1 } } } }));
    expect(events.find(([name]) => name === "aexeo.preset_coverage")?.[1]).toMatchObject({ mapping_reports: 1, mapping_eligible: 2, mapping_mapped: 1, mapping_unmapped: 1 });
    const panel = JSON.stringify(await renderDocumentPanel(ctx.kv, "/a"));
    expect(panel).toContain("Projected body: block 2, span 3, UTF-16 offset 3");
    expect(panel).toContain("Projected location unavailable");
    const { payload } = await handleDataRoute(ctx, { refresh: false, collections: ["pages"], evaluator: returning() });
    expect(payload.findings.find((entry) => entry.rule_id === "words")?.aexeo_source_location).toEqual(located.aexeo_source_location);
  });
  it("binds projected positions to unchanged CMS blocks on save and refresh", async () => {
    const subject = item("a", OLD);
    subject.data.body = [{ _type: "block", _key: "b", children: [{ _type: "span", text: "😀 text", marks: [] }] }];
    const { ctx, store } = host([subject]);
    const events: Array<[string, unknown]> = [];
    ctx.log = { info: (name, data) => events.push([name, data]), warn: () => {}, error: () => {} };
    const located = { ...finding("/a", "words"), aexeo_origin: "content_preset" as const, aexeo_source_location: { block_index: 0, span_index: 0, utf16_offset: 3 } };
    const evaluator: EvaluatorFn = async () => ({ ok: true, findings: [located] });
    const expected = { path: ["data", "body", 0, "children", 0, "text"], utf16_offset: 3 };
    await save(ctx, subject, evaluator);
    expect(store.get(findingsKey("/a"))).toMatchObject({ findings: [{ aexeo_cms_location: expected }] });
    expect(JSON.stringify(await renderDocumentPanel(ctx.kv, "/a"))).toContain("CMS path");
    await evaluateAndPersistAll(ctx, { collections: ["pages"], evaluator });
    expect(store.get(findingsKey("/a"))).toMatchObject({ findings: [{ aexeo_cms_location: expected }] });
    expect(events.filter(([name]) => name === "aexeo.cms_location_coverage").map(([, value]) => value)).toEqual([{ eligible: 1, mapped: 1, unmapped: 0 }, { eligible: 1, mapped: 1, unmapped: 0 }]);
    expect(JSON.stringify(events)).not.toContain("😀 text");
    expect(JSON.stringify(events)).not.toContain('"body"');
    const invalid: EvaluatorFn = async () => ({ ok: true, findings: [{ ...located, aexeo_source_location: { ...located.aexeo_source_location, utf16_offset: 1 }, aexeo_cms_location: expected }] });
    await save(ctx, subject, invalid);
    expect((store.get(findingsKey("/a")) as { findings: Finding[] }).findings[0]).not.toHaveProperty("aexeo_cms_location");
  });
  it("keeps colliding preset findings after an incomplete site refresh and records aggregate telemetry", async () => {
    const { ctx, store } = host([item("a", OLD)]);
    const events: Array<[string, unknown]> = [];
    ctx.log = { info: (name, data) => events.push([name, data]), warn: () => {}, error: () => {} };
    const tagged = { ...finding("/a", "CNT005"), aexeo_origin: "content_preset" as const };
    const evaluator: EvaluatorFn = async () => ({ ok: true, findings: [tagged, finding("/a", "CNT005")] });
    await evaluateAndPersistAll(ctx, { collections: ["pages"], evaluator });
    expect(store.get(findingsKey("/a"))).toMatchObject({ findings: [tagged] });
    expect((await readAllFindings(ctx.kv)).map((entry) => entry.rule_id)).toEqual(["CNT005"]);
    expect(events.find(([name]) => name === "aexeo.preset_coverage")).toEqual(["aexeo.preset_coverage", { status: "evaluated", documents: 1, assessed_documents: 0, missing_assessments: 1, assessment_errors: 0, passed: 0, failed: 0, not_checked: 0, colliding_findings: 1, mapping_reports: 0, mapping_eligible: 0, mapping_mapped: 0, mapping_unmapped: 0 }]);
    expect(events.find(([name]) => name === "aexeo.cms_finding_coverage")).toEqual(["aexeo.cms_finding_coverage", { status: "evaluated", rendered_findings_withheld: 1, incomplete_body_findings_withheld: 0 }]);
    expect(JSON.stringify(events)).not.toContain("CNT005");
    expect(JSON.stringify(events)).not.toContain("/a");
  });
  it("counts body findings withheld for incomplete or unknown documents without exposing identifiers", async () => {
    const { ctx, store } = host([item("a", OLD)]);
    const events: Array<[string, unknown]> = [];
    ctx.log = { info: (name, data) => events.push([name, data]), warn: () => {}, error: () => {} };
    const evaluator: EvaluatorFn = async () => ({ ok: true, findings: [
      finding("/a", "CNT006"), finding("/unknown", "LNK003"), finding("/a", "ROB001"),
      { ...finding("/a", "CNT006"), aexeo_origin: "content_preset" },
    ] });
    await evaluateAndPersistAll(ctx, { collections: ["pages"], evaluator });
    expect(store.get(findingsKey("/a"))).toMatchObject({ findings: [{ rule_id: "CNT006", aexeo_origin: "content_preset" }] });
    expect(events.find(([name]) => name === "aexeo.cms_finding_coverage")).toEqual(["aexeo.cms_finding_coverage", {
      status: "evaluated", rendered_findings_withheld: 1, incomplete_body_findings_withheld: 2,
    }]);
    expect(JSON.stringify(events)).not.toContain("/unknown");
    expect(JSON.stringify(events)).not.toContain("LNK003");
  });
  it("replaces previous findings with an explicit error for a failed newer evaluation", async () => {
    const { ctx, store } = host();
    await save(ctx, item("a", OLD), returning("OLD"));
    await save(ctx, item("a", NEW), async () => ({ ok: false, reason: "unavailable", detail: "evaluation failed" }));
    expect(store.get(findingsKey("/a"))).toMatchObject({ findings: [], assessment: { status: "error", reason: "unavailable" } });
    expect(JSON.stringify(await renderDocumentPanel(ctx.kv, "/a"))).toContain("Evaluation failed: unavailable");
  });
  it("clears stale results when an evaluator throws without exposing exception text", async () => {
    const { ctx, store } = host();
    await save(ctx, item("a", OLD), returning("OLD"));
    await save(ctx, item("a", NEW), async () => { throw new Error("private draft text"); });
    expect(store.get(findingsKey("/a"))).toMatchObject({ findings: [], assessment: { status: "error", reason: "evaluator_exception" } });
    expect(JSON.stringify(store.get(findingsKey("/a")))).not.toContain("private draft text");
    expect(JSON.stringify(await renderDocumentPanel(ctx.kv, "/a"))).toContain("Evaluation failed: evaluator_exception");
  });
  it("invalidates a saved snapshot when adaptation fails and permits recovery", async () => {
    const { ctx, store } = host();
    await save(ctx, item("a", OLD), returning("OLD"));
    ctx.content.getPublicUrl = async () => { throw new Error("private draft text"); };
    await save(ctx, item("a", NEW), returning("SHOULD_NOT_RUN"));
    expect(store.get(findingsKey("/a"))).toMatchObject({ findings: [], assessment: { status: "error", reason: "adaptation_failed" } });
    expect(store.get(documentKey("/a"))).toMatchObject({ document: { route: "/a" }, meta: { adaptationFailed: true, publicUrl: null, updatedAt: NEW } });
    expect(JSON.stringify(store.get(findingsKey("/a")))).not.toContain("private draft text");
    ctx.content.getPublicUrl = async (_collection, id) => `https://example.com/${id}`;
    await save(ctx, item("a", NEW), returning("CURRENT"));
    expect(rulesAt(store, "/a")).toEqual(["CURRENT"]);
  });
  it("does not invent a public route when the first save cannot be adapted", async () => {
    const { ctx, store } = host();
    ctx.content.getPublicUrl = async () => { throw new Error("unavailable"); };
    await save(ctx, item("a", NEW), returning());
    expect(store.size).toBe(0);
  });
  it("discards an earlier evaluation after a newer save fails adaptation", async () => {
    const { ctx, store } = host();
    const slow = gated("STALE");
    const pending = save(ctx, item("a", OLD), slow.evaluator);
    await new Promise((resolve) => setTimeout(resolve));
    ctx.content.getPublicUrl = async () => { throw new Error("unavailable"); };
    await save(ctx, item("a", NEW), returning());
    slow.release();
    await pending;
    expect(store.get(findingsKey("/a"))).toMatchObject({ findings: [], assessment: { reason: "adaptation_failed" } });
  });
  it.each(["newer", "equal", "missing"])("preserves a concurrent save when revisions are %s", async (revisions) => {
    const { ctx, store } = host();
    await save(ctx, item("a", OLD), returning("OLD"));
    let release = (): void => {};
    let entered = (): void => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    let first = true;
    ctx.content.getPublicUrl = async (_collection, id) => {
      if (first) { first = false; entered(); await gate; throw new Error("unavailable"); }
      return `https://example.com/${id}`;
    };
    const failed = item("a", OLD, "failed");
    const current = item("a", revisions === "newer" ? NEW : OLD, "current");
    if (revisions === "missing") { delete failed.updatedAt; delete current.updatedAt; }
    const pending = save(ctx, failed, returning());
    await started;
    await save(ctx, current, returning("CURRENT"));
    release();
    await pending;
    expect(rulesAt(store, "/a")).toEqual(["CURRENT"]);
  });
  it("does not let a thrown older evaluation replace newer findings", async () => {
    const { ctx, store } = host();
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const pending = save(ctx, item("a", OLD), async () => { await gate; throw new Error("failed"); });
    await new Promise((resolve) => setTimeout(resolve));
    await save(ctx, item("a", NEW), returning("CURRENT"));
    release();
    await pending;
    expect(rulesAt(store, "/a")).toEqual(["CURRENT"]);
  });
  it("shows passed checks and measurements in the document panel", async () => {
    const { ctx } = host();
    await save(ctx, item("a", NEW), async () => ({ ok: true, findings: [], assessments: { "/a": { status: "evaluated", preset: "article", source_mapping: { eligible: 2, mapped: 1, unmapped: 1 }, gates: [{ gate_id: "words", status: "passed", blocking: false, scope: "document", required_capability: "text", reason: null, measurements: { word_count: 50, min_words: 20 } }] } } }));
    const panel = JSON.stringify(await renderDocumentPanel(ctx.kv, "/a"));
    expect(panel).toContain("Content preset: article");
    expect(panel).toContain("Source locations: 1 of 2 emitted findings mapped; 1 unmapped.");
    expect(panel).toContain("words passed (advisory; scope: document; requires: text) — word count: 50, min words: 20");
    const { payload } = await handleDataRoute(ctx, { refresh: false, collections: ["pages"], evaluator: returning() });
    expect(payload.routes.find((route) => route.route === "/a")?.assessment).toMatchObject({ gates: [{ measurements: { word_count: 50, min_words: 20 } }] });
  });
  it("makes passing, unchecked, and failed assessments inspectable without findings", async () => {
    const { ctx, store } = host();
    const gate = { gate_id: "words", blocking: false, scope: "document", required_capability: "text" };
    store.set(findingsKey("/passed"), { route: "/passed", findings: [], assessment: { status: "evaluated", preset: "article", gates: [{ ...gate, status: "passed" }] } });
    store.set(findingsKey("/unchecked"), { route: "/unchecked", findings: [], assessment: { status: "evaluated", preset: "article", gates: [{ ...gate, status: "not_checked", reason: "text unavailable" }] } });
    store.set(findingsKey("/failed"), { route: "/failed", findings: [], assessment: { status: "error", reason: "adaptation_failed", detail: "unavailable" } });
    const page = JSON.stringify(await renderFindingsPage(ctx.kv, { emptyFindingsText: "empty", emptyScoreText: "empty", refreshFailureVariant: "error", score: async () => null, truthLabel: () => "" }));
    for (const route of ["/passed", "/unchecked", "/failed"]) expect(page).toContain(route);
    expect(page).toContain("1 document evaluations failed; 1 preset checks were not checked");
    expect(JSON.stringify(await renderDocumentPanel(ctx.kv, "/passed"))).toContain("words passed");
    expect(JSON.stringify(await renderDocumentPanel(ctx.kv, "/unchecked"))).toContain("words not checked: text unavailable");
    const failed = JSON.stringify(await renderDocumentPanel(ctx.kv, "/failed"));
    expect(failed).toContain("Evaluation failed");
    expect(failed).not.toContain("No findings");
    const missing = JSON.stringify(await renderDocumentPanel(ctx.kv, "/missing"));
    expect(missing).toContain("No evaluation is available");
    expect(missing).not.toContain("No findings");
  });
  it("counts only routes with findings separately from all indexed routes", async () => {
    const { ctx } = host();
    await save(ctx, item("flagged", NEW), returning("CUSTOM001", "CUSTOM002"));
    await save(ctx, item("clear", NEW), returning());
    const { payload } = await handleDataRoute(ctx, { refresh: false, collections: ["pages"], evaluator: returning() });
    expect(payload.totals).toMatchObject({ documentsIndexed: 2, routes: 2, findings: 2, routesWithFindings: 1 });
    expect(payload.routes.find(route => route.route === "/clear")?.findingCount).toBe(0);
    expect(payload.routes.find(route => route.route === "/flagged")?.findingCount).toBe(2);
  });
  it("shows indexed documents whose findings records are absent in both views", async () => {
    const { ctx, store } = host();
    await save(ctx, item("missing", NEW), returning());
    await save(ctx, item("present", NEW), returning());
    store.delete(findingsKey("/missing"));
    const { payload } = await handleDataRoute(ctx, { refresh: false, collections: ["pages"], evaluator: returning() });
    expect(payload.totals.documentsIndexed).toBe(2);
    expect(payload.totals.documentsWithoutFindings).toBe(1);
    expect(payload.routes.map(route => route.route).sort()).toEqual(["/missing", "/present"]);
    expect(payload.routes.find(route => route.route === "/missing")).toMatchObject({ findingCount: 0, title: "missing" });
    expect(payload.routes.find(route => route.route === "/missing")?.assessment).toBeUndefined();
    expect(payload.routes.find(route => route.route === "/missing")?.body_coverage).toBeUndefined();
    const page = JSON.stringify(await renderFindingsPage(ctx.kv, { emptyFindingsText: "empty", emptyScoreText: "empty", refreshFailureVariant: "error", score: async () => null, truthLabel: () => "" }));
    expect(page).toContain("/missing");
    expect(page).toContain("coverage is unknown for 1 older or failed evaluations");
    expect(page).toContain("1 indexed document(s) have no evaluation record");
    expect(page).toContain("No content preset assessment was recorded for 2 document(s)");
    expect(JSON.stringify(await renderDocumentPanel(ctx.kv, "/missing"))).toContain("No evaluation is available");
    store.delete(findingsKey("/present"));
    const noResults = JSON.stringify(await renderFindingsPage(ctx.kv, { emptyFindingsText: "empty", emptyScoreText: "empty", refreshFailureVariant: "error", score: async () => null, truthLabel: () => "" }));
    expect(noResults).toContain("No evaluation records available for indexed documents");
    expect(noResults).not.toContain("No findings reported for the available CMS checks");
  });
  it("stores body coverage with the evaluated revision and exposes it in both views", async () => {
    const { ctx, store } = host();
    const missing = item("a", OLD);
    await save(ctx, missing, returning());
    expect(store.get(findingsKey("/a"))).toMatchObject({ body_coverage: "unavailable", findings: [] });
    expect(JSON.stringify(await renderDocumentPanel(ctx.kv, "/a"))).toContain("Body coverage is unavailable");
    const data = await handleDataRoute(ctx, { refresh: false, collections: ["pages"], evaluator: returning() });
    expect(data.payload.routes.find((route) => route.route === "/a")?.body_coverage).toBe("unavailable");
    const empty = item("a", NEW);
    empty.data.body = [];
    await save(ctx, empty, returning());
    expect(store.get(findingsKey("/a"))).toMatchObject({ body_coverage: "complete" });
    expect(JSON.stringify(await renderDocumentPanel(ctx.kv, "/a"))).not.toContain("Body coverage is unavailable");
    // A later document write must not change what the stored evaluation covered.
    const stored = store.get(documentKey("/a")) as { document: { body?: unknown } };
    delete stored.document.body;
    const later = await handleDataRoute(ctx, { refresh: false, collections: ["pages"], evaluator: returning() });
    expect(later.payload.routes.find((route) => route.route === "/a")?.body_coverage).toBe("complete");
    store.set(findingsKey("/legacy"), { route: "/legacy", findings: [finding("/legacy", "CNT006"), { ...finding("/legacy", "CNT006"), aexeo_origin: "content_preset" }] });
    const legacy = JSON.stringify(await renderDocumentPanel(ctx.kv, "/legacy"));
    expect(legacy).toContain("Body coverage is unknown");
    const legacyData = await handleDataRoute(ctx, { refresh: false, collections: ["pages"], evaluator: returning() });
    expect(legacyData.payload.findings.filter((row) => row.route === "/legacy")).toHaveLength(1);
    expect(legacyData.payload.findings.find((row) => row.route === "/legacy")?.aexeo_origin).toBe("content_preset");
    const page = JSON.stringify(await renderFindingsPage(ctx.kv, { emptyFindingsText: "empty", emptyScoreText: "empty", refreshFailureVariant: "error", score: async () => null, truthLabel: () => "" }));
    expect(page).toContain("coverage is unknown for 1 older or failed evaluations");
  });
  it("persists unmapped component diagnostics with save and refresh results", async () => {
    const page = item("components", NEW);
    page.data.body = [{ _type: "block", children: [{ _type: "span", text: "Known." }] }, { _type: "askYourAi", prompt: "Private prompt" }];
    const { ctx, store } = host([page]);
    const events: unknown[] = [];
    ctx.log = { info: (name, data) => { events.push([name, data]); }, warn: () => {}, error: () => {} };
    const expected = { entries: [{ kind: "block", type: "askYourAi", occurrences: 1 }], truncated: false };
    const check = async () => {
      expect(store.get(findingsKey("/components"))).toMatchObject({ body_unmapped_components: expected });
      const panel = JSON.stringify(await renderDocumentPanel(ctx.kv, "/components"));
      expect(panel).toContain("askYourAi");
      expect(panel).not.toContain("Private prompt");
      const { payload } = await handleDataRoute(ctx, { refresh: false, collections: ["pages"], evaluator: returning() });
      expect(payload.routes.find((route) => route.route === "/components")).toMatchObject({ body_unmapped_components: expected });
    };
    await save(ctx, page, returning());
    await check();
    await evaluateAndPersistAll(ctx, { collections: ["pages"], evaluator: returning() });
    await check();
    const updated = item("components", "2030-01-03T00:00:00.000Z");
    updated.data.body = [];
    await save(ctx, updated, returning());
    expect(store.get(findingsKey("/components"))).not.toHaveProperty("body_unmapped_components");
    expect(JSON.stringify(events)).not.toContain("askYourAi");
    expect(JSON.stringify(events)).not.toContain("Private prompt");
  });
  it("records body coverage during refresh even without a preset", async () => {
    const empty = item("empty", NEW);
    empty.data.body = [];
    const missing = item("missing", NEW);
    const { ctx, store } = host([empty, missing]);
    await evaluateAndPersistAll(ctx, { collections: ["pages"], evaluator: returning() });
    expect(store.get(findingsKey("/empty"))).toMatchObject({ body_coverage: "complete" });
    expect(store.get(findingsKey("/missing"))).toMatchObject({ body_coverage: "unavailable" });
  });
  it("reports missing preset assessments without inferring why they are absent", async () => {
    const { ctx, store } = host();
    const events: Array<[string, unknown]> = [];
    ctx.log = { info: (name, data) => { events.push([name, data]); }, warn: () => {}, error: () => {} };
    const empty = item("a", NEW);
    empty.data.body = [];
    await save(ctx, empty, returning());
    const event = events.find(([name]) => name === "aexeo.preset_coverage")?.[1];
    expect(event).toMatchObject({ status: "evaluated", documents: 1, assessed_documents: 0, missing_assessments: 1, assessment_errors: 0 });
    expect(JSON.stringify(event)).not.toContain("/a");
    expect(JSON.stringify(await renderDocumentPanel(ctx.kv, "/a"))).toContain("No content preset assessment was recorded");
    const page = JSON.stringify(await renderFindingsPage(ctx.kv, { emptyFindingsText: "empty", emptyScoreText: "empty", refreshFailureVariant: "error", score: async () => null, truthLabel: () => "" }));
    expect(page).toContain("No content preset assessment was recorded for 1 document(s)");
    store.set(findingsKey("/a"), { route: "/a", findings: [], assessment: { status: "error", reason: "unavailable", detail: "error" } });
    expect(JSON.stringify(await renderDocumentPanel(ctx.kv, "/a"))).not.toContain("No content preset assessment was recorded");
  });
  it("counts per-document preset coverage during refresh, without identifiers", async () => {
    const { ctx } = host([item("one", OLD), item("two", OLD), item("three", OLD)]);
    const events: Array<[string, unknown]> = [];
    ctx.log = { info: (name, data) => { events.push([name, data]); }, warn: () => {}, error: () => {} };
    const evaluator: EvaluatorFn = async () => ({ ok: true, findings: [], assessments: {
      "/one": { status: "evaluated", preset: "article", gates: [{ gate_id: "word-count", status: "passed", blocking: true, scope: "document", required_capability: "text", reason: null }] },
      "/two": { status: "error", reason: "unavailable", detail: "error" },
      "/extra": { status: "evaluated", preset: "article", gates: [] },
    } });
    await evaluateAndPersistAll(ctx, { collections: ["pages"], evaluator });
    const event = events.find(([name]) => name === "aexeo.preset_coverage")?.[1];
    expect(event).toMatchObject({ documents: 3, assessed_documents: 1, missing_assessments: 1, assessment_errors: 1, passed: 1 });
    expect(JSON.stringify(event)).not.toContain("/one");
    expect(JSON.stringify(event)).not.toContain("word-count");
  });
  it("stores not-checked gate details alongside current findings", async () => {
    const { ctx, store } = host();
    await save(ctx, item("a", NEW), async () => ({ ok: true, findings: [finding("/a", "current")], assessments: { "/a": { status: "evaluated", preset: "article", gates: [{ gate_id: "words", status: "not_checked", blocking: true, scope: "document", required_capability: "text", reason: "text unavailable" }] } } }));
    expect(store.get(findingsKey("/a"))).toMatchObject({ findings: [{ rule_id: "current" }], assessment: { gates: [{ gate_id: "words", status: "not_checked" }] } });
    expect(JSON.stringify(await renderDocumentPanel(ctx.kv, "/a"))).toContain("words not checked: text unavailable");
  });
});


describe("sitewide refresh coverage", () => {
  const sweep = (ctx: SandboxCtx, evaluator: EvaluatorFn) => evaluateAndPersistAll(ctx, { collections: ["pages"], evaluator });
  const globalFinding = { ...finding("*", "GLOBAL"), scope: "sitewide" as const };
  it("does not display legacy orphan or broken-link conclusions from CMS-only inputs", async () => {
    const { ctx, store } = host();
    store.set(findingsKey("/legacy"), { route: "/legacy", findings: [finding("/legacy", "LNK001"), finding("/legacy", "LNK002"), finding("/legacy", "LNK004"), finding("/legacy", "OTHER")] });
    store.set(findingsKey("*"), { route: "*", findings: [{ ...finding("*", "LNK002"), scope: "sitewide" }] });
    expect((await readAllFindings(ctx.kv)).map((f) => f.rule_id)).toEqual(["OTHER"]);
    const { payload } = await handleDataRoute(ctx, { refresh: false, collections: ["pages"], evaluator: returning() });
    expect(payload.findings.map((f) => f.rule_id)).toEqual(["OTHER"]);
    expect(payload.sitewideFindings).toEqual([]);
  });
  it("withholds unobserved native site and page rules in refresh and old records", async () => {
    const subject = item("a", NEW);
    subject.data.body = [];
    const { ctx, store } = host([subject]);
    const tagged = { ...finding("/a", "SCH001"), message: "preset result", aexeo_origin: "content_preset" as const };
    const legacy = { ...finding("/a", "SCH001"), message: "unobserved schema" };
    const evaluator: EvaluatorFn = async () => ({ ok: true, findings: [
      { ...finding("*", "ROB001"), scope: "sitewide" as const },
      legacy, tagged,
    ] });
    await sweep(ctx, evaluator);
    expect(rulesAt(store, "*")).toEqual([]);
    expect(rulesAt(store, "/a")).toEqual(["SCH001"]);
    expect((store.get(findingsKey("/a")) as { findings: Finding[] }).findings[0]?.aexeo_origin).toBe("content_preset");
    store.set(findingsKey("*"), { route: "*", findings: [{ ...finding("*", "ROB001"), scope: "sitewide" }] });
    store.set(findingsKey("/a"), { route: "/a", body_coverage: "complete", findings: [legacy, tagged] });
    const { payload } = await handleDataRoute(ctx, { refresh: false, collections: ["pages"], evaluator });
    expect(payload.sitewideFindings).toEqual([]);
    expect(payload.findings.map((entry) => entry.aexeo_origin)).toEqual(["content_preset"]);
    const panel = JSON.stringify(await renderDocumentPanel(ctx.kv, "/a"));
    expect(panel).toContain("preset result");
    expect(panel).not.toContain("unobserved schema");
  });
  it("replaces old sitewide findings even when the new result is empty", async () => {
    const { ctx, store } = host();
    store.set(findingsKey("*"), { route: "*", findings: [globalFinding] });
    await sweep(ctx, async () => ({ ok: true, findings: [] }));
    expect(store.get(findingsKey("*"))).toEqual({ route: "*", findings: [] });
  });
  it("exposes a failed refresh and hides stale cross-document results in every view", async () => {
    const { ctx, store } = host([item("a", OLD)]);
    store.set(findingsKey("*"), { route: "*", findings: [globalFinding] });
    store.set(findingsKey("/stale"), { route: "/stale", findings: [finding("/stale", "CNT005"), finding("/stale", "OTHER")] });
    await sweep(ctx, async () => ({ ok: false, reason: "network_error", detail: "not reachable" }));
    expect(store.get(findingsKey("*"))).toMatchObject({ findings: [], assessment: { status: "error", reason: "network_error" } });
    expect((await readAllFindings(ctx.kv)).map((f) => f.rule_id)).toEqual(["OTHER"]);
    expect(JSON.stringify(await renderDocumentPanel(ctx.kv, "/stale"))).not.toContain("CNT005");
    expect(JSON.stringify(await renderDocumentPanel(ctx.kv, "/stale"))).toContain("cross-document checks are unavailable");
    expect(JSON.stringify(await renderFindingsPage(ctx.kv, { emptyFindingsText: "empty", emptyScoreText: "empty", refreshFailureVariant: "error", score: async () => null, truthLabel: () => "" }))).toContain("Sitewide checks unavailable");
    const { payload } = await handleDataRoute(ctx, { refresh: false, collections: ["pages"], evaluator: returning() });
    expect(payload.sitewideAssessment).toMatchObject({ status: "error", reason: "network_error" });
    expect(payload.findings.map((f) => f.rule_id)).toEqual(["OTHER"]);
  });
  it("marks site and current page checks unavailable when the evaluator throws", async () => {
    const { ctx, store } = host([item("a", OLD)]);
    store.set(findingsKey("*"), { route: "*", findings: [globalFinding] });
    store.set(findingsKey("/a"), { route: "/a", findings: [finding("/a", "OLD")] });
    const summary = await sweep(ctx, async () => { throw new Error("private draft text"); });
    expect(summary.errors).toEqual(["evaluator_exception: The evaluator failed unexpectedly."]);
    for (const route of ["*", "/a"]) {
      expect(store.get(findingsKey(route))).toMatchObject({ findings: [], assessment: { status: "error", reason: "evaluator_exception" } });
      expect(JSON.stringify(store.get(findingsKey(route)))).not.toContain("private draft text");
    }
  });
  it("continues a refresh after an item adaptation fails and marks its prior findings unavailable", async () => {
    const { ctx, store } = host([item("a", NEW), item("b", NEW), item("c", NEW)]);
    await save(ctx, item("b", OLD), returning("OLD"));
    const events: Array<[string, unknown]> = [];
    ctx.log = { info: (name, value) => events.push([name, value]), warn: () => {}, error: () => {} };
    ctx.content.getPublicUrl = async (_collection, id) => {
      if (id === "b") throw new Error("private draft text");
      return `https://example.com/${id}`;
    };
    const summary = await sweep(ctx, returning("CURRENT"));
    expect(summary.documentsScanned).toBe(2);
    expect(summary.errors).toContain("pages: content adaptation failed");
    expect(rulesAt(store, "/a")).toEqual(["CURRENT"]);
    expect(rulesAt(store, "/c")).toEqual(["CURRENT"]);
    expect(store.get(findingsKey("/b"))).toMatchObject({ findings: [], assessment: { status: "error", reason: "adaptation_failed" } });
    expect(store.get(findingsKey("*"))).toMatchObject({ assessment: { status: "error", reason: "inventory_incomplete" } });
    expect(events).toContainEqual(["aexeo.adaptation_coverage", { failed: 1 }]);
    expect(JSON.stringify({ summary, events, value: store.get(findingsKey("/b")) })).not.toContain("private draft text");
  });
  it("does not let an older in-flight evaluation restore findings after refresh adaptation fails", async () => {
    const { ctx, store } = host([item("b", NEW)]);
    const slow = gated("STALE");
    const pending = save(ctx, item("b", OLD), slow.evaluator);
    await new Promise((resolve) => setTimeout(resolve));
    ctx.content.getPublicUrl = async () => { throw new Error("unavailable"); };
    await sweep(ctx, returning());
    slow.release();
    await pending;
    expect(store.get(findingsKey("/b"))).toMatchObject({ findings: [], assessment: { reason: "adaptation_failed" } });
    expect(store.get(documentKey("/b"))).toMatchObject({ meta: { adaptationFailed: true, updatedAt: NEW } });
  });
  it("does not replace a save that finishes while adaptation is failing", async () => {
    const { ctx, store } = host([item("b", OLD)]);
    await save(ctx, item("b", OLD), returning("OLD"));
    let release = (): void => {};
    let entered = (): void => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    let first = true;
    ctx.content.getPublicUrl = async (_collection, id) => {
      if (first) { first = false; entered(); await gate; throw new Error("unavailable"); }
      return `https://example.com/${id}`;
    };
    const pending = sweep(ctx, returning());
    await started;
    await save(ctx, item("b", NEW), returning("CURRENT"));
    release();
    await pending;
    expect(rulesAt(store, "/b")).toEqual(["CURRENT"]);
  });
  it("preserves a newer stored revision when an older listed item fails adaptation", async () => {
    const { ctx, store } = host([item("b", OLD)]);
    await save(ctx, item("b", NEW), returning("CURRENT"));
    ctx.content.getPublicUrl = async () => { throw new Error("unavailable"); };
    await sweep(ctx, returning());
    expect(rulesAt(store, "/b")).toEqual(["CURRENT"]);
  });
  it("does not emit graph or global conclusions from an incomplete listing", async () => {
    const { ctx, store } = host();
    ctx.content.list = async () => { throw new Error("list unavailable"); };
    const result = await sweep(ctx, async () => ({ ok: true, findings: [globalFinding, finding("/old", "LNK002")] }));
    expect(result.errors).toHaveLength(1);
    expect(store.get(findingsKey("*"))).toMatchObject({ findings: [], assessment: { reason: "inventory_incomplete" } });
    expect(rulesAt(store, "/old")).toBeUndefined();
  });
  it("skips repeat prefix scans on partial inventory but still protects each changed route", async () => {
    const { ctx, store } = host();
    const rows = [item("a", OLD), item("b", OLD)];
    ctx.content.list = async () => ({ items: rows, hasMore: true });
    const lists = vi.spyOn(ctx.kv, "list");
    const result = await sweep(ctx, async () => {
      store.set(documentKey("/a"), { document: { route: "/a", title: "Newer" }, meta: { collection: "pages", id: "a", updatedAt: NEW } });
      store.set(findingsKey("/a"), { findings: [finding("/a", "NEWER")] });
      return { ok: true, findings: [globalFinding, finding("/a", "OLD"), finding("/b", "LOCAL")] };
    });
    expect(lists.mock.calls).toEqual([["document:"], ["findings:"]]);
    expect(result.errors).toHaveLength(1);
    expect(rulesAt(store, "/a")).toEqual(["NEWER"]);
    expect(rulesAt(store, "/b")).toEqual(["LOCAL"]);
    expect(store.get(findingsKey("*"))).toMatchObject({ findings: [], assessment: { reason: "inventory_incomplete" } });
  });

  it("emits aggregate sitewide coverage without document identifiers", async () => {
    const { ctx } = host([item("private-route", OLD)]);
    const events: Array<[string, unknown]> = [];
    ctx.log = { info: (name, data) => events.push([name, data]), warn: () => {}, error: () => {} };
    await sweep(ctx, returning());
    expect(events.find(([name]) => name === "aexeo.sitewide_coverage")).toEqual(["aexeo.sitewide_coverage", { status: "body_incomplete" }]);
    expect(JSON.stringify(events)).not.toContain("private-route");
  });
  it.each(["save", "delete", "create"])("withholds cross-document results after a concurrent %s", async (change) => {
    const subject = item("a", OLD);
    subject.data.content = [];
    const { ctx, store } = host([subject]);
    const global = { ...finding("*", "GLOBAL"), scope: "sitewide" as const };
    const result = await sweep(ctx, async () => {
      if (change === "save") {
        const updated = item("a", NEW, "changed");
        updated.data.content = [];
        await save(ctx, updated, returning("NEW"));
      } else if (change === "delete") {
        await handleAfterDelete({ id: "a", collection: "pages", permanent: true }, ctx);
      } else {
        const created = item("new", NEW);
        created.data.content = [];
        await save(ctx, created, returning("NEW"));
      }
      return { ok: true, findings: [global, finding("/a", "CNT005"), finding("/a", "OTHER")] };
    });
    expect(result.errors.join(" ")).toContain("changed during refresh");
    expect(store.get(findingsKey("*"))).toMatchObject({ findings: [], assessment: { reason: "changed_during_refresh" } });
    expect(rulesAt(store, "/a") ?? []).not.toContain("CNT005");
    if (change === "save") expect(rulesAt(store, "/a")).toEqual(["NEW"]);
    if (change === "delete") expect(store.has(documentKey("/a"))).toBe(false);
    if (change === "create") expect(rulesAt(store, "/new")).toEqual(["NEW"]);
  });
  it("still clears stale records when the inventory is stable", async () => {
    const { ctx, store } = host([]);
    await save(ctx, item("old", OLD), returning("OLD"));
    const result = await sweep(ctx, returning());
    expect(result.errors).toEqual([]);
    expect(store.has(documentKey("/old"))).toBe(false);
    expect(store.get(findingsKey("*"))).toEqual({ route: "*", findings: [] });
  });
  it("does not expose a collection listing exception and continues other collections", async () => {
    const { ctx, store } = host();
    const secret = "private-token-and-content";
    const events: Array<[string, unknown]> = [];
    ctx.log = { info: (name, data) => events.push([name, data]), warn: () => {}, error: () => {} };
    ctx.content.list = async (collection) => {
      if (collection === "posts") throw new Error(secret);
      return { items: [item("safe", OLD)], hasMore: false };
    };
    const result = await evaluateAndPersistAll(ctx, { collections: ["posts", "pages"], evaluator: returning("LOCAL") });
    expect(result.errors).toContain("posts: content listing failed");
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(JSON.stringify([...store.values()])).not.toContain(secret);
    expect(events.find(([name]) => name === "aexeo.cms_listing")).toEqual(["aexeo.cms_listing", {
      collections: 2, read_failures: 1, invalid_responses: 0, invalid_items: 0, pagination_failures: 0,
    }]);
    expect(JSON.stringify(events)).not.toContain(secret);
    expect(rulesAt(store, "/safe")).toEqual(["LOCAL"]);
    expect(store.get(findingsKey("*"))).toMatchObject({ assessment: { reason: "inventory_incomplete" } });
  });
  it("treats malformed listing responses and records as incomplete", async () => {
    for (const response of [{ items: [], hasMore: undefined }, { items: [null], hasMore: false }]) {
      const { ctx, store } = host();
      await save(ctx, item("old", OLD), returning("OLD"));
      ctx.content.list = async () => response as never;
      const result = await sweep(ctx, returning());
      expect(result.errors.length).toBeGreaterThan(0);
      expect(store.has(documentKey("/old"))).toBe(true);
      expect(store.get(findingsKey("*"))).toMatchObject({ assessment: { reason: "inventory_incomplete" } });
    }
  });
  it("marks missing or repeated pagination cursors incomplete", async () => {
    for (const cursor of [undefined, "repeat"]) {
      const { ctx, store } = host();
      ctx.content.list = async () => ({ items: [], hasMore: true, ...(cursor === undefined ? {} : { cursor }) });
      const result = await sweep(ctx, returning());
      expect(result.errors.join(" ")).toContain("incomplete pagination");
      expect(store.get(findingsKey("*"))).toMatchObject({ assessment: { reason: "inventory_incomplete" } });
    }
  });
  it("withholds rendered duplicate-page findings even when CMS bodies are complete", async () => {
    const partial = item("a", OLD);
    const { ctx, store } = host([partial]);
    const evaluator: EvaluatorFn = async () => ({ ok: true, findings: [globalFinding, finding("/a", "CNT005"), finding("/a", "OTHER")] });
    await sweep(ctx, evaluator);
    expect(rulesAt(store, "/a")).toEqual(["OTHER"]);
    expect(store.get(findingsKey("*"))).toMatchObject({ findings: [], assessment: { reason: "body_incomplete" } });
    partial.data.content = [];
    await sweep(ctx, evaluator);
    expect(rulesAt(store, "/a")).toEqual(["OTHER"]);
    expect(rulesAt(store, "*")).toEqual(["GLOBAL"]);
    expect((store.get(findingsKey("*")) as { assessment?: unknown }).assessment).toBeUndefined();
  });
});

describe("fragment assessment lifecycle", () => {
  it("keeps fragment sources aligned when a refresh removes colliding routes", async () => {
    const first = item("first", OLD);
    const duplicate = item("duplicate", OLD);
    const survivor = item("survivor", OLD);
    const { ctx } = host([first, duplicate, survivor]);
    ctx.content.getPublicUrl = async (_collection, id) => `https://example.com/${id === "survivor" ? id : "collision"}`;
    const seen: string[] = [];
    const evaluator: EvaluatorFn = async (documents, context) => {
      expect(documents.map((document) => document.route)).toEqual(["/survivor"]);
      seen.push(...(context?.sourceItems ?? []).map((source) => source?.id ?? "missing"));
      return { ok: true, findings: [] };
    };
    evaluator.captureSourceItem = (source) => structuredClone(source);
    await evaluateAndPersistAll(ctx, { collections: ["pages"], evaluator });
    expect(seen).toEqual(["survivor"]);
  });

  it("renders independent fragment status and clears it after an evaluation error", async () => {
    const { ctx } = host();
    const evaluator: EvaluatorFn = async () => ({ ok: true, findings: [], fragments: {
      "/a": [{ field: "intro", preset: "fragment", status: "not_checked", reason: "fragment_field_unavailable" }],
    } });
    await save(ctx, item("a", OLD), evaluator);
    expect(JSON.stringify(await renderDocumentPanel(ctx.kv, "/a"))).toContain("Fragment intro: not checked (fragment_field_unavailable)");
    await save(ctx, item("a", NEW), async () => ({ ok: false, reason: "unavailable", detail: "test" }));
    expect(JSON.stringify(await renderDocumentPanel(ctx.kv, "/a"))).not.toContain("Fragment intro");
  });

  it("captures the source before a slow host URL lookup", async () => {
    const { ctx } = host();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    ctx.content.getPublicUrl = async () => { await gate; return "https://example.com/a"; };
    const source = item("a", OLD, "first");
    let seen: unknown;
    const evaluator: EvaluatorFn = async (_documents, context) => {
      seen = context?.sourceItems?.[0]?.data.title;
      return { ok: true, findings: [] };
    };
    evaluator.captureSourceItem = (value) => structuredClone(value);
    const pending = save(ctx, source, evaluator);
    source.data.title = "changed";
    release();
    await pending;
    expect(seen).toBe("first");
  });
});

describe("stored record boundaries", () => {
  it("keeps legacy documents and unknown fields and excludes malformed documents and metadata", async () => {
    const { ctx, store } = host();
    const legacy = { route: "/legacy", title: "Title", vendor: { extra: 1 } };
    store.set(documentKey("/legacy"), legacy);
    store.set(documentKey("/bad"), { route: "/bad", title: 7 });
    store.set(documentKey("/wrapped"), {
      document: { route: "/wrapped", title: "Wrapped" },
      meta: { id: 8, collection: "pages" },
    });
    const records = await readAllStoredDocuments(ctx.kv);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ document: legacy, meta: { id: "/legacy", collection: "" } });
  });

  it("distinguishes a missing assessment from a malformed evaluation", async () => {
    const { ctx, store } = host();
    expect(await readAssessment(ctx.kv, "/a")).toBeUndefined();
    for (const bad of [
      { findings: [false] },
      { findings: [], assessment: { status: "evaluated", preset: "article", gates: {} } },
      { findings: [], fragments: [{ status: "evaluated", report: null }] },
      { findings: [], metadata_coverage: { observed_fields: true } },
    ]) {
      store.set(findingsKey("/a"), { route: "/a", ...bad });
      expect(await readAssessment(ctx.kv, "/a")).toMatchObject({ status: "error", reason: "invalid_stored_record" });
    }
  });

  it("rejects malformed nested block fields before adaptation", async () => {
    const { ctx } = host();
    const invalid = { card: [{ kind: "repeat", field: "items", fields: [{ kind: "heading", field: "label", level: 7 }] }] };
    ctx.settings = { get: async <T>() => JSON.stringify(invalid) as T, set: async () => {} };
    expect(await readSandboxBlockMappings(ctx)).toBeUndefined();
  });
});
