import { withKvWrite } from "./kv-write.js";
import { documentWrites, type DocumentWrites } from "./manifest-cache.js";
import { cancelSave, withSaveTurn, collisionIndex, coversOwners, isOlderRevision, parseRouteCollision, type RouteCollision } from "./route-lifecycle.js";
import { withCmsSourceLocation } from "./cms-source-location.js";
import { hostLog } from "./host-log.js";
import { parseJson, isObject } from "./json.js";
import { assertMetadataFields, isBlockMappings, isFieldSelection } from "./settings-schema.js";
import { decodeFindings, listOwnedDocuments, readStoredFindings, toStoredDocument } from "./stored-records.js";
import { sandboxListCoverage, SETTINGS_LIST_STRUCTURE_KEY } from "./sandbox-list-coverage.js";
import { cmsBodyCoverage, cmsMetadataCoverage, hasCompleteBody, isCmsObservableFinding, isLegacyCmsObservableFinding } from "./cms-coverage.js";
import { isDescriptionField, type CustomBlockMappings, type DescriptionField, type MetadataFields } from "./adapter.js";
import type { SuppressionFilter } from "./suppressions.js";
import type { EmdashDocument, Finding } from "./types.js";
import {
  type EmdashContentItem,
  type EmdashContentMeta,
  adaptContentItemWithContext,
  mapContentPage,
} from "./adapter.js";
import type { SidecarHttp } from "./sidecar.js";
import { evaluateViaSidecar } from "./sidecar.js";

// What we actually store at documentKey(route): the WASM-shaped doc
// plus the metadata (id, collection, slug, status, title) the admin
// UI needs to construct edit/public URLs and human labels. The
// score widget reads documents from these entries; the new admin
// /findings React page reads meta to build links.
export interface StoredDocument {
  document: EmdashDocument;
  meta: EmdashContentMeta;
}

// This module owns the publish-time hook plus the shared types the
// sandbox entry composes into definePlugin. It used to also export the
// final Plugin object directly; that role moved to ./sandbox-entry.ts
// so emdash can isolate the plugin via its standard sandbox loader.

// Capability manifest. This is the single most important security surface
// in the plugin. Each entry is a specific permission the host must grant;
// anything not listed here the WASM sandbox cannot do. Review and tighten
// before deploying: overly broad capabilities re-create the WordPress
// failure mode the emdash sandbox was designed to prevent.
//
// The sandbox reads CMS content and, when configured, calls its evaluator
// sidecar. Plugin KV does not need a separate capability, and Aexeo does
// not write schema or content artifacts.
const baseCapabilities = ["content:read"] as const;

// Compute the capability list. When the consumer declares an
// evaluatorHost (the public host of their deployed sidecar Worker),
// we add the network:request capability that EmDash's bridge
// recognizes; the host-level allow-list is enforced separately via
// the descriptor's allowedHosts field.
export function buildCapabilities(
  evaluatorHost: string | null,
): readonly string[] {
  const host = normalizeHost(evaluatorHost);
  if (host === null) {
    return baseCapabilities;
  }
  return [...baseCapabilities, "network:request"];
}

// The evaluator sidecar is the sandbox's only HTTP dependency. The
// host-side IndexNow tool does not use the sandbox HTTP bridge.
export function buildAllowedHosts(
  evaluatorHost: string | null,
): readonly string[] {
  const host = normalizeHost(evaluatorHost);
  return host === null ? [] : [host];
}

function normalizeHost(evaluatorHost: string | null): string | null {
  const host = evaluatorHost?.trim() ?? "";
  return host.length === 0 ? null : host;
}

// Backwards-compat re-export for existing imports. New callers should
// prefer buildCapabilities() so the network capability is computed
// from the deploy-time evaluator URL.
export const capabilities: readonly string[] = baseCapabilities;

// These module-level interfaces describe the emdash host surface the plugin
// touches. They exist so the plugin typechecks against a stable contract
// even when @emdash-cms/core has not been installed yet; the real emdash
// types from the host take over once the peer dependency is present.
// emdash's bridge JSON-serializes on the way in and JSON-parses on the
// way out — values cross the wire as already-deserialized objects, not
// raw strings. The list() method takes a bare prefix string and
// returns a flat {key, value}[] array; both fields are populated, so
// callers don't need a second round-trip to fetch values.
export interface KvEntry<T = unknown> {
  key: string;
  value: T;
}

export interface KvNamespace {
  get<T = unknown>(key: string): Promise<T | null>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<boolean>;
  list<T = unknown>(prefix?: string): Promise<KvEntry<T>[]>;
}

// KV keys for runtime-managed sidecar configuration. Operators paste
// their values once via the Setup admin page — see renderSetupPage in
// sandbox-entry.ts. The plugin reads them on each save and Refresh;
// rotation is a single Setup-page edit, no rebuild or redeploy.
//
// Whyever-not env vars / build-time inlining: the sandbox does not
// surface plugin descriptor options to the sandbox at runtime, and
// the alternative (esbuild defines fed by env vars at the consumer's
// `npm run build:bundle`) forces every site operator to add a
// prebuild hook to their package.json. The runtime config store is
// the cleanest path that (a) the sandbox actually reads at runtime and
// (b) doesn't leak the values into the bundled JS at rest.
//
// The URL is not sensitive, so it stays in KV. The token is a live bearer
// credential, so it does not: see the settings store below.
export const CONFIG_URL_KEY = "config:evaluator_url";
export const CONFIG_TOKEN_KEY = "config:eval_token";

// --- Encrypted settings store ---------------------------------------------
//
// The sidecar token is stored through `ctx.settings`, emdash's settings
// accessor. The host encrypts any key declared `type: "secret"` in the
// plugin's admin `settingsSchema` with AES-GCM before it reaches the
// options table (see emdash's createSettingsAccess / encryptPluginSetting,
// keyed off `EMDASH_ENCRYPTION_KEY`). A KV write is plaintext in the
// database and in every database backup, which is exactly the
// "credential or token exposure" class SECURITY.md scopes: a dump of
// plugin KV hands over the live sidecar credential for every sandboxed
// site.
//
// The declaration has to be attached to the admin config for encryption to
// happen; src/sandbox.ts spreads it into the sandbox descriptor. Configured
// mode does not declare it — the configured plugin evaluates in-process and
// has no sidecar and no token.
export const SETTINGS_TOKEN_KEY = "eval_token";
export const SETTINGS_BLOCK_MAPPINGS_KEY = "block_mappings";
export const SETTINGS_CONTENT_FIELDS_KEY = "content_fields_by_collection";
export const SETTINGS_DESCRIPTION_FIELDS_KEY = "description_fields_by_collection";
export const SETTINGS_METADATA_FIELDS_KEY = "metadata_fields_by_collection";

// Local mirror of the host's `SecretSettingField` variant of `SettingField`
// (emdash 0.41). Kept local so this package still typechecks without the
// host installed, matching the other host mirrors in this file.
export interface SecretSettingField {
  type: "secret";
  label: string;
  description?: string;
}

export type PluginSettingField = SecretSettingField | {
  type: "string";
  label: string;
  description?: string;
  multiline?: boolean;
};

export const PLUGIN_SETTINGS_SCHEMA: Record<string, PluginSettingField> = {
  [SETTINGS_LIST_STRUCTURE_KEY]: {
    type: "string",
    label: "Collections with complete list structure (JSON)",
    description: "Explicitly attest complete list projection for these current collections.",
    multiline: true,
  },
  [SETTINGS_CONTENT_FIELDS_KEY]: {
    type: "string",
    label: "Content fields by collection (JSON)",
    description: "Ordered rendered body fields per collection.",
    multiline: true,
  },
  [SETTINGS_DESCRIPTION_FIELDS_KEY]: {
    type: "string",
    label: "Description fields by collection (JSON)",
    description: "Ordered renderer description fallback fields per collection.",
    multiline: true,
  },
  [SETTINGS_METADATA_FIELDS_KEY]: {
    type: "string",
    label: "Editorial metadata fields by collection (JSON)",
    description: "Explicit metadata source fields per collection.",
    multiline: true,
  },
  [SETTINGS_BLOCK_MAPPINGS_KEY]: {
    type: "string",
    label: "Custom block mappings (JSON)",
    description: "Ordered mappings for the rendered fields of each custom block type.",
    multiline: true,
  },
  [SETTINGS_TOKEN_KEY]: {
    type: "secret",
    label: "EVAL_TOKEN",
    description:
      "Bearer token for your aexeo-crawl-worker Worker. Encrypted at rest by the emdash host.",
  },
};

// Local mirror of emdash's `SettingsAccess` (PluginContext.settings). Only
// the two verbs the plugin uses are declared.
export interface PluginSettingsAccess {
  get<T = unknown>(key: string): Promise<T | null>;
  set(key: string, value: unknown): Promise<void>;
}

export interface SandboxLog {
  warn?(msg: string, data?: unknown): void;
}

// Where sidecar configuration is read from and written to. `SandboxCtx`
// satisfies this structurally, so callers pass the context straight through.
// `settings` is optional: the sandboxed descriptor path builds its own
// context and older host builds may not populate it.
export interface SidecarConfigStore {
  kv: KvNamespace;
  settings?: PluginSettingsAccess;
  log?: SandboxLog;
}

export interface SidecarRuntimeConfig {
  url: string;
  token: string;
}

export async function readSidecarConfig(
  store: SidecarConfigStore,
): Promise<SidecarRuntimeConfig | null> {
  return withKvWrite(store.kv, async () => {
    const url = await store.kv.get<unknown>(CONFIG_URL_KEY);
    if (typeof url !== "string" || !url) return null;
    const token = await readStoredToken(store);
    // Another client can rotate across the settings read.
    if (!token || await store.kv.get(CONFIG_URL_KEY) !== url) return null;
    return { url, token };
  });
}

// Keep blank-token resolution and rotation in one namespace operation.
// Across hosts, unpublish the old URL before changing the credential so
// a failed final KV write cannot send the new token to the previous host.
export async function writeSidecarConfig(
  store: SidecarConfigStore,
  { url, token }: SidecarRuntimeConfig,
): Promise<void> {
  return withKvWrite(store.kv, async () => {
    try {
      const previous = await store.kv.get<unknown>(CONFIG_URL_KEY);
      const oldUrl = typeof previous === "string" && previous ? previous : null;
      const changingHost = oldUrl !== null && oldUrl !== url;
      const oldToken = oldUrl && (changingHost || !token) ? await readStoredToken(store) : null;
      const next = token || oldToken;
      if (!next) throw new TokenStorageError("EVAL_TOKEN is required on first setup.");
      if (changingHost) {
        await store.kv.delete(CONFIG_URL_KEY);
        if (await store.kv.get(CONFIG_URL_KEY) !== null) {
          throw new TokenStorageError("Previous evaluator URL is still active. Check KV access and retry setup.");
        }
      }
      try {
        await writeStoredTokenLocked(store, next);
      } catch (error) {
        // A rejected write can still have committed. Restore the URL only
        // after confirming that the effective credential did not change.
        if (changingHost && await readStoredToken(store, true) === oldToken &&
            await store.kv.get(CONFIG_URL_KEY) === null) {
          await store.kv.set(CONFIG_URL_KEY, oldUrl);
        }
        throw error;
      }
      await store.kv.set(CONFIG_URL_KEY, url);
    } catch (error) {
      if (error instanceof TokenStorageError) throw error;
      throw new TokenStorageError("Configuration could not be confirmed. Check KV access and retry setup.");
    }
  });
}

// True when the token is held in plaintext in plugin KV, which only happens
// on an install that has not re-saved it since it moved to settings.
export async function isTokenStoredInPlaintext(
  store: SidecarConfigStore,
): Promise<boolean> {
  return (await readLegacyToken(store)) !== null;
}

async function readLegacyToken(
  store: SidecarConfigStore,
): Promise<string | null> {
  const legacy = await store.kv.get<unknown>(CONFIG_TOKEN_KEY);
  return typeof legacy === "string" && legacy.length > 0 ? legacy : null;
}

// KV first, settings second. Every successful settings write deletes the KV
// copy, so a token still in KV was written after the last settings write and
// is the newest one: either the site predates the move to settings, or an
// earlier version fell back to KV when a rotation could not be encrypted.
async function readStoredToken(
  store: SidecarConfigStore,
  requireConfirmation = false,
): Promise<string | null> {
  const legacy = await readLegacyToken(store);
  if (legacy !== null) {
    return legacy;
  }
  const { settings } = store;
  if (settings !== undefined) {
    try {
      const stored = await settings.get<unknown>(SETTINGS_TOKEN_KEY);
      if (typeof stored === "string" && stored.length > 0) {
        return stored;
      }
    } catch (error) {
      if (requireConfirmation) throw error;
      // The host throws PluginSettingEncryptionError when the stored value
      // is an encrypted envelope the schema no longer declares as a secret
      // (a site downgraded from a build that had it), or when the value was
      // written under a key that is no longer in the rotation set. Report
      // it as unconfigured rather than failing the editor's save.
      hostLog(store.log, "warn",
        "aexeo: could not read the encrypted EVAL_TOKEN from plugin settings. Check the host encryption key and re-save the token.",
      );
    }
  }
  return null;
}

// Raised when the token cannot be stored encrypted. The Setup page shows the
// message; it never contains the token.
export class TokenStorageError extends Error {}

async function writeStoredTokenLocked(
  store: SidecarConfigStore,
  token: string,
): Promise<void> {
  const { settings } = store;
  if (settings === undefined) {
    throw new TokenStorageError(
      "This emdash host does not provide encrypted plugin settings, so EVAL_TOKEN was not saved. Upgrade emdash.",
    );
  }
  try {
    await settings.set(SETTINGS_TOKEN_KEY, token);
  } catch {
    // The host can include credentials or internal configuration in errors.
    throw new TokenStorageError(
      "EVAL_TOKEN was not saved because the host could not store it encrypted. Check EMDASH_ENCRYPTION_KEY on the emdash host and try again. Detail: [redacted]",
    );
  }
  try {
    // A legacy KV value takes precedence over the encrypted setting.
    await store.kv.delete(CONFIG_TOKEN_KEY);
  } catch {
    throw new TokenStorageError(
      "EVAL_TOKEN was saved encrypted, but legacy plaintext cleanup failed. Check KV access and retry before using the new token.",
    );
  }
}

// EmDash context surface used by the plugin, kept local so this package
// remains typecheckable without importing the full host package.
export interface ContentList {
  items: EmdashContentItem[];
  cursor?: string;
  hasMore: boolean;
}

export interface SandboxContentApi {
  list(
    collection: string,
    opts?: { limit?: number; cursor?: string },
  ): Promise<ContentList>;
  getPublicUrl(collection: string, id: string): Promise<string | null>;
  getTranslations: import("./adapter.js").ContentUrlApi["getTranslations"];
}

export interface SandboxCtx {
  kv: KvNamespace;
  // EmDash's encrypted settings store (PluginContext.settings). Optional
  // because the sandboxed descriptor path assembles its own context: a host
  // build that predates the setting leaves this undefined, and the token
  // cannot be saved there. See writeStoredTokenLocked.
  settings?: PluginSettingsAccess;
  http: SidecarHttp;
  content: SandboxContentApi;
  // EmDash injects site info; locale is the fallback for rows without
  // an explicit content locale.
  site?: { url: string; name?: string; locale?: string };
  log?: {
    info(msg: string, data?: unknown): void;
    warn(msg: string, data?: unknown): void;
    error(msg: string, data?: unknown): void;
  };
}

function logsCoverage(ctx: SandboxCtx): boolean {
  try {
    return ctx.log?.info != null;
  } catch {
    // Let hostLog isolate and report a throwing logger accessor as usual.
    return true;
  }
}

// Aggregate operational coverage only: never include article text, URLs or IDs.
function recordContentCoverage(ctx: SandboxCtx, documents: readonly EmdashDocument[]): void {
  if (!logsCoverage(ctx)) return;
  const counts = { documents: documents.length, complete: 0, partial: 0, unavailable: 0 };
  const metadata = { documents: documents.length, supplied_fields: 0, coverage_documents: 0, observed_fields: 0, unavailable_fields: 0 };
  let observed = 0, withValue = 0;
  for (const document of documents) {
    counts[cmsBodyCoverage(document)]++;
    if (document.description_source_observed === true) {
      observed++;
      if (document.description) withValue++;
    }
    if (document.meta) metadata.supplied_fields += Object.keys(document.meta).length;
    const fields = document.observed_metadata_fields;
    if (fields !== undefined) metadata.coverage_documents++;
    metadata.observed_fields += fields?.length ?? 0;
    metadata.unavailable_fields += document.unavailable_metadata_fields?.length ?? 0;
  }
  hostLog(ctx.log, "info", "aexeo.content_coverage", counts);
  hostLog(ctx.log, "info", "aexeo.page_coverage", { documents: documents.length, rendered_page: "not_observed", generated_metadata: "not_observed" });
  hostLog(ctx.log, "info", "aexeo.description_coverage", { documents: documents.length, observed, with_value: withValue, unverified: documents.length - observed });
  hostLog(ctx.log, "info", "aexeo.metadata_projection", metadata);
}

// Aggregate counts only; never log routes, gate identifiers, source text or reasons.
function recordAssessmentCoverage(ctx: SandboxCtx, result: EvaluationOutcome, documents: readonly EmdashDocument[]): void {
  if (!logsCoverage(ctx)) return;
  let passed = 0, failed = 0, notChecked = 0, mappingReports = 0, mappingEligible = 0, mappingMapped = 0, mappingUnmapped = 0;
  if (result.ok) for (const assessment of Object.values(result.assessments ?? {})) {
    if (assessment.status !== "evaluated") continue;
    if (assessment.source_mapping) {
      mappingReports++;
      mappingEligible += assessment.source_mapping.eligible;
      mappingMapped += assessment.source_mapping.mapped;
      mappingUnmapped += assessment.source_mapping.unmapped;
    }
    for (const gate of assessment.gates) {
      if (gate.status === "passed") passed++;
      else if (gate.status === "failed") failed++;
      else notChecked++;
    }
  }
  // Count only the supplied documents; extra or sitewide assessments are not
  // evidence that a particular CMS record received a preset assessment.
  let assessedDocuments = 0, missingDocuments = 0, errorDocuments = 0;
  const completeByRoute = new Map<string, boolean>();
  if (result.ok) for (const document of documents) {
    completeByRoute.set(document.route, hasCompleteBody(document));
    const assessment = result.assessments?.[document.route];
    if (assessment === undefined) missingDocuments++;
    else if (assessment.status === "error") errorDocuments++;
    else if (assessment.status === "evaluated") assessedDocuments++;
    else missingDocuments++;
  }
  // Preset collisions and withheld legacy findings are disjoint counters.
  let collidingFindings = 0, withheld = 0, incompleteBodyWithheld = 0;
  if (result.ok) for (const finding of result.findings) {
    if (finding.aexeo_origin === "content_preset") {
      if (SITE_GRAPH_RULE_IDS.has(finding.rule_id) || !isLegacyCmsObservableFinding(finding)) collidingFindings++;
    } else if (!isLegacyCmsObservableFinding(finding)) withheld++;
    else if (!completeByRoute.get(finding.path) && !isLegacyCmsObservableFinding(finding, false)) incompleteBodyWithheld++;
  }
  if (result.ok && result.fragments) {
    const totals = { evaluated: 0, not_checked: 0 };
    for (const fragments of Object.values(result.fragments)) for (const fragment of fragments) totals[fragment.status]++;
    hostLog(ctx.log, "info", "aexeo.fragment_coverage", totals);
  }
  hostLog(ctx.log, "info", "aexeo.preset_coverage", { status: result.ok ? "evaluated" : "error", documents: documents.length, assessed_documents: assessedDocuments, missing_assessments: missingDocuments, assessment_errors: errorDocuments, passed, failed, not_checked: notChecked, colliding_findings: collidingFindings, mapping_reports: mappingReports, mapping_eligible: mappingEligible, mapping_mapped: mappingMapped, mapping_unmapped: mappingUnmapped });
  hostLog(ctx.log, "info", "aexeo.cms_finding_coverage", { status: result.ok ? "evaluated" : "error", rendered_findings_withheld: withheld, incomplete_body_findings_withheld: incompleteBodyWithheld });
}

// Shape emdash's runtime hands to content:afterSave handlers. The
// host invokes hooks with `{content, collection, isNew}` (see
// emdash/dist/astro/middleware.mjs `runAfterSaveHooks`). content is
// the raw ContentItem row from storage, which we adapt to the WASM
// bridge's EmdashDocument shape with the host URL helpers.
export interface ContentAfterSaveEvent {
  content: EmdashContentItem;
  collection: string;
  isNew: boolean;
}

// Shape of emdash's content:afterDelete event. `permanent` is false when the
// entry was only trashed; a Refresh stops seeing it either way.
export interface ContentAfterDeleteEvent {
  id: string;
  collection: string;
  permanent: boolean;
}

export async function handleAfterDelete(
  event: ContentAfterDeleteEvent,
  ctx: SandboxCtx,
): Promise<void> {
  const { id, collection } = event;
  cancelSave(ctx.kv, collection, id);
  return withKvWrite(ctx.kv, async () => {
    const writes = documentWrites(ctx.kv);
    for (const { key, value } of await listOwnedDocuments(ctx.kv, collection, id)) {
      // oxlint-disable-next-line no-await-in-loop -- Finish each guarded deletion before mutating another record for this identity.
      await deleteOwnedDocumentLocked(writes, key, value);
    }
  });
}

/** Read optional sandbox mappings without logging their potentially sensitive contents. */
export async function readSandboxBlockMappings(ctx: SandboxCtx): Promise<CustomBlockMappings | undefined> {
  if (!ctx.settings) return undefined;
  try {
    const raw = await ctx.settings.get<unknown>(SETTINGS_BLOCK_MAPPINGS_KEY);
    if (raw === null || raw === "") return undefined;
    if (typeof raw !== "string" || raw.length > 65536) throw new Error("invalid mapping size or type");
    const value = parseJson(raw);
    if (!isBlockMappings(value)) throw new Error("invalid block mappings");
    return value;
  } catch {
    hostLog(ctx.log, "warn", "Aexeo custom block mappings unavailable; custom content remains unverified");
    return undefined;
  }
}

/** Read an optional JSON mapping from collection names to ordered field names. */
type SandboxFieldsState = { fields: Record<string, readonly string[]> | undefined; unavailable: boolean };

async function readSandboxFields<T>(ctx: SandboxCtx, key: string, warning: string, validField: (value: unknown) => value is T): Promise<{ fields: Record<string, readonly T[]> | undefined; unavailable: boolean }> {
  if (!ctx.settings) return { fields: undefined, unavailable: false };
  try {
    const raw = await ctx.settings.get<unknown>(key);
    if (raw === null || raw === "") return { fields: undefined, unavailable: false };
    if (typeof raw !== "string" || raw.length > 65536) throw new Error("invalid selection size or type");
    const value = parseJson(raw);
    if (!isFieldSelection(value, validField)) throw new Error("invalid selection");
    return { fields: value, unavailable: false };
  } catch {
    hostLog(ctx.log, "warn", warning);
    return { fields: undefined, unavailable: true };
  }
}

export function readSandboxContentFieldState(ctx: SandboxCtx): Promise<SandboxFieldsState> {
  return readSandboxFields(ctx, SETTINGS_CONTENT_FIELDS_KEY, "Aexeo content field selection unavailable; body coverage remains unverified", (field): field is string => typeof field === "string" && field.length > 0);
}

export async function readSandboxContentFields(ctx: SandboxCtx): Promise<Record<string, readonly string[]> | undefined> {
  return (await readSandboxContentFieldState(ctx)).fields;
}

export async function readSandboxDescriptionFields(ctx: SandboxCtx): Promise<Record<string, readonly DescriptionField[]> | undefined> {
  return (await readSandboxFields(ctx, SETTINGS_DESCRIPTION_FIELDS_KEY, "Aexeo description field selection unavailable; description remains unverified", isDescriptionField)).fields;
}

/** Read the same explicit metadata mappings used by configured hosts. */
export async function readSandboxMetadataFields(ctx: SandboxCtx): Promise<{ fields: Record<string, MetadataFields> | undefined; unavailable: boolean }> {
  if (!ctx.settings) return { fields: undefined, unavailable: false };
  try {
    const raw = await ctx.settings.get<unknown>(SETTINGS_METADATA_FIELDS_KEY);
    if (raw === null || raw === "") return { fields: undefined, unavailable: false };
    if (typeof raw !== "string" || raw.length > 65536) throw new Error("invalid selection size or type");
    const value = parseJson(raw);
    assertMetadataFields(value);
    return { fields: value, unavailable: false };
  } catch {
    hostLog(ctx.log, "warn", "Aexeo metadata field selection unavailable; metadata projection remains unverified");
    return { fields: undefined, unavailable: true };
  }
}

// EmDash 0.41 keeps the sandbox bridge available for afterSave work.
// Use the same persistence path as configured mode and evaluate through
// the sidecar that keeps WASM out of the isolate.
export async function handleAfterSave(
  event: ContentAfterSaveEvent,
  ctx: SandboxCtx,
): Promise<void> {
  return withSaveTurn(ctx.kv, event.content, async current => {
    const runtime = await readSidecarConfig(ctx);
    if (runtime === null) {
      hostLog(ctx.log, "warn",
        "Aexeo afterSave skipped: configure the evaluator URL and token on the Setup page",
      );
      return;
    }
    const [blockMappings, fields, descriptions, metadata] = await Promise.all([readSandboxBlockMappings(ctx), readSandboxContentFieldState(ctx), readSandboxDescriptionFields(ctx), readSandboxMetadataFields(ctx)]);
    if (!current()) return;
    await handleAfterSaveConfigured(event, ctx, (documents, context) =>
      metadata.unavailable
        ? Promise.resolve({ ok: false, reason: "metadata_config_unavailable", detail: "metadata field settings are unavailable or invalid" })
        : sandboxListCoverage(ctx, documents, context?.collections).then((projected) => evaluateViaSidecar(
        ctx.http,
        { url: runtime.url, authToken: runtime.token, log: ctx.log },
        projected,
        context?.collections,
      )),
      undefined,
      blockMappings,
      fields.fields?.[event.content.type],
      descriptions?.[event.content.type],
      fields.unavailable,
      metadata.fields?.[event.content.type],
    );
  });
}

// Page-scoped rules whose verdict depends on other documents. A save
// evaluates one document, which the engine sees as a one-page site: the
// link rules call every other route broken and the page an orphan, and the
// cluster rules never find the other member. Only a Refresh evaluates the
// whole document set, so these findings belong to Refresh alone.
//
// Evaluating the stored document set on each save would also answer them,
// but it costs a full-site evaluation in the editor's save hook, on top of
// a KV list that already returns every stored body.
const SITE_GRAPH_RULE_IDS: ReadonlySet<string> = new Set([
  "LNK001", // internal link target missing from the site
  "LNK002", // no inbound links
  "LNK003", // weak anchor, checked only when the target route exists
  "LNK004", // too few inbound links
  "SEO009", // hreflang alternate target missing from the site
  "SEO012", // hreflang alternate does not link back
  "SEO016", // canonical points at another crawlable route
  "SEO017", // title and description shared with another route
  "CNT005", // visible text duplicated on another route
]);

/** A content preset may deliberately reuse a legacy site rule identifier. */
export function isSiteGraphFinding(finding: Finding): boolean {
  return finding.aexeo_origin !== "content_preset" && SITE_GRAPH_RULE_IDS.has(finding.rule_id);
}

function countCmsLocations(counts: { eligible: number; mapped: number }, findings: readonly Finding[]): void {
  for (const finding of findings) {
    if (finding.aexeo_origin !== "content_preset" || finding.aexeo_source_location === undefined) continue;
    counts.eligible++;
    if (finding.aexeo_cms_location !== undefined) counts.mapped++;
  }
}

function recordCmsLocationCoverage(ctx: SandboxCtx, counts: { eligible: number; mapped: number }): void {
  hostLog(ctx.log, "info", "aexeo.cms_location_coverage", { ...counts, unmapped: counts.eligible - counts.mapped });
}

type ProjectionCoverageCounts = { documents: number; incomplete_with_blocks: number; projected_blocks_in_incomplete: number };

function countCmsProjection(counts: ProjectionCoverageCounts, document: EmdashDocument): void {
  counts.documents++;
  const blocks = document.body?.length ?? 0;
  if (blocks > 0 && cmsBodyCoverage(document) !== "complete") {
    counts.incomplete_with_blocks++;
    counts.projected_blocks_in_incomplete += blocks;
  }
}

function recordCmsProjectionCoverage(ctx: SandboxCtx, counts: ProjectionCoverageCounts): void {
  hostLog(ctx.log, "info", "aexeo.cms_projection_coverage", counts);
}

// Parameterized afterSave for the configured plugin path. Runs in
// the host's request context so all bridge calls are valid; replaces
// just this document's findings (sitewide/template findings stay
// untouched until the next Refresh, which sweeps the whole site).
// Stored SITE_GRAPH_RULE_IDS findings are carried over the same way, so
// they can lag this save until the next Refresh.
//
// Optional `suppressionFilter` is applied AFTER the evaluator runs
// but BEFORE writing to KV — suppressed findings never reach the
// dashboard, the /findings page, or the per-document panel. The
// filter is host policy (configured via aexeoPlugin({ suppressions }));
// the engine itself is unchanged.
export async function handleAfterSaveConfigured(
  event: ContentAfterSaveEvent,
  ctx: SandboxCtx,
  evaluator: EvaluatorFn,
  suppressionFilter?: SuppressionFilter,
  blockMappings?: CustomBlockMappings,
  contentFields?: readonly string[],
  descriptionFields?: readonly DescriptionField[],
  contentFieldsUnavailable = false,
  metadataFields?: MetadataFields,
  titleFields?: readonly DescriptionField[],
): Promise<void> {
  // Freeze a configured fragment source before host calls can yield.
  const sourceSnapshot = evaluator.captureSourceItem?.(event.content);
  const content = sourceSnapshot ?? event.content;
  return withSaveTurn(ctx.kv, content, async current => {
    // Capture the prior identity before host calls: a later save or delete must
    // not be overwritten if adaptation fails while it is in progress.
    const prior = await listOwnedDocuments(ctx.kv, content.type, content.id);
    if (prior.some(({ value }) => isOlderRevision(content.updatedAt, value.meta.updatedAt))) {
      hostLog(ctx.log, "info", "Aexeo afterSave skipped: a newer save exists");
      return;
    }
    let adapted: Awaited<ReturnType<typeof adaptContentItemWithContext>>;
    try {
      adapted = await adaptContentItemWithContext(
        content,
        ctx.content,
        ctx.site?.locale,
        blockMappings,
        contentFields,
        descriptionFields,
        metadataFields,
        titleFields,
      );
    } catch {
      // No reliable route exists for a new item or an ambiguous prior identity.
      hostLog(ctx.log, "info", "aexeo.adaptation_coverage", { failed: 1 });
      hostLog(ctx.log, "error", "Aexeo afterSave adaptation failed");
      const previous = prior.length === 1 ? prior[0]?.value : undefined;
      if (previous !== undefined) await withKvWrite(ctx.kv, async () => {
        if (current()) await markAdaptationUnavailableLocked(ctx, documentWrites(ctx.kv), content, previous);
      });
      return;
    }
    const document = adapted.document;
    if (contentFieldsUnavailable && document.body !== undefined) document.body_capabilities = [];
    recordContentCoverage(ctx, [document]);
    const { kv, log } = ctx;

    // Persist the WASM-shaped document and metadata, including the exact
    // public URL resolved by EmDash, so the admin needs no second lookup.
    const stored: StoredDocument = { document, meta: adapted.meta };
    const saved = await withKvWrite(kv, async () => {
      if (!current()) return false;
      const persisted = await persistDocumentLocked(documentWrites(kv), stored);
      switch (persisted.status) {
        case "changed":
          hostLog(log, "info", "Aexeo afterSave discarded: document changed while saving");
          return false;
        case "older":
          hostLog(log, "info", "Aexeo afterSave skipped: a newer save exists");
          return false;
        case "collision":
          // A single save cannot establish that the other owner disappeared.
          await markRouteCollisionLocked(ctx, document.route, persisted.existing, persisted.owners);
          recordRouteCollisions(ctx, 1, "save");
          return false;
        case "saved":
          return true;
      }
    });
    if (!saved || !current()) return;

    const result = await evaluateSafely(evaluator, [document], { collections: [adapted.meta.collection], sourceItems: [sourceSnapshot] });
    recordAssessmentCoverage(ctx, result, [document]);
    await withKvWrite(kv, async () => {
      if (!current() || (!result.ok && await isSuperseded(kv, stored))) {
        hostLog(log, "info", "Aexeo afterSave discarded: document changed while evaluating");
        return;
      }
      if (!result.ok) {
        hostLog(log, "error", "Aexeo afterSave evaluator failure", { reason: result.reason });
        await kv.set(findingsKey(document.route), {
          route: document.route, findings: [],
          assessment: { status: "error", reason: result.reason, detail: result.detail },
        });
        return;
      }

      // Page-scoped findings replace this route's stored set; site-graph,
      // sitewide and template-scoped findings are left for the next Refresh.
      const previousFindings = await readFindings(kv, document.route);
      const complete = hasCompleteBody(document);
      const storedGraphFindings = previousFindings.filter(
        (finding) => isSiteGraphFinding(finding) && isCmsObservableFinding(finding, complete),
      );
      const pageFindings = [
        ...result.findings.filter(
          (finding) =>
            finding.scope === "page" && !isSiteGraphFinding(finding) && isCmsObservableFinding(finding, complete),
        ).map((finding) => withCmsSourceLocation(finding, stored)),
        ...storedGraphFindings,
      ];
      const filtered =
        suppressionFilter === undefined
          ? pageFindings
          : suppressionFilter.apply(
              {
                route: document.route,
                collection: adapted.meta.collection,
                status: adapted.meta.status,
              },
              pageFindings,
            );
      // Another client can still change this namespace while reading graph findings.
      if (!current() || await isSuperseded(kv, stored)) return;
      if (logsCoverage(ctx)) {
        const cmsLocationCounts = { eligible: 0, mapped: 0 };
        countCmsLocations(cmsLocationCounts, filtered);
        recordCmsLocationCoverage(ctx, cmsLocationCounts);
        const projectionCounts: ProjectionCoverageCounts = { documents: 0, incomplete_with_blocks: 0, projected_blocks_in_incomplete: 0 };
        countCmsProjection(projectionCounts, document);
        recordCmsProjectionCoverage(ctx, projectionCounts);
      }
      await kv.set(findingsKey(document.route), {
        route: document.route,
        findings: filtered,
        body_coverage: cmsBodyCoverage(document),
        metadata_coverage: cmsMetadataCoverage(document),
        ...(document.body === undefined ? {} : { body_projected_blocks: document.body.length }),
        ...(adapted.meta.unmappedComponents === undefined ? {} : { body_unmapped_components: adapted.meta.unmappedComponents }),
        ...(result.assessments?.[document.route] === undefined ? {} : { assessment: result.assessments[document.route] }),
        ...(result.fragments?.[document.route] === undefined ? {} : { fragments: result.fragments[document.route] }),
      });
    });
  });
}

// Default set of content collections the plugin sweeps when an admin
// clicks Refresh. The user can override this set via the collection
// options on aexeoPlugin().
export const DEFAULT_COLLECTIONS = ["posts", "pages"] as const;

export interface RefreshSummary {
  documentsScanned: number;
  routesUpdated: number;
  totalFindings: number;
  errors: string[];
}

// Result of an evaluation pass — either findings or a structured
// failure. The `reason` discriminator is opaque to evaluateAndPersistAll;
// it just gets surfaced in the RefreshSummary.errors list.
export type DocumentAssessment =
  | { status: "not_configured"; reason: "preset_not_configured" | "collection_excluded" }
  | { status: "evaluated"; preset: string; selection_source?: import("./preset-selection.js").PresetSelectionSource; gates: Pick<import("./content.js").ContentGateResult, "gate_id" | "status" | "blocking" | "scope" | "required_capability" | "reason" | "measurements">[]; source_mapping?: { eligible: number; mapped: number; unmapped: number } }
  | { status: "error"; reason: string; detail: string };

export type EvaluationOutcome =
  | { ok: true; findings: Finding[]; assessments?: Record<string, DocumentAssessment>; fragments?: Record<string, import("./fragment-evaluation.js").FragmentAssessment[]> }
  | { ok: false; reason: string; detail: string };

// Pluggable evaluator. Two implementations live in this package:
//
//   - Configured plugin (in-process, default): calls the WASM bridge
//     directly via src/wasm-init.ts. No sidecar, no fetch, no token.
//     Works because configured plugins run in the host Worker with
//     full access to compiled WASM bound by the bundler.
//   - Sandboxed plugin (legacy/future-public): calls a deployed
//     sidecar Worker via the bridge's http.fetch. Required when the
//     plugin runs inside emdash's Worker Loader sandbox where the
//     1.2MB WASM blows the 50ms cpuMs budget at module init.
//
// evaluateAndPersistAll is symmetric across the two — only this
// function differs.
export type EvaluatorFn = ((
  documents: readonly EmdashDocument[],
  context?: { collections: readonly string[]; sourceItems?: readonly (EmdashContentItem | undefined)[] },
) => Promise<EvaluationOutcome>) & { captureSourceItem?: (item: EmdashContentItem) => EmdashContentItem | undefined };

// Invalidate the evaluated snapshot as well as its findings, so an older
// in-flight evaluation cannot subsequently restore results for that snapshot.
async function markAdaptationUnavailableLocked(
  ctx: SandboxCtx, writes: DocumentWrites, item: EmdashContentItem, previous: StoredDocument,
): Promise<void> {
  if (isOlderRevision(item.updatedAt, previous.meta.updatedAt) || await isSuperseded(ctx.kv, previous)) return;
  const unavailable: StoredDocument = {
    document: { route: previous.document.route, title: previous.document.title },
    meta: {
      id: item.id, collection: item.type, slug: item.slug,
      status: item.status, title: previous.meta.title, publicUrl: null,
      adaptationFailed: true,
      ...(item.updatedAt === undefined ? {} : { updatedAt: item.updatedAt }),
    },
  };
  if ((await persistDocumentLocked(writes, unavailable)).status !== "saved" || await isSuperseded(ctx.kv, unavailable)) return;
  recordContentCoverage(ctx, [unavailable.document]);
  await ctx.kv.set(findingsKey(unavailable.document.route), {
    route: unavailable.document.route, findings: [],
    assessment: { status: "error", reason: "adaptation_failed", detail: "The CMS record could not be adapted." },
  });
}

// Evaluators are host-provided and may throw, including on a WASM trap.
// Do not persist exception text: it can contain content or credentials.
async function evaluateSafely(
  evaluator: EvaluatorFn,
  documents: readonly EmdashDocument[],
  context: { collections: readonly string[]; sourceItems?: readonly (EmdashContentItem | undefined)[] },
): Promise<EvaluationOutcome> {
  try {
    return await evaluator(documents, context);
  } catch {
    return { ok: false, reason: "evaluator_exception", detail: "The evaluator failed unexpectedly." };
  }
}

// A complete refresh also replaces the sitewide bucket. Even two identical
// snapshots can yield different findings, so the latest invocation owns it.
const latestRefresh = new WeakMap<KvNamespace, symbol>();

// Walks the content collections, evaluates the full set via the
// supplied evaluator, and writes findings per-route into KV. This
// runs from the admin route handler — which has a live request
// context where kv/http/content bridges work in either plugin mode.
//
// Optional `suppressionFilter` filters per-route findings (and
// sitewide-bucketed findings under "*") before writing to KV.
// Suppressions are host policy; the engine and the bridge are
// unchanged.
export async function evaluateAndPersistAll(
  ctx: SandboxCtx,
  options: {
    collections?: readonly string[];
    evaluator: EvaluatorFn;
    suppressionFilter?: SuppressionFilter;
    blockMappings?: CustomBlockMappings | undefined;
    contentFieldsByCollection?: Record<string, readonly string[]> | undefined;
    contentFieldsUnavailable?: boolean | undefined;
    descriptionFieldsByCollection?: Record<string, readonly DescriptionField[]> | undefined;
  titleFieldsByCollection?: Record<string, readonly DescriptionField[]> | undefined;
    metadataFieldsByCollection?: Record<string, MetadataFields> | undefined;
  },
): Promise<RefreshSummary> {
  const collections = options.collections ?? DEFAULT_COLLECTIONS;
  const suppressionFilter = options.suppressionFilter;
  const { kv, log } = ctx;
  const summary: RefreshSummary = {
    documentsScanned: 0,
    routesUpdated: 0,
    totalFindings: 0,
    errors: [],
  };

  // Taken before listing content, so anything stored after this point is
  // recognizably newer than the sweep. See removeStaleDocuments.
  const attempt = Symbol();
  latestRefresh.set(kv, attempt);
  const superseded = () => {
    summary.errors.push("Refresh superseded by a newer request.");
    return summary;
  };
  const [storedAtStart, collisionsAtStart] = await withKvWrite(kv, () =>
    Promise.all([readAllStoredDocuments(kv), kv.list<unknown>("findings:").then(collisionIndex)]),
  );
  if (latestRefresh.get(kv) !== attempt) return superseded();
  const initialByRoute = new Map(storedAtStart.map((stored) => [stored.document.route, stored]));
  // A move changes the route, but the revision still belongs to the CMS identity.
  const storedByCollection = new Map<string, Map<string, StoredDocument[]>>();
  for (const stored of storedAtStart) {
    const byId = storedByCollection.get(stored.meta.collection) ?? new Map<string, StoredDocument[]>();
    const entries = byId.get(stored.meta.id) ?? [];
    entries.push(stored);
    byId.set(stored.meta.id, entries);
    storedByCollection.set(stored.meta.collection, byId);
  }

  // 1. Pull every document from each collection. The bridge
  //    enforces a per-call limit of 100; iterate by cursor so the full
  //    set is collected even on larger sites. Empty collections (or
  //    permissions errors) are tolerated — they accrue to summary.errors.
  const documents: EmdashDocument[] = [];
  const documentCollections: string[] = [];
  const sourceItems: (EmdashContentItem | undefined)[] = [];
  const adaptedByRoute = new Map<string, StoredDocument>();
  const documentRoutes = new Set<string>();
  const duplicateRoutes = new Set<string>();
  const adaptationFailures: Array<{ item: EmdashContentItem; collection: string }> = [];
  const listingCoverage = { collections: collections.length, read_failures: 0, invalid_responses: 0, invalid_items: 0, pagination_failures: 0 };
  for (const collection of collections) {
    let cursor: string | undefined;
    const seenCursors = new Set<string>();
    do {
      try {
        // oxlint-disable-next-line no-await-in-loop -- Only the previous page can supply the next valid cursor.
        const page: ContentList = await ctx.content.list(collection, {
          limit: 100,
          ...(cursor === undefined ? {} : { cursor }),
        });
        if (!isObject(page) || !Array.isArray(page.items) || typeof page.hasMore !== "boolean") {
          listingCoverage.invalid_responses += 1;
          summary.errors.push(`${collection}: invalid content listing response`);
          break;
        }
        // Capture every configured source before a host read can yield, even
        // for rows waiting on a worker. Fold successes and failures in CMS order.
        const rows = Array.from(page.items, item => {
          if (!isObject(item) || typeof item.id !== "string" || item.id.trim() === "") {
            listingCoverage.invalid_items += 1;
            return { error: "invalid content listing item" };
          }
          const prior = storedByCollection.get(collection)?.get(item.id);
          if (prior?.some(previous => isOlderRevision(item.updatedAt, previous.meta.updatedAt))) {
            return { error: "listing contains an older revision" };
          }
          try {
            const sourceSnapshot = options.evaluator.captureSourceItem?.(item);
            return { item: sourceSnapshot ?? item, sourceSnapshot };
          } catch {
            return { error: "content adaptation failed", item };
          }
        });
        // oxlint-disable-next-line no-await-in-loop -- Drain page workers before advancing the cursor and expiring the URL cache.
        const outcomes = await mapContentPage(rows, ctx.content, async (row, pageApi) => {
          if (row.error !== undefined) return row;
          try {
            const adapted = await adaptContentItemWithContext(
              row.item,
              pageApi,
              ctx.site?.locale,
              options.blockMappings,
              options.contentFieldsByCollection?.[collection],
              options.descriptionFieldsByCollection?.[collection],
              options.metadataFieldsByCollection?.[collection],
              options.titleFieldsByCollection?.[collection],
            );
            return { adapted, sourceSnapshot: row.sourceSnapshot };
          } catch {
            // Exception messages may contain content or credentials.
            return { error: "content adaptation failed", item: row.item };
          }
        });
        for (const outcome of outcomes) {
          if (outcome.error !== undefined) {
            if (outcome.item) adaptationFailures.push({ item: outcome.item, collection });
            summary.errors.push(`${collection}: ${outcome.error}`);
            continue;
          }
          const { adapted, sourceSnapshot } = outcome;
          if (options.contentFieldsUnavailable && adapted.document.body !== undefined) adapted.document.body_capabilities = [];
          documents.push(adapted.document);
          documentCollections.push(adapted.meta.collection);
          sourceItems.push(sourceSnapshot);
          if (documentRoutes.has(adapted.document.route)) duplicateRoutes.add(adapted.document.route);
          documentRoutes.add(adapted.document.route);
          adaptedByRoute.set(adapted.document.route, adapted);
        }
        if (page.hasMore) {
          if (typeof page.cursor !== "string" || page.cursor.trim() === "" || seenCursors.has(page.cursor)) {
            listingCoverage.pagination_failures += 1;
            summary.errors.push(`${collection}: incomplete pagination: missing or repeated cursor`);
            break;
          }
          seenCursors.add(page.cursor);
          cursor = page.cursor;
        } else {
          cursor = undefined;
        }
      } catch {
        // Host exceptions may contain content or credentials; never expose them.
        listingCoverage.read_failures += 1;
        summary.errors.push(`${collection}: content listing failed`);
        cursor = undefined;
      }
    } while (cursor !== undefined);
  }
  hostLog(ctx.log, "info", "aexeo.cms_listing", listingCoverage);
  summary.documentsScanned = documents.length;
  recordContentCoverage(ctx, documents);
  // An incomplete sweep cannot displace an owner who might still be present.
  const scannedCollections = new Set(collections);
  for (const prior of storedAtStart) {
    const candidate = adaptedByRoute.get(prior.document.route);
    if (candidate && (prior.meta.id !== candidate.meta.id || prior.meta.collection !== candidate.meta.collection) &&
        (summary.errors.length > 0 || !scannedCollections.has(prior.meta.collection))) {
      duplicateRoutes.add(prior.document.route);
    }
  }
  if (duplicateRoutes.size > 0) {
    summary.errors.push("Multiple CMS records resolve to the same route; affected evaluations are unavailable.");
    recordRouteCollisions(ctx, duplicateRoutes.size, "refresh");
  }
  const withheldRoutes = new Set(duplicateRoutes);
  await withKvWrite(kv, async () => {
    if (latestRefresh.get(kv) !== attempt) return;
    const writes = documentWrites(kv);
    for (const [route, collision] of collisionsAtStart) {
      if (!documentRoutes.has(route) && !coversOwners(collision, scannedCollections)) {
        summary.errors.push("A previous route collision requires a complete refresh of all affected collections.");
        break;
      }
    }
    // Take a fresh observation after CMS reads, inside the write queue. Both
    // hosts return the full prefix with values. Avoid loading it for one small
    // batch, and never reuse these results for a later mutation guard.
    const preflight = await preflightFindings(kv, documentRoutes);
    for (const route of documentRoutes) {
      const collision = preflight.get(route);
      if (collision?.snapshot !== collisionsAtStart.get(route)?.snapshot ||
          (collision && (summary.errors.length > 0 || !coversOwners(collision, scannedCollections)))) {
        withheldRoutes.add(route);
      }
    }
    if (withheldRoutes.size > 0 && summary.errors.length === 0) {
      summary.errors.push("A previous route collision requires a complete refresh of all affected collections.");
    }
    function collectionAt(index: number): string {
      const collection = documentCollections[index];
      if (collection === undefined) throw new Error("Refresh lost the document's collection");
      return collection;
    }
    const dropDocuments = (routes: ReadonlySet<string>) => {
      let kept = 0;
      for (const [index, document] of documents.entries()) {
        if (routes.has(document.route)) continue;
        documents[kept] = document;
        documentCollections[kept] = collectionAt(index);
        sourceItems[kept] = sourceItems[index];
        kept++;
      }
      documents.length = kept;
      documentCollections.length = kept;
      sourceItems.length = kept;
    };
    if (withheldRoutes.size > 0) {
      // A route-keyed report cannot safely associate findings with either record.
      const documentsForCollision = new Map<string, string[]>();
      for (const [index, { route }] of documents.entries()) {
        if (duplicateRoutes.has(route)) {
          const owners = documentsForCollision.get(route) ?? [];
          owners.push(collectionAt(index));
          documentsForCollision.set(route, owners);
        }
      }
      dropDocuments(withheldRoutes);
      for (const route of withheldRoutes) {
        adaptedByRoute.delete(route);
        documentRoutes.delete(route);
        if (!duplicateRoutes.has(route)) continue;
        const prior = initialByRoute.get(route) ?? null;
        const owners = documentsForCollision.get(route) ?? [];
        if (prior) owners.push(prior.meta.collection);
        // oxlint-disable-next-line no-await-in-loop -- Check and mark each owner before starting the next KV mutation.
        await markRouteCollisionLocked(ctx, route, prior, owners);
      }
    }
    if (adaptationFailures.length > 0) {
      hostLog(ctx.log, "info", "aexeo.adaptation_coverage", { failed: adaptationFailures.length });
      for (const { item, collection } of adaptationFailures) {
        for (const stored of storedByCollection.get(collection)?.get(item.id) ?? []) {
          if (documentRoutes.has(stored.document.route)) continue;
          // oxlint-disable-next-line no-await-in-loop -- Invalidating one revision can remove other routes for the same identity.
          await markAdaptationUnavailableLocked(ctx, writes, item, stored);
        }
      }
    }

    // 2. Persist documents (with metadata) in KV — the score widget
    //    and admin findings page both read these. Metadata carries the
    //    editor identity and EmDash-resolved public URL.
    const changedRoutes = new Set<string>();
    for (const stored of adaptedByRoute.values()) {
      const route = stored.document.route;
      const initial = initialByRoute.get(route) ?? null;
      // New routes always change validation inputs. Overlap the one cache
      // read with the ownership check, then invalidate only if it passes.
      // oxlint-disable-next-line no-await-in-loop -- Read the current owner immediately before its write, after earlier mutations.
      const [current, cached] = await Promise.all([
        readStoredDocument(kv, route), preflight.has(route) ? kv.get(findingsKey(route)) : null,
        initial === null ? writes.prepare() : undefined,
      ]);
      // A save or delete may land while listing or adapting, including at the
      // same timestamp. Keep that newer state and do not evaluate the stale
      // snapshot. The queue is local to this client. Other clients still lack
      // an atomic compare-and-set between this read and the following write.
      if ((initial === null ? current !== null : !sameStoredDocument(initial, current)) ||
          parseRouteCollision(cached)?.snapshot !== collisionsAtStart.get(route)?.snapshot) {
        changedRoutes.add(route);
        continue;
      }
      // oxlint-disable-next-line no-await-in-loop -- Complete the checked write before validating the next owner's snapshot.
      if (!await replaceDocumentLocked(writes, current, stored, cached)) changedRoutes.add(route);
    }
    if (changedRoutes.size) {
      hostLog(ctx.log, "info", "aexeo.refresh_concurrent_changes", { routes: changedRoutes.size });
      summary.errors.push("Sitewide checks unavailable: content changed during refresh.");
      for (const route of changedRoutes) {
        withheldRoutes.add(route);
        adaptedByRoute.delete(route);
        documentRoutes.delete(route);
      }
      dropDocuments(changedRoutes);
    }
  });
  if (latestRefresh.get(kv) !== attempt) return superseded();
  const inventoryComplete = summary.errors.length === 0;

  // 3. Evaluate via the supplied evaluator and group findings by
  //    route. The evaluator strategy (in-process WASM vs sidecar
  //    fetch) is the only configured-vs-sandboxed difference.
  const result = await evaluateSafely(options.evaluator, documents, { collections: documentCollections, sourceItems });
  recordAssessmentCoverage(ctx, result, documents);
  return withKvWrite(kv, async () => {
    if (latestRefresh.get(kv) !== attempt) return superseded();
    if (!result.ok) {
      hostLog(log, "error", "Aexeo refresh evaluator failure", { reason: result.reason });
      summary.errors.push(`${result.reason}: ${result.detail}`);
      hostLog(ctx.log, "info", "aexeo.sitewide_coverage", { status: "evaluation_error" });
      await kv.set(findingsKey("*"), {
        route: "*", findings: [],
        assessment: { status: "error", reason: result.reason, detail: result.detail },
      });
      for (const [route, stored] of adaptedByRoute) {
        // oxlint-disable-next-line no-await-in-loop -- Recheck ownership after the prior write before publishing this failure.
        if (!collisionsAtStart.has(route) && !(await isSuperseded(kv, stored))) {
          // oxlint-disable-next-line no-await-in-loop -- Finish the guarded failure write before checking another revision.
          await kv.set(findingsKey(route), {
            route, findings: [],
            assessment: { status: "error", reason: result.reason, detail: result.detail },
          });
        }
      }
      return summary;
    }

    const findingsByRoute = new Map<string, Finding[]>();
    findingsByRoute.set("*", []); // Replace stale sitewide findings even when the new set is empty.
    for (const route of documentRoutes) {
      findingsByRoute.set(route, []);
    }
    const completeByRoute = new Map<string, boolean>();
    let allBodiesComplete = true;
    for (const document of documents) {
      const complete = hasCompleteBody(document);
      completeByRoute.set(document.route, complete);
      if (!complete) allBodiesComplete = false;
    }
    // Compare after evaluation: saves, deletions, and creations can invalidate
    // every cross-document conclusion, even if their own page writes are guarded.
    // An incomplete inventory already withholds these findings and stale cleanup.
    const changed = inventoryComplete && await refreshInputChanged(kv, scannedCollections, adaptedByRoute, initialByRoute, collisionsAtStart);
    const coverageStatus = !inventoryComplete ? "inventory_incomplete" : changed ? "changed_during_refresh" : !allBodiesComplete ? "body_incomplete" : "complete";
    const globalCoverageComplete = coverageStatus === "complete";
    hostLog(ctx.log, "info", "aexeo.sitewide_coverage", { status: coverageStatus });
    const globalAssessment: DocumentAssessment | undefined = globalCoverageComplete ? undefined : {
      status: "error",
      reason: coverageStatus,
      detail: coverageStatus === "changed_during_refresh" ? "Sitewide and cross-document checks are unavailable because content changed during refresh." : "Sitewide and cross-document checks are unavailable because the CMS input is incomplete.",
    };
    if (changed) {
      summary.errors.push("Sitewide checks unavailable: content changed during refresh.");
    } else if (!allBodiesComplete && inventoryComplete) {
      summary.errors.push("Sitewide checks unavailable: one or more document bodies are incomplete.");
    }
    for (const finding of result.findings) {
      if (finding.scope === "page" && withheldRoutes.has(finding.path)) continue;
      if (!globalCoverageComplete && (finding.scope !== "page" || isSiteGraphFinding(finding))) continue;
      const complete = finding.scope === "page" ? completeByRoute.get(finding.path) ?? false : allBodiesComplete;
      if (!isCmsObservableFinding(finding, complete)) continue;
      // The bridge tags page-scope findings with a path that maps to
      // our document route; sitewide and template-scope findings get
      // bucketed under "*" so the findings page can list them under a
      // dedicated row.
      const bucket = finding.scope === "page" ? finding.path : "*";
      const list = findingsByRoute.get(bucket) ?? [];
      list.push(withCmsSourceLocation(finding, adaptedByRoute.get(bucket)));
      findingsByRoute.set(bucket, list);
    }

    // 4. Write findings per route. This both creates new entries and
    //    overwrites cleared routes (a route with zero findings stores
    //    an empty array — the findings page treats that as "clean").
    //    Suppressions are applied here, before the KV write, so
    //    suppressed findings never make it into the editor surface.
    //    For per-document routes we look up the stored meta so
    //    collection/status selectors have the data they need; sitewide
    //    findings (bucket "*") get a context with route "*" only —
    //    collection/status selectors on those rules are no-ops, by
    //    design (sitewide findings are inherently cross-document).
    let totalAfterSuppression = 0;
    const logCoverage = logsCoverage(ctx);
    const cmsLocationCounts = { eligible: 0, mapped: 0 };
    const projectionCounts: ProjectionCoverageCounts = { documents: 0, incomplete_with_blocks: 0, projected_blocks_in_incomplete: 0 };
    for (const [route, findings] of findingsByRoute) {
      const stored = adaptedByRoute.get(route);
      // A save or delete that landed during the sweep owns this route now.
      const expected = collisionsAtStart.get(route);
      if (expected && (!inventoryComplete || changed)) continue;
      // oxlint-disable-next-line no-await-in-loop -- A save during the previous write can supersede this route's findings.
      if (stored && await isSuperseded(kv, stored, expected)) continue;
      const context = {
        route,
        ...(stored?.meta.collection === undefined
          ? {}
          : { collection: stored.meta.collection }),
        ...(stored?.meta.status === undefined
          ? {}
          : { status: stored.meta.status }),
      };
      const filtered =
        suppressionFilter === undefined
          ? findings
          : suppressionFilter.apply(context, findings);
      if (logCoverage) {
        countCmsLocations(cmsLocationCounts, filtered);
        if (stored) countCmsProjection(projectionCounts, stored.document);
      }
      // oxlint-disable-next-line no-await-in-loop -- Commit the checked findings before counting them or checking another owner.
      await kv.set(findingsKey(route), {
        route, findings: filtered,
        ...(stored === undefined ? {} : { body_coverage: cmsBodyCoverage(stored.document), metadata_coverage: cmsMetadataCoverage(stored.document) }),
        ...(stored?.document.body === undefined ? {} : { body_projected_blocks: stored.document.body.length }),
        ...(stored?.meta.unmappedComponents === undefined ? {} : { body_unmapped_components: stored.meta.unmappedComponents }),
        ...(result.fragments?.[route] === undefined ? {} : { fragments: result.fragments[route] }),
        ...(route === "*" && globalAssessment !== undefined ? { assessment: globalAssessment } :
          result.assessments?.[route] === undefined ? {} : { assessment: result.assessments[route] }),
      });
      summary.routesUpdated += 1;
      totalAfterSuppression += filtered.length;
    }
    if (logCoverage) {
      recordCmsLocationCoverage(ctx, cmsLocationCounts);
      recordCmsProjectionCoverage(ctx, projectionCounts);
    }
    summary.totalFindings = totalAfterSuppression;
    if (inventoryComplete && !changed) {
      await removeStaleDocumentsLocked(ctx, scannedCollections, documentRoutes, initialByRoute, collisionsAtStart);
      // Clear orphaned collision markers only when the same marker existed at
      // the start and every known owner collection was fully scanned.
      for (const [route, previous] of collisionsAtStart) {
        if (route === "*" || documentRoutes.has(route) || !coversOwners(previous, scannedCollections)) continue;
        // oxlint-disable-next-line no-await-in-loop -- Check and delete only a still-orphaned marker before advancing.
        await deleteOrphanedFindingsLocked(kv, route, previous);
      }
    }
    return summary;
  });
}

// Compare the evaluated records with the currently stored snapshot. Existing
// records absent from the CMS listing may be stale; only count them as changes
// if they were created or modified since the sweep started. This is an
// observation, not a transaction: the KV API has no compare-and-set.
async function refreshInputChanged(
  kv: KvNamespace,
  selected: ReadonlySet<string>,
  evaluated: ReadonlyMap<string, StoredDocument>,
  initialByRoute: ReadonlyMap<string, StoredDocument>,
  initialCollisions: ReadonlyMap<string, RouteCollision>,
): Promise<boolean> {
  const [current, findings] = await Promise.all([readAllStoredDocuments(kv), kv.list<unknown>("findings:")]);
  const collisions = collisionIndex(findings);
  if (collisions.size !== initialCollisions.size) return true;
  for (const [route, previous] of initialCollisions) {
    if (collisions.get(route)?.snapshot !== previous.snapshot) return true;
  }
  const currentByRoute = new Map(current.map((entry) => [entry.document.route, entry]));
  for (const [route, entry] of evaluated) {
    if (!sameStoredDocument(entry, currentByRoute.get(route))) return true;
  }
  for (const entry of current) {
    const route = entry.document.route;
    if (!evaluated.has(route) && (entry.meta.collection === "" || selected.has(entry.meta.collection)) && !sameStoredDocument(entry, initialByRoute.get(route))) return true;
  }
  return false;
}

async function readStoredDocument(
  kv: KvNamespace,
  route: string,
): Promise<StoredDocument | null> {
  return toStoredDocument(await kv.get<unknown>(documentKey(route)));
}

// Keep only the presence of cached results and the exact collision markers.
// Cold routes need no invalidation. Re-read cached values at mutation time.
async function preflightFindings(kv: KvNamespace, routes: ReadonlySet<string>) {
  const entries = routes.size > 16 ? await kv.list<unknown>("findings:")
    : await Promise.all(Array.from(routes, async route => {
      const key = findingsKey(route);
      return { key, value: await kv.get(key) };
    }));
  const cached = new Map<string, RouteCollision | null>();
  for (const { key, value } of entries) {
    const route = key.slice("findings:".length);
    if (value != null && routes.has(route)) cached.set(route, parseRouteCollision(value));
  }
  return cached;
}

// Compare the whole evaluated snapshot, including metadata. Timestamps can be
// missing or equal for different saves, so they cannot establish identity.
function sameStoredDocument(a: StoredDocument | null | undefined, b: StoredDocument | null | undefined): boolean {
  if (a == null || b == null) return false;
  // A fresh CMS projection may omit span marks that KV readers normalize.
  const current = JSON.stringify(b);
  return JSON.stringify(a) === current || JSON.stringify(toStoredDocument(a)) === current;
}

// Only a covering refresh may replace a collision it observed before listing.
// The host KV offers no atomic compare-and-set; a later write can still race.
async function isSuperseded(kv: KvNamespace, evaluated: StoredDocument, expected?: RouteCollision): Promise<boolean> {
  const route = evaluated.document.route;
  const [current, collision] = await Promise.all([readStoredDocument(kv, route), readRouteCollision(kv, route)]);
  return !sameStoredDocument(evaluated, current) || collision?.snapshot !== expected?.snapshot;
}

type SaveOutcome =
  | { status: "saved" }
  | { status: "older" }
  | { status: "changed" }
  | { status: "collision"; existing: StoredDocument | null; owners: string[] };

// Recheck revisions after adaptation, before evaluating any claim on a route.
async function persistDocumentLocked(writes: DocumentWrites, stored: StoredDocument): Promise<SaveOutcome> {
  const { kv } = writes;
  const route = stored.document.route;
  const sameEntry = await listOwnedDocuments(kv, stored.meta.collection, stored.meta.id);
  if (
    sameEntry.some(({ value: previous }) =>
      isOlderRevision(stored.meta.updatedAt, previous.meta.updatedAt),
    )
  ) {
    return { status: "older" };
  }
  const [existing, cached] = await Promise.all([readStoredDocument(kv, route), kv.get(findingsKey(route))]);
  const collision = parseRouteCollision(cached);
  if (collision || (existing && (existing.meta.id !== stored.meta.id || existing.meta.collection !== stored.meta.collection))) {
    const owners = existing ? [existing.meta.collection, stored.meta.collection] : [stored.meta.collection];
    return { status: "collision", existing, owners };
  }
  let moved = false;
  for (const { key, value: previous } of sameEntry) {
    if (previous.document.route === route) continue;
    // oxlint-disable-next-line no-await-in-loop -- Finish each guarded removal of the old identity before claiming its new route.
    if (!await deleteOwnedDocumentLocked(writes, key, previous)) return { status: "changed" };
    moved = true;
  }
  // Cleanup can yield to another client claiming the destination.
  if (moved && !await sameRouteSnapshot(kv, route, existing, cached)) return { status: "changed" };
  return await replaceDocumentLocked(writes, existing, stored, cached) ? { status: "saved" } : { status: "changed" };
}

async function sameRouteSnapshot(kv: KvNamespace, route: string, previous: StoredDocument | null, cached: unknown) {
  const [current, result] = await Promise.all([readStoredDocument(kv, route), kv.get(findingsKey(route))]);
  return (previous === null ? current === null : sameStoredDocument(previous, current)) &&
    (cached == null ? result == null : JSON.stringify(result) === JSON.stringify(cached));
}

// Findings and documents occupy separate slots. Withdraw revision-specific
// evidence first, so a failed result write leaves no previous assessment.
// Fragment inputs can change without changing the projected document.
async function replaceDocumentLocked(
  writes: DocumentWrites, previous: StoredDocument | null, next: StoredDocument, cached: unknown,
): Promise<boolean> {
  const { kv } = writes;
  const route = next.document.route;
  const changed = !sameStoredDocument(next, previous);
  const pending = changed && writes.beforeChange(previous, next);
  if (pending) {
    await pending;
    if (!await sameRouteSnapshot(kv, route, previous, cached)) return false;
  }
  if (cached != null && !parseRouteCollision(cached) && (changed || (isObject(cached) && cached.fragments !== undefined))) {
    const sameOwner = previous?.meta.id === next.meta.id && previous.meta.collection === next.meta.collection;
    const graph = sameOwner && hasCompleteBody(next.document)
      ? decodeFindings(cached)?.findings.filter(finding => isSiteGraphFinding(finding) && isCmsObservableFinding(finding)) ?? []
      : [];
    if (graph.length > 0) await kv.set(findingsKey(route), { route, findings: graph });
    else await kv.delete(findingsKey(route));
    if (!await sameRouteSnapshot(kv, route, previous, graph.length > 0 ? { route, findings: graph } : null)) return false;
  }
  if (changed) await kv.set(documentKey(route), next);
  return true;
}

async function readRouteCollision(kv: KvNamespace, route: string): Promise<RouteCollision | null> {
  return parseRouteCollision(await kv.get<unknown>(findingsKey(route)));
}

async function deleteOwnedDocumentLocked(
  writes: DocumentWrites, key: string, expected: StoredDocument, coveredCollision?: RouteCollision,
): Promise<boolean> {
  const { kv } = writes;
  const route = expected.document.route;
  if (key !== documentKey(route)) return false;
  await writes.beforeChange();
  // A prefix listing can go stale during cleanup of an earlier route.
  if (!sameStoredDocument(expected, await readStoredDocument(kv, route))) return false;
  if (!await kv.delete(key)) return false;
  return deleteOrphanedFindingsLocked(kv, route, coveredCollision);
}

async function deleteOrphanedFindingsLocked(
  kv: KvNamespace, route: string, coveredCollision?: RouteCollision,
): Promise<boolean> {
  const marker = await readRouteCollision(kv, route);
  // Even an unrecognized replacement must retain its findings. Only a
  // covering refresh can authorize removal of an observed collision.
  if (await kv.get(documentKey(route)) != null) return false;
  if (marker?.snapshot === coveredCollision?.snapshot) await kv.delete(findingsKey(route));
  return true;
}

function recordRouteCollisions(ctx: SandboxCtx, routes: number, operation: "save" | "refresh"): void {
  hostLog(ctx.log, "info", "aexeo.route_collision", { routes, operation });
}

async function markRouteCollisionLocked(ctx: SandboxCtx, route: string, expected: StoredDocument | null, owners: readonly string[]): Promise<void> {
  const current = await readStoredDocument(ctx.kv, route);
  // A concurrent save or deletion owns the new state. KV has no compare-and-set.
  if (expected === null ? current !== null : !sameStoredDocument(expected, current)) return;
  const previous = await readRouteCollision(ctx.kv, route);
  const collections = previous?.collections === null ? null : [...new Set([...(previous?.collections ?? []), ...owners])];
  await ctx.kv.set(findingsKey(route), {
    route, findings: [], ...(collections === null ? {} : { collision_collections: collections }), assessment: {
      status: "error", reason: "route_collision",
      detail: "Multiple CMS records resolve to this route; findings cannot be attributed safely.",
    },
  });
}

// Removes entries the sweep no longer saw. An absence only proves staleness
// for an entry that was already stored when the sweep began and has not been
// written since: anything else was saved during the sweep, possibly after its
// collection was listed. Legacy entries record no collection, so any sweep
// that does not see their route removes them.
async function removeStaleDocumentsLocked(
  ctx: SandboxCtx,
  scannedCollections: ReadonlySet<string>,
  currentRoutes: ReadonlySet<string>,
  initialByRoute: ReadonlyMap<string, StoredDocument>,
  initialCollisions: ReadonlyMap<string, RouteCollision>,
): Promise<void> {
  const entries = await ctx.kv.list<unknown>("document:");
  const writes = documentWrites(ctx.kv);
  for (const entry of entries) {
    const stored = toStoredDocument(entry.value);
    if (
      stored === null ||
      (stored.meta.collection !== "" &&
        !scannedCollections.has(stored.meta.collection)) ||
      currentRoutes.has(stored.document.route) ||
      !sameStoredDocument(initialByRoute.get(stored.document.route), stored)
    ) {
      continue;
    }
    // oxlint-disable-next-line no-await-in-loop -- Check the latest collision immediately before deleting a stale route.
    const collision = await readRouteCollision(ctx.kv, stored.document.route);
    if (collision?.snapshot !== initialCollisions.get(stored.document.route)?.snapshot ||
        (collision && !coversOwners(collision, scannedCollections))) continue;
    // oxlint-disable-next-line no-await-in-loop -- Finish this checked deletion before observing the next stale route.
    await deleteOwnedDocumentLocked(writes, entry.key, stored, collision ?? undefined);
  }
}

export function findingsKey(route: string): string {
  const normalized = route === "" || route === "/" ? "/" : route;
  return `findings:${normalized}`;
}

export function documentKey(route: string): string {
  const normalized = route === "" || route === "/" ? "/" : route;
  return `document:${normalized}`;
}

// Single canonical KV slot for the editor-authored truth manifest. The
// plugin owns the file (read by scoreIntelligence; written by the /facts
// admin route's "Save" button). Distinct from the host's filesystem
// facts.json that the CLI reads — the plugin sees CMS-stored documents,
// not the static-site root.
export const FACTS_KEY = "facts:current";

// Read the stored truth manifest from KV. Returns the parsed JSON object
// or null when no manifest has been authored yet. The bridge accepts an
// optional manifest_json string parameter on scoreIntelligence and
// validateFactsManifest; null short-circuits both to the schema-only path.
export async function readStoredFacts(
  kv: KvNamespace,
): Promise<unknown | null> {
  const stored = await kv.get<unknown>(FACTS_KEY);
  return stored === undefined ? null : stored;
}

export async function readAllDocuments(
  kv: KvNamespace,
): Promise<EmdashDocument[]> {
  return (await readAllStoredDocuments(kv)).map((s) => s.document);
}

export async function readAllStoredDocuments(
  kv: KvNamespace,
): Promise<StoredDocument[]> {
  // kv.list returns parsed values inline. Older installations stored a
  // bare EmdashDocument; toStoredDocument adds minimal metadata for those
  // entries so readers can continue to render them during migration.
  const entries = await kv.list<unknown>("document:");
  const out: StoredDocument[] = [];
  for (const entry of entries) {
    const stored = toStoredDocument(entry.value);
    if (stored !== null) out.push(stored);
  }
  return out;
}

async function readFindings(
  kv: KvNamespace,
  route: string,
): Promise<Finding[]> {
  const stored = await readStoredFindings(kv, findingsKey(route));
  return stored?.findings ?? [];
}

/** Assessment is stored atomically with the findings for the same revision. */
export async function readAssessment(kv: KvNamespace, route: string): Promise<DocumentAssessment | undefined> {
  const stored = await readStoredFindings(kv, findingsKey(route));
  return stored?.assessment;
}
