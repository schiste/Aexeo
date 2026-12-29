// HTTP routes the Worker exposes to the emdash plugin:
//
//   POST /evaluate
//     Runs the Aexeo WASM bridge against an array of EmdashDocument
//     objects sent by the sandbox plugin's content:afterSave hook and
//     by the admin Refresh sweep. This is the only route, and the only
//     outbound-facing one the plugin ever calls (see src/sidecar.ts,
//     which builds `${url}/evaluate`).
//     Auth: Authorization: Bearer <EVAL_TOKEN>. Body: JSON with
//     { documents: EmdashDocument[], configJson?: string }, at most
//     MAX_BODY_BYTES. Returns the bridge's Finding[], with the worker's
//     version in the VERSION_HEADER response header.
//
// History: this Worker used to also serve GET /findings/latest and
// GET /findings/list, which returned aexeo-cli crawl artifacts out of an
// R2 bucket. Nothing ever called them — the plugin reads findings from
// its own KV, never from a crawl artifact — and both were reachable
// without a bearer token, so a full crawled representation of the
// customer's site was world-readable on a workers.dev hostname. The
// routes, the CRAWLS binding, and the CI workflow that fed the bucket
// are gone with them. Do not add unauthenticated GET routes back.
//
// CORS: the admin UI lives on the emdash origin, this worker on a
// different one. Every response carries Access-Control-Allow-Origin
// matching the SITE_URL var so the browser admits the response.

import { isFinding, isObject, parseJson } from "../../aexeo-emdash/src/worker-contract.js";
import { ensureInitialized, evaluateContent, evaluateDocuments, projectContentInput } from "./wasm/init.js";
import { contentPresetFindings, PresetConfigurationError, type ContentPresetEnv } from "./content-presets.js";
import { WORKER_VERSION } from "./version.js";

// emdash's PLUGIN_HTTP_MAX_REQUEST_BYTES: the most its sandbox bridge can send
// to this Worker in one request.
const MAX_BODY_BYTES = 8 * 1024 * 1024;

// README and the Setup page generate tokens with `openssl rand -hex 32`, which
// is 64 characters. Below this a token is guessable enough to be worth trying.
const MIN_TOKEN_LENGTH = 32;

// A header and not a body field: the body is a bare Finding[] that deployed
// plugins parse as such. The plugin warns when this differs from its version.
const VERSION_HEADER = "x-aexeo-version";

export interface Env extends ContentPresetEnv {
  SITE_URL: string;
  EVAL_TOKEN: string;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") {
      return preflight(env);
    }
    if (url.pathname === "/evaluate" && request.method === "POST") {
      return evaluateRoute(request, env);
    }
    return jsonResponse(env, { error: "not found" }, 404);
  },
};

// Digesting first makes the compared values equal in length, so neither the
// comparison nor an early return reveals the length of the token.
async function tokensMatch(presented: string, expected: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [left, right] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(presented)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  return crypto.subtle.timingSafeEqual(left, right);
}

async function authorized(request: Request, env: Env): Promise<boolean> {
  const header = request.headers.get("authorization");
  if (header === null) {
    return false;
  }
  if (!/^Bearer\s/i.test(header)) return false;
  const token = header.slice("Bearer ".length).trim();
  return token.length > 0 && tokensMatch(token, env.EVAL_TOKEN);
}

// Null when the body exceeds the limit. Content-Length is checked for an early
// answer, but it is optional and declared by the caller, so the stream is what
// enforces the limit.
async function readBody(request: Request): Promise<string | null> {
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) {
    // Let workerd handle the unread upload. Canceling it here can reset the
    // connection before the client receives the 413.
    return null;
  }
  if (request.body === null) {
    return "";
  }
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  const reader = request.body.getReader();
  try {
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- Apply the request size limit before pulling the next stream chunk.
      const { done, value } = await reader.read();
      if (done) {
        return text + decoder.decode();
      }
      total += value.byteLength;
      if (total > MAX_BODY_BYTES) {
        // A rejected or stalled cancellation must not interfere with the 413.
        void reader.cancel().catch(() => console.warn("Could not cancel request body stream"));
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

async function evaluateRoute(request: Request, env: Env): Promise<Response> {
  // An unset secret must deny every request, not throw. `env.EVAL_TOKEN` is
  // absent until `wrangler secret put EVAL_TOKEN` has been run.
  if (typeof env.EVAL_TOKEN !== "string" || env.EVAL_TOKEN.length === 0) {
    return jsonResponse(env, { error: "unauthorized" }, 401);
  }
  // Refusing every request means this reveals nothing an attacker could use,
  // and a 500 reaches the plugin's error detail where a 401 would blame the
  // token the operator pasted there.
  if (env.EVAL_TOKEN.length < MIN_TOKEN_LENGTH) {
    return jsonResponse(
      env,
      {
        error: `EVAL_TOKEN must be at least ${MIN_TOKEN_LENGTH} characters; generate one with: openssl rand -hex 32`,
      },
      500,
    );
  }
  if (!(await authorized(request, env))) {
    return jsonResponse(env, { error: "unauthorized" }, 401);
  }
  const text = await readBody(request);
  if (text === null) {
    return jsonResponse(
      env,
      { error: `request body exceeds ${MAX_BODY_BYTES} bytes` },
      413,
    );
  }
  let body: unknown;
  try {
    body = parseJson(text);
  } catch {
    return jsonResponse(env, { error: "invalid json" }, 400);
  }
  if (!isObject(body) || !Array.isArray(body.documents)) {
    return jsonResponse(env, { error: "documents must be an array" }, 400);
  }
  let raw: string;
  try {
    // The bridge validates the document and config schemas. wasm-bindgen
    // accepts null for an absent option and can coerce other types to "".
    const { configJson } = body;
    if (configJson != null && typeof configJson !== "string") throw new Error("invalid bridge config");
    ensureInitialized();
    const findings = parseJson(evaluateDocuments(JSON.stringify(body.documents), configJson));
    if (!Array.isArray(findings) || !findings.every(isFinding)) throw new Error("invalid website findings returned by bridge");
    // Legacy callers understand only a findings array. They continue to fail
    // closed on incomplete presets; v2 callers can receive gate coverage.
    const assessments: Record<string, unknown> | undefined = body.responseFormat === 2 ? Object.create(null) : undefined;
    const additional = await contentPresetFindings(body.documents, body.collections, env, evaluateContent, projectContentInput, assessments);
    if (!additional.every(isFinding)) throw new Error("invalid content findings returned by bridge");
    // The parsed bridge result belongs to this request. Append without
    // duplicating the full result or spreading an unbounded argument list.
    for (const finding of additional) findings.push(finding);
    raw = JSON.stringify(assessments === undefined ? findings : { findings, assessments, capabilities: ["observed_metadata_fields_v1"] });
  } catch (err) {
    const error = err instanceof PresetConfigurationError
      ? `evaluation failed: ${err.message}`
      : "evaluation failed";
    return jsonResponse(env, { error }, 500);
  }
  // Legacy callers receive the original findings array. Version 2 callers
  // also receive gate coverage for storage and display in the sandbox.
  return new Response(raw, {
    status: 200,
    headers: {
      ...jsonHeaders(env),
      [VERSION_HEADER]: WORKER_VERSION,
    },
  });
}

function preflight(env: Env): Response {
  return new Response(null, {
    status: 204,
    headers: {
      ...corsHeaders(env),
      "access-control-allow-methods": "POST, OPTIONS",
      "access-control-allow-headers": "content-type, authorization",
    },
  });
}

function corsHeaders(env: Env): Record<string, string> {
  // CORS is optional for server-side callers. Fail closed for a missing
  // or malformed binding instead of reflecting credentials, paths or '*'.
  if (!env.SITE_URL || !/^https?:\/\/[^/?#@\s]+\/?$/i.test(env.SITE_URL)) return {};
  try {
    const site = new URL(env.SITE_URL);
    if (site.hostname.includes("*") || site.pathname !== "/") return {};
    return {
      "access-control-allow-origin": site.origin,
      "access-control-max-age": "86400",
    };
  } catch {
    return {};
  }
}

// Do not retain evaluation results or error details in intermediary caches.
function jsonHeaders(env: Env) {
  return { ...corsHeaders(env), "content-type": "application/json", "cache-control": "private, no-store" };
}

function jsonResponse(env: Env, payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: jsonHeaders(env),
  });
}
