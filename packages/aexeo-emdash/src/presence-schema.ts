import { isObject } from "./json.js";
import type { SourceResult } from "./presence-check.js";

export function webUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password;
  } catch {
    return false;
  }
}

export function isSourceResult(value: unknown): value is SourceResult {
  return isObject(value) && typeof value.source === "string" &&
    (value.status === "found" || value.status === "not_found" ||
      value.status === "unreachable" || value.status === "skipped") &&
    typeof value.checkedAt === "string" && Number.isFinite(Date.parse(value.checkedAt)) &&
    (value.url === undefined || webUrl(value.url)) &&
    [value.label, value.extra, value.error].every((field) => field === undefined || typeof field === "string");
}
