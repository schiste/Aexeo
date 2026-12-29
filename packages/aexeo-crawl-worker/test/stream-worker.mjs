// Keep the streams inside workerd so the tests can inspect their locks and
// cancellation counts without crossing a service binding.
import worker from "../src/worker.ts";
import { providerResults } from "../src/content-gate-provider.ts";

export default {
  async fetch(request) {
    const { target, mode } = await request.json();
    const provider = target === "provider";
    const limit = (provider ? 2 : 8) * 1024 * 1024;
    let cancellations = 0;
    const body = new ReadableStream({
      start(controller) {
        if (mode === "complete") {
          controller.enqueue(new TextEncoder().encode(provider ? "[]" : '{"documents":[]}'));
          controller.close();
        } else if (mode === "failed") {
          controller.error(new Error("read failed"));
        } else if (mode === "streamed") {
          controller.enqueue(new Uint8Array(limit + 1));
        }
      },
      cancel() {
        cancellations++;
        if (mode === "declared") return new Promise(() => {});
        return Promise.reject(new Error("cancel failed"));
      },
    });
    const headers = new Headers();
    if (mode === "declared") headers.set("content-length", String(limit + 1));
    let result;
    try {
      if (provider) {
        const response = new Response(body, { headers, status: mode === "http" ? 503 : 200 });
        result = await providerResults({ fetch: async () => response }, {}, "custom");
      } else {
        const token = "t".repeat(64);
        headers.set("authorization", `Bearer ${token}`);
        const input = new Request("https://worker.test/evaluate", { method: "POST", headers, body });
        const response = await worker.fetch(input, { EVAL_TOKEN: token });
        result = { status: response.status, error: (await response.json()).error };
      }
    } catch (error) {
      result = error.message;
    }
    return Response.json({ result, cancellations, locked: body.locked });
  },
};
