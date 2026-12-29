import { isObject } from "./json.js";

// True when `revision` is known to predate `other`. Entries stored before
// revisions were recorded have none, and nothing can be said about them.
export function isOlderRevision(
  revision: string | undefined,
  other: string | undefined,
): boolean {
  if (revision === undefined || other === undefined) return false;
  return Date.parse(revision) < Date.parse(other);
}

// Ownership conflicts live in findings, independently of document revisions.
// Retain the exact marker that a covering refresh is allowed to replace.
export interface RouteCollision {
  collections: string[] | null;
  snapshot: string;
}

export function parseRouteCollision(value: unknown): RouteCollision | null {
  if (!isObject(value) || !isObject(value.assessment)) return null;
  if (value.assessment.status !== "error" || value.assessment.reason !== "route_collision") return null;
  const owners = value.collision_collections;
  const collections = Array.isArray(owners) && owners.length > 0 &&
    owners.every(owner => typeof owner === "string" && owner.length > 0) ? owners : null;
  return { snapshot: JSON.stringify(value), collections };
}

export function collisionIndex(entries: readonly { key: string; value: unknown }[]): Map<string, RouteCollision> {
  const collisions = new Map<string, RouteCollision>();
  for (const entry of entries) {
    const collision = parseRouteCollision(entry.value);
    if (collision) collisions.set(entry.key.slice("findings:".length), collision);
  }
  return collisions;
}

export function coversOwners(collision: RouteCollision, collections: ReadonlySet<string>): boolean {
  return collision.collections !== null && collision.collections.every(collection => collections.has(collection));
}
