import { isObject, parseJson } from "../../aexeo-emdash/src/worker-contract.js";

export interface ContentGateProvider {
  fetch(input: string, init: RequestInit): Promise<Response>;
}

const MAX_PROVIDER_BYTES = 2 * 1024 * 1024;
const PROVIDER_TIMEOUT_MS = 5000;

export async function providerResults(provider: ContentGateProvider, input: unknown, preset: string, collection: string | undefined): Promise<string> {
  if (!isObject(input)) throw new Error("invalid content projection");
  const response = await provider.fetch("https://content-gate.internal/evaluate", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ input, preset, collection: collection ?? null }),
    signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
  });
  if (!response.ok || Number(response.headers.get("content-length") ?? 0) > MAX_PROVIDER_BYTES) {
    // A provider can reject or stall cancellation. Preserve the original error.
    void response.body?.cancel().catch(() => console.warn("Could not cancel provider response stream"));
    if (!response.ok) throw new Error(`content gate provider returned HTTP ${response.status}`);
    throw new Error("content gate provider response too large");
  }
  if (!response.body) throw new Error("content gate provider returned an empty response");
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  const reader = response.body.getReader();
  try {
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- Stop the response stream as soon as the cumulative byte budget is exceeded.
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_PROVIDER_BYTES) {
        void reader.cancel().catch(() => console.warn("Could not cancel provider response stream"));
        throw new Error("content gate provider response too large");
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  text += decoder.decode();
  let parsed: unknown;
  try { parsed = parseJson(text); } catch (cause) { throw new Error("content gate provider returned invalid JSON", { cause }); }
  if (!Array.isArray(parsed)) throw new Error("content gate provider must return an array");
  return text;
}
