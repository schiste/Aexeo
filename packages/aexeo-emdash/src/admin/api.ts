import { isObject, readJson } from "../json.js";
import { cancelUnusedBody } from "../response-body.js";
import { isFindingsData, isRefreshData } from "./findings-data.js";

type AdminRoute =
  | "data" | "refresh" | "facts" | "presence"
  | "audit-revision" | "get-revision-audit"
  | "set-revision-review" | "get-revision-review" | "get-revision-review-history";

export async function post<T>(
  route: AdminRoute,
  input: object,
  guard: (value: unknown) => value is T,
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch(`/_emdash/api/plugins/aexeo-emdash/${route}`, {
    method: "POST",
    // EmDash requires this CSRF header for every private plugin POST.
    headers: { "Content-Type": "application/json", "X-EmDash-Request": "1" },
    body: JSON.stringify(input),
    ...(signal === undefined ? {} : { signal }),
  });
  return readData(response, guard);
}

export function loadFindings(signal?: AbortSignal) {
  return post("data", {}, isFindingsData, signal);
}

export function refreshFindings(signal?: AbortSignal) {
  return post("refresh", {}, isRefreshData, signal);
}

// The host always wraps route results. Never accept a data field on a failed
// request, even when a proxy returned an otherwise plausible success payload.
export async function readData<T>(
  response: Response,
  guard: (value: unknown) => value is T,
): Promise<T> {
  // Server exceptions and proxy HTML can contain infrastructure details.
  if (response.status >= 500) {
    void cancelUnusedBody(response);
    throw new Error(`Invalid response (HTTP ${response.status})`);
  }
  const body = await readJson(response);
  if (isObject(body) && isObject(body.error) && typeof body.error.message === "string") {
    const prefix = typeof body.error.code === "string" ? `${body.error.code}: ` : "";
    throw new Error(prefix + body.error.message);
  }
  if (!response.ok || !isObject(body) || body.error !== undefined) {
    throw new Error(`Invalid response (HTTP ${response.status})`);
  }
  if (body.data === undefined) throw new Error(`Empty response (HTTP ${response.status})`);
  if (!guard(body.data)) throw new Error(`Invalid response data (HTTP ${response.status})`);
  return body.data;
}
