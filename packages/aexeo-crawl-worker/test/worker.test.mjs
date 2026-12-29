// Starts the real Worker in workerd with the real WASM. Needs `npm run build:wasm`.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createTestHarness, unstable_startWorker } from "wrangler";

const TOKEN = "t".repeat(64);
const SITE_URL = "https://example.com";

async function startWorker(token, start = unstable_startWorker) {
  const worker = await start({
    config: fileURLToPath(new URL("../wrangler.toml", import.meta.url)),
    bindings: token === undefined ? {} : { EVAL_TOKEN: { type: "plain_text", value: token } },
    dev: { server: { port: 0 }, inspector: false, logLevel: "none" },
  });
  try {
    await worker.ready;
    return worker;
  } catch (error) {
    await worker.dispose();
    throw error;
  }
}

const post = (worker, body, headers = {}) =>
  worker.fetch("https://worker.test/evaluate", {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}`, ...headers },
    body,
  });

const assertJsonError = async (response, status, pattern) => {
  const text = await response.text();
  assert.equal(response.status, status, text);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.match(response.headers.get("content-type"), /application\/json/);
  assert.equal(response.headers.get("access-control-allow-origin"), SITE_URL);
  assert.match(JSON.parse(text).error, pattern);
};

describe("worker", () => {
  let worker;
  before(async () => {
    worker = await startWorker(TOKEN);
  });
  after(() => worker?.dispose());

  it("prohibits storage of successful results in both wire formats", async () => {
    for (const responseFormat of [undefined, 2]) {
      const response = await post(worker, JSON.stringify({ documents: [], responseFormat }));
      assert.equal(response.status, 200, await response.text());
      assert.equal(response.headers.get("cache-control"), "private, no-store");
    }
  });

  describe("auth", () => {
    const valid = JSON.stringify({ documents: [] });

    for (const [name, headers] of [
      ["an empty header", { authorization: "" }],
      ["a scheme without a separator", { authorization: `Bearer${TOKEN}` }],
      ["a scheme without a token", { authorization: "Bearer    " }],
      ["another scheme", { authorization: `Basic ${TOKEN}` }],
      ["a wrong token of the same length", { authorization: `Bearer ${"x".repeat(64)}` }],
      ["a prefix of the token", { authorization: `Bearer ${TOKEN.slice(0, 63)}` }],
      ["the token with a suffix", { authorization: `Bearer ${TOKEN}x` }],
    ]) {
      it(`refuses ${name}`, async () => {
        await assertJsonError(await post(worker, valid, headers), 401, /unauthorized/);
      });
    }

    it("checks auth before reading the body", async () => {
      const response = await post(worker, "not json", { authorization: "Bearer nope" });
      await assertJsonError(response, 401, /unauthorized/);
    });

    it("accepts a mixed-case scheme and multiple separators", async () => {
      const response = await post(worker, valid, { authorization: `bEaReR \t  ${TOKEN}  ` });
      assert.equal(response.status, 200, await response.text());
    });

    it("accepts the token", async () => {
      const response = await post(worker, valid);
      assert.equal(response.status, 200, await response.text());
    });
  });

  describe("malformed bodies", () => {
    for (const [name, body] of [
      ["invalid JSON", "{"],
      ["an empty body", ""],
      ["a null body", "null"],
    ]) {
      it(`answers ${name} with a JSON 400`, async () => {
        await assertJsonError(await post(worker, body), 400, /invalid json|documents/);
      });
    }

    it("never coerces non-string configJson into the default configuration", async () => {
      for (const configJson of [[], false, { key: "private" }]) {
        await assertJsonError(await post(worker, JSON.stringify({ documents: [], configJson })), 500, /^evaluation failed$/);
      }
      const response = await post(worker, JSON.stringify({ documents: [], configJson: null, responseFormat: "2" }));
      assert.equal(response.status, 200);
      assert.ok(Array.isArray(await response.json()));
    });

    for (const body of ["[]", "1", '"text"', "{}", '{"documents":{}}']) {
      it(`answers ${body} with a JSON 400`, async () => {
        await assertJsonError(await post(worker, body), 400, /documents must be an array/);
      });
    }
  });

  describe("oversized bodies", () => {
    const LIMIT = 8 * 1024 * 1024;

    it("answers a declared oversize with a JSON 413", async () => {
      const body = new Uint8Array(LIMIT + 1);
      await assertJsonError(await post(worker, body), 413, /exceeds/);
    });

    it("answers an undeclared oversize with a JSON 413", async () => {
      const chunk = new Uint8Array(1024 * 1024);
      let sent = 0;
      const body = new ReadableStream({
        pull(controller) {
          if (sent > LIMIT) {
            controller.close();
            return;
          }
          sent += chunk.length;
          controller.enqueue(chunk);
        },
      });
      const response = await worker.fetch("https://worker.test/evaluate", {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}` },
        body,
        duplex: "half",
      });
      await assertJsonError(response, 413, /exceeds/);
    });

    it("reads a large body under the limit", async () => {
      const documents = [{ route: "/large", title: "Large", description: "x".repeat(4 * 1024 * 1024) }];
      const response = await post(worker, JSON.stringify({ documents }));
      assert.equal(response.status, 200, await response.text());
    });
  });

  describe("real WASM", () => {
    it("returns the engine's findings and its version", async () => {
      const response = await post(
        worker,
        JSON.stringify({ documents: [{ route: "/about", title: "About", body: [] }] }),
      );
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("access-control-allow-origin"), SITE_URL);
      assert.match(response.headers.get("x-aexeo-version"), /^\d+\.\d+\.\d+/);
      const findings = await response.json();
      assert.ok(Array.isArray(findings));
      assert.ok(
        findings.some((finding) => finding.rule_id === "SEO002"),
        `missing description should produce SEO002: ${JSON.stringify(findings)}`,
      );
    });

    it("answers a bridge failure with a JSON 500", async () => {
      const response = await post(worker, JSON.stringify({ documents: [{ title: "no route" }] }));
      await assertJsonError(response, 500, /evaluation failed/);
    });
  });

  describe("other routes", () => {
    it("answers preflight without auth", async () => {
      const response = await worker.fetch("https://worker.test/evaluate", { method: "OPTIONS" });
      assert.equal(response.status, 204);
    });

    it("answers anything else with a JSON 404", async () => {
      const response = await worker.fetch("https://worker.test/findings/latest");
      await assertJsonError(response, 404, /not found/);
    });
  });
});

describe("body stream cleanup", () => {
  const harness = createTestHarness({ workers: [{ config: {
    name: "stream-test", main: fileURLToPath(new URL("./stream-worker.mjs", import.meta.url)), compatibility_date: "2026-10-01",
  } }] });
  before(async () => { await harness.listen(); });
  after(() => harness.close());

  const tooLarge = { status: 413, error: "request body exceeds 8388608 bytes" };
  for (const [target, mode, cancellations, result] of [
    ["request", "complete", 0, { status: 200 }],
    ["request", "failed", 0, "read failed"],
    ["request", "declared", 0, tooLarge],
    ["request", "streamed", 1, tooLarge],
    ["provider", "complete", 0, "[]"],
    ["provider", "failed", 0, "read failed"],
    ["provider", "http", 1, "content gate provider returned HTTP 503"],
    ["provider", "declared", 1, "content gate provider response too large"],
    ["provider", "streamed", 1, "content gate provider response too large"],
  ]) {
    it(`releases the ${target} stream and preserves the result (${mode})`, { timeout: 5000 }, async () => {
      const response = await harness.getWorker("stream-test").fetch("https://worker.test/", {
        method: "POST", body: JSON.stringify({ target, mode }),
      });
      assert.deepEqual(await response.json(), { result, cancellations, locked: false });
    });
  }
});

describe("sandbox metadata projection", () => {
  it("runs a review-age preset against mapped and unavailable metadata in workerd", async () => {
    const preset = `version=1
name="review"
[[gates]]
id="age"
kind="metadata_age"
field="last_reviewed"
as_of="2024-03-01"
max_days=1
[[gates]]
id="author"
kind="required_metadata"
fields=["author"]
[[gates]]
id="unmapped"
kind="required_metadata"
fields=["unmapped"]
`;
    const harness = createTestHarness({ workers: [
      { config: { name: "aexeo-test", main: fileURLToPath(new URL("../src/worker.ts", import.meta.url)), compatibility_date: "2026-10-01",
        vars: { SITE_URL, EVAL_TOKEN: TOKEN, CONTENT_PRESET: "review", CONTENT_PRESET_SOURCES_JSON: JSON.stringify({ review: preset }) } } },
    ] });
    try {
      await harness.listen();
      const response = await post(harness.getWorker("aexeo-test"), JSON.stringify({
        responseFormat: 2,
        documents: [
          { route: "/reviewed", title: "Reviewed", meta: { last_reviewed: "2024-02-28", author: "Editor" }, observed_metadata_fields: ["title", "last_reviewed", "author"] },
          { route: "/unknown", title: "Unknown", unavailable_metadata_fields: ["author", "last_reviewed"] },
        ],
        collections: ["pages", "pages"],
      }));
      assert.equal(response.status, 200, await response.clone().text());
      const payload = await response.json();
      assert.ok(payload.capabilities.includes("observed_metadata_fields_v1"));
      const reviewed = payload.assessments["/reviewed"].gates;
      assert.equal(reviewed.find((gate) => gate.gate_id === "age").measurements.age_days, 2);
      assert.equal(reviewed.find((gate) => gate.gate_id === "age").status, "failed");
      assert.equal(reviewed.find((gate) => gate.gate_id === "author").status, "passed");
      assert.equal(reviewed.find((gate) => gate.gate_id === "unmapped").status, "not_checked");
      const unknown = payload.assessments["/unknown"].gates;
      assert.equal(unknown.find((gate) => gate.gate_id === "age").status, "not_checked");
      assert.equal(unknown.find((gate) => gate.gate_id === "author").status, "not_checked");
    } finally {
      await harness.close();
    }
  });
});

describe("external gate service binding", () => {
  it("does not send content when the resolved preset has no custom gate", async () => {
    // This provider rejects every preset except custom, so a successful article
    // request proves that no service request was attempted.
    const harness = createTestHarness({ workers: [
      { config: { name: "aexeo-test", main: fileURLToPath(new URL("../src/worker.ts", import.meta.url)), compatibility_date: "2026-10-01",
        vars: { SITE_URL, EVAL_TOKEN: TOKEN, CONTENT_PRESET: "article" },
        services: [{ binding: "CONTENT_GATE_PROVIDER", service: "gate-provider" }] } },
      { config: { name: "gate-provider", main: fileURLToPath(new URL("./gate-provider.mjs", import.meta.url)), compatibility_date: "2026-10-01" } },
    ] });
    try {
      await harness.listen();
      const response = await post(harness.getWorker("aexeo-test"), JSON.stringify({ documents: [{ route: "/private", title: "Page", body: [{ children: [{ _type: "span", text: "Private draft" }] }] }], collections: ["pages"] }));
      assert.equal(response.status, 200, await response.text());
    } finally {
      await harness.close();
    }
  });
  it("retains local findings on provider failure only for clients that support coverage", async () => {
    const preset = `version=1\nname="partial"\n[[gates]]\nid="words"\nkind="word_count"\nmin=100\n[[gates]]\nid="external"\nkind="custom"\nextension="example.rule"\nblocking=true\n`;
    const harness = createTestHarness({ workers: [
      { config: { name: "aexeo-test", main: fileURLToPath(new URL("../src/worker.ts", import.meta.url)), compatibility_date: "2026-10-01",
        vars: { SITE_URL, EVAL_TOKEN: TOKEN, CONTENT_PRESET: "partial", CONTENT_PRESET_SOURCES_JSON: JSON.stringify({ partial: preset }) },
        services: [{ binding: "CONTENT_GATE_PROVIDER", service: "gate-provider" }] } },
      { config: { name: "gate-provider", main: fileURLToPath(new URL("./gate-provider.mjs", import.meta.url)), compatibility_date: "2026-10-01" } },
    ] });
    try {
      await harness.listen();
      const worker = harness.getWorker("aexeo-test");
      const request = {
        documents: ["/page", "/second"].map(route => ({
          route, title: "Page", body: [{ children: [{ _type: "span", text: "Short draft" }] }],
        })),
        collections: ["pages", "pages"],
      };
      const legacy = await post(worker, JSON.stringify(request));
      await assertJsonError(legacy, 500, /^evaluation failed$/);
      const modern = await post(worker, JSON.stringify({ ...request, responseFormat: 2 }));
      assert.equal(modern.status, 200, await modern.clone().text());
      const payload = await modern.json();
      assert.ok(payload.findings.some((finding) => finding.rule_id === "words"));
      assert.deepEqual(Object.keys(payload.assessments), ["/page", "/second"]);
      assert.deepEqual(payload.assessments["/second"].gates, payload.assessments["/page"].gates);
      assert.deepEqual(payload.assessments["/page"].gates.find((gate) => gate.gate_id === "external"), {
        gate_id: "external", status: "not_checked", blocking: true, scope: "document", required_capability: "extension", reason: "external gate provider failed",
      });
    } finally {
      await harness.close();
    }
  });
  it("evaluates bound results in real WASM and rejects a stale snapshot", async () => {
    const preset = `version=1\nname="custom"\n[[gates]]\nid="external"\nkind="custom"\nextension="example.rule"\nblocking=false\n[gates.parameters]\nmode="strict"\n`;
    const harness = createTestHarness({ workers: [
      { config: { name: "aexeo-test", main: fileURLToPath(new URL("../src/worker.ts", import.meta.url)), compatibility_date: "2026-10-01",
        vars: { SITE_URL, EVAL_TOKEN: TOKEN, CONTENT_PRESET: "custom", CONTENT_PRESET_SOURCES_JSON: JSON.stringify({ custom: preset }) },
        services: [{ binding: "CONTENT_GATE_PROVIDER", service: "gate-provider" }] } },
      { config: { name: "gate-provider", main: fileURLToPath(new URL("./gate-provider.mjs", import.meta.url)), compatibility_date: "2026-10-01" } },
    ] });
    try {
      await harness.listen();
      const worker = harness.getWorker("aexeo-test");
      const body = (route) => JSON.stringify({ documents: [{ route, title: "Page", body: [{ children: [{ _type: "span", text: "A draft" }] }] }], collections: ["pages"] });
      const response = await post(worker, body("/page"));
      assert.equal(response.status, 200, await response.clone().text());
      const findings = await response.json();
      assert.ok(findings.some((finding) => finding.rule_id === "external" && finding.message === "Review this opening"));
      const stale = await post(worker, body("/stale"));
      assert.equal(stale.status, 500);
      assert.match((await stale.json()).error, /content preset incomplete/);
      const request = JSON.parse(body("/stale"));
      request.responseFormat = 2;
      const partial = await post(worker, JSON.stringify(request));
      assert.equal(partial.status, 200, await partial.clone().text());
      const payload = await partial.json();
      assert.ok(Array.isArray(payload.findings));
      assert.equal(payload.assessments["/stale"].preset, "custom");
      assert.equal(payload.assessments["/stale"].gates[0].status, "not_checked");
      assert.ok(payload.assessments["/stale"].gates[0].reason);
    } finally {
      await harness.close();
    }
  });
});

describe("worker configuration", () => {
  it("disposes the worker when startup fails", async () => {
    const failure = new Error("worker not ready");
    let disposed = 0;
    await assert.rejects(startWorker(TOKEN, async () => ({
      ready: Promise.reject(failure),
      async dispose() { disposed++; },
    })), failure);
    assert.equal(disposed, 1);
  });

  it("denies every request when EVAL_TOKEN is unset", async () => {
    const worker = await startWorker(undefined);
    try {
      await assertJsonError(await post(worker, "{}"), 401, /unauthorized/);
    } finally {
      await worker.dispose();
    }
  });

  it("refuses to serve with a short EVAL_TOKEN, even to its holder", async () => {
    const short = "s".repeat(31);
    const worker = await startWorker(short);
    try {
      const response = await post(worker, '{"documents":[]}', {
        authorization: `Bearer ${short}`,
      });
      await assertJsonError(response, 500, /at least 32 characters/);
    } finally {
      await worker.dispose();
    }
  });
});


describe("locale-aware preset selection", () => {
  it("uses the same precedence and exact locale matching in workerd", async () => {
    const harness = createTestHarness({ workers: [{ config: {
      name: "aexeo-locales", main: fileURLToPath(new URL("../src/worker.ts", import.meta.url)), compatibility_date: "2026-10-01",
      vars: { SITE_URL, EVAL_TOKEN: TOKEN, CONTENT_PRESET: "article", CONTENT_PRESET_BY_COLLECTION_JSON: JSON.stringify({ posts: "glossary" }),
        CONTENT_PRESET_BY_LOCALE_JSON: JSON.stringify({ "fr-fr": "article-readable" }),
        CONTENT_PRESET_BY_COLLECTION_LOCALE_JSON: JSON.stringify({ posts: { "en-gb": "article-editorial" } }), CONTENT_PRESET_SELECTION_TELEMETRY: "true" },
    } }] });
    try {
      await harness.listen();
      const documents = [
        { route: "/en", title: "English", lang: "en-gb", body: [{ children: [{ _type: "span", text: "English text." }] }] },
        { route: "/fr", title: "French", lang: "fr-fr", body: [{ children: [{ _type: "span", text: "Texte français." }] }] },
        { route: "/ar", title: "Arabic", lang: "ar-ae", body: [{ children: [{ _type: "span", text: "نص عربي." }] }] },
        { route: "/fallback", title: "Page", lang: "fr", body: [{ children: [{ _type: "span", text: "Text." }] }] },
      ];
      const response = await post(harness.getWorker("aexeo-locales"), JSON.stringify({ documents, collections: ["posts", "pages", "posts", "pages"], responseFormat: 2 }));
      assert.equal(response.status, 200, await response.clone().text());
      const payload = await response.json();
      assert.deepEqual(documents.map((doc) => payload.assessments[doc.route].preset), ["article-editorial", "article-readable", "glossary", "article"]);
      const missing = await post(harness.getWorker("aexeo-locales"), JSON.stringify({ documents, responseFormat: 2 }));
      assert.equal(missing.status, 500);
      assert.match((await missing.json()).error, /collection names are required/);
    } finally { await harness.close(); }
  });
});


describe("invalid locale preset configuration", () => {
  it("rejects malformed nested maps without silently choosing a preset", async () => {
    const harness = createTestHarness({ workers: [{ config: {
      name: "aexeo-invalid-locales", main: fileURLToPath(new URL("../src/worker.ts", import.meta.url)), compatibility_date: "2026-10-01",
      vars: { SITE_URL, EVAL_TOKEN: TOKEN, CONTENT_PRESET: "article", CONTENT_PRESET_BY_COLLECTION_LOCALE_JSON: '{"posts":{"fr-fr":4}}' },
    } }] });
    try {
      await harness.listen();
      const response = await post(harness.getWorker("aexeo-invalid-locales"), JSON.stringify({ documents: [{ route: "/x", title: "x", lang: "fr-fr", body: [] }], collections: ["posts"], responseFormat: 2 }));
      assert.equal(response.status, 500);
      assert.match((await response.json()).error, /must be an object of locale maps/);
    } finally { await harness.close(); }
  });
});


describe("empty locale preset selection", () => {
  for (const [label, vars, expected] of [
    ["empty override", { CONTENT_PRESET: "article", CONTENT_PRESET_BY_LOCALE_JSON: '{"fr-fr":""}' }, 500],
    ["empty fallback", { CONTENT_PRESET: "" }, 200],
  ]) {
    it(`preserves the ${label} behavior`, async () => {
      const harness = createTestHarness({ workers: [{ config: {
        name: "aexeo-empty-preset", main: fileURLToPath(new URL("../src/worker.ts", import.meta.url)), compatibility_date: "2026-10-01",
        vars: { SITE_URL, EVAL_TOKEN: TOKEN, ...vars },
      } }] });
      try {
        await harness.listen();
        const response = await post(harness.getWorker("aexeo-empty-preset"), JSON.stringify({ documents: [{ route: "/x", title: "x", lang: "fr-fr", body: [] }], responseFormat: 2 }));
        const text = await response.text();
        assert.equal(response.status, expected, text);
        if (expected === 500) assert.match(JSON.parse(text).error, /empty selected preset/);
      } finally { await harness.close(); }
    });
  }
});

describe("sandbox list structure coverage", () => {
  it("checks only complete attested list projections in workerd", async () => {
    const preset = `version=1
name="prose"
[[gates]]
id="variance"
kind="prose_sentence_length_variance"
window_size=3
min_stddev_words=2
`;
    const text = (value, list = false) => ({ ...(list ? { listItem: "bullet", level: 1 } : {}), children: [{ _type: "span", text: value }] });
    const body = [text("One two. Three four. Five six."), text("List one. List two. List three.", true), text("Seven eight. Nine ten. Eleven twelve.")];
    const documents = [
      { route: "/unknown", title: "Unknown", body },
      { route: "/complete", title: "Complete", body, list_structure_complete: true },
      { route: "/partial", title: "Partial", body, body_capabilities: ["text"], list_structure_complete: true },
    ];
    const harness = createTestHarness({ workers: [{ config: { name: "aexeo-prose", main: fileURLToPath(new URL("../src/worker.ts", import.meta.url)), compatibility_date: "2026-10-01",
      vars: { SITE_URL, EVAL_TOKEN: TOKEN, CONTENT_PRESET: "prose", CONTENT_PRESET_SOURCES_JSON: JSON.stringify({ prose: preset }) } } }] });
    try {
      await harness.listen();
      const response = await post(harness.getWorker("aexeo-prose"), JSON.stringify({ documents, collections: ["posts", "posts", "posts"], responseFormat: 2 }));
      assert.equal(response.status, 200, await response.clone().text());
      const result = await response.json();
      assert.equal(result.assessments["/unknown"].gates[0].status, "not_checked");
      assert.equal(result.assessments["/complete"].gates[0].status, "failed");
      assert.equal(result.assessments["/complete"].gates[0].measurements.list_paragraphs_excluded, 1);
      assert.equal(result.assessments["/partial"].gates[0].status, "not_checked");
    } finally { await harness.close(); }
  });
});

describe("private worker bindings", () => {
  for (const [site, origin] of [
    ["https://example.test/", "https://example.test"],
    ["https://private-user@example.test/path", null],
    ["*", null],
  ]) {
    it(`only exposes a valid site origin and safe configuration errors (${site})`, async () => {
      const harness = createTestHarness({ workers: [{ config: {
        name: "private-vars", main: fileURLToPath(new URL("../src/worker.ts", import.meta.url)), compatibility_date: "2026-10-01",
        vars: { SITE_URL: site, EVAL_TOKEN: TOKEN, CONTENT_PRESET_BY_LOCALE_JSON: "private-sentinel" },
      } }] });
      try {
        await harness.listen();
        const worker = harness.getWorker("private-vars");
        const response = await post(worker, JSON.stringify({ documents: [] }));
        assert.equal(response.status, 500);
        const { error } = await response.json();
        assert.doesNotMatch(error, /private-sentinel/);
        assert.match(error, /CONTENT_PRESET_BY_LOCALE_JSON must be valid JSON/);
        const options = await worker.fetch("https://worker.test/evaluate", { method: "OPTIONS" });
        assert.equal(options.status, 204);
        for (const result of [options, response]) {
          assert.equal(result.headers.get("access-control-allow-origin"), origin);
        }
      } finally { await harness.close(); }
    });
  }
});
