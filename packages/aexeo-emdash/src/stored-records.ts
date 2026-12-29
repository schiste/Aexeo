import type { EmdashContentMeta, UnmappedComponents } from "./adapter.js";
import type { CmsBodyCoverage, CmsMetadataCoverage } from "./cms-coverage.js";
import { isContentReport, isDocumentAssessment, isEmdashDocument } from "./content-schema.js";
import { isMetadataCoverage, isUnmappedComponents } from "./coverage-schema.js";
import { isCount, isFinding, isPath } from "./finding-schema.js";
import type { FragmentAssessment } from "./fragment-evaluation.js";
import { isObject } from "./json.js";
import type { DocumentAssessment, KvEntry, KvNamespace, StoredDocument } from "./plugin.js";
import type { EmdashDocument, Finding } from "./types.js";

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

// A save needs two fresh reads, before adaptation and inside the write lock.
// Reject unrelated identities cheaply, but never trust a matching row until
// its full body and metadata have passed the usual legacy-aware decoder.
export async function listOwnedDocuments(kv: KvNamespace, collection: string, id: string): Promise<KvEntry<StoredDocument>[]> {
  const owned: KvEntry<StoredDocument>[] = [];
  for (const { key, value } of await kv.list<unknown>("document:")) {
    if (!isObject(value)) continue;
    if ("document" in value && isObject(value.meta)) {
      if (value.meta.id !== id || value.meta.collection !== collection) continue;
    } else if (collection !== "" || value.route !== id) continue;
    const stored = toStoredDocument(value);
    if (stored && stored.meta.id === id && stored.meta.collection === collection) owned.push({ key, value: stored });
  }
  return owned;
}

// Host KV only offers full prefix reads. Validate each legacy or current row
// before projecting, so a malformed body still excludes the entire document.
async function visitDocumentIndex(kv: KvNamespace, visit: (route: string, meta: EmdashContentMeta) => void) {
  for (const entry of await kv.list<unknown>("document:")) {
    const stored = toStoredDocument(entry.value);
    if (stored) visit(stored.document.route, stored.meta);
  }
}

type RouteMetadata = Pick<EmdashContentMeta, "title" | "status" | "collection" | "id" | "publicUrl">;

export async function readRouteMetadata(kv: KvNamespace) {
  const routes = new Map<string, RouteMetadata>();
  await visitDocumentIndex(kv, (route, { title, status, collection, id, publicUrl }) => {
    routes.set(route, { title, status, collection, id, publicUrl });
  });
  return routes;
}

export async function readDocumentRoutes(kv: KvNamespace) {
  const routes = new Set<string>();
  await visitDocumentIndex(kv, route => routes.add(route));
  return routes;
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
export function decodeFindings(value: unknown): StoredFindings | null {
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

type ListedFindings = Omit<StoredFindings, "fragments">;

// Fragments belong to the selected document panel only. Decode them for
// integrity, then release them before waiting for the other list reads.
export async function listStoredFindings(kv: KvNamespace): Promise<KvEntry<ListedFindings | null>[]> {
  const entries = await kv.list<unknown>("findings:");
  return entries.map(({ key, value }) => {
    const record = decodeFindings(value);
    if (!record) return { key, value: null };
    const { findings, assessment, body_coverage, body_projected_blocks, metadata_coverage, body_unmapped_components } = record;
    return { key, value: {
      findings,
      ...(assessment === undefined ? {} : { assessment }),
      ...(body_coverage === undefined ? {} : { body_coverage }),
      ...(body_projected_blocks === undefined ? {} : { body_projected_blocks }),
      ...(metadata_coverage === undefined ? {} : { metadata_coverage }),
      ...(body_unmapped_components === undefined ? {} : { body_unmapped_components }),
    } };
  });
}
