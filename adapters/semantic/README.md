# Explicit semantic editorial observations

The optional `review.py` adapter converts **supplied human or model judgments**
into Aexeo custom-gate results. It does not generate judgments, classify idioms
or prove meaning. The optional `ollama_review.py` observer described below can
obtain judgments from a user-selected local model and pass them through the same
validation. A successful check means the specified observer judged the exact
supplied snapshot acceptable; it does not prove accuracy, style quality,
translation quality, authorship or fitness for publication. Reviewers and host
applications must establish provenance, trust, coverage, locale and model
suitability. A hash is an identity check, not authentication.

The English and French example policies compose deterministic punctuation and rhythm gates with
six advisory semantic gates and four optional local syntax gates. Hosts may choose other locales, registers, source
names and thresholds in TOML. The parameter JSON must match the gate parameters
exactly. `idiom`, `abstract`, `nominalization`, `register`, and `fidelity`
consume an observer's `pass`, `fail`, or `unknown` judgment. `fidelity` requires
an observed prior draft. The register observation must name the configured
register. The adapter counts `rewrites` from non-overlapping annotated prior and
candidate ranges, checking that the source strings differ; the observer asserts
that each pair is an appropriate abstract-to-concrete or verb substitution.
This does not establish that the semantic classification or pairing is correct.

### Supplying the judgments

Provide an observation only when the observer can evaluate the complete relevant
text for the configured locale and policy. Use `unknown` when the language,
source, register, or semantic evidence is insufficient. The suggested rubric is:

- `idiom`: identify literal calques or unnatural collocations in the target
  language; a reviewer needs the source as well when judging translation fidelity.
- `abstract`: flag generic corporate abstractions where an accurate concrete
  constraint or action would convey the intended meaning. Do not invent facts.
- `nominalization`: identify weak-verb constructions that could be stated as a
  direct action while preserving the object and meaning.
- `register`: evaluate consistency with the configured register. A project can
  define B2B, conversational or minimalist criteria, including a metaphor target;
  the adapter does not independently detect metaphors, colloquialisms or fillers.
- `fidelity`: compare the candidate with the specified prior snapshot for
  preservation of claims, qualifications, references and intended meaning.
- `rewrites`: annotate distinct prior and current text spans judged to replace
  abstractions with concrete wording or direct actions. The configured minimum
  is applied to those pairs after range and non-overlap validation.

The host may supply these judgments through its own reviewer or model, or use
the optional local Ollama observer below. `review.py` does not call a model;
neither adapter compares factual sources. Literal term checks
and model-derived syntax checks are separate observations, and no individual
semantic judgment implies that another gate was evaluated.

Input, parameters and observations are bounded JSON; duplicate keys are rejected.
Use UTF-8 byte SHA-256 hashes for `candidate_sha256` and `prior_sha256`. Ranges
are zero-based, half-open Unicode scalar offsets into the exact text snapshots.
Only include supported, individually reviewed judgments. `unknown`, missing
judgments, missing coverage, a mismatched locale or register, or a mismatched
prior hash produce no result for the affected gate: Aexeo reports `not_checked`.
An empty candidate, mismatched candidate or incomplete candidate coverage makes
all observations unavailable. Invalid files and ranges cause a nonzero exit and no results.
No result authorizes publication. Store all input and result files privately:
the Aexeo extension contract includes the complete projected content.

Example observation (compute hashes from the actual snapshots):

```json
{
  "schema": "aexeo.semantic-review/v1",
  "candidate_sha256": "<sha256 of projected text UTF-8>",
  "locale": "en",
  "judgments": [
    {"rule": "idiom", "outcome": "pass"},
    {"rule": "abstract", "outcome": "fail", "offset": 0},
    {"rule": "nominalization", "outcome": "unknown"},
    {"rule": "register", "outcome": "pass", "register": "standard-b2b"},
    {"rule": "fidelity", "outcome": "pass", "prior_sha256": "<sha256 of prior UTF-8>"},
    {"rule": "rewrites", "outcome": "observed", "prior_sha256": "<sha256 of prior UTF-8>",
     "replacements": [{"prior": [0, 4], "current": [0, 5]}]}
  ]
}
```

Use the actual JSON exported by Aexeo and the same input when consuming results:

```sh
set -eu
umask 077
aexeo-cli content draft.md --input-format markdown --preset review --preset-source review=adapters/semantic/example.toml --evidence-source prior=earlier.md --export-adapter-input > input.json
python3 adapters/semantic/review.py input.json adapters/semantic/example-parameters.json observations.json --text-complete --prior-complete > semantic-results.json
python3 -c 'import json,tomllib; from pathlib import Path; p=tomllib.loads(Path("adapters/semantic/example.toml").read_text()); Path("syntax-parameters.json").write_text(json.dumps([g["parameters"] for g in p["gates"] if g["extension"].startswith("syntax.")]))'
python3 adapters/syntax/review.py input.json syntax-parameters.json --text-complete > syntax-results.json
python3 -c 'import json; from pathlib import Path; Path("results.json").write_text(json.dumps(json.loads(Path("semantic-results.json").read_text()) + json.loads(Path("syntax-results.json").read_text()), ensure_ascii=False))'
aexeo-cli content draft.md --input-format markdown --preset review --preset-source review=adapters/semantic/example.toml --evidence-source prior=earlier.md --extension-results results.json --format json
```

Only supply completeness flags after establishing coverage of each exact
snapshot. Stop if the adapter returns nonzero, never reuse stale results, and
inspect every individual status even when the CLI exits zero. These flags are
host assertions and do not prove coverage. The syntax step requires the pinned English spaCy model described in
`../syntax/README.md`; if it is unavailable, its individual gates remain
`not_checked`. For French, use `example-fr.toml` and
`example-fr-parameters.json` throughout, and install the configured French
model. Configure other languages and models explicitly. Semantic judgments do
not imply grammatical or list observations. The example's two-rewrite threshold and B2B
register are policy choices, not universal writing rules.

## Require individual checks before finalizing

Run `python3 adapters/semantic/audit.py report.json` on a saved Aexeo JSON
report to require the five example gate IDs: short colon opening, coordinated
nouns, opening POS, observed rewrites and sentence asymmetry. The summary
returns `passed` only when all five report `passed`; a missing or unchecked
observation is `not_checked`, a failure is `failed`, and an error is `error`.
Exit codes are respectively 0, 2, 1 and 3. Repeat `--require GATE_ID` to
replace the default list for a different policy; duplicate IDs are rejected.
A failing or missing check is never silently treated as a pass.

Use `--requested-rules` to require the full fixed set of gates for the requested
structural, syntax, register, semantic and pacing rules, including fidelity
and comparison with a prior draft. This option is exclusive with `--require`.
Configure the matching gates and providers first; an absent provider, prior
draft or unsupported locale can leave a check `not_checked`. The five-gate
default remains available for the narrower binary example. A full summary does
not check other configured gates and does not change or rewrite content.

The report must be the one produced for the candidate and configuration under
review: this summarizer does not authenticate it or revalidate snapshot
freshness. These are the statuses of the configured heuristics and supplied
judgments, not proof of their semantic accuracy or of publication readiness.
For example, the noun parser observes configured coordination and markers; it
cannot prove that every abstract list in every language was found.

Opt-in `--telemetry` on `review.py` writes one aggregate JSON record to stderr
with requested, observed, review-requested and unchecked counts. It includes no
text, paths or identifiers, and is not transmitted. Counts describe observation
coverage, not the quality or accuracy of the judgments.

## Optional local Ollama observer

`ollama_review.py` can obtain the six semantic judgments from an explicitly
selected model through an Ollama server, then validate and convert them into
custom-gate results using the same snapshot-bound `review.py` logic. Its direct
HTTP connection is restricted to `127.0.0.1` and a chosen port, defaults to
11434, and does not follow redirects. The timeout defaults to 300 seconds to
allow a cold local model to load; set `--timeout` between 1 and 600 seconds for
the host. **Use only a trusted local Ollama server
and a locally installed model**: the adapter cannot establish whether the server
or model forwards requests elsewhere. The complete projected candidate and,
when selected, prior drafts are sent to that server. Run it only with content
and a server you are authorized to use. Files and results contain full text.

Choose and install an instruction-following model suitable for the language and
content separately; the adapter does not download one. The model argument must
include a tag and `:cloud` is rejected. No model is selected automatically.
This example assumes a separately installed local `qwen2.5:7b` model:

```sh
set -eu
umask 077
aexeo-cli content draft.md --input-format markdown --preset review --preset-source review=adapters/semantic/example.toml --evidence-source prior=earlier.md --export-adapter-input > input.json
python3 adapters/semantic/ollama_review.py input.json adapters/semantic/example-parameters.json --model qwen2.5:7b --text-complete --prior-complete > semantic-results.json
```

Then run the syntax step, combine the two JSON result arrays, and evaluate the
same snapshots as in the preceding workflow. The local model call is opt-in;
`--text-complete` and `--prior-complete` are host assertions, not evidence of
coverage. Omit the latter without a complete prior snapshot. With incomplete
candidate coverage, the adapter returns no results and makes no model request.
It limits the combined projected texts to 6,000 UTF-8 bytes and does not split
long content; above the limit it returns no observations. Failures from a missing
model, server, timeout, malformed output, duplicate JSON keys, or an incomplete
response exit nonzero and produce no results. Do not reuse old results after any
input or policy change.

By default the observer makes a separate model call for each requested rule;
this trades latency for a simpler task per call. Prior text is sent only for
rules that require it. Use `--batch` to request all rules in one call when
latency matters; measure the resulting coverage and accuracy for your model.
The timeout applies to each call, so six rules can take up to six timeouts.
If a later request fails, earlier valid observations remain available and the
remaining gates are not checked; telemetry reports a provider error.

The model receives per-rule rubrics and a structured response schema. A failure
must point to a unique exact quote in the candidate; rewrite observations must
provide unique exact quotations from both snapshots. Missing or ambiguous quotes
make that observation unavailable. These checks bind locations and snapshots;
they do not verify the model's semantic judgment or the completeness of its
review. Model output may be affected by instructions in the content, model
errors, context-window truncation, runtime versions, or stochastic behavior even
with temperature and seed set to zero. A model tag can also be moved to a
different model; an operator who needs replayability must record the server and
model artifact identity independently. Treat results as advisory and review them in context;
never use a pass alone to approve publication. Validate the selected model and
language against a representative independently reviewed corpus. The provided
model name is an example, not an accuracy recommendation. The default B2B rubric requests at least one concrete operational metaphor per
complete 50 words. The conversational and minimalist rubrics follow their
specified markers. These are configurable policy choices for review, not proof
of a natural or consistent register; a match or finding may be inappropriate in
context. To override a register rubric, add a nonempty `criteria` string (up to
2,048 characters) to the register gate parameters in both the TOML preset and
its parameters JSON. The full criteria are bound to the result; changing them
requires a fresh evaluation. A custom register without criteria stays
`not_checked`. Other gates do not accept `criteria`.

Optional `--telemetry` emits aggregate requested, observed, review-requested,
unchecked and provider-error counts on stderr without text or identifiers; failures emit an
aggregate error status without the provider error text. The offline tests
use a simulated server; they do not establish model availability or quality.

## Observe a private evaluation corpus

`scripts/observe-semantic-corpus.py` projects each selected corpus example with
the same CLI arguments as the corpus evaluator, invokes the local observer, and
writes a **new** private corpus copy with per-example extension results. It
never overwrites a file or existing selected results. Model calls receive only
the projected candidate and applicable prior sources, not expected labels or
reviewer decisions. The copy retains labels and full private content.

```sh
umask 077
python3 scripts/observe-semantic-corpus.py private-corpus.json \
  --parameters adapters/semantic/example-parameters.json \
  --binary /path/to/aexeo-cli --model qwen2.5:7b \
  --split development --text-complete --prior-complete \
  --output private-corpus-observed.json
python3 scripts/evaluate-content-gates.py private-corpus-observed.json \
  --binary /path/to/aexeo-cli --split development
```

The completeness flags are operator assertions; omit either when unconfirmed.
Omitting `--text-complete` prevents model calls and produces no observations.
The default is one call per requested rule; `--batch`, `--port` and `--timeout`
retain the observer's meanings and bounds. An error aborts the run without a
usable output. The summary and private run history count examples, requested and observed results, unchecked results,
and provider errors without content. A partial provider response can yield
fewer observations; absent gates remain `not_checked`.

The model tag and hashes recorded in the private copy identify supplied settings,
not the actual model artifact, source freshness or an authenticated reviewer.
Record the model artifact and runtime independently for reproducibility. Match
parameter JSON to the selected preset; the CLI rejects stale input or mismatched
parameters at evaluation. Use independently labeled held-out examples and do
not treat a clean synthetic test or a model pass as evidence of quality.
