// Configured (in-process) plugin entry. This is the recommended
// path for first-party emdash deploys: the plugin runs in the host
// Worker, owns no separate sidecar, and reads no runtime config.
// Compared to the sandboxed entry it has zero ops surface — install
// from npm, add `aexeoPlugin()` to astro.config, done.
//
// Runs in the host's request context, so:
//   - content:afterSave can use host URL and translation APIs directly
//   - WASM eval happens in-process (no sidecar fetch)
//   - kv/http/content access goes through emdash directly (no bridge)
//
// Reuses the same Block Kit renderers and KV layout as the sandbox
// entry. The sandbox entry stays around for future external publish.

import type {
  KvNamespace,
  EvaluatorFn,
  SandboxCtx,
} from "./plugin.js";
import {
  DEFAULT_COLLECTIONS,
  handleAfterDelete,
  handleAfterSaveConfigured,
  readStoredFacts,
} from "./plugin.js";
import type { AdminViewTuning, BlockResponse } from "./findings-view.js";
import {
  handleRefresh,
  normalizeInteraction,
  notFound,
  renderDocumentPanel,
  renderFindingsPage,
  renderScoreWidget,
} from "./findings-view.js";
import { handleDataRoute } from "./data-route.js";
import { handleFactsRoute } from "./facts-route.js";
import { PRESENCE_HOSTS } from "./presence-check.js";
import { handlePresenceRoute } from "./presence-route.js";
import { compileSuppressions } from "./suppressions.js";
import type { Suppression, SuppressionFilter } from "./suppressions.js";
import { PACKAGE_VERSION } from "./version.js";
import { evaluateDocuments, scoreIntelligence } from "./wasm-init.js";
import { evaluateContent, projectContentInput, projectLinkDestinations } from "./content.js";
import { withContentPreset } from "./content-evaluator.js";
import type { ContentEvaluationTelemetry } from "./content.js";
import type { ContentPresetOptions, ExternalGateProvider, ExternalGateTelemetry, LinkObservationProvider, FragmentLinkObservationProvider, LinkProviderTelemetry, EvidenceSourceProvider, EvidenceSourceTelemetry, PresetSelectionTelemetry } from "./content-evaluator.js";
export type { ExternalGateProvider, ExternalGateTelemetry, LinkObservationProvider, FragmentLinkObservationProvider, LinkProviderTelemetry, EvidenceSourceProvider, EvidenceSourceTelemetry, PresetSelectionTelemetry } from "./content-evaluator.js";
import type { CustomBlockMappings, DescriptionField, MetadataFields, EmdashContentItem } from "./adapter.js";
import { validateMetadataFieldsByCollection } from "./adapter.js";
import type { SiteIntelligenceScore } from "./types.js";
import { isFinding, parseSiteScore } from "./finding-schema.js";
import { isObject, parseJson } from "./json.js";

// emdash's definePlugin normalizes hook configs and validates the
// shape — without going through it, the host's HookPipeline crashes
// at startup because each hook is expected to carry a `dependencies`
// array that definePlugin fills in. We import lazily/loosely (the
// peer dep is optional in package.json so consumers without emdash
// installed still get a buildable package).
import { definePlugin, type PluginContext, type PluginRoute, type RouteContext as HostRouteContext } from "emdash";
import { enum as zEnum, type infer as Infer, type ZodType, json, number, strictObject, string, uuid } from "zod";
import { auditCandidate, auditRevision, getRevisionAudit } from "./revision-audit.js";
import type { CandidateExternalGateProvider, CandidateLinkObservationProvider, RevisionExternalGateProvider, RevisionLinkObservationProvider, RevisionLocaleProvider, RevisionLocaleTelemetry } from "./revision-audit.js";
export type { CandidateExternalGateProvider, CandidateLinkObservationProvider, RevisionExternalGateProvider, RevisionLinkObservationProvider, RevisionLocaleProvider, RevisionLocaleTelemetry } from "./revision-audit.js";
import { getReviewDisposition, getReviewHistory, setReviewDisposition } from "./review-dispositions.js";

const revisionSchema = strictObject({ collection: string().min(1).max(128), id: string().min(1).max(128), revision: string().min(1).max(128), field: string().min(1).max(128).optional() });
const getAuditSchema = strictObject({ audit_id: uuid() });
const candidateSchema = strictObject({ collection: string().min(1).max(128), id: string().min(1).max(128), revision: string().min(1).max(128), field: string().min(1).max(128), candidate: json() });

const reviewKeySchema = strictObject({ audit_id: uuid(), gate_id: string().min(1).max(128), finding_index: number().int().min(0) });
const reviewSchema = reviewKeySchema.extend({ decision: zEnum(["retain_with_explanation", "needs_revision", "not_applicable"]), explanation: string().trim().min(1).max(2000) });

function isSavedContent(value: unknown, collection: string): value is EmdashContentItem {
  const nullableText = (item: unknown) => item === null || typeof item === "string";
  return isObject(value) && value.type === collection && typeof value.id === "string" && value.id !== ""
    && typeof value.status === "string" && nullableText(value.slug) && nullableText(value.locale)
    && isObject(value.data) && (value.updatedAt === undefined || typeof value.updatedAt === "string")
    && (value.translationGroup === undefined || nullableText(value.translationGroup))
    && (value.seo === undefined || (isObject(value.seo)
      && [value.seo.title, value.seo.description, value.seo.canonical].every(item => item === undefined || nullableText(item))));
}

// EmDash types content and HTTP as optional across all plugins. Check each
// capability at use time so a missing revision API still yields not_checked.
function hostContext(ctx: PluginContext & Partial<Pick<HostRouteContext, "user" | "input">>): RouteContext {
  const api = ctx.content;
  const content = {
    ...(api?.get && { get: api.get.bind(api) }),
    ...(api?.getRevision && { getRevision: api.getRevision.bind(api) }),
    async list(...args: Parameters<SandboxCtx["content"]["list"]>) {
      if (!api) throw new Error("content listing unavailable");
      return api.list(...args);
    },
    async getPublicUrl(collection: string, id: string) {
      if (!api?.getPublicUrl) throw new Error("content URL unavailable");
      return api.getPublicUrl(collection, id);
    },
    async getTranslations(collection: string, id: string) {
      if (!api?.getTranslations) throw new Error("translations unavailable");
      return api.getTranslations(collection, id);
    },
  };
  return {
    // The local KV interface permits list<T>, while the host returns unknown
    // values. No decoder runs here. Consumers must narrow persisted entries.
    kv: ctx.kv as KvNamespace,
    content, settings: ctx.settings, site: ctx.site, log: ctx.log, input: ctx.input,
    ...(ctx.user === undefined ? {} : { user: ctx.user }),
    http: { async fetch(url, init) {
      if (!ctx.http) throw new Error("HTTP unavailable");
      return ctx.http.fetch(url, init);
    } },
  };
}

// EmDash validates with input before dispatch but erases TInput to unknown
// in the routes dictionary. Keep the schema and handler paired here.
function validatedRoute<S extends ZodType>(
  input: S,
  handle: (ctx: RouteContext, input: Infer<S>) => Promise<unknown>,
): Pick<PluginRoute, "input" | "handler"> {
  return { input, handler: ctx => handle(hostContext(ctx), ctx.input as Infer<S>) };
}

// Resolve the final collection list from the user's three knobs.
// Exposed at module scope so its precedence rules can be unit-tested
// (and reused by future entry points if we add CLI parity for the
// configured-mode runtime).
function resolveCollections(
  explicit: readonly string[] | undefined,
  include: readonly string[] | undefined,
  exclude: readonly string[] | undefined,
): readonly string[] {
  if (explicit !== undefined) {
    // Explicit list wins — include/exclude are ignored. This is the
    // path consumers with non-template-blog schemas use.
    return [...explicit];
  }
  const excludeSet = new Set<string>(exclude ?? []);
  // Subtract first, then add — see the comment in createPlugin for why.
  const base: string[] = DEFAULT_COLLECTIONS.filter(
    (slug) => !excludeSet.has(slug),
  );
  if (include === undefined || include.length === 0) {
    return base;
  }
  const result: string[] = [...base];
  for (const slug of include) {
    if (!result.includes(slug)) {
      result.push(slug);
    }
  }
  return result;
}

// CMS-context Config: disables rule groups whose subject is a
// site-wide infrastructure artifact the plugin's CMS-document
// view doesn't actually own. These are real concerns, but they
// belong to the host's deployed-site surface (audited by the
// CLI's static-site mode), not to the per-document CMS audit:
//
//   robots, sitemap, llm, surfaces, well_known, headers,
//   deployment
//
// Aeptus reported in their 0.8.9 retest that the synthetic site
// was producing "missing robots.txt", "missing sitemap.xml",
// "missing llms.txt", "missing markdown mirrors" findings on
// every refresh — one set per CMS scan. The CMS document set
// has no robots.txt or sitemap.xml; those don't materialize
// until the site is built and deployed. Suppressing the
// infrastructure groups in this context cuts the noise without
// losing the per-page rules editors actually drive (html /
// social / schema / content / structure / links remain on).
const CMS_DISABLED_GROUPS = [
  "robots",
  "sitemap",
  "llm",
  "surfaces",
  "well_known",
  "headers",
  "deployment",
] as const;

function buildCmsContextConfig(): string {
  const checks: Record<string, boolean> = {};
  for (const group of CMS_DISABLED_GROUPS) {
    checks[group] = false;
  }
  return JSON.stringify({ checks });
}

// In-process WASM evaluator. Wraps the bridge's stringly-typed
// interface in the structured EvaluatorFn contract that
// evaluateAndPersistAll expects.
const inProcessEvaluator: EvaluatorFn = async (documents) => {
  try {
    const raw = await evaluateDocuments(
      JSON.stringify(documents),
      buildCmsContextConfig(),
    );
    const findings = parseJson(raw);
    if (!Array.isArray(findings) || !findings.every(isFinding)) {
      return {
        ok: false,
        reason: "invalid_response",
        detail: "WASM returned invalid findings",
      };
    }
    return { ok: true, findings };
  } catch {
    return { ok: false, reason: "wasm_error", detail: "The WASM bridge could not evaluate the documents." };
  }
};

// emdash's configured-plugin contract has two layers:
//
//   1. The factory in astro.config returns a *descriptor* with an
//      `entrypoint` field — a module spec the host imports at boot
//      to call `createPlugin(options)`. See src/index.ts for the
//      aexeoPlugin() factory that emits this descriptor.
//   2. The runtime entry (this file) exports `createPlugin(options)`
//      which returns the *resolved plugin* with hooks/routes/admin
//      defined inline. emdash's astro integration generates a
//      virtual module that does:
//          import { createPlugin } from "@aeptus/aexeo-emdash/configured";
//          export const plugins = [createPlugin({...}), ...];
//
// The split lets the descriptor be JSON-serialized into a generated
// virtual module at build time while the live functions live in a
// runtime module the host imports separately.

export interface ConfiguredPluginOptions {
  blockMappings?: CustomBlockMappings;
  contentFieldsByCollection?: Record<string, readonly string[]>;
  descriptionFieldsByCollection?: Record<string, readonly DescriptionField[]>;
  titleFieldsByCollection?: Record<string, readonly DescriptionField[]>;
  metadataFieldsByCollection?: Record<string, MetadataFields>;
  /** Optional portable preset evaluated in addition to the existing site checks. */
  contentPreset?: ContentPresetOptions;
  /** Opt in to historical revision access on hosts supporting content:revisions:read. */
  revisionAudits?: boolean;
  /**
   * Full override of the swept collections. See `aexeoPlugin` in
   * src/index.ts for the full precedence story.
   */
  collections?: readonly string[];

  /**
   * Add to the default `["posts", "pages"]`. Ignored when
   * `collections` is set.
   */
  includeCollections?: readonly string[];

  /**
   * Remove from the default `["posts", "pages"]`. Applied before
   * `includeCollections`. Ignored when `collections` is set.
   */
  excludeCollections?: readonly string[];

  /**
   * Editor-workflow suppressions. See `Suppression` in suppressions.ts
   * for the rule shape and matching semantics. Compiled once at plugin
   * construction; the resulting filter is captured in the closures
   * attached to the route handlers and the afterSave hook.
   */
  suppressions?: readonly Suppression[];
}

/** Runtime-only dependencies must be installed by trusted host code, not JSON options. */
export interface ConfiguredPluginRuntime {
  evidenceSources?: EvidenceSourceProvider;
  onEvidenceSourceTelemetry?: (event: EvidenceSourceTelemetry) => void;
  onPresetSelectionTelemetry?: (event: PresetSelectionTelemetry) => void;
  /** Aggregate per evaluation, including retries for host-provided evidence. */
  onContentEvaluationTelemetry?: (event: ContentEvaluationTelemetry) => void;
  externalGates?: ExternalGateProvider;
  onExternalGateTelemetry?: (event: ExternalGateTelemetry) => void;
  linkObservations?: LinkObservationProvider;
  /** Independent opt-in observer for automatic current-field audits. */
  fragmentLinkObservations?: FragmentLinkObservationProvider;
  /** Separate opt-in observer for historical revision audits. */
  revisionLinkObservations?: RevisionLinkObservationProvider;
  /** Explicit provider for historical revision gates; never used on candidates. */
  revisionExternalGates?: RevisionExternalGateProvider;
  /** Separate provider bound to the JSON digest of an unsaved candidate. */
  candidateExternalGates?: CandidateExternalGateProvider;
  /** Separate opt-in observer bound to an unsaved candidate fragment. */
  candidateLinkObservations?: CandidateLinkObservationProvider;
  /** Trusted host projection for the locale of the exact historical revision. */
  revisionLocale?: RevisionLocaleProvider;
  onRevisionLocaleTelemetry?: (event: RevisionLocaleTelemetry) => void;
  onLinkProviderTelemetry?: (event: LinkProviderTelemetry) => void;
}

export function createPlugin(options: ConfiguredPluginOptions = {}, runtime: ConfiguredPluginRuntime = {}): unknown {
  validateMetadataFieldsByCollection(options.metadataFieldsByCollection);
  // Resolve runtime config once at boot and capture it in the closures
  // attached to the route handler and hooks. The descriptor's
  // `options` field is JSON-cloned by emdash's astro integration
  // before reaching us, so this is the actual values, not references
  // back to the consumer's astro.config.
  //
  // Collection precedence:
  //   - `collections` set → full override; include/exclude ignored.
  //   - otherwise → DEFAULT_COLLECTIONS minus excludeCollections,
  //     then plus includeCollections.
  // The sequence (subtract before add) means a slug appearing in
  // both excludeCollections and includeCollections ends up included
  // — that matches user intuition for "I want X back even though I
  // excluded the defaults that contained it."
  const collections = resolveCollections(
    options.collections,
    options.includeCollections,
    options.excludeCollections,
  );

  // Compile suppressions at startup so a malformed rule fails the host's
  // boot rather than the editor's first Refresh click. compileSuppressions
  // throws on empty rules ({} with neither routePattern nor ruleIds);
  // that error surfaces clearly in the host's startup logs.
  const suppressionFilter = compileSuppressions(options.suppressions);
  const evaluator = withContentPreset(inProcessEvaluator, options.contentPreset, evaluateContent, runtime.externalGates, projectContentInput, runtime.onExternalGateTelemetry, runtime.linkObservations, projectLinkDestinations, runtime.onLinkProviderTelemetry, runtime.evidenceSources, runtime.onEvidenceSourceTelemetry, runtime.onPresetSelectionTelemetry, options.blockMappings, runtime.onContentEvaluationTelemetry, runtime.fragmentLinkObservations);

  // Capability enforcement for configured plugins is informational;
  // emdash's host plugins (formsPlugin, etc.) declare what they need
  // so the admin/audit surface can display it. Use EmDash's canonical
  // capability names for consistency with sandbox descriptors.
  return definePlugin({
    id: "aexeo-emdash",
    version: PACKAGE_VERSION,
    // The entity-presence route fetches its public sources directly (see
    // presence-check.ts). rdap.org then redirects to the registry for the
    // domain's TLD; those registries cannot be listed here.
    capabilities: ["content:read", "network:request", ...(options.revisionAudits ? ["content:revisions:read" as const] : [])],
    allowedHosts: [...PRESENCE_HOSTS],
    hooks: {
      // afterSave processes one saved document at a time — collections
      // list isn't needed here. The hook always runs regardless of
      // which collection the document came from.
      "content:afterSave": async (event, ctx) => {
        if (!isSavedContent(event.content, event.collection)) throw new Error("invalid saved content");
        return handleAfterSaveConfigured(
          { ...event, content: event.content },
          hostContext(ctx),
          evaluator,
          suppressionFilter,
          options.blockMappings,
          options.contentFieldsByCollection?.[event.content.type],
          options.descriptionFieldsByCollection?.[event.content.type],
          false,
          options.metadataFieldsByCollection?.[event.content.type],
          options.titleFieldsByCollection?.[event.content.type],
        );
      },
      "content:afterDelete": (event, ctx) => handleAfterDelete(event, hostContext(ctx)),
    },
    // emdash requires plugins:manage (admin) on a route that declares no
    // permission. Reading findings only needs plugins:read (editor); anything
    // that writes stays admin, stated explicitly so the split is visible.
    mcp: { tools: {
      audit_revision: { description: "Evaluate a CMS revision or an explicitly configured fragment using its editorial preset.", route: "audit-revision", input: revisionSchema },
      audit_candidate: { description: "Evaluate an unsaved proposed fragment against a CMS revision without modifying content.", route: "audit-candidate", input: candidateSchema },
      get_audit: { description: "Retrieve an editorial audit and check whether its revision is still current.", route: "get-revision-audit", input: getAuditSchema },
      set_review: { description: "Record an explained decision for one finding in an exact audit.", route: "set-revision-review", input: reviewSchema },
      get_review_history: { description: "Retrieve advisory review submissions for one finding; history completeness is not guaranteed.", route: "get-revision-review-history", input: reviewKeySchema },
      get_review: { description: "Retrieve the decision for one finding in an exact audit.", route: "get-revision-review", input: reviewKeySchema },
    } },
    routes: {
      "audit-revision": {
        permission: "plugins:manage",
        request: { body: "json" },
        ...validatedRoute(revisionSchema, async (ctx, input) => {
          const startedAt = Date.now();
          const { field, ...target } = input;
          const result = await auditRevision(ctx, field === undefined ? target : { ...target, field }, { preset: options.contentPreset, blockMappings: options.blockMappings, contentFieldsByCollection: options.contentFieldsByCollection, descriptionFieldsByCollection: options.descriptionFieldsByCollection, titleFieldsByCollection: options.titleFieldsByCollection, metadataFieldsByCollection: options.metadataFieldsByCollection, evidenceProviderConfigured: runtime.evidenceSources !== undefined, evaluate: evaluateContent, projectLinks: projectLinkDestinations, projectContent: projectContentInput, revisionExternalGates: runtime.revisionExternalGates, onExternalGateTelemetry: runtime.onExternalGateTelemetry, revisionLinkObservations: runtime.revisionLinkObservations, revisionLocale: runtime.revisionLocale, onRevisionLocaleTelemetry: runtime.onRevisionLocaleTelemetry, onLinkProviderTelemetry: runtime.onLinkProviderTelemetry, onContentEvaluationTelemetry: runtime.onContentEvaluationTelemetry });
          try { ctx.log?.info("aexeo.revision_audit", { status: result.status, ...(result.status === "not_checked" ? { reason: result.reason } : { revision_status: result.revision_status }), scope: input.field === undefined ? "content" : "fragment", duration_ms: Date.now() - startedAt, gates: result.status === "evaluated" ? result.report.gates.length : 0 }); } catch { /* telemetry is advisory */ }
          return result;
        }),
      },
      "audit-candidate": {
        permission: "plugins:manage",
        request: { body: "json" },
        ...validatedRoute(candidateSchema, async (ctx, input) => {
          const startedAt = Date.now();
          const result = await auditCandidate(ctx, input, { preset: options.contentPreset, blockMappings: options.blockMappings, contentFieldsByCollection: options.contentFieldsByCollection, descriptionFieldsByCollection: options.descriptionFieldsByCollection, titleFieldsByCollection: options.titleFieldsByCollection, metadataFieldsByCollection: options.metadataFieldsByCollection, evidenceProviderConfigured: runtime.evidenceSources !== undefined, evaluate: evaluateContent, projectLinks: projectLinkDestinations, projectContent: projectContentInput, candidateExternalGates: runtime.candidateExternalGates, onExternalGateTelemetry: runtime.onExternalGateTelemetry, candidateLinkObservations: runtime.candidateLinkObservations, revisionLocale: runtime.revisionLocale, onRevisionLocaleTelemetry: runtime.onRevisionLocaleTelemetry, onLinkProviderTelemetry: runtime.onLinkProviderTelemetry, onContentEvaluationTelemetry: runtime.onContentEvaluationTelemetry });
          try { ctx.log?.info("aexeo.candidate_audit", { status: result.status, ...(result.status === "not_checked" ? { reason: result.reason } : {}), duration_ms: Date.now() - startedAt, gates: result.status === "evaluated" ? result.report.gates.length : 0 }); } catch { /* telemetry is advisory */ }
          return result;
        }),
      },
      "get-revision-audit": {
        permission: "plugins:read",
        request: { body: "json" },
        ...validatedRoute(getAuditSchema, async (ctx, input) => {
          const startedAt = Date.now();
          const result = await getRevisionAudit(ctx, input.audit_id);
          try { ctx.log?.info("aexeo.revision_audit_read", { status: "revision_status" in result ? "retrieved" : "not_checked", duration_ms: Date.now() - startedAt }); } catch { /* telemetry is advisory */ }
          return result;
        }),
      },
      "set-revision-review": {
        permission: "plugins:manage",
        request: { body: "json" },
        ...validatedRoute(reviewSchema, async (ctx, input) => {
          const result = await setReviewDisposition(ctx.kv, input, ctx.user);
          try { ctx.log?.info("aexeo.review_disposition", { status: result.status }); } catch { /* telemetry is advisory */ }
          return result;
        }),
      },
      "get-revision-review": {
        permission: "plugins:read",
        request: { body: "json" },
        ...validatedRoute(reviewKeySchema, async (ctx, input) => {
          const startedAt = Date.now();
          const result = await getReviewDisposition(ctx.kv, input);
          try { ctx.log?.info("aexeo.review_read", { status: result.status, duration_ms: Date.now() - startedAt }); } catch { /* telemetry is advisory */ }
          return result;
        }),
      },
      "get-revision-review-history": {
        permission: "plugins:read",
        request: { body: "json" },
        ...validatedRoute(reviewKeySchema, async (ctx, input) => {
          const startedAt = Date.now();
          const result = await getReviewHistory(ctx.kv, input);
          try { ctx.log?.info("aexeo.review_history_read", { status: result.status, duration_ms: Date.now() - startedAt }); } catch { /* telemetry is advisory */ }
          return result;
        }),
      },
      // The Refresh sweep (handleAdminRoute → handleRefresh) is the
      // one consumer of `collections`. Bind the resolved list here so
      // every request handles the same set without re-reading options.
      //
      // This route serves the pages and the dashboard widget, and also the
      // refresh_findings action, which handleAdminRoute gates itself.
      admin: {
        permission: "plugins:read",
        handler: ctx =>
          handleAdminRoute(hostContext(ctx), collections, suppressionFilter, evaluator, options.blockMappings, options.contentFieldsByCollection, options.descriptionFieldsByCollection, options.metadataFieldsByCollection, options.titleFieldsByCollection),
      },
      // JSON data endpoint for the React adminEntry. Two routes:
      //   POST /_emdash/api/plugins/aexeo-emdash/data    — read current findings
      //   POST /_emdash/api/plugins/aexeo-emdash/refresh — sweep + read
      // Returning JSON (not Block Kit blocks) lets the React
      // <Findings/> component render proper <a href> links to the
      // emdash edit page and the public site, which Block Kit can't
      // express in any element type as of emdash 0.8.0.
      data: {
        permission: "plugins:read",
        handler: async ctx =>
          (await handleDataRoute(hostContext(ctx), {
            collections,
            evaluator,
            refresh: false,
            suppressionFilter,
            blockMappings: options.blockMappings,
            contentFieldsByCollection: options.contentFieldsByCollection,
            descriptionFieldsByCollection: options.descriptionFieldsByCollection,
            titleFieldsByCollection: options.titleFieldsByCollection,
            metadataFieldsByCollection: options.metadataFieldsByCollection,
          })).payload,
      },
      refresh: {
        permission: "plugins:manage",
        handler: ctx =>
          handleDataRoute(hostContext(ctx), {
            collections,
            evaluator,
            refresh: true,
            suppressionFilter,
            blockMappings: options.blockMappings,
            contentFieldsByCollection: options.contentFieldsByCollection,
            descriptionFieldsByCollection: options.descriptionFieldsByCollection,
            titleFieldsByCollection: options.titleFieldsByCollection,
            metadataFieldsByCollection: options.metadataFieldsByCollection,
          }),
      },
      // /facts route serves the truth-manifest authoring UI. It
      // multiplexes four operations (data / prompt / validate / save)
      // onto one POST endpoint via a "kind" body field — see
      // facts-route.ts for the full contract.
      facts: {
        permission: "plugins:manage",
        handler: ctx => handleFactsRoute(hostContext(ctx)),
      },
      // /presence route serves the layer-4 entity-presence
      // diagnostic on the /entity-legitimacy admin page. It hits
      // five free public APIs (Wikipedia, Wikidata, GitHub, RDAP,
      // Common Crawl) for the configured organization and caches
      // results in KV for 24h. Multiplexes data / refresh kinds —
      // see presence-route.ts.
      presence: {
        permission: "plugins:manage",
        handler: ctx => handlePresenceRoute(hostContext(ctx)),
      },
    },
    admin: {
      // Sidebar ordered around the four-layer GEO model — each pillar
      // is its own sidebar entry. The root URL `/admin/plugins/<id>/`
      // routes through the same dispatcher (handlePageLoad treats ""
      // and "findings" as aliases), so editors landing on the plugin
      // root see the cross-pillar flat view.
      //
      // /document keeps its own entry because per-document inspection
      // is cross-layer by definition. /findings stays as a flat-view
      // fallback for triage workflows. /facts is kept as a back-compat
      // alias for the relocated /entity-legitimacy page; not in the
      // sidebar to avoid two entries pointing at the same content.
      pages: [
        { path: "/retrievability", label: "Retrievability" },
        { path: "/citability", label: "Citability" },
        { path: "/absorbability", label: "Absorbability" },
        { path: "/entity-legitimacy", label: "Entity legitimacy" },
        { path: "/accessibility", label: "Accessibility" },
        { path: "/document", label: "Document SEO" },
        { path: "/findings", label: "All findings" },
      ],
      widgets: [
        { id: "aexeo-score", size: "third", title: "SEO score" },
      ],
    },
  });
}

// Default export so emdash's import-then-call codegen can use
// either named or default form (the host's generator uses named).
export default createPlugin;

// --- Admin route handler -----------------------------------------------

// Configured-plugin route handlers receive a single RouteContext
// argument (vs. the sandboxed wrapper's (input, ctx) two-arg form).
// The interaction body lives at ctx.input; bridges (kv, http,
// content) hang off ctx directly. hostContext narrows the available
// capabilities to the shared handler surface.
//
// Permissive at the *input* layer because emdash 0.17 reaches this
// endpoint with empty / partial bodies on admin and widget
// hydration paths. The compile-time BlockInteraction shape no
// longer matches the runtime reality, so the route normalizes
// every entry through normalizeInteraction() before dispatch.
interface RouteContext extends SandboxCtx {
  input?: unknown;
  // Authenticated caller, attested by the host.
  user?: { role: number; id?: string };
}

// @emdash-cms/auth's Role.ADMIN, which holds plugins:manage. Mirrored because
// that package is not a dependency of this one.
const ADMIN_ROLE = 50;

// Copy and variant knobs for the shared renderers. The configured
// entry is the only one that has an editor-authored truth manifest, so
// its score widget badges the truth stat with the real signal source
// (see formatTruthLabel) and reports a hard Refresh failure with the
// "error" banner variant.
const adminViewTuning: AdminViewTuning = {
  emptyFindingsText: "Once a Refresh runs, findings will list here.",
  emptyScoreText:
    "No documents indexed — click Refresh on the Aexeo findings page.",
  refreshFailureVariant: "error",
  score: async (documents, kv) =>
    scoreLocally(documents, await readStoredFacts(kv)),
  truthLabel: formatTruthLabel,
};

async function handleAdminRoute(
  ctx: RouteContext,
  collections: readonly string[],
  suppressionFilter: SuppressionFilter,
  evaluator: EvaluatorFn,
  blockMappings?: CustomBlockMappings,
  contentFieldsByCollection?: Record<string, readonly string[]>,
  descriptionFieldsByCollection?: Record<string, readonly DescriptionField[]>,
  metadataFieldsByCollection?: Record<string, MetadataFields>,
  titleFieldsByCollection?: Record<string, readonly DescriptionField[]>,
): Promise<BlockResponse> {
  const body = normalizeInteraction(ctx.input);
  if (body.type === "page_load") {
    return handlePageLoad(ctx, body.page);
  }
  if (body.type === "block_action") {
    if (
      body.action_id === "view_document" &&
      typeof body.value === "string"
    ) {
      return renderDocumentPanel(ctx.kv, body.value);
    }
    if (body.action_id === "refresh_findings") {
      if ((ctx.user?.role ?? 0) < ADMIN_ROLE) {
        const page = await renderFindingsPage(ctx.kv, adminViewTuning);
        return {
          ...page,
          blocks: [
            {
              type: "banner",
              title: "Only administrators can run Refresh.",
              variant: "error",
            },
            ...page.blocks,
          ],
        };
      }
      return handleRefresh({
        ctx,
        collections,
        evaluator,
        suppressionFilter,
        tuning: adminViewTuning,
        blockMappings,
        contentFieldsByCollection,
        descriptionFieldsByCollection,
        titleFieldsByCollection,
        metadataFieldsByCollection,
      });
    }
    if (body.action_id.startsWith("filter:")) {
      return renderFindingsPage(ctx.kv, adminViewTuning);
    }
    return notFound(body.action_id);
  }
  if (body.type === "form_submit") {
    if (body.action_id === "view_document") {
      const picked = body.values["route_picker"];
      if (typeof picked === "string" && picked.length > 0) {
        return renderDocumentPanel(ctx.kv, picked);
      }
    }
    return renderFindingsPage(ctx.kv, adminViewTuning);
  }
  return renderFindingsPage(ctx.kv, adminViewTuning);
}

async function handlePageLoad(
  ctx: SandboxCtx,
  page: string,
): Promise<BlockResponse> {
  const normalized = page.startsWith("/") ? page.slice(1) : page;
  // "/" and "/findings" both render the findings page — "/" is the
  // alias emdash's /admin/plugins/<id> root navigates to.
  if (normalized === "" || normalized === "findings") {
    return renderFindingsPage(ctx.kv, adminViewTuning);
  }
  if (normalized === "widget:aexeo-score") {
    return renderScoreWidget(ctx.kv, adminViewTuning, ctx.log);
  }
  if (normalized === "document") {
    return renderDocumentPanel(ctx.kv);
  }
  return notFound(page);
}

// --- Configured-mode scorers --------------------------------------------
//
// Everything the Block Kit surface renders lives in findings-view.ts.
// What stays here is the two configured-only pieces `adminViewTuning`
// plugs into it: the in-process WASM scorer and the truth-source label.

async function scoreLocally(
  documents: readonly EmdashContentItem[] | readonly { route: string }[],
  manifest: unknown | null = null,
): Promise<SiteIntelligenceScore> {
  // documents from KV are already adapted EmdashDocuments stored
  // verbatim; pass them straight to the WASM scorer. Type assertion
  // is safe because the values shipped through evaluateAndPersistAll
  // come from contentItemToEmdashDocument().
  //
  // The optional manifest argument is the editor-authored truth manifest
  // pulled from FACTS_KEY. When non-null, the bridge passes it into
  // assess_truth_layer so the truth_consistency_score reflects the
  // manifest+schema state rather than schema-only.
  const manifestJson = manifest === null ? null : JSON.stringify(manifest);
  const raw = await scoreIntelligence(JSON.stringify(documents), manifestJson);
  return parseSiteScore(raw);
}

// Translate the bridge's structured_truth_source enum into the label that
// goes on the dashboard widget's truth-score stat. This is the UX honesty
// fix: editors see whether the score came from manifest+schema (full
// signal), schema-only (partial), manifest-only (rare; manifest authored
// but no JSON-LD on pages), or none (no inputs at all).
function formatTruthLabel(score: SiteIntelligenceScore): string {
  switch (score.structured_truth_source) {
    case "schema_and_manifest":
      return "Truth (manifest+schema)";
    case "manifest":
      return "Truth (manifest only)";
    case "schema":
      return "Truth (schema only)";
    case "none":
      return "Truth (no signal)";
    default:
      return "Truth";
  }
}
