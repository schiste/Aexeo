// JSON.parse and some fetch implementations return any. Keep that type
// inside this adapter so callers must narrow each payload before use.
export function parseJson(text: string): unknown {
  return JSON.parse(text);
}

export async function readJson(response: { json(): Promise<unknown> }): Promise<unknown> {
  return response.json();
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
