# Editorial rhythm and syntax: implementation plan

These checks are advisory by default. They help authors review repetition; they do not establish authorship or guarantee a distinctive style. A legitimate parallel construction may be intentional.

- [x] Add sentence-length dispersion over bounded windows with a minimum sample, clear measurements and explicit `not_checked` outcomes. Support fixed thresholds and seeded, reproducible bounded thresholds; expose the resolved threshold and keep it stable during a revision loop.
- [x] Extend sentence-opening review to configured windows and optional ignored words without breaking existing consecutive checks.
- [x] Add optional language-specific syntactic review with explicit model and version, without a mandatory parser in the fast core or automatic model downloads. Report unavailable inputs and dependencies accurately.
- [x] Compose suitable opt-in presets and document calibration, language boundaries, telemetry, and the author's review workflow.
- [x] Validate configuration, CLI and applicable adapters, bounded execution, reproducibility and backward compatibility. Run meaningful end-to-end checks and update this plan with verified evidence.

The standalone variance and opening presets and the news/opinion profiles are advisory starting points, not calibrated thresholds. Real-model syntax smoke testing covered English; the general parser contract does not establish accuracy in any language. Human editorial calibration on representative content remains future work.

Verification: variance and opening rules passed their individual full CI and Aethyme gates, including shared CLI/WASM fixtures; syntax adapter passed offline CI and a real-model English CLI smoke test. The composed profiles have focused tests for parameters, observed findings and an insufficient variance window. The integrated work was merged and included in the validated 0.0.29 release.

## Configurable multilingual writing review — in progress

- [x] Compose opt-in writing review starters for general, French and English use from the existing advisory gates; document what the resulting checks cannot establish.

- [x] Add an opt-in adjacent-length percentage comparison with exact integer arithmetic, configurable threshold, explicit insufficient-input status, and an advisory starter.
- [x] Add configured colon-framing review and long-list starters for French and English; make phrases, conjunctions, separators and thresholds composable for other locales. Preserve the text and identify these as surface heuristics.
- [x] Add an optional local model-backed part-of-speech opening review with bounded input and unavailable results when observations are missing. Update the writing skill.
  The same opt-in adapter can compare a configured prefix of up to eight POS
  labels, including two-token patterns such as `DET + NOUN`; missing labels
  leave the observation unavailable. These are model-supplied tags, not
  validated grammatical categories or proof that parallelism is undesirable.
- [x] Exercise the supplied French sample, the core library suite, and offline syntax-adapter cases. These checks do not validate detection claims or grammar-model accuracy.
- [x] Run the opening-category adapter with a real compatible English model and the full Aexeo extension workflow; absence of a complete-coverage attestation produces `not_checked`. The smoke test used spaCy 3.8.11 and `en_core_web_sm` 3.8.0 with the previously built CLI from the same base, not a claim of model accuracy.
- [x] Supply a French opening-category example and smoke-test it end to end with spaCy 3.8.11 and `fr_core_news_sm` 3.8.0. A two-paragraph example with no comparable in-paragraph pair is `not_checked`; a synthetic single-paragraph example produces one advisory finding. Sentence spans containing paragraph-boundary whitespace are handled without comparing across blocks. These cases do not establish model accuracy.
- [ ] Evaluate representative human-reviewed content in each supported language and calibrate defaults.
- [x] Provide an optional comparison of configured literal phrase pairs against an explicit prior snapshot, bound to both drafts and the configuration. Test missing coverage and a changed prior snapshot end to end. This observes strings only; it cannot establish that one phrase replaced another.
  The bounded CLI revision loop accepts named prior snapshots and rechecks their
  name-and-content fingerprint between candidates; a changed snapshot aborts.
  An integration test exercises the shipped literal comparison adapter on two
  revisions. This detects changed observed bytes, not source authenticity,
  semantic equivalence or changes occurring after the last evaluation.
- [ ] Evaluate language-specific idiom, register and semantic-equivalence observations on reviewed content. Optional human or model observations are now available; neither a literal match nor an uncalibrated judgment establishes correct translation, concrete truth or an improvement in style.
- [x] Review CI, validate the merge candidate, and publish through the normal release process: [v0.0.29](https://github.com/schiste/Aexeo/releases/tag/v0.0.29).

## Requested deterministic writing policy

- [x] Compose the existing French structural, opening POS, clause-pattern and
  literal revision checks in an opt-in example with exact adapter parameters.
  Its reported observations are advisory and inputs remain explicitly supplied.
- [x] Allow coordinated-noun observations to use explicit locale-specific
  surface-form lists, optionally combined with shared marker checks. Matching is
  bounded, case-folded and NFC-normalized; it does not classify abstract meaning
  or cover unlisted inflections.
- [x] Establish and test configurable, locale-bound observation contracts for
  abstract-noun patterns, parallel grammatical forms, register, idiom and
  semantic equivalence. Unsupported or missing observations remain unchecked;
  coverage and semantic accuracy still require language-specific evaluation.
- [x] Add an opt-in adjacent sentence-length range mode and an advisory 15–22
  word starter ([PR #1035](https://github.com/schiste/Aexeo/pull/1035)). Its
  bounds, assessed pair count and matching pair count are reported; unavailable
  paragraphs and insufficient pairs are not checked. Rust and real EmDash/WASM
  tests cover inclusive limits and missing content. It uses existing heuristic
  segmentation and paragraph projections, which can include list items; the
  threshold is not calibrated. Existing serialized presets remain unchanged.
- [ ] Validate any cross-draft change count and its claimed meaning against
  actual editorial annotations. Literal phrase pairs do not establish a rewrite,
  concreteness, preservation of the source meaning or factual correctness.
- [ ] Gather representative reviewed content and calibrate the proposed limits;
  no universal wording or fixed rhythm guarantees a natural voice or a detector
  outcome. Retain purposeful parallelism, essential claims and causal links.


## Semantic observations and requested-rule summary

- [x] Provide English and French composable examples with explicit semantic
  observations, an optional local Ollama observer, configurable register
  criteria and a fixed requested-rule audit that leaves missing checks unchecked.
- [x] Test the observer contract, source bindings, partial results and release
  archive. Real Qwen 2.5 smoke tests exposed schema compatibility issues;
  structured coverage varied, and later model runs hit local resource limits.
- [ ] Validate and calibrate semantic and syntax judgments on representative,
  independently reviewed content for each supported language and register.
  The observations are advisory, model-dependent and not proof of accuracy,
  authorship, preserved meaning or publication readiness.
- [x] Publish [v0.0.29](https://github.com/schiste/Aexeo/releases/tag/v0.0.29)
  and verify all five asset checksums, the macOS CLI version and 29 tests from
  the published semantic archive. The Homebrew formula was updated separately.


## Corpus calibration workflow

- [x] Evaluate per-example external observations and bind each review to its
  effective reference snapshots ([#1147](https://github.com/schiste/Aexeo/pull/1147),
  [#1148](https://github.com/schiste/Aexeo/pull/1148)).
- [x] Prepare a separate private observed corpus through the opt-in local
  observer, retain aggregate coverage telemetry and ship the scripts in the
  semantic archive ([#1149](https://github.com/schiste/Aexeo/pull/1149)).
- [x] Publish [v0.0.30](https://github.com/schiste/Aexeo/releases/tag/v0.0.30)
  and verify all five asset checksums, the macOS CLI version, 36 archive tests
  and the corpus integration using a synthetic local provider. The
  [Homebrew formula](https://github.com/schiste/homebrew-tap/pull/10) was
  updated separately. Synthetic integration does not establish model accuracy.
- [ ] Evaluate model judgments and default thresholds against representative
  human-reviewed examples. Record the limits of single-reviewer judgments;
  do not present them as independent agreement.
