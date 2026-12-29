import {
  isObject, parseJson, isCount, isSourceLocation,
  addProseRhythmMeasurements, addProseVarianceMeasurements,
  emptyPresetSelectionCounts, selectContentPreset,
} from "../../aexeo-emdash/src/worker-contract.js";
import { providerResults, type ContentGateProvider } from "./content-gate-provider.js";

/** Optional content evaluation for the sandbox sidecar. */
export interface ContentPresetEnv {
  CONTENT_PRESET?: string;
  CONTENT_PRESET_BY_COLLECTION_JSON?: string;
  CONTENT_PRESET_BY_LOCALE_JSON?: string;
  CONTENT_PRESET_BY_COLLECTION_LOCALE_JSON?: string;
  CONTENT_PRESET_SOURCES_JSON?: string;
  CONTENT_EVIDENCE_SOURCES_JSON?: string;
  /** Optional Cloudflare service binding, configured by the operator. */
  CONTENT_GATE_PROVIDER?: ContentGateProvider;
  CONTENT_GATE_TELEMETRY?: string;
  CONTENT_PRESET_SELECTION_TELEMETRY?: string;
  CONTENT_PROSE_VARIANCE_TELEMETRY?: string;
}

// Only operator-facing messages built from known binding names and fixed text
// may cross the worker boundary. Parser and bridge exceptions can contain data.
export class PresetConfigurationError extends Error {}

function bindingJson(raw: string, name: string): unknown {
  try {
    return parseJson(raw);
  } catch (cause) {
    throw new PresetConfigurationError(`${name} must be valid JSON`, { cause });
  }
}

function isMapOf<T>(value: unknown, check: (item: unknown) => item is T): value is Record<string, T> {
  return isObject(value) && Object.values(value).every(check);
}

function isStringMap(value: unknown): value is Record<string, string> {
  return isMapOf(value, item => typeof item === "string");
}

function stringMap(raw: string | undefined, name: string): Record<string, string> {
  if (!raw) return {};
  const value = bindingJson(raw, name);
  if (!isStringMap(value)) {
    throw new PresetConfigurationError(`${name} must be a JSON object with string values`);
  }
  return value;
}

// The local evaluator can return partial gate metadata. Validate the fields
// consumed here, including coordinates, before publishing any assessment.
interface Gate {
  gate_id?: string;
  status: "passed" | "failed" | "not_checked";
  blocking?: boolean;
  scope?: string;
  required_capability?: string;
  reason?: string | null;
  measurements?: Record<string, number>;
  findings: Record<string, unknown>[];
}

interface Report {
  gates: Gate[];
  source_mapping?: { eligible: number; mapped: number; unmapped: number };
  source_locations?: Array<{ gate_id: string; finding_index: number; block_index: number; span_index: number; utf16_offset: number }>;
}

function isGate(value: unknown): value is Gate {
  return isObject(value)
    && (value.gate_id === undefined || typeof value.gate_id === "string")
    && (value.status === "passed" || value.status === "failed" || value.status === "not_checked")
    && (value.blocking === undefined || typeof value.blocking === "boolean")
    && (value.scope === undefined || value.scope === "document" || value.scope === "collection" || value.scope === "site")
    && (value.required_capability === undefined || typeof value.required_capability === "string")
    && (value.reason == null || typeof value.reason === "string")
    && (value.measurements === undefined || isMapOf(value.measurements, isCount))
    && Array.isArray(value.findings) && value.findings.every(isObject);
}

function isReport(value: unknown): value is Report {
  if (!isObject(value) || !Array.isArray(value.gates) || !value.gates.every(isGate)) return false;
  const { source_mapping: mapping, source_locations: locations } = value;
  return (mapping === undefined || (isObject(mapping) && isCount(mapping.eligible)
      && isCount(mapping.mapped) && isCount(mapping.unmapped) && mapping.mapped + mapping.unmapped === mapping.eligible))
    && (locations === undefined || (Array.isArray(locations) && locations.every(item =>
      isObject(item) && typeof item.gate_id === "string" && isCount(item.finding_index) && isSourceLocation(item))));
}

function checkedReport(value: unknown): Report {
  if (!isReport(value)) throw new Error("invalid content report");
  return value;
}

export async function contentPresetFindings(
  documents: unknown[],
  collections: unknown,
  env: ContentPresetEnv,
  evaluate: (documentJson: string, name: string, sourcesJson?: string | null, evidenceJson?: string | null, extensionsJson?: string | null) => string,
  project?: (documentJson: string, evidenceJson?: string | null) => string,
  assessments?: Record<string, unknown>,
): Promise<unknown[]> {
  const byCollection = stringMap(env.CONTENT_PRESET_BY_COLLECTION_JSON, "CONTENT_PRESET_BY_COLLECTION_JSON");
  const byLocale = stringMap(env.CONTENT_PRESET_BY_LOCALE_JSON, "CONTENT_PRESET_BY_LOCALE_JSON");
  const nestedRaw = env.CONTENT_PRESET_BY_COLLECTION_LOCALE_JSON
    ? bindingJson(env.CONTENT_PRESET_BY_COLLECTION_LOCALE_JSON, "CONTENT_PRESET_BY_COLLECTION_LOCALE_JSON")
    : {};
  if (!isMapOf(nestedRaw, isStringMap)) {
    throw new PresetConfigurationError("CONTENT_PRESET_BY_COLLECTION_LOCALE_JSON must be an object of locale maps with string values");
  }
  const byCollectionLocale = nestedRaw;
  const sources = stringMap(env.CONTENT_PRESET_SOURCES_JSON, "CONTENT_PRESET_SOURCES_JSON");
  const evidence = env.CONTENT_EVIDENCE_SOURCES_JSON === undefined ? undefined : stringMap(env.CONTENT_EVIDENCE_SOURCES_JSON, "CONTENT_EVIDENCE_SOURCES_JSON");
  const needsCollections = Object.keys(byCollection).length > 0 || Object.keys(byCollectionLocale).length > 0;
  if (needsCollections && (!Array.isArray(collections) || collections.length !== documents.length || collections.some((item) => typeof item !== "string"))) {
    throw new PresetConfigurationError("collection names are required for every document when collection presets are configured");
  }
  const findings: unknown[] = [];
  const selection = { ...(env.CONTENT_PRESET === undefined ? {} : { name: env.CONTENT_PRESET }), byCollection, byLocale, byCollectionLocale };
  const sourcesJson = JSON.stringify(sources);
  const evidenceJson = evidence === undefined ? undefined : JSON.stringify(evidence);
  const counts = env.CONTENT_PRESET_SELECTION_TELEMETRY === "true" ? emptyPresetSelectionCounts() : undefined;
  let status = "error";
  let proseVariance: ReturnType<typeof addProseVarianceMeasurements>;
  let proseRhythm: ReturnType<typeof addProseRhythmMeasurements>;
  try {
    for (const [index, document] of documents.entries()) {
      const item: unknown = Array.isArray(collections) ? collections[index] : undefined;
      const collection = typeof item === "string" ? item : undefined;
      const locale = typeof document === "object" && document !== null && "lang" in document && typeof document.lang === "string" ? document.lang : undefined;
      const selected = selectContentPreset(selection, collection, locale);
      if (counts) counts[selected.source]++;
      const name = selected.name;
      if (name === "" && selected.source !== "fallback") throw new PresetConfigurationError("empty selected preset name");
      if (!name) continue;
      const documentJson = JSON.stringify(document);
      const local = parseJson(evaluate(documentJson, name, sourcesJson, evidenceJson));
      let report: Report;
      if (env.CONTENT_GATE_PROVIDER !== undefined && isObject(local) && Array.isArray(local.gates)
          && local.gates.some(gate => isObject(gate) && gate.required_capability === "extension")) {
        const started = env.CONTENT_GATE_TELEMETRY === "true" ? performance.now() : 0;
        let status = "error";
        try {
          if (!project) throw new Error("content gate projection is unavailable");
          const extensionsJson = await providerResults(env.CONTENT_GATE_PROVIDER, parseJson(project(documentJson, evidenceJson)), name, collection);
          report = checkedReport(parseJson(evaluate(documentJson, name, sourcesJson, evidenceJson, extensionsJson)));
          status = "success";
        } catch (error) {
          // Legacy clients cannot represent unchecked gates, so retain their failure.
          if (assessments === undefined) throw error;
          const fallback = checkedReport(local);
          report = { ...fallback, gates: fallback.gates.map((gate) => gate.required_capability === "extension" && gate.status === "not_checked"
            ? { ...gate, reason: "external gate provider failed" } : gate) };
        } finally {
          if (env.CONTENT_GATE_TELEMETRY === "true") {
            console.info(JSON.stringify({ event: "external_gate_provider", duration_ms: performance.now() - started, status }));
          }
        }
      } else {
        report = checkedReport(local);
      }
      if (env.CONTENT_PROSE_VARIANCE_TELEMETRY === "true") {
        const measured = report.gates.filter((gate): gate is Gate & { required_capability: string } => gate.required_capability !== undefined);
        proseVariance = addProseVarianceMeasurements(measured, proseVariance);
        proseRhythm = addProseRhythmMeasurements(measured, proseRhythm);
      }
      if (assessments !== undefined) {
        if (typeof document !== "object" || document === null || !("route" in document) || typeof document.route !== "string") throw new Error("document route is required for assessments");
        assessments[document.route] = {
          status: "evaluated", preset: name,
          ...(report.source_mapping === undefined ? {} : { source_mapping: report.source_mapping }),
          gates: report.gates.map(({ gate_id, status, blocking, scope, required_capability, reason, measurements }) =>
            ({ gate_id, status, blocking, scope, required_capability, reason, ...(measurements === undefined ? {} : { measurements }) })),
        };
      }
      const locations = new Map((report.source_locations ?? []).map((location) => [`${location.gate_id}:${location.finding_index}`, location]));
      for (const gate of report.gates) {
        if (gate.status === "not_checked" && assessments === undefined) throw new PresetConfigurationError("content preset incomplete");
        findings.push(...gate.findings.map((finding, index) => {
          if (assessments === undefined) return finding; // Keep the legacy response shape.
          const location = locations.get(`${gate.gate_id}:${index}`);
          return { ...finding, aexeo_origin: "content_preset",
            ...(location === undefined ? {} : { aexeo_source_location: { block_index: location.block_index, span_index: location.span_index, utf16_offset: location.utf16_offset } }) };
        }));
      }
    }
    status = "success";
    return findings;
  } finally {
    if (env.CONTENT_PROSE_VARIANCE_TELEMETRY === "true") {
      try { console.info(JSON.stringify({ event: "content_prose_variance", status, ...(proseVariance === undefined ? {} : { prose_variance: proseVariance }), ...(proseRhythm === undefined ? {} : { prose_rhythm: proseRhythm }) })); } catch { /* best-effort telemetry */ }
    }
    if (counts) {
      try { console.info(JSON.stringify({ event: "content_preset_selection", status, counts })); } catch { /* best-effort telemetry */ }
    }
  }
}
