import type { Finding, Layer } from "./types.js";

export interface LayerBreakdown {
  layer: Layer;
  total: number;
  errors: number;
  warnings: number;
}

// Older KV records predate the layer field. Match the registry's default.
export function primaryLayer(finding: Finding): Layer {
  return finding.layers?.primary ?? "citability";
}

export function summarizeLayers(layers: readonly Layer[], findings: readonly Finding[]): LayerBreakdown[] {
  const buckets = new Map<Layer, LayerBreakdown>();
  for (const layer of layers) {
    buckets.set(layer, { layer, total: 0, errors: 0, warnings: 0 });
  }
  for (const finding of findings) {
    const bucket = buckets.get(primaryLayer(finding));
    if (bucket === undefined) continue;
    bucket.total += 1;
    if (finding.severity === "error") bucket.errors += 1;
    else bucket.warnings += 1;
  }
  return [...buckets.values()];
}
