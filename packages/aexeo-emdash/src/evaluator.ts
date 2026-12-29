import { parseSiteScore } from "./finding-schema.js";
import type {
  EmdashDocument,
  SiteIntelligenceScore,
} from "./types.js";

// The WASM module is produced by scripts/build-wasm.sh, which drives
// cargo + wasm-bindgen --target bundler against aexeo-emdash-bridge.
// Bundlers (Wrangler, Vite, Rollup, webpack) resolve this import to
// the generated glue module and instantiate the WebAssembly on first
// access; no explicit init() call is needed. Run `npm run build:wasm`
// before TypeScript compilation so the .d.ts at this path exists.
import { scoreIntelligence } from "../wasm/aexeo_emdash_bridge.js";

// Backed by the bridge's wasm-bindgen scoreIntelligence export. Passes
// the full document set in one call; the bridge builds the Site,
// computes grounding/truth/evidence, and runs score_intelligence. Null means
// no score is available, which only the sandbox stub reports.
export async function scoreSite(
  documents: readonly EmdashDocument[],
): Promise<SiteIntelligenceScore | null> {
  const raw = scoreIntelligence(JSON.stringify(documents));
  return parseSiteScore(raw);
}
