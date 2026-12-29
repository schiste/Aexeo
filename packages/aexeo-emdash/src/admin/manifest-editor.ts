import { passesManifestShape } from "../facts-schema.js";
import type { ValidationResult } from "./payloads.js";

type Editor =
  | { status: "initial" | "editing" | "saved"; draft: string }
  | { status: "validating"; draft: string }
  | { status: "checked"; draft: string; report: ValidationResult }
  | { status: "saving"; draft: string; report: ValidationResult }
  // Keep the command busy but discard its validation as soon as the user edits.
  | { status: "changed"; draft: string; pending: "validating" | "saving" };

type Action =
  | { type: "loaded" | "edit"; draft: string }
  | { type: "validate" | "validationFailed" | "save" | "saveFailed" }
  | { type: "validated"; report: ValidationResult }
  | { type: "saved"; draft: string | null };

export const initialEditor: Editor = { status: "initial", draft: "" };

export class InvalidStateTransitionError extends Error {
  constructor(editor: Editor, action: Action) {
    super(`Cannot ${action.type} while the manifest is ${editor.status}`);
    this.name = "InvalidStateTransitionError";
  }
}

function approvedReport(editor: Editor): ValidationResult | null {
  if (editor.status !== "checked") return null;
  const { validation, assessment } = editor.report;
  // The editor additionally requires resolution of error-level mismatches.
  return passesManifestShape(validation) &&
    !assessment.mismatches.some(mismatch => mismatch.severity === "error") ? editor.report : null;
}

export function canSave(editor: Editor): boolean {
  return approvedReport(editor) !== null;
}

export function manifestEditor(editor: Editor, action: Action): Editor {
  const { draft, status } = editor;
  switch (action.type) {
    case "loaded":
      return status === "initial" ? { status: "editing", draft: action.draft } : editor;
    case "edit":
      if (draft === action.draft) return editor;
      if (status === "saving" || status === "validating") {
        return { status: "changed", pending: status, draft: action.draft };
      }
      if (status === "changed") return { ...editor, draft: action.draft };
      return { status: "editing", draft: action.draft };
    case "validate":
      if (!draft.trim() || status === "saving" || status === "validating" || status === "changed") {
        throw new InvalidStateTransitionError(editor, action);
      }
      return { status: "validating", draft };
    case "validated":
    case "validationFailed":
      if (status === "changed" && editor.pending === "validating") return { status: "editing", draft };
      if (status !== "validating") return editor;
      return action.type === "validated"
        ? { status: "checked", draft, report: action.report }
        : { status: "editing", draft };
    case "save": {
      const report = approvedReport(editor);
      if (!report) throw new InvalidStateTransitionError(editor, action);
      return { status: "saving", draft, report };
    }
    case "saved":
    case "saveFailed":
      if (status === "changed" && editor.pending === "saving") return { status: "editing", draft };
      if (status !== "saving") return editor;
      return action.type === "saved"
        ? { status: "saved", draft: action.draft ?? draft }
        : { status: "checked", draft, report: editor.report };
    default:
      throw new InvalidStateTransitionError(editor, action satisfies never);
  }
}
