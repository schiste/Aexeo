// Truth-manifest authoring + validation page.
//
// Three things on one page, in editorial order:
//
//   1. Status — is a facts.json stored? When was it last touched?
//   2. Generate prompt — copy a populated LLM authoring prompt to the
//      clipboard so the editor can paste it into Claude/GPT/etc.
//   3. Paste & validate — textarea for the LLM's JSON output. The
//      "Validate" button runs validateFactsManifest via the bridge;
//      the "Save" button persists to KV (FACTS_KEY) after a successful
//      validation.
//
// The generate path is intentionally clipboard-only — the editor takes
// the prompt away to a separate LLM tab. The plugin owns validation,
// not generation.

import * as React from "react";
import { ManifestUpdates } from "./PillarView.js";
import { useCallback, useEffect, useReducer, useState } from "react";
import { loadManifest, loadManifestPrompt, saveManifest, validateManifest } from "./manifest-api.js";
import { canSave, initialEditor, manifestEditor } from "./manifest-editor.js";
import { readLatest, runExclusive, useRequestSlot } from "./requests.js";
import { renderPages } from "./finding-display.js";
import type { ManifestData, ValidationResult } from "./payloads.js";

export function ManifestStatus({ data, error, retry }: {
  data: ManifestData | null;
  error: string | null;
  retry: () => void;
}): React.JSX.Element {
  if (error !== null) {
    return (
      <div role="alert" className="mt-2 rounded border border-red-500/40 bg-red-500/10 p-3 text-sm text-red-700">
        Failed to load manifest state: {error}{" "}
        <button type="button" className="underline" onClick={retry}>Retry</button>
      </div>
    );
  }
  return (
    <p className="mt-2 text-sm">
      {data === null
        ? "Loading…"
        : data.present
          ? "✓ A truth manifest is stored. Editing the JSON below replaces it on Save."
          : "No truth manifest stored. Generate the prompt below to author one."}
    </p>
  );
}

export function Facts(): React.JSX.Element {
  const updates = React.useContext(ManifestUpdates);
  const [data, setData] = useState<ManifestData | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [editor, dispatch] = useReducer(manifestEditor, initialEditor);
  const [copying, setCopying] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const reads = useRequestSlot();
  const commands = useRequestSlot();
  const { draft } = editor;
  const activity = editor.status === "changed" ? editor.pending : editor.status;
  const busy = copying || activity === "validating" || activity === "saving";
  const validationOk = React.useMemo(() => canSave(editor), [editor]);

  const loadCurrent = useCallback((afterSave: boolean) => {
    return readLatest(reads, async signal => {
      const current = await loadManifest(signal);
      const stored = current.manifest === null ? null : JSON.stringify(current.manifest, null, 2);
      return { current, stored };
    }, ({ current, stored }) => {
      setData(current);
      if (afterSave) dispatch({ type: "saved", draft: stored });
      else if (stored !== null) dispatch({ type: "loaded", draft: stored });
    }, err => {
      setLoadError(err instanceof Error ? err.message : String(err));
      if (afterSave) dispatch({ type: "saved", draft: null });
    });
  }, [reads]);

  useEffect(() => {
    if (!commands.current) void loadCurrent(false);
  }, [commands, loadCurrent]);

  const retryLoad = useCallback(() => {
    if (commands.current) return;
    setLoadError(null);
    void loadCurrent(false);
  }, [commands, loadCurrent]);

  const onCopyPrompt = useCallback(() => runExclusive(commands, async signal => {
    setCopying(true);
    setToast(null);
    try {
      const res = await loadManifestPrompt(signal);
      signal.throwIfAborted();
      await navigator.clipboard.writeText(res.prompt);
      if (signal.aborted) return;
      setToast(
        "Prompt copied to clipboard — paste it into Claude/GPT, answer the LLM's questions, then come back and paste the resulting JSON below.",
      );
    } catch (err) {
      if (signal.aborted) return;
      setToast(
        `Failed to generate prompt: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      if (!signal.aborted) setCopying(false);
    }
  }), [commands]);

  const onValidate = useCallback(() => runExclusive(commands, async signal => {
    dispatch({ type: "validate" });
    setToast(null);
    try {
      const report = await validateManifest(draft, signal);
      if (!signal.aborted) dispatch({ type: "validated", report });
    } catch (err) {
      if (signal.aborted) return;
      dispatch({ type: "validationFailed" });
      setToast(
        `Validation failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }), [commands, draft]);

  const onSave = useCallback(() => runExclusive(commands, async signal => {
    if (!validationOk) return;
    dispatch({ type: "save" });
    setToast(null);
    try {
      await saveManifest(draft, signal);
      if (signal.aborted) return;
      setToast("Manifest saved. Site truth score will reflect it on next refresh.");
      setLoadError(null);
      setData(null);
      updates?.saved();
      await loadCurrent(true);
    } catch (err) {
      if (signal.aborted) return;
      dispatch({ type: "saveFailed" });
      setToast(
        `Save failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }), [commands, draft, loadCurrent, updates, validationOk]);

  return (
    <div className="space-y-6 p-4">
      <header>
        <h1 className="text-xl font-semibold">Truth manifest</h1>
        <p className="mt-1 text-sm text-kumo-subtle">
          Author a <code>facts.json</code> using your LLM of choice.
          The plugin frames the question, validates the answer, and stores
          the result. Read{" "}
          <a
            href="https://github.com/schiste/Aexeo/blob/main/docs/facts-manifest.md"
            target="_blank"
            rel="noopener noreferrer"
            className="text-kumo-link hover:underline"
          >
            the authoring guide
          </a>{" "}
          for the philosophy behind this flow.
        </p>
      </header>

      <section className="rounded border border-kumo-line p-3">
        <h2 className="text-sm font-medium">Status</h2>
        <ManifestStatus data={data} error={loadError} retry={retryLoad} />
      </section>

      <section className="space-y-3 rounded border border-kumo-line p-3">
        <h2 className="text-sm font-medium">1. Generate authoring prompt</h2>
        <p className="text-sm text-kumo-subtle">
          Copies a populated prompt to your clipboard. Paste it into
          Claude/GPT/etc., answer the LLM's questions, and bring the
          resulting JSON back here.
        </p>
        <button
          type="button"
          onClick={() => void onCopyPrompt()}
          disabled={busy}
          className="rounded bg-kumo-brand px-3 py-1.5 text-sm font-medium text-white hover:bg-kumo-brand/90 disabled:opacity-50"
        >
          {copying ? "Copying…" : "Copy prompt"}
        </button>
      </section>

      <section className="space-y-3 rounded border border-kumo-line p-3">
        <h2 className="text-sm font-medium">2. Paste &amp; validate</h2>
        <textarea
          value={draft}
          onChange={(e) => dispatch({ type: "edit", draft: e.target.value })}
          spellCheck={false}
          rows={16}
          placeholder='{ "version": 1, "organization": { ... }, ... }'
          className="w-full rounded border border-kumo-line bg-kumo-tint p-2 font-mono text-xs"
        />
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => void onValidate()}
            disabled={busy || draft.trim().length === 0}
            className="rounded border border-kumo-line px-3 py-1.5 text-sm hover:bg-kumo-tint disabled:opacity-50"
          >
            {activity === "validating" ? "Validating…" : "Validate"}
          </button>
          <button
            type="button"
            onClick={() => void onSave()}
            disabled={busy || !validationOk}
            title={
              validationOk ? "Save to KV" : "Run Validate first; only valid manifests can be saved."
            }
            className="rounded bg-kumo-brand px-3 py-1.5 text-sm font-medium text-white hover:bg-kumo-brand/90 disabled:opacity-50"
          >
            {activity === "saving" ? "Saving…" : "Save"}
          </button>
        </div>
      </section>

      {toast !== null && (
        <div className="rounded border border-kumo-line bg-kumo-tint p-3 text-sm">
          {toast}
        </div>
      )}

      {"report" in editor && (
        <ValidationReport result={editor.report} />
      )}
    </div>
  );
}

type Mismatch = ValidationResult["assessment"]["mismatches"][number];

const ValidationReport = React.memo(function ValidationReport({ result }: { result: ValidationResult }) {
  const errMismatches: Mismatch[] = [];
  const warnMismatches: Mismatch[] = [];
  for (const mismatch of result.assessment.mismatches) {
    if (mismatch.severity === "error") errMismatches.push(mismatch);
    else warnMismatches.push(mismatch);
  }
  return (
    <section className="space-y-3 rounded border border-kumo-line p-3">
      <h2 className="text-sm font-medium">Validation result</h2>
      <div className="text-sm">
        <div>
          Shape:{" "}
          <strong>
            {result.validation.valid ? "valid" : "invalid"}
          </strong>{" "}
          · org{" "}
          {result.validation.organization_present ? "present" : "missing"} ·{" "}
          {result.validation.product_count} products ·{" "}
          {result.validation.preferred_term_count} preferred terms ·{" "}
          {result.validation.forbidden_term_count} forbidden terms
        </div>
        <div>
          Score: <strong>{result.assessment.score}</strong>/
          {result.assessment.score_ceiling} · source ={" "}
          <code>{result.assessment.structured_truth_source}</code> ·{" "}
          {result.assessment.pages_analyzed} pages,{" "}
          {result.assessment.pages_with_schema} with schema.org
        </div>
      </div>
      {result.validation.errors.length > 0 && (
        <div className="rounded border border-red-500/40 bg-red-500/10 p-2 text-sm">
          <strong>Schema errors:</strong>
          {renderPages(result.validation.errors, "schema errors", schemaMessages)}
        </div>
      )}
      {result.validation.warnings.length > 0 && (
        <div className="rounded border border-yellow-500/40 bg-yellow-500/10 p-2 text-sm">
          <strong>Schema warnings:</strong>
          {renderPages(result.validation.warnings, "schema warnings", schemaMessages)}
        </div>
      )}
      {errMismatches.length > 0 && (
        <div className="rounded border border-red-500/40 bg-red-500/10 p-2 text-sm">
          <strong>Mismatches with site (errors):</strong>
          {renderPages(errMismatches, "site mismatch errors", mismatchList)}
        </div>
      )}
      {warnMismatches.length > 0 && (
        <div className="rounded border border-yellow-500/40 bg-yellow-500/10 p-2 text-sm">
          <strong>Mismatches with site (warnings):</strong>
          {renderPages(warnMismatches, "site mismatch warnings", mismatchList)}
        </div>
      )}
      {result.validation.errors.length === 0 &&
        result.assessment.mismatches.length === 0 && (
          <div className="rounded border border-green-500/40 bg-green-500/10 p-2 text-sm">
            ✓ Manifest is valid and agrees with on-page schema.org. Click{" "}
            Save to persist.
          </div>
        )}
    </section>
  );
});

function schemaMessages(messages: readonly string[], start: number): React.JSX.Element {
  return <ul className="mt-1 list-disc pl-5">
    {messages.map((message, i) => <li key={start + i}>{message}</li>)}
  </ul>;
}

function mismatchList(items: readonly Mismatch[], start: number): React.JSX.Element {
  return (
    <ul className="mt-1 list-disc pl-5">
      {items.map((m, i) => (
        <li key={start + i}>
          <code className="text-xs">{m.route}</code> · {m.field}: expected{" "}
          <code className="text-xs">{m.expected}</code>, observed{" "}
          <code className="text-xs">{m.observed}</code>{" "}
          <span className="text-xs text-kumo-subtle">({m.source})</span>
        </li>
      ))}
    </ul>
  );
}
