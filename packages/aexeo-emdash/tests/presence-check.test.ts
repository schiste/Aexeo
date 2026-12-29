import { afterEach, describe, expect, it, vi } from "vitest";

import { checkAllSources, type SourceResult } from "../src/presence-check.js";

const COLLINFO_URL = "https://index.commoncrawl.org/collinfo.json";

describe("presence response lifetimes", () => {
  const entity = { name: "Aeptus", website: "https://www.aeptus.com" };
  afterEach(() => { vi.useRealTimers(); });

  it.each(["listing", "CDX"])("bounds stalled JSON and Common Crawl %s reads from request start", async stage => {
    vi.useFakeTimers();
    const stalled: Response[] = [];
    const aborted = vi.fn();
    const fetcher: typeof fetch = async (input, init) => {
      const signal = init?.signal;
      if (!signal) throw new Error("Missing request signal");
      await new Promise(resolve => setTimeout(resolve, 1_000));
      if (String(input) === COLLINFO_URL && stage === "CDX") {
        return Response.json([{ id: "CC-MAIN-2099-01" }]);
      }
      const response = new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("{"));
          signal.addEventListener("abort", () => {
            aborted();
            controller.error(signal.reason);
          });
        },
      }));
      stalled.push(response);
      return response;
    };

    const pending = checkAllSources(entity, fetcher);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(stalled).toHaveLength(5);
    expect(stalled.every(response => response.bodyUsed)).toBe(true);
    expect(aborted).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    if (stage === "CDX") {
      // The index lookup starts after the listing finishes at t=1s.
      expect(aborted).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(aborted).toHaveBeenCalledTimes(5);
    const results = await pending;
    for (const result of results) {
      expect(result).toMatchObject({ status: "unreachable", error: "timeout (>5s)" });
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([403, 404, 429, 503])("cancels HTTP %i bodies without reading them or losing status", async status => {
    vi.useFakeTimers();
    const cancel = vi.fn(async () => { throw new Error("private cancellation detail"); });
    const fetcher: typeof fetch = async input => {
      if (String(input) === COLLINFO_URL && status === 404) {
        return Response.json([{ id: "CC-MAIN-2099-01" }]);
      }
      return new Response(new ReadableStream({ cancel }), { status });
    };
    const results = await checkAllSources(entity, fetcher);
    expect(cancel).toHaveBeenCalledTimes(5);
    expect(vi.getTimerCount()).toBe(0);
    for (const result of results) {
      if (status === 404 && ["github", "rdap", "common_crawl"].includes(result.source)) {
        expect(result.status).toBe("not_found");
      } else {
        const limited = result.source === "github" && (status === 403 || status === 429);
        expect(result).toMatchObject({
          status: "unreachable",
          error: limited ? "rate-limited (try Refresh later)" : `HTTP ${status}`,
        });
      }
    }
  });
});

async function commonCrawlResult(
  collinfo: () => Response,
  seen: string[] = [],
): Promise<SourceResult> {
  const fetcher = (async (input: RequestInfo | URL) => {
    const url = String(input);
    seen.push(url);
    if (url === COLLINFO_URL) return collinfo();
    if (url.includes("CC-MAIN-2099-01-index")) {
      return new Response('{"timestamp":"20990101000000"}');
    }
    return new Response("", { status: 404 });
  }) as typeof fetch;
  const results = await checkAllSources(
    { name: "Aeptus", website: "https://www.aeptus.com" },
    fetcher,
  );
  return results.find((result) => result.source === "common_crawl")!;
}

describe("Common Crawl presence check", () => {
  it("searches the newest listed index, wherever the listing puts it", async () => {
    const seen: string[] = [];
    const result = await commonCrawlResult(
      () =>
        Response.json([
          { id: "CC-MAIN-2026-15" },
          { id: "CC-MAIN-2099-01" },
          { id: "../evil" },
        ]),
      seen,
    );
    expect(result.status).toBe("found");
    expect(result.extra).toContain("CC-MAIN-2099-01");
    expect(seen.some((url) => url.includes("CC-MAIN-2026-15"))).toBe(false);
  });

  it.each([
    ["a server error", () => new Response("busy", { status: 503 })],
    ["invalid JSON", () => new Response("not json")],
    ["an empty listing", () => Response.json([])],
    ["no usable id", () => Response.json([{ id: "../evil" }])],
  ])("is unreachable, never not_found, on %s", async (_name, collinfo) => {
    const result = await commonCrawlResult(collinfo);
    expect(result.status).toBe("unreachable");
    expect(result.error).toBeTruthy();
  });
});
