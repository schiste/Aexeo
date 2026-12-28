import type { EmdashDocument, Finding } from "./types.js";
import { PACKAGE_VERSION } from "./version.js";
import type { DocumentAssessment } from "./plugin.js";

// HTTP client for the Aexeo sidecar Worker (POST /evaluate).
//
// The sandbox isolate cannot run the 1.2MB WASM bridge directly —
// Worker Loader's default 50ms cpuMs budget is too tight for module-
// level WebAssembly.instantiate. Heavy evaluation runs in a per-user
// Cloudflare Worker the plugin user deploys (template lives in
// packages/aexeo-crawl-worker). This module is the sandbox's
// minimal-surface-area client to that Worker.
//
// Auth model: shared secret in an Authorization: Bearer header. The
// sidecar receives its secret through `wrangler secret put EVAL_TOKEN`;
// the plugin stores the sidecar URL and matching token in its private
// EmDash KV namespace through the Setup page, so token rotation does
// not require rebuilding the plugin.

export interface SidecarHttp {
  fetch(
    url: string,
    init?: {
      method?: string;
      headers?: Record<string, string>;
      body?: string;
    },
  ): Promise<{
    status: number;
    ok: boolean;
    text(): Promise<string>;
    headers?: { get(name: string): string | null };
  }>;
}

export interface SidecarConfig {
  url: string;
  authToken: string;
  // Pass-through to the bridge; mirrors the bridge's evaluate_documents
  // optional configJson argument. Most callers leave this empty and
  // accept the default Aexeo config the bridge builds.
  configJson?: string;
  log?: { warn(msg: string): void } | undefined;
}

export type SidecarResult =
  | { ok: true; findings: Finding[]; assessments?: Record<string, DocumentAssessment> }
  | {
      ok: false;
      // Preserve the failure detail so each caller can decide whether
      // to display, log, or retry it.
      reason:
        | "network_error"
        | "auth_error"
        | "server_error"
        | "invalid_response";
      detail: string;
    };

export async function evaluateViaSidecar(
  http: SidecarHttp,
  config: SidecarConfig,
  documents: readonly EmdashDocument[],
  collections?: readonly string[],
): Promise<SidecarResult> {
  const body: { documents: readonly EmdashDocument[]; configJson?: string; collections?: readonly string[]; responseFormat: number } = {
    documents, responseFormat: 2,
  };
  if (collections !== undefined) body.collections = collections;
  if (config.configJson !== undefined) {
    body.configJson = config.configJson;
  }
  let response: Awaited<ReturnType<SidecarHttp["fetch"]>>;
  try {
    response = await http.fetch(`${trimTrailingSlash(config.url)}/evaluate`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${config.authToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  } catch {
    return { ok: false, reason: "network_error", detail: "Could not reach the sidecar. Check its URL and allowed host." };
  }
  if (response.status === 401 || response.status === 403) {
    return {
      ok: false,
      reason: "auth_error",
      detail: `sidecar rejected token (HTTP ${response.status})`,
    };
  }
  if (!response.ok) {
    // Error details reach KV and the editor. Do not copy upstream bodies
    // or exception messages, which may contain the request or credentials.
    const hint = response.status === 413 ? " Reduce the evaluation payload."
      : response.status === 500 ? " Check the Worker token length and evaluation settings." : "";
    return { ok: false, reason: "server_error", detail: `sidecar HTTP ${response.status}.${hint}` };
  }
  // The rule engine lives in the deployed Worker, so a Worker left behind on an
  // upgrade keeps evaluating with older rules and nothing else shows it.
  const header = response.headers?.get("x-aexeo-version");
  const workerVersion = header && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(header) ? header : "unknown";
  if (workerVersion !== PACKAGE_VERSION) {
    config.log?.warn(
      `Aexeo sidecar is version ${workerVersion} but the plugin is ${PACKAGE_VERSION}; redeploy the Worker so both run the same rules`,
    );
  }
  let raw: string;
  try {
    raw = await response.text();
  } catch {
    return { ok: false, reason: "invalid_response", detail: "Could not read the sidecar response." };
  }
  // Older workers return an array. New workers return an envelope with the
  // per-document gate status so an incomplete evaluation cannot look complete.
  try {
    const value: unknown = JSON.parse(raw);
    const needsMetadataCoverage = documents.some((document) => document.observed_metadata_fields !== undefined);
    if (Array.isArray(value)) {
      if (needsMetadataCoverage) return { ok: false, reason: "invalid_response", detail: "sidecar does not advertise metadata coverage support; upgrade the worker" };
      return { ok: true, findings: value as Finding[] };
    }
    if (!value || typeof value !== "object" || !("findings" in value) || !Array.isArray(value.findings) ||
        !("assessments" in value) || !value.assessments || typeof value.assessments !== "object" || Array.isArray(value.assessments)) {
      return { ok: false, reason: "invalid_response", detail: "sidecar returned invalid assessment envelope" };
    }
    if (needsMetadataCoverage && !("capabilities" in value && Array.isArray(value.capabilities) && value.capabilities.includes("observed_metadata_fields_v1"))) {
      return { ok: false, reason: "invalid_response", detail: "sidecar does not advertise metadata coverage support; upgrade the worker" };
    }
    for (const finding of value.findings) {
      if (finding && typeof finding === "object" && "aexeo_source_location" in finding &&
          !validCounts(finding.aexeo_source_location, ["block_index", "span_index", "utf16_offset"])) {
        return { ok: false, reason: "invalid_response", detail: "sidecar returned invalid source location" };
      }
    }
    for (const assessment of Object.values(value.assessments)) {
      if (assessment && typeof assessment === "object" && "source_mapping" in assessment &&
          (!validCounts(assessment.source_mapping, ["eligible", "mapped", "unmapped"]) ||
           assessment.source_mapping.mapped + assessment.source_mapping.unmapped !== assessment.source_mapping.eligible)) {
        return { ok: false, reason: "invalid_response", detail: "sidecar returned invalid source mapping coverage" };
      }
      if (!assessment || typeof assessment !== "object" || !("status" in assessment) || assessment.status !== "evaluated" ||
          !("preset" in assessment) || typeof assessment.preset !== "string" || !("gates" in assessment) || !Array.isArray(assessment.gates) ||
          assessment.gates.some((gate: unknown) => !gate || typeof gate !== "object" || !("gate_id" in gate) || typeof gate.gate_id !== "string" ||
            !("status" in gate) || !["passed", "failed", "not_checked"].includes(String(gate.status)) ||
            !("blocking" in gate) || typeof gate.blocking !== "boolean" ||
            !("scope" in gate) || !["document", "collection", "site"].includes(String(gate.scope)) ||
            !("required_capability" in gate) || typeof gate.required_capability !== "string" ||
            !("reason" in gate) || (gate.reason !== null && typeof gate.reason !== "string") ||
            ("measurements" in gate && (gate.measurements === null || typeof gate.measurements !== "object" || Array.isArray(gate.measurements) || Object.values(gate.measurements).some((v) => typeof v !== "number" || !Number.isFinite(v)))))) {
        return { ok: false, reason: "invalid_response", detail: "sidecar returned invalid gate assessment" };
      }
    }
    return { ok: true, findings: value.findings as Finding[], assessments: value.assessments as Record<string, DocumentAssessment> };
  } catch {
    return { ok: false, reason: "invalid_response", detail: "The sidecar returned an invalid response." };
  }
}

function validCounts<K extends string>(value: unknown, keys: readonly K[]): value is Record<K, number> {
  return value !== null && typeof value === "object" && !Array.isArray(value) && keys.every((key) => {
    const count = (value as Record<string, unknown>)[key];
    return typeof count === "number" && Number.isSafeInteger(count) && count >= 0;
  });
}

function trimTrailingSlash(url: string): string {
  return url.endsWith("/") ? url.slice(0, -1) : url;
}
