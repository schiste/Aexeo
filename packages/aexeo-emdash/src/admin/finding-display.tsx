import * as React from "react";
import type { RouteSummary } from "../data-route.js";
import { layerHumanLabel, layerOneLineDescription, type Finding, type FindingSeverity, type Layer } from "../types.js";

const PAGE_SIZE = 100;

type RenderPage<T> = (rows: readonly T[], start: number) => React.JSX.Element;

/** Slice before creating elements. Short lists need neither page state nor controls. */
export function renderPages<T>(items: readonly T[], label: string, render: RenderPage<T>): React.JSX.Element {
  return items.length <= PAGE_SIZE
    ? render(items, 0)
    : <PagedRows items={items} label={label} render={render} />;
}

function PagedRows<T>({ items, label, render }: {
  items: readonly T[];
  label: string;
  render: RenderPage<T>;
}): React.JSX.Element {
  const [requested, setPage] = React.useState(0);
  // A refresh can remove the last page. Clamp before slicing the new data.
  const last = Math.ceil(items.length / PAGE_SIZE) - 1;
  const page = Math.min(requested, last);
  const start = page * PAGE_SIZE;
  const rows = items.slice(start, start + PAGE_SIZE);
  return <>
    <nav aria-label={label} className="my-2 flex items-center gap-3 text-sm">
      <button type="button" aria-label={`Previous ${label}`} disabled={page === 0}
        className="underline disabled:opacity-50" onClick={() => setPage(page - 1)}>Previous</button>
      <span role="status">{start + 1}–{start + rows.length} of {items.length}</span>
      <button type="button" aria-label={`Next ${label}`} disabled={page === last}
        className="underline disabled:opacity-50" onClick={() => setPage(page + 1)}>Next</button>
    </nav>
    {render(rows, start)}
  </>;
}

export function FindingsLoadError({
  title, error, retry,
}: { title: string; error: string; retry: () => void }): React.JSX.Element {
  return (
    <div className="p-4">
      <h1 className="text-xl font-semibold">{title}</h1>
      <p className="mt-2 rounded border border-red-500/40 bg-red-500/10 p-3 text-sm text-red-700">
        Failed to load: {error}
      </p>
      <button
        type="button"
        onClick={retry}
        className="mt-3 rounded border border-kumo-line px-3 py-1.5 text-sm hover:bg-kumo-tint"
      >
        Retry
      </button>
    </div>
  );
}

type DisplayFinding = Pick<Finding, "rule_id" | "severity" | "message" | "suggestion" | "layers"
  | "aexeo_source_location" | "aexeo_cms_location" | "aexeo_origin">;
type RouteLink = Pick<RouteSummary, "route" | "status" | "editUrl" | "publishedUrl">;
type View = "overview" | "pillar";

function SitewideFindings({ view, findings }: {
  view: View;
  findings: readonly DisplayFinding[];
}): React.JSX.Element | null {
  if (findings.length === 0) return null;
  return (
    <section className="rounded border border-kumo-line p-3">
      <h2 className="text-sm font-medium">{view === "pillar" ? "Sitewide findings" : "Sitewide"}</h2>
      {renderPages(findings, "sitewide findings", (rows, start) => (
        <ul className="mt-2 space-y-1 text-sm">
          {rows.map((finding, i) => (
            <li key={start + i} className="flex items-start gap-2">
              <SeverityBadge severity={finding.severity} />
              <code className="font-mono text-xs">{finding.rule_id}</code>
              <span className="flex-1">
                {finding.message}
                {finding.suggestion && <span className="block text-xs text-kumo-subtle">Suggestion: {finding.suggestion}</span>}
              </span>
              {view === "pillar" && finding.layers?.secondaries.length ? (
                <SecondariesChips layers={finding.layers.secondaries} />
              ) : null}
            </li>
          ))}
        </ul>
      ))}
    </section>
  );
}

function locationNotice(finding: DisplayFinding): React.ReactNode {
  const { aexeo_cms_location: cms, aexeo_source_location: source } = finding;
  if (cms) {
    return <div className="text-xs text-kumo-subtle">CMS path {JSON.stringify(cms.path)}, UTF-16 offset {cms.utf16_offset}</div>;
  }
  if (source) {
    return <div className="text-xs text-kumo-subtle">Projected body: block {source.block_index + 1}, span {source.span_index + 1}, UTF-16 offset {source.utf16_offset}</div>;
  }
  return finding.aexeo_origin === "content_preset"
    ? <div className="text-xs text-kumo-subtle">Projected location unavailable</div>
    : null;
}

export function FindingTable({ view, findings, routes }: {
  view: View;
  findings: readonly (DisplayFinding & { route: string })[];
  routes: readonly RouteLink[];
}): React.JSX.Element {
  const routesByPath = new Map<string, RouteLink>();
  for (const route of routes) routesByPath.set(route.route, route);
  return renderPages(findings, "document findings", (rows, start) => (
    <div className="overflow-x-auto rounded border border-kumo-line">
      <table className="w-full text-left text-sm">
        <thead className="bg-kumo-tint">
          <tr>
            <th className="px-3 py-2 font-medium text-kumo-subtle">Route</th>
            <th className="px-3 py-2 font-medium text-kumo-subtle">Rule</th>
            <th className="px-3 py-2 font-medium text-kumo-subtle">Severity</th>
            <th className="px-3 py-2 font-medium text-kumo-subtle">Message</th>
            {view === "pillar" && <th className="px-3 py-2 font-medium text-kumo-subtle">Also affects</th>}
          </tr>
        </thead>
        <tbody>
          {rows.map((finding, i) => {
            const path = finding.route;
            return (
              <tr key={start + i} className="border-t border-kumo-line">
                <td className="px-3 py-2 align-top">
                  {routeLinks(path, routesByPath.get(path))}
                </td>
                <td className="px-3 py-2 align-top">
                  <code className="rounded bg-kumo-tint px-1.5 py-0.5 font-mono text-xs">
                    {finding.rule_id}
                  </code>
                </td>
                <td className="px-3 py-2 align-top">
                  <SeverityBadge severity={finding.severity} />
                </td>
                <td className="px-3 py-2 align-top">
                  {finding.message}
                  {finding.suggestion && <div className="text-xs text-kumo-subtle">Suggestion: {finding.suggestion}</div>}
                  {view === "overview" && locationNotice(finding)}
                </td>
                {view === "pillar" && (
                  <td className="px-3 py-2 align-top">
                    {finding.layers?.secondaries.length ? (
                      <SecondariesChips layers={finding.layers.secondaries} />
                    ) : (
                      <span className="text-xs text-kumo-subtle">—</span>
                    )}
                  </td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  ));
}

// The route index belongs to the immutable table inputs. Only the pager
// rerenders on navigation, so neither navigation nor refresh notices rebuild it.
export const MemoFindingTable = React.memo(FindingTable);
export const MemoSitewideFindings = React.memo(SitewideFindings);

function routeLinks(route: string, info: RouteLink | undefined): React.JSX.Element {
  // Three links in priority order:
  //   1. The route itself, linking to the emdash edit page when we
  //      know the (collection, id) tuple. Falls back to plain text
  //      when the route doesn't map to a known stored document.
  //   2. "Live" link to the public URL when the document is
  //      published AND the host has emdash:site_url configured.
  //   3. Status badge for drafts so the editorial state is clear at
  //      a glance.
  if (info === undefined) {
    return <span className="font-mono text-xs">{route}</span>;
  }
  return (
    <span className="space-x-2">
      {info.editUrl !== "" ? (
        <a
          href={info.editUrl}
          className="font-mono text-xs text-kumo-link hover:underline"
        >
          {route}
        </a>
      ) : (
        <span className="font-mono text-xs">{route}</span>
      )}
      {info.publishedUrl !== "" && (
        <a
          href={info.publishedUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="text-xs text-kumo-link hover:underline"
        >
          live ↗
        </a>
      )}
      {info.status !== "" && info.status !== "published" && (
        <span className="text-xs text-kumo-subtle">{info.status}</span>
      )}
    </span>
  );
}

function SecondariesChips({ layers }: { layers: Layer[] }): React.JSX.Element {
  return (
    <span className="space-x-1">
      {layers.map((layer) => (
        <span
          key={layer}
          className="inline-block rounded border border-kumo-line bg-kumo-tint px-1.5 py-0.5 text-xs text-kumo-subtle"
          title={layerOneLineDescription(layer)}
        >
          {layerHumanLabel(layer).toLowerCase()}
        </span>
      ))}
    </span>
  );
}

function SeverityBadge({ severity }: { severity: FindingSeverity }): React.JSX.Element {
  const classes =
    severity === "error"
      ? "bg-red-500/10 text-red-700 border-red-500/40"
      : "bg-yellow-500/10 text-yellow-800 border-yellow-500/40";
  return (
    <span
      className={`inline-block rounded border px-1.5 py-0.5 text-xs font-medium ${classes}`}
    >
      {severity}
    </span>
  );
}
