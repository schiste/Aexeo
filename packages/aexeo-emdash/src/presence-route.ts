// The presence diagnostic reads stored observations on "data". Only an
// explicit "refresh" may contact the five public sources. Freshness affects
// the displayed state, never whether a request is sent.

import { PluginRouteError } from "emdash";

import { withKvWrite } from "./kv-write.js";
import type { KvNamespace, SandboxCtx } from "./plugin.js";
import { readStoredFacts } from "./plugin.js";
import {
  type EntityInput,
  type SourceResult,
  checkAllSources,
  entityFromManifest,
} from "./presence-check.js";
import { isSourceResult } from "./presence-schema.js";
import { isObject } from "./json.js";

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const UNREACHABLE_TTL_MS = 15 * 60 * 1000;

// One slot per host namespace. The unversioned record only identified
// the name, so it cannot establish which domain or aliases were checked.
const PRESENCE_KEY = "presence:current";
const CACHE_VERSION = 1;

interface PresenceCachePayload {
  version: typeof CACHE_VERSION;
  input: string;
  results: SourceResult[];
  generatedAt: string;
}

interface Refresh {
  entity: EntityInput;
  input: string;
  previous: string;
  result?: Promise<PresencePayload>;
}

// Keep only the current generation. Even if the entity changes back,
// an earlier generation may neither accept joiners nor publish results.
const pending = new WeakMap<KvNamespace, Refresh>();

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
  return isObject(value) && value.version === CACHE_VERSION &&
    typeof value.input === "string" && typeof value.generatedAt === "string" &&
    Array.isArray(value.results) && value.results.every(isSourceResult);
}

export async function handlePresenceRoute(
  ctx: RouteContext,
): Promise<unknown> {
  const body = isObject(ctx.input) ? ctx.input : {};
  // Neither a shared refresh nor a host returning references from KV
  // should let an editor mutate another editor's response.
  switch (body.kind) {
    case "data":
      return structuredClone(await handleData(ctx.kv));
    case "refresh":
      return structuredClone(await handleRefresh(ctx.kv));
    default:
      throw PluginRouteError.badRequest(
        `unknown presence route kind: ${String(body.kind)}`,
      );
  }
}

async function handleData(kv: KvNamespace): Promise<PresencePayload> {
  const manifest = await readStoredFacts(kv);
  const entity = entityFromManifest(manifest);
  if (!entity) return missingEntity(manifest);
  return cachedPresence(await kv.get<unknown>(PRESENCE_KEY), entity);
}

function cachedPresence(cached: unknown, entity: EntityInput): PresencePayload {
  if (!isPresenceCache(cached) || cached.input !== JSON.stringify(entity)) {
    return payload("empty", [], null, entity.name);
  }
  const now = Date.now();
  const ageMs = now - Date.parse(cached.generatedAt);
  if (!Number.isFinite(ageMs) || ageMs < 0 ||
      cached.results.some(result => Date.parse(result.checkedAt) > now)) {
    return payload("empty", [], null, entity.name);
  }
  const ttl = cached.results.some(result => result.status === "unreachable")
    ? UNREACHABLE_TTL_MS : CACHE_TTL_MS;
  return payload(ageMs >= ttl ? "stale" : "fresh", cached.results, cached.generatedAt, entity.name, ageMs);
}

async function handleRefresh(kv: KvNamespace): Promise<PresencePayload> {
  // Order snapshot selection with commits. Always release the write queue
  // before starting or waiting for the external checks.
  const batch = await withKvWrite(kv, () => planRefresh(kv));
  if ("state" in batch) return batch;
  // Even an immediate rejection belongs to callers already queued to
  // select this generation. Release it before the callers can retry.
  batch.result ??= runRefresh(kv, batch).finally(() =>
    withKvWrite(kv, async () => {
      if (pending.get(kv) === batch) pending.delete(kv);
    }),
  );
  return batch.result;
}

async function planRefresh(kv: KvNamespace): Promise<Refresh | PresencePayload> {
  const manifest = await readStoredFacts(kv);
  const entity = entityFromManifest(manifest);
  if (!entity) {
    pending.delete(kv);
    return missingEntity(manifest);
  }
  // Snapshot aliases as well as the scalar fields before crossing the
  // host boundary. entityFromManifest projects fields in a fixed order.
  const snapshot = structuredClone(entity);
  const input = JSON.stringify(snapshot);
  const previous = JSON.stringify(await kv.get<unknown>(PRESENCE_KEY));
  const active = pending.get(kv);
  if (active?.input === input && active.previous === previous) return active;
  const batch = { entity: snapshot, input, previous };
  pending.set(kv, batch);
  return batch;
}

async function runRefresh(kv: KvNamespace, batch: Refresh): Promise<PresencePayload> {
  const results = await checkAllSources(batch.entity);
  const generatedAt = new Date().toISOString();
  return withKvWrite(kv, async () => {
    const [facts, cached] = await Promise.all([
      readStoredFacts(kv), kv.get<unknown>(PRESENCE_KEY),
    ]);
    const current = entityFromManifest(facts);
    if (!current) return missingEntity(facts);
    if (JSON.stringify(current) !== batch.input) return payload("empty", [], null, current.name);
    // Independent clients do not share the queue or pending generation.
    // The host offers no atomic compare-and-set after these reads.
    if (pending.get(kv) !== batch || JSON.stringify(cached) !== batch.previous) {
      return cachedPresence(cached, current);
    }
    const next: PresenceCachePayload = { version: CACHE_VERSION, input: batch.input, results, generatedAt };
    await kv.set(PRESENCE_KEY, next);
    return payload("fresh", results, generatedAt, current.name);
  });
}

function missingEntity(manifest: unknown): PresencePayload {
  return payload(manifest === null ? "no_manifest" : "no_organization", [], null, null);
}

function payload(
  state: PresencePayload["state"],
  results: SourceResult[],
  generatedAt: string | null,
  entityName: string | null,
  ageMs = 0,
): PresencePayload {
  const ageMinutes = generatedAt === null ? null : Math.floor(ageMs / 60_000);
  return { state, results, generatedAt, entityName, ageMinutes };
}
