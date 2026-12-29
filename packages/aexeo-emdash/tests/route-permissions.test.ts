import { describe, expect, it, vi } from "vitest";
import { isObject } from "../src/json.js";

// Uses the real definePlugin, so this also proves the host's normalization
// keeps what it needs for buildRouteMeta. Only the WASM is out of the picture.
vi.mock("../src/wasm-init.js", () => ({}));

const { createPlugin } = await import("../src/configured.js");

describe("configured plugin declaration", () => {
  const plugin = createPlugin() as unknown as {
    capabilities: string[];
    allowedHosts: string[];
    hooks: Record<string, unknown>;
    routes: Record<string, { permission?: string }>;
  };

  it("lets editors read findings and keeps every writing route admin", () => {
    const permissions = Object.fromEntries(
      Object.entries(plugin.routes).map(([name, route]) => [
        name,
        route.permission,
      ]),
    );
    expect(permissions).toEqual({
      "audit-candidate": "plugins:manage",
      "audit-revision": "plugins:manage",
      "get-revision-audit": "plugins:read",
      "set-revision-review": "plugins:manage",
      "get-revision-review": "plugins:read",
      "get-revision-review-history": "plugins:read",
      admin: "plugins:read",
      data: "plugins:read",
      refresh: "plugins:manage",
      facts: "plugins:manage",
      presence: "plugins:manage",
    });
  });

  it("declares the network access the presence route uses", () => {
    expect(plugin.capabilities).toContain("network:request");
    expect(plugin.allowedHosts).toEqual(
      expect.arrayContaining(["rdap.org", "index.commoncrawl.org"]),
    );
  });

  it("rejects malformed or misrouted save events before reading private storage", async () => {
    const hook = plugin.hooks["content:afterSave"];
    if (!isObject(hook) || typeof hook.handler !== "function") throw new Error("save hook missing");
    const list = vi.fn(async () => []);
    const item = { type: "pages", id: "one", status: "draft", locale: "en", slug: null, data: {} };
    for (const content of [{ ...item, data: [] }, { ...item, type: "posts" }, { ...item, id: null }]) {
      await expect(hook.handler({ collection: "pages", content, isNew: false }, { kv: { list } }))
        .rejects.toThrow("invalid saved content");
    }
    expect(list).not.toHaveBeenCalled();
  });

  it("registers the delete hook", () => {
    expect(plugin.hooks["content:afterDelete"]).toBeDefined();
  });
});
