import { afterEach, describe, expect, it, vi } from "vitest";
import { cancelRequest, readLatest, runExclusive } from "../src/admin/requests.js";
import { loadManifest, saveManifest } from "../src/admin/manifest-api.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

describe("admin request ownership", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it("sends a single save for ten concurrent commands and holds the lock during reload", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ data: { saved: true } }));
    vi.stubGlobal("fetch", request);
    const slot = { current: null };
    const reload = deferred<void>();
    const reloading = deferred<void>();
    const submit = () => runExclusive(slot, async signal => {
      await saveManifest("{}", signal);
      reloading.resolve();
      await reload.promise;
    });
    const attempts = Promise.all(Array.from({ length: 10 }, submit));
    await reloading.promise;
    await submit();
    expect(request).toHaveBeenCalledTimes(1);
    reload.resolve();
    await attempts;
    expect(slot.current).toBeNull();
  });

  it("releases the command after rejection so an explicit retry can succeed", async () => {
    const slot = { current: null };
    const failure = new Error("failed");
    const command = vi.fn<() => Promise<void>>().mockRejectedValueOnce(failure).mockResolvedValueOnce(undefined);
    await expect(runExclusive(slot, command)).rejects.toBe(failure);
    await runExclusive(slot, command);
    expect(command).toHaveBeenCalledTimes(2);
  });

  it("aborts superseded reads and ignores late success and failure even when fetch ignores abort", async () => {
    const slow = deferred<Response>();
    const broken = deferred<Response>();
    const data = { present: false, manifest: null };
    const request = vi.fn<typeof fetch>()
      .mockReturnValueOnce(slow.promise)
      .mockReturnValueOnce(broken.promise)
      .mockResolvedValueOnce(Response.json({ data }));
    vi.stubGlobal("fetch", request);
    const slot = { current: null };
    const success = vi.fn();
    const failure = vi.fn();
    const read = () => readLatest(slot, loadManifest, success, failure);
    const earlier = [read(), read()];
    await read();
    expect(request.mock.calls.slice(0, 2).map(([, init]) => init?.signal?.aborted)).toEqual([true, true]);
    slow.resolve(Response.json({ data: { present: true, manifest: { old: true } } }));
    broken.reject(new Error("stale"));
    await Promise.all(earlier);
    expect(success.mock.calls).toEqual([[data]]);
    expect(failure).not.toHaveBeenCalled();
  });

  it("drops a completion on unmount and still reports an active read failure", async () => {
    const slot = { current: null };
    const success = vi.fn();
    const failure = vi.fn();
    const pending = readLatest(slot, async () => "late", success, failure);
    cancelRequest(slot);
    await pending;
    expect(success).not.toHaveBeenCalled();
    const error = new Error("unavailable");
    await readLatest(slot, async () => { throw error; }, success, failure);
    expect(failure.mock.calls).toEqual([[error]]);
  });
});
