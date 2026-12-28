import type {
  EmdashDocument,
  SiteIntelligenceScore,
} from "./types.js";

// Sandbox-safe evaluator implementation.
//
// The WASM-backed evaluator (./evaluator.ts) cannot run inside emdash's
// Worker Loader sandbox: the inlined wasm-bindgen module is ~1.2MB and
// instantiation alone exceeds the default 50ms cpuMs limit, leaving
// the top-level await unsettled at module load. Heavy evaluation
// belongs outside the sandbox — either in the astro integration's
// build-time CI gate, or in a dedicated sidecar Worker the sandbox
// calls via fetch. See docs/architecture.md for the long-form rationale.
//
// The sandbox reads persisted findings from KV. It cannot compute a
// site score, so return null to distinguish unavailable from zero.
export async function scoreSite(
  _documents: readonly EmdashDocument[],
): Promise<SiteIntelligenceScore | null> {
  return null;
}
