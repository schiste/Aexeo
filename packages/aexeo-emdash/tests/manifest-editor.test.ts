import { describe, expect, it } from "vitest";
import { canSave, initialEditor, manifestEditor, InvalidStateTransitionError } from "../src/admin/manifest-editor.js";
import type { ValidationResult } from "../src/admin/payloads.js";

const report: ValidationResult = {
  validation: {
    valid: true, errors: [], warnings: [], organization_present: true,
    product_count: 0, preferred_term_count: 0, forbidden_term_count: 0,
  },
  assessment: {
    score: 60, score_ceiling: 79, pages_analyzed: 1, pages_with_schema: 0,
    structured_truth_source: "manifest", mismatches: [],
  },
};
const draft = '{"version": 1}';
const edit = { type: "edit", draft: "another draft" } as const;
const editing = manifestEditor(initialEditor, { type: "edit", draft });
const validating = manifestEditor(editing, { type: "validate" });
const checked = manifestEditor(validating, { type: "validated", report });
const saving = manifestEditor(checked, { type: "save" });

describe("truth manifest editor", () => {
  it("only replaces an untouched draft on initial load, including an intentional clear", () => {
    const loaded = { type: "loaded", draft: "stored" } as const;
    expect(manifestEditor(initialEditor, loaded).draft).toBe("stored");
    const cleared = manifestEditor(editing, { type: "edit", draft: "" });
    expect(manifestEditor(cleared, loaded)).toBe(cleared);
    expect(manifestEditor(saving, loaded)).toBe(saving);
  });

  it("invalidates the report as soon as the draft changes and rejects unchecked saves", () => {
    expect(canSave(checked)).toBe(true);
    const changed = manifestEditor(checked, edit);
    expect(changed).toEqual({ status: "editing", draft: edit.draft });
    for (const editor of [initialEditor, editing, validating, changed, saving]) {
      expect(canSave(editor)).toBe(false);
      expect(() => manifestEditor(editor, { type: "save" })).toThrow(InvalidStateTransitionError);
    }
  });

  it("never applies a late validation after editing, even if the draft was changed back", () => {
    const changed = manifestEditor(validating, edit);
    const restored = manifestEditor(changed, { type: "edit", draft });
    expect(manifestEditor(restored, { type: "validated", report })).toEqual({ status: "editing", draft });
  });

  it("requires valid output without validation errors or error mismatches", () => {
    const mismatch = { severity: "error", route: "/", field: "name", expected: "a", observed: "b", source: "schema" } as const;
    for (const invalid of [
      { ...report, validation: { ...report.validation, valid: false } },
      { ...report, validation: { ...report.validation, errors: ["bad"] } },
      { ...report, assessment: { ...report.assessment, mismatches: [mismatch] } },
    ]) {
      const rejected = manifestEditor(validating, { type: "validated", report: invalid });
      expect(canSave(rejected)).toBe(false);
      expect(() => manifestEditor(rejected, { type: "save" })).toThrow(InvalidStateTransitionError);
    }
  });

  it("makes a failed save retryable only for its checked draft", () => {
    expect(manifestEditor(validating, { type: "validationFailed" })).toEqual(editing);
    expect(manifestEditor(saving, { type: "saveFailed" })).toEqual(checked);
    const changed = manifestEditor(saving, edit);
    expect(manifestEditor(changed, { type: "saveFailed" })).toEqual({ status: "editing", draft: edit.draft });
    expect(manifestEditor(changed, { type: "saved", draft: "from server" })).toEqual({ status: "editing", draft: edit.draft });
  });

  it("finishes a confirmed save even if the follow-up read failed", () => {
    expect(manifestEditor(saving, { type: "saved", draft: null })).toEqual({ status: "saved", draft });
    expect(manifestEditor(saving, { type: "saved", draft: "formatted" })).toEqual({ status: "saved", draft: "formatted" });
  });
});
