# Optional Jev evidence-review adapter

This adapter asks Jev whether an explicitly supplied source passage supports a claim and writes an `evidence_review` JSON record to stdout. It requires Python 3 and the standard library. It is separate from the offline Aexeo engine and uses the [TypeSafe System One API](https://docs.typesafe.ai/introduction/quickstart). The API model is a statistical evaluator, not a proof or a substitute for human review.

Running the command sends the full claim and source snapshot to TypeSafe and may incur charges. Only use material you are authorized to send. Set `TYPESAFE_API_KEY` in the environment, select a pinned model and a probability threshold validated against representative labeled examples. No threshold is supplied by default. A probability below the threshold yields `uncertain`, and the model's probabilities are not guaranteed to be calibrated for your domain.

```sh
python3 adapters/jev/review.py \
  --claim 'The count is 14.' \
  --source study.txt \
  --model jev-1.13.0 \
  --minimum-probability 0.9 \
  --source-reliability reliable \
  --source-reviewer editor-123 \
  --source-review-reason "Reviewed the publication and study methods" > study-review.json
```

`--source-reliability` records **your own independent assessment**; it defaults to `uncertain`. Choosing `reliable` or `unreliable` requires `--source-reviewer` and `--source-review-reason`, which are saved in the review provenance and are not sent to the model. Do not mark a source reliable based on this adapter's output: the model is only asked about support. An uncertain reliability prevents the Aexeo gate from passing. The output records the model version reported by the API, selected probability, threshold and the exact claim and source text; keep the source and assessment together and protect their provenance. Neither the reviewer identifier nor the stated reason is authenticated; your review process must validate them. The helper rejects HTTP redirects to avoid forwarding the API key to another host and has a 30-second timeout. It does not retry or authenticate the review record.

Use the output with a preset as described in [content gates](../../docs/content-gates.md):

```sh
aexeo-cli content article.md --preset my-preset --preset-source my-preset=review.toml \
  --evidence-source study=study.txt --evidence-source study-review=study-review.json
```

JSON inputs, checkpoints and provider responses reject duplicate object keys at every depth and non-finite numbers. Invalid batch files and checkpoints are rejected before any provider request; an invalid provider response does not produce a review. This detects ambiguous encoding, not false or unauthenticated evidence.

Run the offline tests with `python3 -m unittest discover -s adapters/jev -v`. They use a mock response; they do not validate the provider's availability, calibration, accuracy, or live API behavior.

## Measure against independent labels

`evaluate.py` measures existing review records offline; it never calls the provider. Supply two JSON arrays. The first contains independently labeled examples with stable `id`, exact `claim`, exact `source_text`, and `label` (`supported`, `contradicted`, or `uncertain`). The second contains objects with the same `id` and the saved adapter output under `review`:

```json
[{"id":"case-1","claim":"The count is 14.","source_text":"Study observed 14 participants.","label":"supported"}]
```

```json
[{"id":"case-1","review":{"claim":"The count is 14.","source_text":"Study observed 14 participants.","support":"supported","reliability":"uncertain","reviewer":"jev:example","provenance":{"protocol":"aexeo-jev-support-v1","model_choice":"supported","model_probability":"0.9","threshold":"0.8"}}}]
```

Run `python3 adapters/jev/evaluate.py labels.json reviews.json`. It reports raw choice accuracy, the mean squared error of the selected-choice probability against whether that choice was correct (`confidence_brier`), the proportion of non-uncertain decisions above threshold, accuracy among those decisions, and the count and fraction of support approvals that conflict with the labels. This is a confidence Brier score, not a multiclass Brier score. An empty decisive set has `null` accuracy. Reviews without matching examples, with changed inputs, inconsistent with their saved thresholds, or produced with mixed model versions, protocols or thresholds are rejected. The report records the single version and threshold. It also reports case counts, raw choice accuracy, and decisive coverage for each labeled class, including empty classes with null metrics; this exposes missing or poorly covered categories but does not establish statistical significance.

These metrics have meaning only with labels independently produced by qualified reviewers and a sufficiently large, representative held-out sample. The tool does not assess source reliability, establish empirical truth, choose a threshold, or verify that labels are independent. Keep evaluation data separate from examples used to select the threshold; re-evaluate when the model or task distribution changes. Older reviews without the protocol and `model_choice` must be regenerated for this measurement.

`fixtures/source-support-smoke.json` contains twelve synthetic, manually labeled cases for a basic integration smoke test. It is deliberately small and is **not** a representative or sufficient calibration set; do not use its results to select production thresholds or claim model reliability. Review the labels and use independent real-world examples from the intended content domain for evaluation.

For an explicitly approved remote run, `batch.py` can create the matching review array sequentially:

```sh
python3 adapters/jev/batch.py labels.json --model jev-1.13.0 \
  --minimum-probability 0.9 --max-cases 12 > reviews.json
python3 adapters/jev/evaluate.py labels.json reviews.json
```

The required `--max-cases` bounds the number of requests. The complete input is checked before the first request; labels and IDs are not sent to the provider. Claims and sources are sent and requests may be billed. Reviews are written only after the whole batch completes; if a request fails, earlier calls may already have incurred charges, and the command produces no usable partial result. The adapter makes no automatic retries. Batch reviews default to uncertain source reliability and are intended for support-evaluation measurements.

## Review a list of article claims without benchmark labels

For editorial review, provide a JSON array of explicit claim/source pairs
instead of inventing accuracy labels:

```json
[{"id":"claim-1","claim":"The study included 14 participants.","source_text":"The study enrolled 14 participants."}]
```

Use `--unlabeled` with the bounded batch command, for either provider:

```sh
python3 adapters/jev/clef.py --cases article-claims.json --unlabeled \
  --max-cases 10 --minimum-probability 0.9 > article-reviews.json
python3 adapters/jev/batch.py article-claims.json --unlabeled --model jev-1.13.0 \
  --max-cases 10 --minimum-probability 0.9 > article-reviews.json
```

The threshold is illustrative and must be calibrated. Only explicitly supplied
claims and passages are reviewed; this does not extract claims or establish
article-wide coverage. The records retain uncertain source reliability and do
not authorize publication. Labels are still required by `evaluate.py` for
accuracy metrics. The CLEF checkpoint may be used with unlabeled cases: resumed
records must match the exact claim, source, model and threshold. Input and output
contain private content, and the remote provider receives each full claim and
source. Apply the same transmission and privacy requirements as other batches.

### Evaluate an explicit claim inventory with Aexeo

After producing `article-reviews.json`, run the existing evidence gates over
the article and the supplied claim/source inventory:

```sh
python3 adapters/jev/audit_batch.py article.md article-claims.json article-reviews.json \
  --cli /path/to/aexeo-cli --input-format markdown > article-audit.json
```

The adapter creates an advisory evidence-review gate per supplied case and runs
the CLI locally against private temporary files. Each gate has its own status:
missing reviews or source texts remain `not_checked`. An inventory entry may omit
`source_text` or set it to `null` when no source is available; empty strings are
invalid, and a review cannot be supplied for an unsourced claim. Only pass
sourced entries to the provider batch. The output records source and review
availability per claim and counts claims without each; supplied source text is
not proof of its reliability or freshness. The output maps case IDs to gate IDs,
includes the Aexeo report and aggregate local timing, and always reports article
claim coverage as `not_established`: the supplied inventory may be incomplete.
It does not extract claims, verify source reliability, authenticate the reviewer,
or authorize publication. A failed gate remains advisory. A successful wrapper
exit means a report was produced, not that all claims passed; inspect each gate.
The input and report can contain private source text. Set `TMPDIR` to a private
location when required by your environment.

## Import SciFact annotations

The offline importer accepts the official [SciFact corpus and data schema](https://github.com/allenai/scifact/blob/master/doc/data.md), supplied locally as JSONL:

```sh
python3 adapters/jev/import_scifact.py data/claims_dev.jsonl data/corpus.jsonl > labeled-cases.json
```

It produces one case per annotated rationale, joining its sentence indices in their provided order and mapping `SUPPORT`/`CONTRADICT` to `supported`/`contradicted`. It rejects missing documents and invalid annotations rather than silently fabricating evidence. Claims without annotated evidence are counted and excluded: SciFact does not supply a paired negative source for them, so they cannot be treated as `uncertain` review cases. The importer does not download or redistribute the dataset; obtain it from the project and check its applicable terms before use or transmission.

These cases measure a model on **already selected, gold evidence**, not source retrieval or source reliability. Multiple rationales can share a claim or paper, so cases are correlated; keep related claims and documents together when making held-out splits. SciFact is scientific-domain data and contains no imported `uncertain` cases. It is public, so model-training contamination cannot be ruled out. It is useful as one independent benchmark, not a representative substitute for labeled material from your own content or evidence that a model is production-ready. Batch submission transmits the selected claims and passages to the configured provider.

To keep linked cases out of both development and evaluation, split the imported
cases by connected components of claim and document identifiers:

```sh
python3 adapters/jev/split_scifact.py labeled-cases.json --holdout-fraction 0.3 --seed 42 > partitions.json
python3 -c 'import json; p=json.load(open("partitions.json")); json.dump(p["holdout"], open("holdout.json", "w"))'
```

The output has `development` and `holdout` arrays. Select thresholds using the
development partition only and evaluate the frozen choice on holdout. The split
is reproducible for the same input order and seed and keeps transitive links
together. It targets the requested fraction approximately, does not stratify
labels, and can be imbalanced when a connected component is large. Inspect the
class distribution and use a representative independent dataset before drawing
conclusions. Splitting a public dataset cannot prevent model-training contamination.

## Optional CLEF-Flash on Wikimedia Lift Wing

`clef.py` uses the same support question and review format as the Jev adapter, but sends requests to Wikimedia's public `llm-clef-flash:predict` endpoint without a key. It defaults reliability to `uncertain`; an independent source assessment is still required before an Aexeo evidence-review gate can pass. For a single review, the same `--source-reliability`, `--source-reviewer` and `--source-review-reason` options documented above record that assessment without sending it to CLEF. Batch reviews always use uncertain reliability. It is opt-in and sends the full claim and source passage to the remote service. Only send data you are authorized to share. Wikimedia's public service can change its model without changing its service name; the response records that name, not an immutable weights revision. Do not compare runs as if they were from a pinned model unless the provider supplies a version.

```sh
python3 adapters/jev/clef.py --claim 'The study included 14 participants.' \
  --source study.txt --minimum-probability 0.9 > review.json
python3 adapters/jev/clef.py --cases labeled-cases.json --max-cases 12 \
  --minimum-probability 0.9 > reviews.json
python3 adapters/jev/evaluate.py labeled-cases.json reviews.json
```

The threshold above illustrates the interface and is **not** a validated recommendation. Batch mode prevalidates all examples, runs sequentially, sends neither labels nor IDs, and emits the array only after the whole batch succeeds. A failure can occur after earlier requests were sent. There is no automatic retry. Optionally supply `--checkpoint progress.json` to atomically save each completed review and resume an interrupted batch with the same input and threshold. Protect the checkpoint like the input because it contains full claims and sources. A batch uses a local advisory lock from the checkpoint read through the last update. A competing batch using the same checkpoint exits before contacting the provider. Keep the empty sibling lock file (for example, `.progress.json.lock`) in place and use a filesystem that supports advisory locking. Existing reviews are checked against their exact claims, sources, protocol, model name and threshold before reuse. The service name is not an immutable version, so restarting after a provider update may still mix model revisions. Without a checkpoint, failures leave no usable partial result. Use small, explicitly bounded batches and respect [Wikimedia's current rate limits](https://wikitech.wikimedia.org/wiki/Machine_Learning/LiftWing/Large_Language_Models). Low probability becomes `uncertain`. An unavailable model or malformed response is an error, not a passed gate. The evaluator accepts either Jev or CLEF records but rejects mixed providers, protocols, thresholds and models. Model confidence is not guaranteed calibrated for your data.

An exploratory run of the integrated adapter against 35 annotated SciFact dev rationales (25 supported, 10 contradicted), distinct by claim and document within the sample and not repeated from the preceding 30-case smoke test, had 23/35 correct raw choices. At an illustrative 0.9 threshold, 13/35 decisions were decisive, 12/13 of those matched their labels, and 0/11 support approvals conflicted with the labels. This tiny, science-only sample contains no `uncertain` labels, is from a publicly available dataset potentially present in training, and does not measure retrieval or source reliability. Its holdout had already been inspected during exploration. One transient 503 needed a bounded manual retry in the experiment; the CLI itself does not retry. These results do not validate the threshold or justify automatic approvals. The sampled cases and outputs were not committed, so these figures cannot be reproduced from this repository; treat them as an anecdote.

A separate three-case synthetic CLI smoke test exercised supported, contradicted and uncertain responses and verified that a completed checkpoint could be resumed without another request. This is an integration check, not an accuracy estimate.
