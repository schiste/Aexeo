import { parseFactValidationResult } from "./facts-schema.js";
import { FACTS_KEY, readAllDocuments, readStoredFacts, type KvNamespace } from "./plugin.js";
import { readStoredFindings } from "./stored-records.js";
import type { Finding } from "./types.js";
import { validateFactsManifest } from "./wasm-init.js";

// KV slot for cached manifest-state findings. Populated on refresh,
// consumed on data-path reads. Outside the `findings:` prefix so the
// engine's per-route persist loop never overwrites it.
const MANIFEST_FINDINGS_KEY = "meta:facts-findings";

const UNAVAILABLE = "Truth manifest validation is unavailable. Refresh the findings to try again.";

function unavailable(): Finding {
  return {
    rule_id: "FACTS001", message: UNAVAILABLE, severity: "warning", path: "",
    line: 0, column: 0, scope: "sitewide", suggestion: null,
    layers: { primary: "entity_legitimacy", secondaries: [] },
  };
}

export async function readManifestStateFindings(kv: KvNamespace): Promise<Finding[]> {
  try {
    const cached = await readStoredFindings(kv, MANIFEST_FINDINGS_KEY);
    if (cached?.assessment?.status === "error") return [unavailable()];
    return cached?.findings ?? [];
  } catch {
    // The rest of the findings page can still be displayed.
    return [unavailable()];
  }
}

// Save first. Both the save and refresh paths derive findings from the
// stored manifest and the current set of documents.
export async function saveManifest(kv: KvNamespace, manifest: Record<string, unknown>): Promise<void> {
  await kv.set(FACTS_KEY, manifest);
  await persistManifestStateFindings(kv);
}

export async function persistManifestStateFindings(kv: KvNamespace): Promise<string | undefined> {
  const findings = await deriveManifestStateFindings(kv);
  await kv.set(MANIFEST_FINDINGS_KEY, { findings: findings ?? [unavailable()] });
  return findings === null ? UNAVAILABLE : undefined;
}

// Synthesize sitewide findings about the truth manifest itself. These
// surface in the existing /findings UI alongside engine-emitted findings
// so editors discover the manifest authoring flow naturally — without us
// having to add a new sidebar entry that says "by the way, please go
// configure this thing."
//
// Three rule IDs reserved here:
//   FACTS001 — manifest missing entirely
//   FACTS002 — manifest stale (deferred until last-observed schema set
//              is tracked)
//   FACTS003 — manifest disagrees with on-page schema.org
// Only a completed check can produce an empty findings list.
async function deriveManifestStateFindings(kv: KvNamespace): Promise<Finding[] | null> {
  const manifest = await readStoredFacts(kv);
  if (manifest === null) {
    return [
      {
        rule_id: "FACTS001",
        message:
          "No truth manifest authored yet. Open the Truth manifest page to generate an LLM authoring prompt and save your facts.json.",
        severity: "warning",
        path: "",
        line: 0,
        column: 0,
        scope: "sitewide",
        suggestion: null,
        layers: { primary: "entity_legitimacy", secondaries: [] },
      },
    ];
  }
  // Manifest exists. Run the bridge's validateFactsManifest against the
  // current document set; aggregate any mismatch findings into a single
  // sitewide entry so the editor sees one row pointing at the validate
  // page rather than 30 noisy mismatch rows.
  const documents = await readAllDocuments(kv);
  if (documents.length === 0) {
    return [];
  }
  try {
    const raw = await validateFactsManifest(
      JSON.stringify(manifest),
      JSON.stringify(documents),
    );
    const result = parseFactValidationResult(raw);
    const out: Finding[] = [];
    if (!result.validation.valid || result.validation.errors.length > 0) {
      out.push({
        rule_id: "FACTS001",
        message: `Truth manifest fails shape validation: ${result.validation.errors.slice(0, 3).join("; ")}`,
        severity: "error",
        path: "",
        line: 0,
        column: 0,
        scope: "sitewide",
        suggestion: null,
        layers: { primary: "entity_legitimacy", secondaries: [] },
      });
    }
    const errCount = result.assessment.mismatches.filter(
      (m) => m.severity === "error",
    ).length;
    const warnCount = result.assessment.mismatches.length - errCount;
    if (result.assessment.mismatches.length > 0) {
      out.push({
        rule_id: "FACTS003",
        message: `Truth manifest disagrees with on-page schema.org: ${errCount} errors, ${warnCount} warnings. Open the Truth manifest page to review and refresh.`,
        severity: errCount > 0 ? "error" : "warning",
        path: "",
        line: 0,
        column: 0,
        scope: "sitewide",
        suggestion: null,
        layers: { primary: "entity_legitimacy", secondaries: [] },
      });
    }
    return out;
  } catch {
    // Neither bridge exceptions nor malformed responses are validation results.
    return null;
  }
}
