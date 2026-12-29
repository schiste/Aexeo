import { isObject, parseJson } from "./json.js";
import { isContentReport } from "./content-schema.js";
import { explainUnchecked } from "./gate-projection.js";
import { adaptContentItem, revisionListCoverage, type CustomBlockMappings, type DescriptionField, type MetadataFields, type EmdashContentItem } from "./adapter.js";
import { validLinkObservations } from "./content-evaluator.js";
import type { ContentPresetOptions, ExternalGateTelemetry, LinkProviderTelemetry } from "./content-evaluator.js";
import { emitTelemetry } from "./telemetry.js";
import { selectFragmentPreset } from "./fragment-selection.js";
import { collectionListStructureAttested, fragmentListStructureAttested } from "./list-structure-attestation.js";
import { selectContentPreset } from "./preset-selection.js";
import type { ContentReport, ContentEvaluationTelemetry, ExtensionInput, ExternalGateResult, BoundLinkObservations, LinkDestinationProjection } from "./content.js";
import type { SandboxCtx } from "./plugin.js";
import type { EmdashDocument } from "./types.js";
import { cmsBodyCoverage } from "./cms-coverage.js";

export interface RevisionAuditRequest { collection: string; id: string; revision: string; field?: string }
export interface CandidateAuditRequest extends RevisionAuditRequest { field: string; candidate: unknown }
const MAX_CANDIDATE_BYTES = 1024 * 1024;
interface Revision { id: string; collection: string; entryId: string; data: Record<string, unknown> }
type Current = EmdashContentItem & { draftRevisionId?: string | null; liveRevisionId?: string | null };
type RevisionContext = SandboxCtx & { content: SandboxCtx["content"] & {
  get?: (collection: string, id: string) => Promise<Current | null>;
  getRevision?: (collection: string, id: string, revision: string) => Promise<Revision | null>;
} };
/** Explicitly installed trusted observer for one immutable host-provided revision.
 * Destinations and revision identifiers may be sensitive; hosts control network policy,
 * access, timeout and freshness. The provider must not substitute another revision. */
export type RevisionLinkObservationProvider = (request: {
  collection: string; id: string; revision: string; field?: string;
  locale: string | undefined; preset: string; destinations: readonly string[];
}) => Promise<BoundLinkObservations["observations"]>;

/** Explicit host observer for an unsaved fragment. The response must echo the
 * JSON digest of the candidate. Destinations can be sensitive; the host owns
 * authorization, network policy and freshness. No content is published. */
export type CandidateLinkObservationProvider = (request: {
  collection: string; id: string; revision: string; field: string;
  candidate_sha256_json: string; locale: string | undefined; preset: string;
  destinations: readonly string[];
}) => Promise<{ candidate_sha256_json: string; observations: BoundLinkObservations["observations"] }>;

/** Trusted host extension for an exact historical revision; the projected input
 * can contain private content. The host controls access, timeout and freshness. */
export type RevisionExternalGateProvider = (request: {
  collection: string; id: string; revision: string; field?: string;
  locale: string | undefined; preset: string; input: ExtensionInput;
}) => Promise<ExternalGateResult[]>;

/** A separately installed provider for an unsaved candidate. The host must
 * echo the candidate digest and return results bound to the projected input. */
export type CandidateExternalGateProvider = (request: {
  collection: string; id: string; revision: string; field: string;
  candidate_sha256_json: string; locale: string | undefined; preset: string; input: ExtensionInput;
}) => Promise<{ candidate_sha256_json: string; results: ExternalGateResult[] }>;

/** Trusted host projection for the locale of the exact requested revision.
 * The host must establish that the value belongs to that revision. */
export type RevisionLocaleProvider = (request: {
  collection: string; id: string; revision: string;
}) => Promise<string | null>;

/** Aggregate-only observation of the locale provider; no content or identifiers. */
export interface RevisionLocaleTelemetry {
  duration_ms: number;
  status: "success" | "unavailable" | "error";
}

export interface RevisionAuditOptions {
  preset?: ContentPresetOptions | undefined;
  blockMappings?: CustomBlockMappings | undefined;
  contentFieldsByCollection?: Record<string, readonly string[]> | undefined;
  descriptionFieldsByCollection?: Record<string, readonly DescriptionField[]> | undefined;
  titleFieldsByCollection?: Record<string, readonly DescriptionField[]> | undefined;
  metadataFieldsByCollection?: Record<string, MetadataFields> | undefined;
  evidenceProviderConfigured?: boolean;
  evaluate: (document: EmdashDocument, preset: string, sources?: Record<string, string>, evidence?: Record<string, string>, onTelemetry?: (event: ContentEvaluationTelemetry) => void, externalResults?: ExternalGateResult[], linkObservations?: BoundLinkObservations) => Promise<ContentReport>;
  projectLinks?: (document: EmdashDocument) => Promise<LinkDestinationProjection | null>;
  revisionLinkObservations?: RevisionLinkObservationProvider | undefined;
  revisionExternalGates?: RevisionExternalGateProvider | undefined;
  candidateExternalGates?: CandidateExternalGateProvider | undefined;
  projectContent?: ((document: EmdashDocument, evidence?: Record<string, string>) => Promise<ExtensionInput>) | undefined;
  onExternalGateTelemetry?: ((event: ExternalGateTelemetry) => void) | undefined;
  candidateLinkObservations?: CandidateLinkObservationProvider | undefined;
  revisionLocale?: RevisionLocaleProvider | undefined;
  onRevisionLocaleTelemetry?: ((event: RevisionLocaleTelemetry) => void) | undefined;
  onLinkProviderTelemetry?: ((event: LinkProviderTelemetry) => void) | undefined;
  onContentEvaluationTelemetry?: ((event: ContentEvaluationTelemetry) => void) | undefined;
}

const reportKey = (id: string) => `revision-audit:${id}`;

/** Audit a proposed fragment against a historical revision without writing content. */
export async function auditCandidate(ctx: RevisionContext, input: CandidateAuditRequest, options: RevisionAuditOptions) {
  const { field, collection, id, revision } = input;
  if (typeof field !== "string" || field.trim().length === 0) return { status: "not_checked", reason: "candidate_field_invalid" } as const;
  let encoded: Uint8Array<ArrayBuffer>;
  let value: unknown;
  try {
    // JSON.stringify may produce no JSON for a top-level unsupported value.
    const serialized: unknown = JSON.stringify(input.candidate);
    if (typeof serialized !== "string") return { status: "not_checked", reason: "candidate_invalid" } as const;
    encoded = new TextEncoder().encode(serialized);
    value = parseJson(serialized);
  } catch {
    return { status: "not_checked", reason: "candidate_invalid" } as const;
  }
  if (encoded.byteLength > MAX_CANDIDATE_BYTES) return { status: "not_checked", reason: "candidate_too_large" } as const;
  let hash: ArrayBuffer;
  try {
    hash = await crypto.subtle.digest("SHA-256", encoded);
  } catch {
    return { status: "not_checked", reason: "candidate_digest_unavailable" } as const;
  }
  const digest = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return auditRevisionInternal(ctx, { collection, id, revision, field }, options, { field, value, digest });
}

/** Audit the exact host-provided historical data; never read or write article content. */
export async function auditRevision(ctx: RevisionContext, input: RevisionAuditRequest, options: RevisionAuditOptions) {
  return auditRevisionInternal(ctx, input, options);
}

interface Candidate { field: string; value: unknown; digest: string }

// Historical and candidate providers have different binding requirements.
function selectProvider<R, C>(candidate: Candidate | undefined, revision: R, proposed: C) {
  return candidate === undefined
    ? { kind: "revision" as const, invoke: revision }
    : { kind: "candidate" as const, invoke: proposed, field: candidate.field, digest: candidate.digest };
}

async function auditRevisionInternal(ctx: RevisionContext, input: RevisionAuditRequest, options: RevisionAuditOptions, candidate?: Candidate) {
  const { collection, id, revision, field } = input;
  if (!ctx.content.get || !ctx.content.getRevision) return { status: "not_checked", reason: "revision_access_unavailable" } as const;
  let current: Current | null;
  let snapshot: Revision | null;
  try {
    [current, snapshot] = await Promise.all([ctx.content.get(collection, id), ctx.content.getRevision(collection, id, revision)]);
  } catch {
    // Host errors may contain private data; return only a bounded diagnostic.
    return { status: "not_checked", reason: "revision_read_failed" } as const;
  }
  if (!current || !snapshot || snapshot.id !== revision || snapshot.collection !== collection || snapshot.entryId !== id) {
    return { status: "not_checked", reason: "revision_unavailable" } as const;
  }
  if (!matchesCurrentIdentity(current, collection, id)) {
    return { status: "not_checked", reason: "current_identity_mismatch" } as const;
  }
  // Host data is an external runtime boundary: malformed historical payloads
  // are unavailable, never an empty document or an exception to the caller.
  if (!isObject(snapshot.data)) {
    return { status: "not_checked", reason: "revision_data_invalid", revision } as const;
  }
  let localeAtAudit = observedLocale(current.locale);
  if (options.revisionLocale) {
    const started = options.onRevisionLocaleTelemetry ? performance.now() : 0;
    let status: RevisionLocaleTelemetry["status"] = "error";
    try {
      const locale = observedLocale(await options.revisionLocale({ collection, id, revision }));
      if (locale === null || locale.length > 128 || locale.trim() !== locale || !/^[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)*$/.test(locale)) {
        status = "unavailable";
        return { status: "not_checked", reason: "revision_locale_unavailable", revision } as const;
      }
      localeAtAudit = locale;
      status = "success";
    } catch {
      return { status: "not_checked", reason: "revision_locale_read_failed", revision } as const;
    } finally {
      if (options.onRevisionLocaleTelemetry) emitTelemetry(options.onRevisionLocaleTelemetry, { duration_ms: performance.now() - started, status });
    }
  }
  const fragmentPreset = field === undefined ? undefined : selectFragmentPreset(options.preset, collection, field);
  if (field !== undefined && !fragmentPreset) return { status: "not_checked", reason: "fragment_preset_not_configured", revision, field } as const;
  if (field !== undefined && !Object.hasOwn(snapshot.data, field)) return { status: "not_checked", reason: "fragment_field_unavailable", revision, field } as const;
  const selected = field === undefined
    ? options.preset && (!options.preset.collections || options.preset.collections.includes(collection))
      ? selectContentPreset(options.preset, collection, localeAtAudit ?? undefined) : undefined
    : { name: fragmentPreset, source: "fragment_field" as const };
  if (!selected?.name) return { status: "not_checked", reason: "preset_not_configured", revision } as const;
  const contentFields = field === undefined ? options.contentFieldsByCollection?.[collection] : [field];
  // A revision stores field data, not the historical SEO panel or rendered HTML.
  const item: EmdashContentItem = { id, type: collection, slug: null, status: "draft", locale: localeAtAudit,
    data: candidate === undefined ? snapshot.data : { ...snapshot.data, [candidate.field]: candidate.value } };
  let adapted: ReturnType<typeof adaptContentItem>;
  try {
    adapted = adaptContentItem(item, { route: `/revision/${encodeURIComponent(id)}`, blockMappings: options.blockMappings,
      ...(contentFields === undefined ? {} : { contentFields }),
      ...(options.descriptionFieldsByCollection?.[collection] === undefined ? {} : { descriptionFields: options.descriptionFieldsByCollection[collection] }),
      ...(options.titleFieldsByCollection?.[collection] === undefined ? {} : { titleFields: options.titleFieldsByCollection[collection] }),
      ...(options.metadataFieldsByCollection?.[collection] === undefined ? {} : { metadataFields: options.metadataFieldsByCollection[collection] }) });
  } catch {
    // Projection errors can include host content; expose only the failed stage.
    return { status: "not_checked", reason: "revision_projection_failed", revision } as const;
  }
  const listStructureAttested = field === undefined
    ? collectionListStructureAttested(options.preset?.revisionListStructureCompleteByCollection, collection)
    : fragmentListStructureAttested(options.preset?.revisionFragmentListStructureCompleteByCollection, collection, field);
  const nativeListCoverage = candidate === undefined && !listStructureAttested
    ? revisionListCoverage(snapshot.data, contentFields, adapted.document) : undefined;
  const nativeListsComplete = nativeListCoverage?.reason === "native_projection_complete";
  if (candidate === undefined && (listStructureAttested || nativeListsComplete)) adapted.document.list_structure_complete = true;
  // A runtime provider replaces static evidence in the ordinary evaluator.
  // It cannot safely be called for a historical revision without a revision-aware contract.
  const evidence = options.evidenceProviderConfigured ? undefined : options.preset?.evidenceSources;
  let report: Awaited<ReturnType<RevisionAuditOptions["evaluate"]>>;
  try {
    report = options.onContentEvaluationTelemetry
      ? await options.evaluate(adapted.document, selected.name, options.preset?.sources, evidence, options.onContentEvaluationTelemetry)
      : await options.evaluate(adapted.document, selected.name, options.preset?.sources, evidence);
  } catch {
    // Runtime diagnostics can include private source content or configuration.
    return { status: "not_checked", reason: "revision_evaluation_failed", revision } as const;
  }
  let externalResults: ExternalGateResult[] | undefined;
  let externalInvoked = false;
  const external = selectProvider(candidate, options.revisionExternalGates, options.candidateExternalGates);
  if (external.invoke && report.gates.some((gate) => gate.required_capability === "extension")) {
    const started = options.onExternalGateTelemetry ? performance.now() : 0;
    let status: ExternalGateTelemetry["status"] = "success";
    try {
      if (!options.projectContent) throw new Error("content projection unavailable");
      const projected = await options.projectContent(adapted.document, evidence);
      externalInvoked = true;
      const common = { collection, id, revision, locale: localeAtAudit ?? undefined, preset: selected.name, input: projected };
      let results: ExternalGateResult[];
      if (external.kind === "revision") {
        results = await external.invoke({ ...common, ...(field === undefined ? {} : { field }) });
      } else {
        const response = await external.invoke({ ...common, field: external.field, candidate_sha256_json: external.digest });
        if (!isObject(response) || response.candidate_sha256_json !== external.digest) throw new Error("candidate extension mismatch");
        results = response.results;
      }
      if (!Array.isArray(results)) throw new Error("invalid extension results");
      const evaluated = await options.evaluate(adapted.document, selected.name, options.preset?.sources, evidence,
        options.onContentEvaluationTelemetry, results);
      externalResults = results;
      report = evaluated;
    } catch {
      // Keep the unchecked local gates. Provider diagnostics may contain private content.
      status = "error";
    } finally {
      if (options.onExternalGateTelemetry) emitTelemetry(options.onExternalGateTelemetry, { duration_ms: performance.now() - started, status });
    }
  }
  let linkObserverInvoked = false;
  const observer = selectProvider(candidate, options.revisionLinkObservations, options.candidateLinkObservations);
  if (observer.invoke && report.gates.some((gate) => gate.required_capability === "link_reachability")) {
    const started = options.onLinkProviderTelemetry ? performance.now() : 0;
    let status: LinkProviderTelemetry["status"] = "error";
    let reason: string | undefined;
    try {
      const projection = options.projectLinks ? await options.projectLinks(adapted.document) : null;
      if (projection === null) {
        status = "unavailable";
        reason = "link projection unavailable from adapter";
      } else {
        linkObserverInvoked = true;
        const common = { collection, id, revision, locale: localeAtAudit ?? undefined,
          preset: selected.name, destinations: [...projection.destinations] };
        let observations: BoundLinkObservations["observations"];
        if (observer.kind === "revision") {
          observations = await observer.invoke({ ...common, ...(field === undefined ? {} : { field }) });
        } else {
          const result = await observer.invoke({ ...common, field: observer.field, candidate_sha256_json: observer.digest });
          if (!isObject(result) || result.candidate_sha256_json !== observer.digest) throw new Error("candidate observation mismatch");
          observations = result.observations;
        }
        if (!validLinkObservations(observations, projection.destinations.length)) throw new Error("invalid link observations");
        report = await options.evaluate(adapted.document, selected.name, options.preset?.sources, evidence,
          options.onContentEvaluationTelemetry, externalResults, { ...projection, observations });
        status = "success";
      }
    } catch {
      // Keep local results and do not disclose private provider error details.
      reason = "link observation failed";
    } finally {
      if (options.onLinkProviderTelemetry) emitTelemetry(options.onLinkProviderTelemetry, { duration_ms: performance.now() - started, status });
    }
    if (reason) report = { ...report, gates: explainUnchecked(report.gates, "link_reachability", reason) };
  }
  const latest = await currentOrUnknown(ctx, collection, id);
  let auditId: string;
  try {
    auditId = crypto.randomUUID();
  } catch {
    return { status: "not_checked", reason: "revision_audit_id_unavailable", revision } as const;
  }
  const localeProviderInvoked = options.revisionLocale !== undefined;
  const runtimeProviders = candidate !== undefined && linkObserverInvoked
    ? localeProviderInvoked ? "revision_locale_and_candidate_link_observer_invoked" as const : "candidate_link_observer_invoked" as const
    : localeProviderInvoked
      ? linkObserverInvoked ? "revision_locale_and_link_observer_invoked" as const : "revision_locale_provider_invoked" as const
      : linkObserverInvoked ? "revision_link_observer_invoked" as const : "not_invoked" as const;
  const providerLimitation = {
    not_invoked: "Only local configured content checks run; runtime providers are not invoked.",
    candidate_link_observer_invoked: "An explicitly configured candidate link observer ran; other runtime providers were not invoked.",
    revision_locale_and_candidate_link_observer_invoked: "Explicitly configured revision locale and candidate link providers ran; other runtime providers were not invoked.",
    revision_link_observer_invoked: "An explicitly configured revision link observer ran; other runtime providers were not invoked.",
    revision_locale_provider_invoked: "An explicitly configured revision locale provider ran; other runtime providers were not invoked.",
    revision_locale_and_link_observer_invoked: "Explicitly configured revision locale and link providers ran; other runtime providers were not invoked.",
  }[runtimeProviders];
  const localeLimitation = localeProviderInvoked ? "the preset locale is supplied by the host for the requested revision" : "the preset locale is taken from the current record";
  const finalProviderLimitation = externalInvoked
    ? `The ${candidate === undefined ? "revision" : "candidate"} extension provider was invoked; the report records whether revision locale and link providers were invoked. Other runtime providers were not invoked.`
    : providerLimitation;
  const limitation = `${candidate === undefined ? "" : "This is an unsaved proposed fragment, not the contents of the base revision; revision-specific link observations and list-structure attestations were not used. "}${finalProviderLimitation} Rendered page metadata and source freshness are not verified; ${localeLimitation}; passing does not establish factual accuracy or currentness and does not authorize publication.`;
  const result = { status: "evaluated" as const, audit_id: auditId, collection, id, revision,
    ...(candidate === undefined ? {} : { candidate: { status: "unsaved" as const, field: candidate.field, sha256_json: candidate.digest } }),
    preset: selected.name, selection_source: selected.source, locale_at_audit: localeAtAudit, scope: field === undefined ? "content" as const : "fragment" as const, ...(field === undefined ? {} : { field }), limitation,
    assurance: {
      purpose: "editorial_review" as const,
      publication_authorization: "not_granted" as const,
      rendered_page: "not_checked" as const,
      source_freshness: "not_checked" as const,
      runtime_providers: externalInvoked ? runtimeProviders === "not_invoked" ? `${candidate === undefined ? "revision" : "candidate"}_external_gates_invoked` : `${runtimeProviders}_and_${candidate === undefined ? "revision" : "candidate"}_external_gates` : runtimeProviders,
      locale_source: localeProviderInvoked ? "revision_provider" as const : "current_record" as const,
    },
    input_coverage: {
      body: {
        coverage: cmsBodyCoverage(adapted.document),
        projected_blocks: adapted.document.body?.length ?? null,
        list_structure_attestation: candidate !== undefined ? "not_used_for_candidate" as const :
          listStructureAttested ? "host_attested" as const : nativeListsComplete ? "native_projection_attested" as const : "not_attested" as const,
        ...(nativeListCoverage === undefined ? {} : { list_structure_validation: nativeListCoverage }),
        capabilities: adapted.document.body === undefined ? [] :
          adapted.document.body_capabilities ?? ["text", "headings", "paragraphs", "links"],
        field_selection: contentFields === undefined ? "automatic" as const : "configured" as const,
        configured_fields: contentFields ?? null,
        unmapped_components: adapted.meta.unmappedComponents ?? { entries: [], truncated: false },
      },
      title: {
        field_selection: options.titleFieldsByCollection?.[collection] === undefined ? "automatic" as const : "configured" as const,
        configured_fields: options.titleFieldsByCollection?.[collection] ?? null,
        source_observed: adapted.document.observed_metadata_fields?.includes("title") === true,
      },
      description: {
        field_selection: options.descriptionFieldsByCollection?.[collection] === undefined ? "automatic" as const : "configured" as const,
        configured_fields: options.descriptionFieldsByCollection?.[collection] ?? null,
        source_observed: adapted.document.description_source_observed === true,
        value_supplied: adapted.document.description !== undefined,
      },
      metadata: {
        configured_fields: Object.keys(options.metadataFieldsByCollection?.[collection] ?? {}),
        observed_fields: adapted.document.observed_metadata_fields ?? [],
        supplied_fields: Object.keys(adapted.document.meta ?? {}),
        unavailable_fields: adapted.document.unavailable_metadata_fields ?? [],
      },
      rendered_page: "not_observed" as const,
    },
    source_paths: { blocks: adapted.meta.bodySourcePaths ?? null, spans: adapted.meta.bodySourceSpanPaths ?? null }, report };
  try {
    await ctx.kv.set(reportKey(auditId), result);
  } catch {
    return { status: "not_checked", reason: "revision_audit_storage_failed", revision } as const;
  }
  return { ...result, revision_status: revisionStatus(latest, revision), locale_status: localeStatus(result.locale_at_audit, latest) };
}

function matchesCurrentIdentity(value: unknown, collection: string, id: string): value is Current {
  return isObject(value) && value.id === id && value.type === collection;
}

async function currentOrUnknown(ctx: RevisionContext, collection: string, id: string): Promise<Current | null> {
  try {
    const value = ctx.content.get ? await ctx.content.get(collection, id) : null;
    return matchesCurrentIdentity(value, collection, id) ? value : null;
  } catch {
    return null;
  }
}

function revisionStatus(current: Current | null, revision: string): "draft" | "published" | "stale" | "unknown" {
  if (!current) return "unknown";
  if (current.draftRevisionId === revision) return "draft";
  if (current.liveRevisionId === revision) return "published";
  // A missing or malformed pointer may still identify this revision. Only
  // conclude it is stale when both pointers were observed and are valid.
  const observed = (value: unknown) => value === null || (typeof value === "string" && value.trim().length > 0);
  return observed(current.draftRevisionId) && observed(current.liveRevisionId) ? "stale" : "unknown";
}

function observedLocale(locale: unknown): string | null {
  return typeof locale === "string" && locale.trim().length > 0 ? locale : null;
}

function localeStatus(audited: unknown, current: Current | null): "unchanged" | "changed" | "unknown" {
  const prior = observedLocale(audited);
  const now = observedLocale(current?.locale);
  return prior === null || now === null ? "unknown" : prior === now ? "unchanged" : "changed";
}

interface AuditIdentity { collection: string; id: string; revision: string; locale_at_audit?: string | null }

export function hasAuditIdentity(value: unknown): value is AuditIdentity {
  return isObject(value)
    && typeof value.collection === "string" && value.collection.trim() !== ""
    && typeof value.id === "string" && value.id.trim() !== ""
    && typeof value.revision === "string" && value.revision.trim() !== ""
    && (value.locale_at_audit == null || typeof value.locale_at_audit === "string");
}

function matchesStoredAudit(value: unknown, auditId: string): value is AuditIdentity & Record<string, unknown> {
  if (!isObject(value) || !hasAuditIdentity(value)) return false;
  // Early snapshots stored identity only. Do not treat a partial modern
  // record as a legacy snapshot or let a different audit select the host row.
  if (!("audit_id" in value)) {
    return Object.keys(value).every(key => ["collection", "id", "revision", "locale_at_audit"].includes(key));
  }
  return value.audit_id === auditId && value.status === "evaluated" && isContentReport(value.report);
}

// A stored row can have host-only fields. Select the audit writer's fields
// before querying current status, keeping absent legacy fields absent and
// the validated report intact, including its extension data.
function auditSnapshot(source: AuditIdentity & Record<string, unknown>): AuditIdentity {
  const { collection, id, revision } = source;
  const snapshot: AuditIdentity & Record<string, unknown> = { collection, id, revision };
  for (const key of [
    "status", "audit_id", "candidate", "preset", "selection_source", "locale_at_audit",
    "scope", "field", "limitation", "assurance", "input_coverage", "source_paths", "report",
  ]) {
    if (Object.hasOwn(source, key)) snapshot[key] = source[key];
  }
  return snapshot;
}

/** Re-check status at read time; a stored report does not prove currentness. */
export async function getRevisionAudit(ctx: RevisionContext, auditId: string) {
  let stored: unknown;
  try {
    stored = await ctx.kv.get(reportKey(auditId));
  } catch {
    // Storage diagnostics may contain private identifiers or content.
    return { status: "not_checked", reason: "revision_audit_read_failed" } as const;
  }
  if (!matchesStoredAudit(stored, auditId)) return { status: "not_checked", reason: "audit_unavailable" } as const;
  const snapshot = auditSnapshot(stored);
  const current = await currentOrUnknown(ctx, snapshot.collection, snapshot.id);
  return { ...snapshot, revision_status: revisionStatus(current, snapshot.revision), locale_status: localeStatus(snapshot.locale_at_audit, current) };
}
