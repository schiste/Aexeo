// Each pillar shows findings with that primary layer. Secondary layers
// only appear as chips, so every finding contributes to one total.
import { primaryLayer, summarizeLayers } from "../layer-summary.js";
import { MemoFindingTable, FindingsLoadError, MemoSitewideFindings } from "./finding-display.js";
import { loadFindings, refreshFindings } from "./api.js";
import * as React from "react";
import { useResource } from "./use-resource.js";
import {
  layerHumanLabel,
  layerOneLineDescription,
  type Layer,
} from "../types.js";

type Payload = Awaited<ReturnType<typeof loadFindings>>;

function displayFields({ rule_id, message, suggestion, severity, layers }: Payload["sitewideFindings"][number]) {
  return { rule_id, message, suggestion, severity, ...(layers ? { layers } : {}) };
}

export function selectPillar(payload: Payload, layer: Layer) {
  const rows = payload.findings.filter(f => primaryLayer(f) === layer);
  const sitewide = payload.sitewideFindings.filter(f => primaryLayer(f) === layer);
  const paths = new Set(rows.map(f => f.route));
  // Older payloads omit accessibility from the four-bucket summary.
  const breakdown = payload.layerBreakdown.find(b => b.layer === layer)
    ?? summarizeLayers([layer], [...rows, ...sitewide])[0];
  return {
    breakdown,
    findings: rows.map(f => ({ ...displayFields(f), route: f.route })),
    sitewide: sitewide.map(displayFields),
    routes: payload.routes.filter(r => paths.has(r.route))
      .map(({ route, status, editUrl, publishedUrl }) => ({ route, status, editUrl, publishedUrl })),
  };
}

export function pillarRequests(layer: Layer) {
  return {
    async load(signal: AbortSignal) {
      return selectPillar(await loadFindings(signal), layer);
    },
    async update(signal: AbortSignal) {
      const { payload, summary } = await refreshFindings(signal);
      const errors = summary?.errors.length ?? 0;
      const notice = errors > 0
        ? `Refresh completed with ${errors} error${errors === 1 ? "" : "s"}. Some findings may be outdated. Try refreshing again.`
        : `Refreshed ${payload.totals.routes} routes`;
      return { data: selectPillar(payload, layer), notice };
    },
  };
}

export const ManifestUpdates = React.createContext<{ revision: number; saved: () => void } | null>(null);

type PillarProps = { layer: Layer; extraSlot?: React.ReactNode };

export function PillarView(props: PillarProps): React.JSX.Element {
  // A layer change must drop the previous selection and abort any pending read.
  return <PillarContent key={props.layer} {...props} />;
}

function PillarContent({ layer, extraSlot }: PillarProps): React.JSX.Element {
  const { load, update } = React.useMemo(() => pillarRequests(layer), [layer]);
  const { state, retry, refresh, invalidate } = useResource(load, update);
  const [revision, bump] = React.useReducer((n: number) => n + 1, 0);
  // Keep the editor mounted across invalidation, including a failed readback.
  const panels = extraSlot === undefined ? null : (
    <ManifestUpdates.Provider key="panels" value={{ revision, saved: () => { bump(); invalidate(); } }}>
      {extraSlot}
    </ManifestUpdates.Provider>
  );
  if (state.status === "loading" || state.status === "failed") {
    const status = state.status === "loading"
      ? <div className="p-4 text-sm text-kumo-subtle">Loading {layerHumanLabel(layer)} findings…</div>
      : <FindingsLoadError title={layerHumanLabel(layer)} error={state.error} retry={retry} />;
    return revision === 0 ? status : <div className="space-y-4 p-4">{status}{panels}</div>;
  }
  const payload = state.data;
  const refreshing = state.status === "refreshing";
  const toast = state.status === "ready" ? state.notice : null;

  const { findings, sitewide, breakdown } = payload;

  return (
    <div className="space-y-4 p-4">
      <header className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold">{layerHumanLabel(layer)}</h1>
          <p className="mt-1 text-sm text-kumo-subtle">
            {layerOneLineDescription(layer)}
          </p>
          <p className="mt-2 text-sm">
            {breakdown === undefined || breakdown.total === 0 ? (
              <span className="text-kumo-subtle">
                No findings on this layer.
              </span>
            ) : (
              <>
                <strong>{breakdown.total}</strong> findings —{" "}
                {breakdown.errors} errors, {breakdown.warnings} warnings.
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

      {toast !== null && (
        <div role="status" className="rounded border border-kumo-line bg-kumo-tint p-3 text-sm">
          {toast}
        </div>
      )}

      {panels}

      <MemoSitewideFindings view="pillar" findings={sitewide} />

      {findings.length === 0 ? (
        sitewide.length === 0 ? (
          <p className="text-sm text-kumo-subtle">
            No findings from the available CMS checks on this layer.
          </p>
        ) : null
      ) : (
        <MemoFindingTable view="pillar" findings={findings} routes={payload.routes} />
      )}
    </div>
  );
}
