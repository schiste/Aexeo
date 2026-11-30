---
name: repo-act
description: Use after repo-onboarding or Explore when moving from orientation into execution planning, debugging checklists, and validation steps. Skip when only broad repo orientation is needed.
---

# Repo Act: Aexeo

## When to Use

- Load this after repo-onboarding when the next step is execution or validation planning.
- Skip it for broad repo overview questions with no action plan yet.

## Debugging Checklist

- For prose-only sentence gates across adapters, test both complete and missing
  list classification. In the current HTML projection, list items with
  explicit paragraph elements can be classified, while bare text directly in
  list items can leave classification unavailable; expect `not_checked` rather
  than a pass. A window with too few eligible sentences is also not checked.
- For multilingual sentence delimiters, put a finding after `。`, `！`, `？`
  and `؟` and assert its exact location in Markdown, HTML and EmDash WASM.
  A finding count alone can hide a location in the preceding sentence.
- Load repo-onboarding first if the repository or area is unfamiliar.
- Run Aethyme Explore on the user task before broad manual search.
- Verify answer candidates before concluding when trust_policy is not answer-safe.
- Identify the nearest fast test or validation command before editing.
- When adding files to the syntax adapter archive, update its exact file
  inventory in `scripts/test-release-gates.py` and run that script, in addition
  to testing the extracted archive.
- Run hyphenated Python test scripts directly, for example
  `python3 scripts/test-content-review-note.py`: `unittest discover` can select
  zero tests. Confirm the reported test count.
- When `GIT_SEQUENCE_EDITOR` names a script in a path containing spaces,
  quote the executable inside the variable value: Git invokes it through a shell.
- When an adapter is distributed as a standalone archive, run its tests from
  an extracted archive. Keep cross-adapter checks in the whole-repository
  release suite unless every required fixture is shipped in that archive.
- When comparing npm archive builds, install dependencies in each clean tree;
  a symlinked `node_modules` can put its target path in bundler comments and
  change the archive hash. Matching hashes on one machine are not independent
  attestation.
- Inspect caution zones before changing generated or vendored areas.
- For parser-backed sentence comparisons, test paragraph separators included in
  the preceding or following sentence span, not only between spans. Confirm
  cross-paragraph pairs are not compared and insufficient observations are
  `not_checked`; verify finding positions after leading whitespace.

- For EmDash WASM import or bundling changes, test the built configured plugin
  with real WASM in workerd as well as Node; a sidecar-only Workers test
  does not exercise the host bundle. When reproducing a regression, verify
  the test also fails with the previous import and passes with the fix.

- When preparing an installed-package smoke test, stop on any script-generation
  or copy failure, verify the intended script is nonempty, and assert a known
  success marker. A shell can otherwise run an empty script successfully after
  a failed command, giving a false positive for the packaged artifact.

- For Ollama structured-output adapters, test the schema against a real local
  model as well as mocks. Large JSON Schema `maxLength` and `maxItems` bounds can produce a
  grammar rejected by the model runtime; when omitting them from the provider
  schema, enforce and test the same limits locally. Report model coverage and
  subjective accuracy separately; malformed observations must not become passes.

- Before auditing a Homebrew formula, check the installed `brew audit` usage
  and its dependency setup: direct formula paths may be disabled, and audit
  can install or update Homebrew vendor gems even with a private cache and
  auto-update disabled. Report syntax and checksum checks separately when
  a full formula audit could not run.

## Validation Checklist

- Run the fastest relevant test command first.
- Check likely entrypoints and impacted callers before finishing.
- Re-run lint/build only after the focused validation passes.
- Document any override-based maintainer note that affected the change plan.

## Useful Commands

- `fast_test`: `cargo test --workspace`
- `build`: `cargo build --workspace`
- `dev`: `cargo run`
