import type { EmdashContentMeta, UnmappedComponents } from "./adapter.js";
import type { CmsBodyCoverage, CmsMetadataCoverage } from "./cms-coverage.js";
import { isContentReport, isDocumentAssessment, isEmdashDocument } from "./content-schema.js";
import { isCount, isFinding, isPath } from "./finding-schema.js";
import type { FragmentAssessment } from "./fragment-evaluation.js";
import { isObject } from "./json.js";
import type { DocumentAssessment, KvEntry, KvNamespace, StoredDocument } from "./plugin.js";
import type { EmdashDocument, Finding } from "./types.js";

export function isUnmappedComponents(value: unknown): value is UnmappedComponents {
  return isObject(value) && typeof value.truncated === "boolean" && Array.isArray(value.entries)
    && value.entries.every(entry => isObject(entry) && (entry.kind === "block" || entry.kind === "inline")
      && typeof entry.type === "string" && isCount(entry.occurrences));
}

function isPaths(value: unknown): boolean {
  return Array.isArray(value) && value.every(path => path === null || isPath(path));
}

function isMeta(value: unknown): value is EmdashContentMeta {
  return isObject(value) && typeof value.id === "string" && typeof value.collection === "string"
    && typeof value.status === "string" && typeof value.title === "string"
    && (value.slug === null || typeof value.slug === "string")
    && (value.publicUrl === null || typeof value.publicUrl === "string")
    && (value.updatedAt === undefined || typeof value.updatedAt === "string")
    && (value.adaptationFailed === undefined || value.adaptationFailed === true)
    && (value.unmappedComponents === undefined || isUnmappedComponents(value.unmappedComponents))
    && (value.bodySourcePaths === undefined || isPaths(value.bodySourcePaths))
    && (value.bodySourceSpanPaths === undefined || (Array.isArray(value.bodySourceSpanPaths)
      && value.bodySourceSpanPaths.every(block => block === null || isPaths(block))));
}

// Older hosts omit span marks and store nullable optional Portable Text
// fields. Normalize only the legacy shape, without mutating the KV object.
function decodeDocument(value: unknown): EmdashDocument | null {
  if (isEmdashDocument(value)) return value;
  if (!isObject(value)) return null;
  const document = { title: "", ...value };
  if (Array.isArray(value.body)) {
    const body = value.body.map(block => {
      if (!isObject(block) || !Array.isArray(block.children)) return block;
      const normalized = { ...block };
      for (const key of ["_key", "listItem", "level"]) if (normalized[key] === null) delete normalized[key];
      normalized.children = block.children.map(child => {
        if (!isObject(child)) return child;
        const span = { ...child };
        if (span._key === null) delete span._key;
        if (span.marks === undefined) span.marks = [];
        return span;
      });
      return normalized;
    });
    const normalized = { ...document, body };
    return isEmdashDocument(normalized) ? normalized : null;
  }
  return isEmdashDocument(document) ? document : null;
}

/** Legacy entries may store just the document or only the CMS identity. */
export function toStoredDocument(value: unknown): StoredDocument | null {
  if (!isObject(value)) return null;
  if ("document" in value && isObject(value.meta)) {
    const document = decodeDocument(value.document);
    if (!document) return null;
    const meta = isMeta(value.meta) ? value.meta : {
      slug: null, status: "", title: document.title, publicUrl: null, ...value.meta,
    };
    return isMeta(meta) ? { ...value, document, meta } : null;
  }
  const document = decodeDocument(value);
  if (!document) return null;
  return {
    document,
    meta: {
      id: document.route, collection: "", slug: null, status: "", title: document.title, publicUrl: null,
    },
  };
}

function strings(value: unknown): boolean {
  return Array.isArray(value) && value.every(item => typeof item === "string");
}

export function isMetadataCoverage(value: unknown): value is CmsMetadataCoverage {
  return isObject(value) && strings(value.observed_fields) && strings(value.supplied_fields)
    && strings(value.unavailable_fields) && typeof value.description_source_observed === "boolean"
    && typeof value.description_value_supplied === "boolean";
}

function isFragment(value: unknown): value is FragmentAssessment {
  if (!isObject(value) || typeof value.field !== "string" || typeof value.preset !== "string") return false;
  if (value.status === "not_checked") {
    return value.reason === "fragment_source_unavailable" || value.reason === "fragment_field_unavailable"
      || value.reason === "fragment_evaluation_failed" || value.reason === "fragment_preset_invalid"
      || value.reason === "fragment_configuration_invalid";
  }
  return value.status === "evaluated" && isContentReport(value.report)
    && Array.isArray(value.findings) && value.findings.every(isFinding);
}

interface StoredFindings {
  findings: Finding[];
  assessment?: DocumentAssessment;
  body_coverage?: CmsBodyCoverage;
  body_projected_blocks?: number;
  metadata_coverage?: CmsMetadataCoverage;
  body_unmapped_components?: UnmappedComponents;
  fragments?: FragmentAssessment[];
}

function isStoredFindings(value: unknown): value is StoredFindings {
  return isObject(value) && Array.isArray(value.findings) && value.findings.every(isFinding)
    && (value.assessment === undefined || isDocumentAssessment(value.assessment))
    && (value.body_coverage === undefined || value.body_coverage === "complete"
      || value.body_coverage === "partial" || value.body_coverage === "unavailable")
    && (value.body_projected_blocks === undefined || isCount(value.body_projected_blocks))
    && (value.metadata_coverage === undefined || isMetadataCoverage(value.metadata_coverage))
    && (value.body_unmapped_components === undefined || isUnmappedComponents(value.body_unmapped_components))
    && (value.fragments === undefined || (Array.isArray(value.fragments) && value.fragments.every(isFragment)));
}

// A malformed evaluation must never render as a successful assessment with no findings.
function decodeFindings(value: unknown): StoredFindings | null {
  if (value == null) return null;
  if (isStoredFindings(value)) return value;
  // Early passing gate records omitted the nullable reason.
  if (isObject(value) && isObject(value.assessment) && Array.isArray(value.assessment.gates)) {
    const gates = value.assessment.gates.map(gate => isObject(gate) ? { reason: null, ...gate } : gate);
    const normalized = { ...value, assessment: { ...value.assessment, gates } };
    if (isStoredFindings(normalized)) return normalized;
  }
  return {
    findings: [],
    assessment: { status: "error", reason: "invalid_stored_record", detail: "Refresh to replace the invalid evaluation." },
  };
}

export async function readStoredFindings(kv: KvNamespace, key: string): Promise<StoredFindings | null> {
  return decodeFindings(await kv.get<unknown>(key));
}

export async function listStoredFindings(kv: KvNamespace): Promise<KvEntry<StoredFindings | null>[]> {
  const entries = await kv.list<unknown>("findings:");
  return entries.map(({ key, value }) => ({ key, value: decodeFindings(value) }));
}
