// Private workspace interface for the sidecar. Keep it independent of the
// host SDK, React and the plugin's WASM loader.
export { isObject, parseJson } from "./json.js";
export { isFinding } from "./finding-schema.js";
export { isGateSummary, isSourceMapping, isIndexedSourceLocation } from "./gate-schema.js";
export { explainUnchecked, gateSummary, projectPresetFindings } from "./gate-projection.js";
export { emitTelemetry, addProseRhythmMeasurements, addProseVarianceMeasurements } from "./telemetry.js";
export { emptyPresetSelectionCounts, selectContentPreset } from "./preset-selection.js";
