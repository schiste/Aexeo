import type { KvNamespace, StoredDocument } from "./plugin.js";
import { readStoredFindings, toStoredDocument } from "./stored-records.js";
import type { Finding } from "./types.js";

// Shared with the document hooks, which must not load the WASM validator.
export const MANIFEST_FINDINGS_KEY = "meta:facts-findings";
export const MISSING = "No truth manifest authored yet. Open the Truth manifest page to generate an LLM authoring prompt and save your facts.json.";
export const UNAVAILABLE = "Truth manifest validation is unavailable. Refresh the findings to try again.";

export function unavailable(): Finding {
  return {
    rule_id: "FACTS001", message: UNAVAILABLE, severity: "warning", path: "",
    line: 0, column: 0, scope: "sitewide", suggestion: null,
    layers: { primary: "entity_legitimacy", secondaries: [] },
  };
}

export async function invalidateManifestFindings(kv: KvNamespace): Promise<void> {
  await kv.set(MANIFEST_FINDINGS_KEY, { findings: [unavailable()] });
}

async function needsInvalidation(kv: KvNamespace): Promise<boolean> {
  const cached = await readStoredFindings(kv, MANIFEST_FINDINGS_KEY);
  if (!cached || cached.assessment?.status === "error") return false;
  const only = cached.findings.length === 1 ? cached.findings[0] : undefined;
  return !(only?.rule_id === "FACTS001" && (only.message === MISSING || only.message === UNAVAILABLE));
}

// Only share the check inside one withKvWrite turn. A validator can publish
// again while the refresh evaluator is running, before stale route cleanup.
export function documentWrites(kv: KvNamespace) {
  let required: boolean | undefined;
  async function check() {
    required = await needsInvalidation(kv);
  }
  async function invalidate() {
    if (required === undefined) await check();
    if (required) await invalidateManifestFindings(kv);
    required = false;
  }
  return {
    kv,
    prepare() {
      if (required === undefined) return check();
    },
    beforeChange(previous?: StoredDocument | null, next?: StoredDocument) {
      if (required === false) return;
      // Validation sees the normalized document, without CMS metadata.
      if (previous && next && JSON.stringify(previous.document) === JSON.stringify(toStoredDocument(next)?.document)) return;
      return invalidate();
    },
  };
}

export type DocumentWrites = ReturnType<typeof documentWrites>;
