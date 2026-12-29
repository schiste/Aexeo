import { describe, expect, it } from "vitest";
import { transition } from "../src/admin/use-resource.js";

describe("admin resource transitions", () => {
  const loading = { status: "loading" } as const;
  const ready = { status: "ready", data: 1, notice: null } as const;
  const refresh = { type: "refresh" } as const;
  const retry = { type: "retry" } as const;
  const failure = { type: "failure", message: "offline" } as const;

  it("only retries failed loads and ignores repeated clicks during a request", () => {
    const failed = transition<number>(loading, failure);
    expect(failed).toEqual({ status: "failed", error: "offline" });
    expect(transition(failed, retry)).toEqual(loading);
    expect(transition(loading, retry)).toBe(loading);
    expect(transition(loading, { type: "success", data: 1, notice: null })).toEqual(ready);
  });

  it("keeps the previous data on refresh failure and replaces it on success", () => {
    const pending = transition(ready, refresh);
    expect(pending).toEqual({ status: "refreshing", data: 1 });
    expect(transition(pending, refresh)).toBe(pending);
    expect(transition(pending, failure)).toEqual({ ...ready, notice: "Refresh failed: offline" });
    expect(transition(pending, { type: "success", data: 2, notice: "updated" }))
      .toEqual({ status: "ready", data: 2, notice: "updated" });
  });

  it("rejects completion without an active request and refresh without data", () => {
    expect(() => transition(ready, failure)).toThrow(/ready/);
    expect(() => transition(ready, retry)).toThrow(/ready/);
    expect(() => transition(loading, refresh)).toThrow(/loading/);
  });
});

it("drops cached data and rejects a completion even before effect cleanup", () => {
  const refresh = { status: "refreshing", data: "prior facts" } as const;
  const first = transition(refresh, { type: "invalidate" });
  const second = transition(first, { type: "invalidate" });
  expect(second).toEqual({ status: "loading" });
  expect(transition(second, { type: "success", owner: refresh, data: "old", notice: null })).toBe(second);
  expect(transition(second, { type: "failure", owner: first, message: "late" })).toBe(second);
  expect(transition(second, { type: "success", owner: second, data: "current", notice: null }))
    .toEqual({ status: "ready", data: "current", notice: null });
});
