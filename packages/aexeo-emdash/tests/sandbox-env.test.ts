import { afterEach, describe, expect, it, vi } from "vitest";
import { aexeoPluginSandboxed } from "../src/sandbox.js";

describe("sandbox host configuration", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("does not grant network access in an isolate without process", () => {
    vi.stubGlobal("process", undefined);
    expect(aexeoPluginSandboxed().allowedHosts).toEqual([]);
  });

  it("treats a host shim without an environment as unconfigured", () => {
    vi.stubGlobal("process", {});
    expect(aexeoPluginSandboxed().allowedHosts).toEqual([]);
  });

  it("prefers an explicit option and treats blank as disabled", () => {
    vi.stubEnv("AEXEO_EVALUATOR_HOST", " *.example.test ");
    expect(aexeoPluginSandboxed().allowedHosts).toEqual(["*.example.test"]);
    expect(aexeoPluginSandboxed({ evaluatorHost: "worker.test" }).allowedHosts).toEqual(["worker.test"]);
    expect(aexeoPluginSandboxed({ evaluatorHost: "" }).allowedHosts).toEqual([]);
  });

  it("rejects malformed hosts without echoing credentials", () => {
    for (const host of ["https://example.test", "login:sentinel@host", "host/path", "example.test?sentinel", "*", "a\nb"]) {
      vi.stubEnv("AEXEO_EVALUATOR_HOST", host);
      expect(() => aexeoPluginSandboxed()).toThrow(/^Invalid evaluator host$/);
    }
  });
});
