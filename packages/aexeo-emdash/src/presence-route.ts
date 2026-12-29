// HTTP route for the /entity-legitimacy admin page's presence
// diagnostic. Wraps presence-check.ts with KV caching + the
// data/refresh kind multiplexing pattern other plugin routes use.
//
// Two operations:
//
//   { kind: "data" }     — return cached results (or empty if none)
//   { kind: "refresh" }  — re-run all five source checks against
//                          the currently stored truth manifest,
//                          persist the new results, and return them
//
// Cache TTL is 24h. The five APIs we hit (Wikipedia, Wikidata,
// GitHub, RDAP, Common Crawl) are free + unauthenticated. The cache
// is the rate-limit backstop: per-host the page generates at most
// one batch of five fetches per day, plus whatever manual Refreshes
// editors trigger. GitHub's 60/hr unauth limit is the binding
// constraint and a 24h cache leaves it plenty of headroom even with
// liberal manual refreshing.

import { PluginRouteError } from "emdash";

import { withKvWrite } from "./kv-write.js";
import type { KvNamespace, SandboxCtx } from "./plugin.js";
import { readStoredFacts } from "./plugin.js";
import {
  type SourceResult,
  checkAllSources,
  entityFromManifest,
} from "./presence-check.js";
import { isSourceResult } from "./presence-schema.js";
import { isObject } from "./json.js";

// 24h, in ms. The "freshness" the editor sees in the UI is computed
// from each result's checkedAt timestamp; this constant is just the
// auto-refresh threshold the data path applies.
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

// Single canonical KV slot. Distinct from facts:current (the truth
// manifest itself) so mutating one doesn't invalidate the other.
const PRESENCE_KEY = "presence:current";
const latestRefresh = new WeakMap<KvNamespace, symbol>();

interface PresenceCachePayload {
  results: SourceResult[];
  // ISO of the most recent batch run; used as the freshness anchor.
  // Individual results carry their own checkedAt for cases where a
  // partial-refresh path lands later.
  generatedAt: string;
  // Mirror of the entity we ran the checks against — lets the UI
  // show "checked against X" and detect manifest drift.
  entityName: string;
}

// The on-the-wire payload after emdash's route registry wraps the
// handler return as `{ data: <PresencePayload> }`. The handler
// itself returns the raw payload (no extra `{ data: ... }` wrap)
// per the route-handler contract — see facts-route.ts for the
// double-wrap bug that motivated this convention.
interface PresencePayload {
  state: "no_manifest" | "no_organization" | "fresh" | "stale" | "empty";
  results: SourceResult[];
  generatedAt: string | null;
  entityName: string | null;
  ageMinutes: number | null;
}

interface RouteContext extends SandboxCtx {
  input?: unknown;
}

function isPresenceCache(value: unknown): value is PresenceCachePayload {
  return isObject(value) && typeof value.entityName === "string" &&
    typeof value.generatedAt === "string" && ageMillis(value.generatedAt) !== null &&
    Array.isArray(value.results) && value.results.every(isSourceResult);
}

export async function handlePresenceRoute(
  ctx: RouteContext,
): Promise<unknown> {
  const body = isObject(ctx.input) ? ctx.input : {};
  switch (body.kind) {
    case "data":
      return await handleData(ctx);
    case "refresh":
      return await handleRefresh(ctx);
    default:
      throw PluginRouteError.badRequest(
        `unknown presence route kind: ${String(body.kind)}`,
      );
  }
}

async function handleData(ctx: SandboxCtx): Promise<PresencePayload> {
  const manifest = await readStoredFacts(ctx.kv);
  if (manifest === null) {
    return payload("no_manifest", [], null, null);
  }
  const entity = entityFromManifest(manifest);
  if (entity === null) {
    return payload("no_organization", [], null, null);
  }

  return cachedPresence(await ctx.kv.get<unknown>(PRESENCE_KEY), entity.name);
}

function cachedPresence(cached: unknown, name: string): PresencePayload {
  if (!isPresenceCache(cached) || cached.entityName !== name) {
    return payload("empty", [], null, name);
  }
  const ageMs = ageMillis(cached.generatedAt);
  const state =
    ageMs !== null && ageMs > CACHE_TTL_MS ? "stale" : "fresh";
  return payload(state, cached.results, cached.generatedAt, name);
}

async function handleRefresh(
  ctx: SandboxCtx,
): Promise<PresencePayload> {
  const attempt = Symbol();
  latestRefresh.set(ctx.kv, attempt);
  const manifest = await readStoredFacts(ctx.kv);
  if (manifest === null) {
    return payload("no_manifest", [], null, null);
  }
  const entity = entityFromManifest(manifest);
  if (entity === null) {
    return payload("no_organization", [], null, null);
  }
  // Source checks depend on the website and aliases as well as the name.
  const input = JSON.stringify(entity);
  const previous = JSON.stringify(await ctx.kv.get<unknown>(PRESENCE_KEY));
  const results = await checkAllSources(entity);
  const generatedAt = new Date().toISOString();
  return withKvWrite(ctx.kv, async () => {
    const [facts, cached] = await Promise.all([
      readStoredFacts(ctx.kv), ctx.kv.get<unknown>(PRESENCE_KEY),
    ]);
    if (facts === null) return payload("no_manifest", [], null, null);
    const current = entityFromManifest(facts);
    if (!current) return payload("no_organization", [], null, null);
    if (JSON.stringify(current) !== input) return payload("empty", [], null, current.name);
    // Compare the stored value too. Independent KV clients do not share
    // this namespace object's queue or attempt identifiers.
    if (latestRefresh.get(ctx.kv) !== attempt || JSON.stringify(cached) !== previous) {
      return cachedPresence(cached, current.name);
    }
    const next: PresenceCachePayload = { results, generatedAt, entityName: current.name };
    await ctx.kv.set(PRESENCE_KEY, next);
    return payload("fresh", results, generatedAt, current.name);
  });
}

function payload(
  state: PresencePayload["state"],
  results: SourceResult[],
  generatedAt: string | null,
  entityName: string | null,
): PresencePayload {
  const ageMinutes =
    generatedAt === null
      ? null
      : Math.max(0, Math.floor((ageMillis(generatedAt) ?? 0) / 60_000));
  return { state, results, generatedAt, entityName, ageMinutes };
}

function ageMillis(iso: string): number | null {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  return Date.now() - t;
}
