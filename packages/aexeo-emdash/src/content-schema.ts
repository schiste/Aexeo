import { isObject } from "./json.js";
import { isCount, isFinding, isPath, isSourceLocation } from "./finding-schema.js";
import type { DocumentAssessment } from "./plugin.js";
import type { EmdashDocument, PortableTextBlock, PortableTextSpan } from "./types.js";
import type { ContentAdapterProjection, ContentGateResult, ContentReport, ExtensionInput, LinkDestinationProjection } from "./content.js";

// These constructors only close over their arguments. Mark them pure so
// the descriptor import can omit decoders used exclusively in the worker.
type Check = (value: unknown) => boolean;
const optional = (check: Check) => (v: unknown) => v === undefined || check(v);
const nullable = (check: Check) => (v: unknown) => v === null || check(v);
const array = (check: Check) => (v: unknown) => Array.isArray(v) && v.every(check);
const string = (v: unknown) => typeof v === "string";
const boolean = (v: unknown) => typeof v === "boolean";
const strings = /* @__PURE__ */ array(string);
const stringMap = (v: unknown) => isObject(v) && Object.values(v).every(string);

// Check known fields without stripping additional bridge metadata.
function schema<T>(init: () => Record<keyof T, Check>) {
  return shape<T>(init());
}

function shape<T>(fields: Record<keyof T, Check>) {
  const keys = Object.keys(fields);
  const checks: Record<string, Check> = fields;
  return (v: unknown): v is T => isObject(v) && keys.every(key => checks[key]?.(v[key]));
}

const capabilities: readonly ContentGateResult["required_capability"][] = [
  "text", "source_text", "metadata", "headings", "heading_levels", "section_structure", "structured_lists",
  "classified_paragraphs", "paragraphs", "links", "link_destinations", "link_reachability", "literal_markdown_links",
  "collection_metadata", "site", "extension", "text_and_evidence",
];

const isGateSummary = /* @__PURE__ */ schema<Omit<ContentGateResult, "findings">>(() => ({
  gate_id: string,
  status: v => v === "passed" || v === "failed" || v === "not_checked",
  blocking: boolean,
  scope: v => v === "document" || v === "collection" || v === "site",
  required_capability: v => capabilities.some(capability => capability === v),
  reason: nullable(string),
  measurements: optional(v => isObject(v) && Object.values(v).every(Number.isFinite)),
}));

function isSourceMapping(v: unknown): v is NonNullable<ContentReport["source_mapping"]> {
  return isObject(v) && isCount(v.eligible) && isCount(v.mapped) && isCount(v.unmapped)
    && v.eligible === v.mapped + v.unmapped;
}

export function isDocumentAssessment(v: unknown): v is DocumentAssessment {
  if (!isObject(v)) return false;
  if (v.status === "error") return string(v.reason) && string(v.detail);
  if (v.status === "not_configured") return v.reason === "preset_not_configured" || v.reason === "collection_excluded";
  const source = v.selection_source;
  return v.status === "evaluated" && string(v.preset)
    && (source === undefined || source === "collection_locale" || source === "locale"
      || source === "collection" || source === "fallback" || source === "none")
    && Array.isArray(v.gates) && v.gates.every(isGateSummary)
    && (v.source_mapping === undefined || isSourceMapping(v.source_mapping));
}

export const isContentReport = /* @__PURE__ */ schema<ContentReport>(() => ({
  preset: string,
  input_id: string,
  applied_fixes: strings,
  gates: array(gate => isObject(gate) && Array.isArray(gate.findings) && gate.findings.every(isFinding) && isGateSummary(gate)),
  summary: optional(shape<NonNullable<ContentReport["summary"]>>({
    passed: isCount, failed: isCount, not_checked: isCount, blocking_failed: isCount, blocking_not_checked: isCount,
  })),
  source_locations: optional(array(v => isObject(v) && string(v.gate_id) && isCount(v.finding_index) && isSourceLocation(v))),
  source_mapping: optional(isSourceMapping),
}));

export const isExtensionInput = /* @__PURE__ */ schema<ExtensionInput>(() => ({
  id: string, text: nullable(string), source_text: nullable(string), headings: nullable(strings),
  metadata: nullable(stringMap), evidence_sources: nullable(stringMap),
  metadata_coverage: optional(shape<NonNullable<ExtensionInput["metadata_coverage"]>>({
    observed_fields: nullable(strings), unavailable_fields: strings, description_source_observed: nullable(boolean),
  })),
}));

function range(v: unknown): v is Record<string, unknown> {
  return isObject(v) && isCount(v.start) && isCount(v.end) && v.start <= v.end;
}

const paths = /* @__PURE__ */ (() => optional(array(nullable(isPath))))();
export const isAdapterProjection = /* @__PURE__ */ schema<ContentAdapterProjection>(() => ({
  schema: v => v === "aexeo.content-adapter/v1", text: nullable(string), literal_text: optional(string),
  native_source_map: optional(shape<NonNullable<ContentAdapterProjection["native_source_map"]>>({
    spans: array(v => range(v) && isPath(v.path) && (v.utf16_start === undefined || isCount(v.utf16_start))),
    heading_paths: paths, link_paths: paths, list_paths: paths,
  })),
  metadata: optional(stringMap), observed_metadata_fields: optional(strings), headings: optional(strings),
  heading_levels: optional(array(isCount)), block_ends: optional(array(isCount)),
  paragraphs: optional(array(v => range(v) && (v.list_item === undefined || boolean(v.list_item)))),
  lists: optional(array(v => isObject(v) && isCount(v.item_count) && isCount(v.depth))),
  link_destinations: optional(strings),
}));

const isBlock = /* @__PURE__ */ schema<PortableTextBlock>(() => ({
  _type: optional(v => v === "block"),
  _key: optional(string),
  style: optional(v => string(v) && ["normal", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote"].includes(v)),
  listItem: optional(v => v === "bullet" || v === "number"),
  level: optional(isCount),
  markDefs: optional(array(v => isObject(v) && string(v._key) && string(v._type))),
  children: array(shape<PortableTextSpan>({
    _type: v => v === "span", _key: optional(string), text: string, marks: strings,
  })),
}));

export const isEmdashDocument = /* @__PURE__ */ schema<EmdashDocument>(() => ({
  route: string, title: string, description: optional(string),
  description_source_observed: optional(boolean), canonical: optional(string), lang: optional(string),
  alternates: optional(array(v => isObject(v) && string(v.lang) && string(v.href))),
  meta: optional(stringMap), unavailable_metadata_fields: optional(strings), observed_metadata_fields: optional(strings),
  schema: optional(Array.isArray), body: optional(array(isBlock)),
  body_capabilities: optional(array(v => v === "text" || v === "headings" || v === "paragraphs" || v === "links")),
  list_structure_complete: optional(boolean),
}));

export const isLinkProjection = /* @__PURE__ */ schema<LinkDestinationProjection>(() => ({
  document: isEmdashDocument,
  destinations: strings,
}));
