// React findings page rendered into emdash's admin SPA.
//
// Block Kit (the default rendering path for plugin admin pages)
// can't express clickable links in any element type as of emdash
// 0.8.0 — section/context text renders as literal strings, table
// cells route through formatCell which has no URL format, buttons
// emit interactions but don't navigate. To get a row's route
// linkable to its emdash edit page (and to the live site), this
// component takes over the /findings page via the plugin's
// adminEntry. emdash's PluginPage component checks
// usePluginPage(pluginId, "/findings"); when a component is
// registered, it's used instead of falling back to
// SandboxedPluginPage.
//
// The component fetches data from two routes:
//
//   POST /_emdash/api/plugins/aexeo-emdash/data
//     Read current findings without re-evaluating.
//   POST /_emdash/api/plugins/aexeo-emdash/refresh
//     Sweep the configured collections, write findings to KV,
//     return the freshly-written set.
//
// Both routes return the FindingsPayload shape from
// src/data-route.ts. The shape is the canonical wire format between
// plugin and admin and is intentionally additive — fields can be
// appended in future versions, never renamed or removed.

import { FindingTable, FindingsLoadError, SitewideFindings } from "./finding-display.js";
import { loadFindings, refreshFindings } from "./api.js";
import * as React from "react";
import { AdminBoundary } from "./AdminBoundary.js";
import { RevisionReviews } from "./RevisionReviews.js";
import { useResource } from "./use-resource.js";
import { cmsBodyCoverageNotice, cmsMetadataCoverageNotice, unmappedComponentsNotice } from "../cms-coverage.js";
import { describeGate, describeSourceMapping, summarizeGates } from "../assessment-display.js";
import type { RouteSummary } from "../data-route.js";
import type { DocumentAssessment } from "../plugin.js";

async function refreshPage(signal: AbortSignal) {
  const { payload, summary } = await refreshFindings(signal);
  if (!summary) return { data: payload, notice: null };
  const { documentsScanned, routesUpdated, totalFindings, errors } = summary;
  const notice = errors.length > 0
    ? `Refresh completed with ${errors.length} errors: ${errors.join(" • ")}`
    : `Refreshed ${routesUpdated} routes (${totalFindings} findings across ${documentsScanned} documents)`;
  return { data: payload, notice };
}

/** Use the aggregate when supplied, otherwise derive it from legacy finding rows. */
export function findingRouteCount(payload: { totals: { routesWithFindings?: number }; findings: ReadonlyArray<{ route: string }> }): number {
  return payload.totals.routesWithFindings ?? new Set(payload.findings.map((finding) => finding.route)).size;
}

/** Shared presentation of one persisted assessment, including older records. */
export function ContentAssessmentDetails({ assessment }: { assessment: Extract<DocumentAssessment, { status: "evaluated" }> }): React.JSX.Element {
  return <details>
    <summary>Content preset: {assessment.preset} — {summarizeGates(assessment.gates)}</summary>
    {assessment.selection_source && <p>Preset selected by: {assessment.selection_source.replaceAll("_", " ")}.</p>}
    <p>Results cover only these configured checks. They do not establish factual accuracy or whether the content is current.</p>
    <p>{describeSourceMapping(assessment.source_mapping)}</p>
    <ul>{assessment.gates.map((gate) => <li key={gate.gate_id}>{describeGate(gate)}</li>)}</ul>
  </details>;
}

export function BodyCoverageDetails({ route }: { route: Pick<RouteSummary, "body_coverage" | "body_projected_blocks" | "body_unmapped_components" | "metadata_coverage"> }): React.JSX.Element {
  const bodyNotice = cmsBodyCoverageNotice(route.body_coverage, route.body_projected_blocks);
  const componentsNotice = unmappedComponentsNotice(route.body_unmapped_components);
  return <>{bodyNotice && <p>{bodyNotice}</p>}{componentsNotice && <p>{componentsNotice}</p>}<p>{cmsMetadataCoverageNotice(route.metadata_coverage)}</p></>;
}

/** A complete body can still have useful metadata coverage to display. */
export function showRouteDetails(route: Pick<RouteSummary, "assessment" | "body_coverage" | "metadata_coverage">): boolean {
  return route.assessment !== undefined || route.body_coverage !== "complete" || route.metadata_coverage !== undefined;
}

export function Findings(): React.JSX.Element {
  const { state, retry, refresh } = useResource(loadFindings, refreshPage);
  if (state.status === "loading") {
    return <div className="p-4 text-sm text-kumo-subtle">Loading findings…</div>;
  }
  if (state.status === "failed") {
    return <FindingsLoadError title="SEO findings" error={state.error} retry={retry} />;
  }
  const payload = state.data;
  const refreshing = state.status === "refreshing";
  const toast = state.status === "ready" ? state.notice : null;

  // Older payloads lack the aggregate. Their finding rows still provide the
  // distinct routes, including findings that predate indexed route summaries.
  const routesWithFindings = findingRouteCount(payload);
  const missingAssessments = payload.routes.filter((route) => route.assessment === undefined).length;

  return (
    <div className="space-y-4 p-4">
      <header className="flex items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold">SEO findings</h1>
          <p className="mt-1 text-sm text-kumo-subtle">
            {payload.totals.findings === 0 ? (
              <>{payload.totals.documentsIndexed === 0 ? "No CMS records indexed yet." : payload.totals.documentsWithoutFindings === payload.totals.documentsIndexed ? "No evaluation records available for indexed documents." : "No findings from the available CMS checks."}</>
            ) : (
              <>
                {payload.totals.findings} findings across {routesWithFindings} routes —{" "}
                {payload.totals.errors} errors, {payload.totals.warnings} warnings.
              </>
            )}
          </p>
        </div>
        <button
          type="button"
          onClick={refresh}
          disabled={refreshing}
          className="rounded bg-kumo-brand px-3 py-1.5 text-sm font-medium text-white hover:bg-kumo-brand/90 disabled:opacity-50"
        >
          {refreshing ? "Refreshing…" : "Refresh"}
        </button>
      </header>

      <p className="text-sm text-kumo-subtle">Rendered page markup, generated metadata and sitewide link inventory are not checked here. Audit the built site for page-level and link findings.</p>

      {(payload.totals.documentsWithoutFindings ?? 0) > 0 && <p className="rounded border border-kumo-line p-3 text-sm">{payload.totals.documentsWithoutFindings} indexed document(s) have no evaluation record; run Refresh to evaluate them.</p>}
      {missingAssessments > 0 && <p className="rounded border border-kumo-line p-3 text-sm">No content preset assessment was recorded for {missingAssessments} document(s); absence of findings is not an editorial quality assessment.</p>}

      {toast !== null && (
        <div className="rounded border border-kumo-line bg-kumo-tint p-3 text-sm">
          {toast}
        </div>
      )}

      {payload.sitewideAssessment?.status === "error" && (
        <p className="rounded border border-kumo-line p-3 text-sm">Sitewide checks unavailable: {payload.sitewideAssessment.reason}. {payload.sitewideAssessment.detail}</p>
      )}

      <SitewideFindings view="overview" findings={payload.sitewideFindings} />

      <AdminBoundary area="reviews"><RevisionReviews /></AdminBoundary>
      {payload.routes.filter(showRouteDetails).map((route) => (
        <section key={route.route} className="rounded border border-kumo-line p-3 text-sm">
          <strong>{route.route}</strong>
          {route.assessment?.status !== "error" && <BodyCoverageDetails route={route} />}
          {route.assessment === undefined && <p>No content preset assessment is available for this document.</p>}
          {route.assessment?.status === "not_configured" && <p>{route.assessment.reason === "collection_excluded" ? "Content preset is not enabled for this collection." : "No content preset is configured; editorial checks are not enabled."}</p>}
          {route.assessment?.status === "error" ? <p>Evaluation failed: {route.assessment.reason}. Findings are unavailable for this revision.</p> :
            route.assessment?.status === "evaluated" ? <ContentAssessmentDetails assessment={route.assessment} /> : null}
        </section>
      ))}

      {payload.findings.length === 0 ? (
        <p className="text-sm text-kumo-subtle">
          {payload.totals.documentsIndexed === 0
            ? "No documents indexed — click Refresh to do an initial sweep."
            : "No findings from the available CMS checks."}
        </p>
      ) : (
        <FindingTable view="overview" findings={payload.findings} routes={payload.routes} />
      )}
    </div>
  );
}
