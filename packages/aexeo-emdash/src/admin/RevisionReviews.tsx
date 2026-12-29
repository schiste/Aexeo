import * as React from "react";
import { useReducer, useRef, useState } from "react";
import {
  loadRevisionAudit, loadReview, loadReviewHistory, runRevisionAudit, saveReview,
} from "./review-api.js";
import { renderPages } from "./finding-display.js";
import type { Audit, AuditResponse, HistoryEvent } from "./payloads.js";
import { assertNever, initialHistory, reviewHistory, type HistoryState } from "./review-history.js";
import { cancelRequest, readLatest, runExclusive, useRequestSlot } from "./requests.js";
import { EXPLANATION_LIMIT, REVIEW_DECISIONS, isReviewDecision, type ReviewDecision } from "../review-policy.js";

const decisionLabels: Record<ReviewDecision, string> = {
  retain_with_explanation: "Retain with explanation",
  needs_revision: "Needs revision",
  not_applicable: "Not applicable",
};

export function ReviewHistory({ events }: { events: readonly HistoryEvent[] }): React.JSX.Element {
  return <div><p>History may be incomplete. Entries are advisory submissions, not publication approvals; a saved submission may not have updated the current review.</p>
    {events.length === 0 ? <p>No recorded submissions.</p> : renderPages(events, "review history", (rows, start) => (
      <ol start={start + 1}>
        {rows.map(event => <li key={event.event_id}>
          <p>{event.recorded_at} — {event.actor.kind === "authenticated_account" ? `Account: ${event.actor.id}` : "Unattributed"} — {event.decision}</p>
          <p>{event.explanation}</p>
        </li>)}
      </ol>
    ))}
  </div>;
}

const HistoryPanel = React.memo(function HistoryPanel({ history }: { history: HistoryState }): React.JSX.Element | null {
  switch (history.status) {
    case "idle": return null;
    case "loading": return <p role="status">Loading history…</p>;
    case "available": return <ReviewHistory events={history.events} />;
    case "failed": return <p role="status">{history.message}</p>;
    default: return assertNever(history);
  }
});

export function RevisionReviewInstructions(): React.JSX.Element {
  return <><h2 className="font-semibold">Revision audit and editorial review</h2>
    <p>Audit a specific revision or retrieve an existing report. Reviews annotate findings; they never suppress them or carry over to another audit.</p></>;
}

// Keep the gate-local index used by the review key, including repeated messages.
export function reviewView({ audit_id, revision, revision_status, preset, limitation, report }: Audit) {
  return {
    audit_id, revision, revision_status, preset, limitation,
    gates: report.gates.map(({ gate_id, status, reason }) => ({ gate_id, status, reason })),
    choices: report.gates.flatMap(({ gate_id, findings }) =>
      findings.map(({ message }, index) => ({ gate: gate_id, index, text: message }))),
  };
}

type ReviewView = ReturnType<typeof reviewView>;

const AuditGates = React.memo(function AuditGates({ gates }: Pick<ReviewView, "gates">) {
  return renderPages(gates, "revision checks", rows => (
    <ul>{rows.map(g => <li key={g.gate_id}>{g.gate_id}: {g.status}{g.reason ? ` — ${g.reason}` : ""}</li>)}</ul>
  ));
});

const FindingSelector = React.memo(function FindingSelector({ choices, selected, onSelect }: {
  choices: ReviewView["choices"];
  selected: string;
  onSelect: (value: string) => void;
}) {
  return renderPages(choices, "review findings", (rows, start) => {
    // Browsing another page must leave the active review and its draft intact.
    // The select uses absolute positions, while the review API uses gate-local indices.
    const index = selected === "" ? -1 : Number(selected);
    const offPage = index < start || index >= start + rows.length ? choices[index] : undefined;
    return <label>Finding <select value={selected} onChange={event => onSelect(event.target.value)}>
      <option value="">Select a finding</option>
      {offPage && <option value={selected}>{offPage.gate}: {offPage.text} (selected on another page)</option>}
      {rows.map((item, i) => <option key={`${item.gate}:${item.index}`} value={start + i}>{item.gate}: {item.text}</option>)}
    </select></label>;
  });
});

/** Review an exact audit without implying that its conclusions apply to later revisions. */
export function RevisionReviews(): React.JSX.Element {
  const [collection, setCollection] = useState("");
  const [id, setId] = useState("");
  const [revision, setRevision] = useState("");
  const [auditId, setAuditId] = useState("");
  const [audit, setAudit] = useState<ReviewView | null>(null);
  const [selected, setSelected] = useState("");
  const [decision, setDecision] = useState<ReviewDecision>("retain_with_explanation");
  const [explanation, setExplanation] = useState("");
  const [message, setMessage] = useState("");
  const [history, dispatchHistory] = useReducer(reviewHistory, initialHistory);
  const [pending, setPending] = useState<"audit" | "save" | null>(null);
  const commands = useRequestSlot();
  const auditReads = useRequestSlot();
  const reviewReads = useRequestSlot();
  const historyReads = useRequestSlot();
  const auditVersion = useRef(0);
  const historyVersion = useRef(0);
  const selectionVersion = useRef(0);
  const editVersion = useRef(0);
  const invalidateAudit = React.useCallback(() => {
    auditVersion.current++;
    cancelRequest(auditReads);
  }, [auditReads]);
  const editReview = () => {
    // A pending audit replacement would also clear the draft being edited.
    invalidateAudit();
    editVersion.current++;
    cancelRequest(reviewReads);
  };
  const clearHistory = React.useCallback(() => {
    selectionVersion.current++;
    cancelRequest(reviewReads);
    cancelRequest(historyReads);
    dispatchHistory({ type: "clear" });
  }, [reviewReads, historyReads]);
  const chooseFinding = React.useCallback((value: string) => {
    invalidateAudit();
    clearHistory();
    setMessage("");
    setSelected(value);
    setDecision("retain_with_explanation");
    setExplanation("");
  }, [invalidateAudit, clearHistory]);
  const choices = audit?.choices ?? [];
  const choice = selected === "" ? undefined : choices[Number(selected)];
  const show = (result: AuditResponse) => {
    clearHistory(); setSelected(""); setExplanation(""); setDecision("retain_with_explanation");
    if (result.status === "evaluated") { setAudit(reviewView(result)); setAuditId(result.audit_id); setMessage(""); }
    else { setAudit(null); setMessage(`Not checked: ${result.reason}`); }
  };
  const auditFailed = (error: unknown) => {
    clearHistory();
    setAudit(null);
    setMessage(String(error));
  };
  const run = () => runExclusive(commands, async signal => {
    invalidateAudit();
    const version = auditVersion.current;
    setPending("audit");
    try {
      const result = await runRevisionAudit({ collection, id, revision }, signal);
      if (!signal.aborted && version === auditVersion.current) show(result);
    } catch (error) {
      if (!signal.aborted && version === auditVersion.current) auditFailed(error);
    } finally {
      if (!signal.aborted) setPending(null);
    }
  });
  const load = () => {
    invalidateAudit();
    return readLatest(auditReads, signal => loadRevisionAudit(auditId, signal), show, auditFailed);
  };
  const showReview = (result: Awaited<ReturnType<typeof loadReview>>, saved: boolean, draftChanged = false) => {
    if (result.status !== "recorded") {
      if (result.status === "unconfirmed") {
        setMessage("Could not confirm the save. Reload the review or its history before submitting again.");
      } else if (result.status === "not_available") {
        setMessage(`Review unavailable. ${result.reason}`);
      } else {
        setMessage(`Review not recorded. ${result.reason ?? ""}`.trim());
      }
      return;
    }
    if (draftChanged) {
      setMessage("Submitted review saved. Your latest edits are unsaved.");
      return;
    }
    setDecision(result.review.decision);
    setExplanation(result.review.explanation);
    setMessage(saved ? "Review saved for this audit only." : "Review loaded for this audit.");
  };
  const readReview = () => {
    if (!audit || !choice || commands.current) return;
    void readLatest(reviewReads, signal => loadReview(audit.audit_id, choice, signal),
      result => showReview(result, false), error => setMessage(String(error)));
  };
  const submitReview = () => runExclusive(commands, async signal => {
    if (!audit || !choice || !explanation.trim()) return;
    invalidateAudit();
    // History can persist even when the save response never arrives.
    // Discard both completed and in-flight reads before sending the write.
    clearHistory();
    const version = selectionVersion.current;
    const edit = editVersion.current;
    setPending("save");
    try {
      const result = await saveReview(audit.audit_id, choice, { decision, explanation }, signal);
      if (signal.aborted || version !== selectionVersion.current) return;
      showReview(result, true, edit !== editVersion.current);
    } catch (error) {
      if (!signal.aborted && version === selectionVersion.current) {
        setMessage(`Could not confirm the save. Reload the review or its history before submitting again. ${String(error)}`);
      }
    } finally {
      if (!signal.aborted) setPending(null);
    }
  });
  const loadHistory = () => {
    if (!audit || !choice || commands.current) return;
    const version = ++historyVersion.current;
    dispatchHistory({ type: "load", version });
    void readLatest(historyReads, signal => loadReviewHistory(audit.audit_id, choice, signal), result => {
      if (result.status === "available") dispatchHistory({ type: "available", version, events: result.events });
      else dispatchHistory({ type: "failed", version, message: `History unavailable: ${result.reason}` });
    }, error => dispatchHistory({ type: "failed", version, message: String(error) }));
  };
  return <section className="rounded border border-kumo-line p-3 text-sm">
    <RevisionReviewInstructions />
    <div className="flex flex-wrap gap-2">
      <label>Collection <input value={collection} onChange={e => { invalidateAudit(); setCollection(e.target.value); }} /></label>
      <label>Content ID <input value={id} onChange={e => { invalidateAudit(); setId(e.target.value); }} /></label>
      <label>Revision ID <input value={revision} onChange={e => { invalidateAudit(); setRevision(e.target.value); }} /></label>
      <button type="button" disabled={pending !== null || !collection || !id || !revision} onClick={() => void run()}>{pending === "audit" ? "Auditing…" : "Audit revision"}</button>
    </div>
    <div className="flex gap-2"><label>Audit ID <input value={auditId} onChange={e => { invalidateAudit(); setAuditId(e.target.value); }} /></label><button type="button" disabled={!auditId} onClick={() => void load()}>Load audit</button></div>
    {message && <p role="status">{message}</p>}
    {audit && <div key={audit.audit_id}>
      <p>Revision {audit.revision} — {audit.revision_status} at last load. Preset: {audit.preset}. Audit ID: {audit.audit_id}</p>
      <p>{audit.limitation}</p>
      <AuditGates gates={audit.gates} />
      {choices.length > 0 && <div>
        <FindingSelector choices={choices} selected={selected} onSelect={chooseFinding} />
        {choice && <div>
          <label>Decision <select value={decision} onChange={e => {
            if (isReviewDecision(e.target.value)) {
              editReview();
              setDecision(e.target.value);
            }
          }}>
            {REVIEW_DECISIONS.map(value => <option key={value} value={value}>{decisionLabels[value]}</option>)}
          </select></label>
          <label>Explanation <textarea value={explanation} maxLength={EXPLANATION_LIMIT} onChange={e => { editReview(); setExplanation(e.target.value); }} /></label>
          <button type="button" disabled={pending !== null} onClick={readReview}>Load review</button>
          <button type="button" disabled={pending !== null || !explanation.trim()} onClick={() => void submitReview()}>{pending === "save" ? "Saving…" : "Save review"}</button>
          <button type="button" disabled={pending !== null} onClick={loadHistory}>Load review history</button>
          <HistoryPanel history={history} />
        </div>}
      </div>}
    </div>}
  </section>;
}
