import { describe, expect, it, vi } from "vitest";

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
    const cancel = vi.fn(failed);
    const unreadable = await evaluateViaSidecar({
      fetch: async () => ({ status: 200, ok: true, text: failed, body: { cancel } }),
    }, config, []);
    expect(cancel).toHaveBeenCalledTimes(1);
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

  it.each([401, 403, 413, 500])("releases an optional HTTP %i stream without exposing failed cleanup", async status => {
    const cancel = vi.fn(() => {
      if (status === 401) throw new Error(config.authToken);
      return failed();
    });
    const text = vi.fn(failed);
    const warn = vi.fn();
    const result = await evaluateViaSidecar({
      fetch: async () => ({ status, ok: false, text, body: { cancel } }),
    }, { ...config, log: { warn } }, []);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(text).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      ok: false,
      reason: status === 401 || status === 403 ? "auth_error" : "server_error",
      detail: expect.stringContaining(String(status)),
    });
    expect(JSON.stringify(result)).not.toContain(config.authToken);
  });
});

describe("sidecar payloads", () => {
  const request = (body: unknown) => evaluateViaSidecar({
    fetch: async () => ({ status: 200, ok: true, text: async () => JSON.stringify(body) }),
  }, { url: "https://evaluator.test", authToken: "test" }, []);
  const finding = {
    rule_id: "SEO002", path: "/", line: 1, column: 1, message: "Description missing",
    scope: "page", severity: "warning", suggestion: null, extra: true,
  };

  it("accepts legacy findings with extensions and rejects invalid array members in either format", async () => {
    expect(await request([finding])).toEqual({ ok: true, findings: [finding] });
    for (const invalid of [null, { ...finding, message: 4 }, { ...finding, layers: { primary: "unknown", secondaries: [] } }]) {
      for (const payload of [[invalid], { findings: [invalid], assessments: {} }]) {
        expect(await request(payload)).toMatchObject({ ok: false, reason: "invalid_response" });
      }
    }
  });

  it("requires complete evaluated assessments from the worker", async () => {
    const evaluated = { status: "evaluated", preset: "article", gates: [] };
    for (const invalid of [{ status: "error", reason: "error", detail: "failed" }, { ...evaluated, selection_source: "other" }]) {
      expect(await request({ findings: [], assessments: { "/": invalid } }))
        .toMatchObject({ ok: false, reason: "invalid_response" });
    }
  });

  it("does not coerce arrays into gate statuses or scopes", async () => {
    const gate = { gate_id: "word_count", blocking: false, status: "passed", scope: "document", required_capability: "text", reason: null };
    for (const change of [{ status: ["passed"] }, { scope: ["document"] }]) {
      const assessment = { status: "evaluated", preset: "article", gates: [{ ...gate, ...change }] };
      expect(await request({ findings: [], assessments: { "/": assessment } }))
        .toMatchObject({ ok: false, reason: "invalid_response" });
    }
  });
});
