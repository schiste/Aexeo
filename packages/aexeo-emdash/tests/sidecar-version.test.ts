import { describe, expect, it } from "vitest";

import { evaluateViaSidecar, type SidecarHttp } from "../src/sidecar.js";
import { PACKAGE_VERSION } from "../src/version.js";

function run(version: string | null, withHeaders = true) {
  const warnings: string[] = [];
  const http: SidecarHttp = {
    fetch: async () => ({
      status: 200,
      ok: true,
      text: async () => "[]",
      ...(withHeaders ? { headers: new Headers(version === null ? {} : { "x-aexeo-version": version }) } : {}),
    }),
  };
  return evaluateViaSidecar(
    http,
    {
      url: "https://evaluator.test",
      authToken: "token",
      log: { warn: (message) => warnings.push(message) },
    },
    [],
  ).then((result) => ({ result, warnings }));
}

describe("sidecar version check", () => {
  it("stays quiet when the versions match", async () => {
    const { result, warnings } = await run(PACKAGE_VERSION);
    expect(result).toEqual({ ok: true, findings: [] });
    expect(warnings).toEqual([]);
  });

  it("warns on a mismatch and still uses the findings", async () => {
    const { result, warnings } = await run("0.0.1");
    expect(result).toEqual({ ok: true, findings: [] });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("0.0.1");
    expect(warnings[0]).toContain(PACKAGE_VERSION);
  });

  it.each([
    ["an invalid version header", "private-draft", true],
    ["a worker that predates the header", null, true],
    ["a host that exposes no headers", null, false],
  ])("warns for %s", async (_name, version, withHeaders) => {
    const { warnings } = await run(version, withHeaders);
    expect(warnings[0]).toContain("unknown");
    expect(warnings[0]).not.toContain("private-draft");
  });
});

describe("sidecar diagnostics", () => {
  const config = { url: "https://evaluator.test", authToken: "private-draft" };
  const failed = async (): Promise<never> => { throw new Error(config.authToken); };

  it("keeps a safe failure category without storing transport or parser input", async () => {
    const network = await evaluateViaSidecar({ fetch: failed }, config, []);
    const unreadable = await evaluateViaSidecar({
      fetch: async () => ({ status: 200, ok: true, text: failed }),
    }, config, []);
    const invalid = await evaluateViaSidecar({
      fetch: async () => ({ status: 200, ok: true, text: async () => config.authToken }),
    }, config, []);
    expect(network).toMatchObject({ ok: false, reason: "network_error" });
    for (const result of [unreadable, invalid]) {
      expect(result).toMatchObject({ ok: false, reason: "invalid_response" });
    }
    expect(JSON.stringify([network, unreadable, invalid])).not.toContain(config.authToken);
  });

  it("retains HTTP status without copying a worker error body", async () => {
    const result = await evaluateViaSidecar({
      fetch: async () => ({ status: 500, ok: false, text: async () => config.authToken }),
    }, config, []);
    expect(result).toMatchObject({ ok: false, reason: "server_error", detail: expect.stringContaining("500") });
    expect(JSON.stringify(result)).not.toContain(config.authToken);
  });
});
