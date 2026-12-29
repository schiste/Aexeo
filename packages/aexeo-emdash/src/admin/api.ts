import { isObject, readJson } from "../json.js";

// The host always wraps route results. Never accept a data field on a failed
// request, even when a proxy returned an otherwise plausible success payload.
export async function readData<T>(
  response: Response,
  guard: (value: unknown) => value is T,
): Promise<T> {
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
