# Explicit semantic editorial observations

This optional local adapter converts **supplied human or model judgments** into
Aexeo custom-gate results. It does not generate judgments, classify idioms or
prove meaning. A successful check means the specified observer judged the exact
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
