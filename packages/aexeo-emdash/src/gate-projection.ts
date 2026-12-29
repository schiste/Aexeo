// The Worker may have only partial local gate metadata. Projection must
// preserve that distinction without importing the plugin or the WASM loader.
interface GateMetadata {
  gate_id?: string;
  status: "passed" | "failed" | "not_checked";
  blocking?: boolean;
  scope?: string;
  required_capability?: string;
  reason?: string | null;
  measurements?: Record<string, number>;
}

/** Allow-list published fields. Findings and provider details stay out of summaries. */
export function gateSummary<G extends GateMetadata>(gate: G): Pick<G, keyof GateMetadata>;
export function gateSummary(gate: GateMetadata) {
  const { gate_id, status, blocking, scope, required_capability, reason, measurements } = gate;
  return { gate_id, status, blocking, scope, required_capability, reason,
    ...(measurements === undefined ? {} : { measurements }) };
}

export function explainUnchecked<G extends GateMetadata>(
  gates: readonly G[], capability: "extension" | "link_reachability" | "text_and_evidence", reason: string,
) {
  return gates.map(gate => gate.required_capability === capability && gate.status === "not_checked"
    ? { ...gate, reason } : gate);
}

interface IndexedLocation {
  gate_id: string;
  finding_index: number;
  block_index: number;
  span_index: number;
  utf16_offset: number;
}

/** Bind each finding to its own gate and ordinal, publishing only span coordinates. */
export function projectPresetFindings<T extends object>(report: {
  gates: Array<{ gate_id?: string; findings: T[] }>;
  source_locations?: IndexedLocation[];
}) {
  const locations = new Map((report.source_locations ?? []).map(location => [
    `${location.gate_id}:${location.finding_index}`, location,
  ]));
  return report.gates.flatMap(gate => gate.findings.map((finding, index) => {
    const location = locations.get(`${gate.gate_id}:${index}`);
    return { ...finding, aexeo_origin: "content_preset" as const,
      ...(location === undefined ? {} : { aexeo_source_location: {
        block_index: location.block_index, span_index: location.span_index, utf16_offset: location.utf16_offset,
      } }) };
  }));
}
