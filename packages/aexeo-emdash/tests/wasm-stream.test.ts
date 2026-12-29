import { afterEach, describe, expect, it, vi } from "vitest";

import { fetchAndCompileWasm } from "../src/wasm-stream.js";

describe("HTTP WASM fallback", () => {
  const url = new URL("https://example.test/bridge.wasm");
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("cancels a rejected response while preserving the original compiler error", async () => {
    const cancel = vi.fn(async () => { throw new Error("cancel failed"); });
    const response = new Response(new ReadableStream({ cancel }), { status: 503 });
    const failure = new TypeError("Unexpected response status");
    const compileStreaming = vi.fn().mockRejectedValue(failure);
    vi.stubGlobal("WebAssembly", { compileStreaming });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));

    await expect(fetchAndCompileWasm(url)).rejects.toBe(failure);
    expect(compileStreaming).toHaveBeenCalledWith(response);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("leaves a body already consumed by the compiler alone", async () => {
    const response = new Response("invalid binary");
    if (!response.body) throw new Error("Missing test stream");
    const cancel = vi.spyOn(response.body, "cancel");
    const failure = new Error("Invalid WASM");
    vi.stubGlobal("WebAssembly", {
      async compileStreaming(source: Response) {
        await source.arrayBuffer();
        throw failure;
      },
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));

    await expect(fetchAndCompileWasm(url)).rejects.toBe(failure);
    expect(response.bodyUsed).toBe(true);
    expect(cancel).not.toHaveBeenCalled();
  });
});
