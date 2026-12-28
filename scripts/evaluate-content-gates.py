#!/usr/bin/env python3
"""Evaluate local content gates against a versioned labeled corpus, without network access."""
import argparse
import hashlib
import json
import math
import subprocess
import struct
import tempfile
import time
import unicodedata
from pathlib import Path


def metadata_hash(metadata):
    """Hash a string map with sorted keys and length-framed UTF-8 values."""
    if not isinstance(metadata, dict) or any(not isinstance(k, str) or not isinstance(v, str) for k, v in metadata.items()):
        raise ValueError("metadata must be an object of string fields")
    digest = hashlib.sha256()
    for key, value in sorted(metadata.items()):
        for field in (key, value):
            encoded = field.encode("utf-8")
            digest.update(len(encoded).to_bytes(8, "big"))
            digest.update(encoded)
    return digest.hexdigest()


def evidence_sources(corpus, item=None):
    """Select a complete per-example override or the shared reference map."""
    return item["evidence_sources"] if item is not None and "evidence_sources" in item else corpus.get("evidence_sources", {})


def evidence_hash(corpus, item=None):
    """Return the CLI-compatible digest of supplied named reference texts."""
    sources = evidence_sources(corpus, item)
    if not isinstance(sources, dict) or any(not isinstance(k, str) or not isinstance(v, str) for k, v in sources.items()):
        raise ValueError("evidence sources must be an object of string fields")
    return metadata_hash(sources) if sources else None


_UNSET_EVIDENCE = object()


def evidence_binding(value, corpus, expected=_UNSET_EVIDENCE):
    """Check a retained digest; legacy reviews with references remain unbound."""
    if expected is _UNSET_EVIDENCE:
        expected = evidence_hash(corpus)
    if "evidence_sources_sha256" not in value:
        return expected is None
    if value["evidence_sources_sha256"] != expected:
        raise ValueError("evidence sources fingerprint does not match the current corpus")
    return True


def resolve_policy(binary, preset, preset_source=None):
    """Resolve the same preset as the evaluated CLI, without reading content."""
    arguments = [binary, "content", "--preset", preset, "--format", "json", "--explain"]
    if preset_source is not None:
        arguments.extend(["--preset-source", preset_source])
    result = subprocess.run(arguments, text=True, capture_output=True, check=False)
    if result.returncode != 0:
        raise ValueError(f"cannot resolve evaluation policy: exit {result.returncode}")
    try:
        policy = json.loads(result.stdout)
    except (ValueError, TypeError) as error:
        raise ValueError("resolved evaluation policy is not JSON") from error
    if not isinstance(policy, dict) or not isinstance(policy.get("gates"), list):
        raise ValueError("resolved evaluation policy is invalid")
    return policy


def policy_hash(policy):
    """Hash canonical UTF-8 JSON; array order remains significant."""
    encoded = json.dumps(policy, ensure_ascii=False, sort_keys=True,
                         separators=(",", ":"), allow_nan=False).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def typed_policy_hash(policy):
    """SHA-256 of tagged, length-framed JSON values (typed-json-v1)."""
    digest = hashlib.sha256()
    def framed(data):
        digest.update(len(data).to_bytes(8, "big"))
        digest.update(data)
    def encode(value):
        if value is None:
            digest.update(b"n")
        elif isinstance(value, bool):
            digest.update(b"t" if value else b"f")
        elif isinstance(value, int):
            digest.update(b"i")
            framed(str(value).encode("ascii"))
        elif isinstance(value, float):
            if not math.isfinite(value):
                raise ValueError("non-finite policy number")
            digest.update(b"d")
            digest.update(struct.pack(">d", value))
        elif isinstance(value, str):
            digest.update(b"s")
            framed(value.encode("utf-8"))
        elif isinstance(value, list):
            digest.update(b"a")
            digest.update(len(value).to_bytes(8, "big"))
            for item in value:
                encode(item)
        elif isinstance(value, dict) and all(isinstance(key, str) for key in value):
            digest.update(b"o")
            digest.update(len(value).to_bytes(8, "big"))
            for key in sorted(value):
                framed(key.encode("utf-8"))
                encode(value[key])
        else:
            raise ValueError("policy must be JSON")
    encode(policy)
    return digest.hexdigest()


def validate_policy_fingerprint(value):
    if (not isinstance(value, dict) or type(value.get("version")) is not int
            or value["version"] != 1 or not isinstance(value.get("sha256"), str)
            or len(value["sha256"]) != 64
            or any(char not in "0123456789abcdef" for char in value["sha256"])):
        raise ValueError("invalid policy fingerprint")
    return value


HTML_MAIN_PROJECTION = {"format": "html", "scope": "main"}


def example_content(text, input_format):
    """Return reviewable prose, rejecting ambiguous host projections."""
    if input_format != "adapter-json":
        return text
    def unique(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError("duplicate adapter JSON key")
            result[key] = value
        return result
    def reject_constant(value):
        raise ValueError("invalid adapter JSON constant")
    try:
        data = json.loads(text, object_pairs_hook=unique, parse_constant=reject_constant)
    except (ValueError, TypeError) as error:
        raise ValueError("invalid adapter JSON example") from error
    if (not isinstance(data, dict) or data.get("schema") != "aexeo.content-adapter/v1"
            or not isinstance(data.get("text"), str)):
        raise ValueError("adapter JSON corpus requires projected text")
    return data["text"]


def corpus_projection(corpus):
    """Validate the declared adapter and return its explicit projection, if any."""
    input_format = corpus.get("input_format")
    if input_format not in (None, "text", "paragraph-text", "markdown", "html", "adapter-json"):
        raise ValueError("unsupported input format")
    if input_format == "html":
        if corpus.get("content_projection") != HTML_MAIN_PROJECTION:
            raise ValueError("HTML corpus requires the main content projection")
        return HTML_MAIN_PROJECTION
    if "content_projection" in corpus:
        raise ValueError("content projection requires HTML input")
    return None


def check_input_format(container, corpus):
    """Check declared adapter identity when available; old artifacts remain unbound."""
    if corpus.get("input_format") == "adapter-json" and "input_format" not in container:
        raise ValueError("input format is required for adapter JSON")
    if "input_format" in container and container["input_format"] != (corpus.get("input_format") or "text"):
        raise ValueError("input format does not match the corpus")


def check_projection(container, expected):
    """Reject mismatched or absent scope where scoped data is required."""
    if ("content_projection" in container) != (expected is not None) or (expected is not None and container["content_projection"] != expected):
        raise ValueError("content projection does not match the corpus")


def review_is_bound(item, projection=None, corpus=None, expected_evidence=_UNSET_EVIDENCE):
    """Only count reviews bound to the current text, metadata and label."""
    review = item["review"]
    if corpus is not None and expected_evidence is _UNSET_EVIDENCE:
        expected_evidence = evidence_hash(corpus, item)
    check_projection(review, projection)
    expected_hashes = {"text_sha256": hashlib.sha256(item["text"].encode("utf-8")).hexdigest(),
                       "expected": item["expected"]}
    if "metadata" in item:
        expected_hashes["metadata_sha256"] = metadata_hash(item["metadata"])
    elif "metadata_sha256" in review:
        raise ValueError("review metadata is absent from the example")
    for field, value in expected_hashes.items():
        if field in review and review[field] != value:
            raise ValueError(f"review {field} does not match the current example")
    return all(field in review for field in expected_hashes) and (corpus is None or evidence_binding(review, corpus, expected_evidence))


def validate_corpus(corpus):
    if corpus.get("version") != 1:
        raise ValueError("unsupported corpus version")
    projection = corpus_projection(corpus)
    evidence_hash(corpus)
    synthetic = corpus.get("fixture_kind") == "synthetic_regression"
    ids = set()
    text_splits = {}
    source_splits = {}
    for item in corpus["examples"]:
        identifier, split, text = item["id"], item["split"], item["text"]
        if not isinstance(identifier, str) or not identifier or identifier in ids:
            raise ValueError("example IDs must be nonempty and unique across the corpus")
        ids.add(identifier)
        if "metadata" in item:
            metadata_hash(item["metadata"])
        if "strata" in item:
            strata = item["strata"]
            def valid_label(value):
                return (isinstance(value, str) and 1 <= len(value) <= 64
                        and all(c.isascii() and (c.isalnum() or c in "._:-") for c in value))
            if (not isinstance(strata, dict) or len(strata) > 8
                    or any(not valid_label(key) or not valid_label(value) for key, value in strata.items())):
                raise ValueError("strata must contain at most 8 ASCII category names and values of 1 to 64 characters")
        if split not in {"development", "holdout"} or not isinstance(text, str):
            raise ValueError("invalid example split or text")
        evidence_hash(corpus, item)
        if "extension_results" in item and not isinstance(item["extension_results"], list):
            raise ValueError("extension results must be an array")
        content = example_content(text, corpus.get("input_format"))
        if content in text_splits and text_splits[content] != split:
            raise ValueError("identical example text appears in multiple splits")
        text_splits[content] = split
        if "source_group" in item:
            group = item["source_group"]
            if (not isinstance(group, str) or not 1 <= len(group) <= 128
                    or any(not (c.isascii() and (c.isalnum() or c in "._:-")) for c in group)):
                raise ValueError("source_group must be an opaque ASCII identifier of 1 to 128 characters")
            if group in source_splits and source_splits[group] != split:
                raise ValueError("source group appears in multiple splits")
            source_splits[group] = split
        if item["expected"] not in {"passed", "failed", "not_checked"}:
            raise ValueError("expected status must be passed, failed or not_checked")
        status = item.get("review_status", "not_reviewed")
        if status not in {"reviewed", "not_reviewed"}:
            raise ValueError("invalid review status")
        if synthetic and status == "reviewed":
            raise ValueError("synthetic regression fixtures cannot declare a human review")
        if status == "reviewed":
            review = item.get("review")
            if not isinstance(review, dict) or any(not isinstance(review.get(key), str) or not review[key].strip() for key in ("reviewer", "method")):
                raise ValueError("reviewed examples require reviewer and method provenance")
            check_projection(review, projection)
            check_input_format(review, corpus)
            if "resolved_policy_fingerprint" in review:
                validate_policy_fingerprint(review["resolved_policy_fingerprint"])
            if "report_binding" in review and (not isinstance(review["report_binding"], str) or review["report_binding"] not in {"verified", "unverified"}):
                raise ValueError("invalid review report binding")
            validate_report_binding_scope(review)


def validate_report_binding_scope(value):
    """Check optional declared capture scope without upgrading legacy records."""
    if "report_binding_scope" not in value:
        return
    expected = {"verified": "text_and_metadata", "unverified": "none"}
    binding = value.get("report_binding")
    if not isinstance(binding, str) or binding not in expected or expected[binding] != value["report_binding_scope"]:
        raise ValueError("invalid report binding scope")


def aggregate_blind_review_events(corpus, split, review_log):
    """Validate and summarize blind opinions without claiming a model comparison."""
    if corpus.get("fixture_kind") == "synthetic_regression":
        raise ValueError("synthetic regression fixtures cannot be marked reviewed")
    if review_log.get("gate_id") != corpus["gate_id"] or not isinstance(review_log.get("events"), list) or not review_log["events"]:
        raise ValueError("blind review log gate or events are invalid")
    projection = corpus_projection(corpus)
    by_id = {item["id"]: item for item in corpus["examples"]}
    seen, rubric_by_id = set(), {}
    opinions, counts_by_example = {}, {}
    uncertain_reviews = 0
    selected_events = 0
    for event in review_log["events"]:
        if not isinstance(event, dict) or "model_status" in event:
            raise ValueError("blind review event cannot contain a model verdict")
        identifier = event.get("example_id")
        item = by_id.get(identifier)
        reviewer, method, status = event.get("reviewer"), event.get("method"), event.get("reviewer_status")
        if item is None or any(not isinstance(value, str) or not value.strip() for value in (reviewer, method)):
            raise ValueError("blind review requires a known example and reviewer provenance")
        key = (identifier, reviewer.strip())
        if key in seen:
            raise ValueError("duplicate blind example or reviewer")
        seen.add(key)
        if status not in {"passed", "failed", "uncertain"}:
            raise ValueError("invalid blind review status")
        check_projection(event, projection)
        check_input_format(event, corpus)
        if event.get("text_sha256") != hashlib.sha256(item["text"].encode("utf-8")).hexdigest():
            raise ValueError("blind review does not match current example text")
        if "metadata" in item:
            if event.get("metadata_sha256") != metadata_hash(item["metadata"]):
                raise ValueError("blind review does not match current metadata")
        elif "metadata_sha256" in event:
            raise ValueError("blind review metadata is absent from the example")
        if not evidence_binding(event, corpus, evidence_hash(corpus, item)):
            raise ValueError("blind review evidence sources are unbound")
        rubric = event.get("rubric_sha256")
        if not isinstance(rubric, str) or len(rubric) != 64 or any(c not in "0123456789abcdef" for c in rubric):
            raise ValueError("invalid blind review rubric fingerprint")
        if identifier in rubric_by_id and rubric_by_id[identifier] != rubric:
            raise ValueError("blind reviews for an example use different rubrics")
        rubric_by_id[identifier] = rubric
        if item["split"] != split:
            continue
        selected_events += 1
        opinions.setdefault(identifier, set()).add(status)
        counts_by_example[identifier] = counts_by_example.get(identifier, 0) + 1
        uncertain_reviews += int(status == "uncertain")
    return {"events": selected_events, "counts": None, "override_rate": None,
            "model_comparison_available": False,
            "reviewed_examples": len(opinions),
            "multiple_reviewed_examples": sum(count >= 2 for count in counts_by_example.values()),
            "disagreed_examples": sum({"passed", "failed"} <= statuses for statuses in opinions.values()),
            "uncertain_reviews": uncertain_reviews,
            "uncertain_examples": sum("uncertain" in statuses for statuses in opinions.values())}


def aggregate_review_events(corpus, split, review_log, current_policy=None):
    """Summarize supplied historical reviews without exposing IDs or text."""
    version = review_log.get("version")
    if type(version) is int and version == 4:
        return aggregate_blind_review_events(corpus, split, review_log)
    if type(version) is not int or version not in {1, 2, 3} or review_log.get("gate_id") != corpus["gate_id"]:
        raise ValueError("review log version or gate does not match corpus")
    projection = corpus_projection(corpus)
    by_id = {item["id"]: item for item in corpus["examples"]}
    seen = set()
    opinions = {}
    uncertain_examples = set()
    uncertain_reviews = 0
    counts = {"agreed": 0, "overrides_to_pass": 0, "overrides_to_fail": 0, "resolved_unchecked": 0}
    binding_counts = {"verified": 0, "unverified": 0}
    policy_counts = {"matching": 0, "different": 0, "unbound": 0}
    policy_decisions = {key: dict.fromkeys(counts, 0) for key in policy_counts}
    if version == 3:
        for decisions in policy_decisions.values():
            decisions["uncertain"] = 0
    for event in review_log["events"]:
        identifier = event["example_id"]
        if identifier not in by_id:
            raise ValueError("review log references an unknown or duplicate example")
        reviewer_id = event.get("reviewer")
        if not isinstance(reviewer_id, str) or not reviewer_id.strip():
            raise ValueError("review event requires reviewer and method provenance")
        key = identifier if version == 1 else (identifier, reviewer_id.strip())
        if key in seen:
            raise ValueError("review log references an unknown or duplicate example or reviewer")
        seen.add(key)
        item = by_id[identifier]
        check_projection(event, projection)
        check_input_format(event, corpus)
        digest = hashlib.sha256(item["text"].encode("utf-8")).hexdigest()
        if event.get("text_sha256") != digest:
            raise ValueError("review event does not match the current example text")
        if "metadata" in item:
            if event.get("metadata_sha256") != metadata_hash(item["metadata"]):
                raise ValueError("review event does not match the current example metadata")
        elif "metadata_sha256" in event:
            raise ValueError("review event contains metadata absent from the example")
        evidence_bound = evidence_binding(event, corpus, evidence_hash(corpus, item))
        model, reviewer = event["model_status"], event["reviewer_status"]
        valid_reviews = {"passed", "failed", "uncertain"} if version == 3 else {"passed", "failed"}
        if model not in {"passed", "failed", "not_checked"} or reviewer not in valid_reviews:
            raise ValueError("invalid review event status")
        if any(not isinstance(event.get(key), str) or not event[key].strip() for key in ("reviewer", "method")):
            raise ValueError("review event requires reviewer and method provenance")
        binding = event.get("report_binding", "unverified")
        if not isinstance(binding, str) or binding not in binding_counts:
            raise ValueError("invalid report binding")
        validate_report_binding_scope(event)
        fingerprint = event.get("resolved_policy_fingerprint")
        if "resolved_policy_fingerprint" in event:
            validate_policy_fingerprint(fingerprint)
        if item["split"] != split:
            continue
        if version in {2, 3}:
            opinions.setdefault(identifier, set()).add(reviewer)
        policy_group = "unbound" if fingerprint is None else "matching" if fingerprint["sha256"] == current_policy else "different"
        if not evidence_bound:
            binding = "unverified"
            policy_group = "unbound"
        if current_policy is not None:
            policy_counts[policy_group] += 1
        binding_counts[binding] += 1
        if reviewer == "uncertain":
            uncertain_reviews += 1
            uncertain_examples.add(identifier)
            outcome = "uncertain"
        else:
            outcome = ("resolved_unchecked" if model == "not_checked" else "agreed" if model == reviewer
                       else "overrides_to_pass" if reviewer == "passed" else "overrides_to_fail")
            counts[outcome] += 1
        if current_policy is not None:
            policy_decisions[policy_group][outcome] += 1
    decisions = counts["agreed"] + counts["overrides_to_pass"] + counts["overrides_to_fail"]
    result = {"events": sum(counts.values()) + uncertain_reviews, "counts": counts, "report_binding_counts": binding_counts,
              "override_rate": (counts["overrides_to_pass"] + counts["overrides_to_fail"]) / decisions if decisions else None}
    if version in {2, 3}:
        result["reviewed_examples"] = len(opinions)
        result["disagreed_examples"] = sum({"passed", "failed"} <= statuses for statuses in opinions.values())
    if version == 3:
        result["uncertain_reviews"] = uncertain_reviews
        result["uncertain_examples"] = len(uncertain_examples)
    if current_policy is not None:
        result["policy_binding_counts"] = policy_counts
        result["policy_decisions"] = policy_decisions
    return result


def empty_counts():
    return {"true_positive": 0, "false_positive": 0, "true_negative": 0, "false_negative": 0, "not_checked": 0,
            "expected_not_checked": 0, "missed_not_checked": 0}


def record_result(counts, actual, expected):
    if expected == "not_checked":
        counts["expected_not_checked" if actual == "not_checked" else "missed_not_checked"] += 1
    elif actual == "not_checked":
        counts["not_checked"] += 1
    elif actual == "failed":
        counts["true_positive" if expected == "failed" else "false_positive"] += 1
    else:
        counts["false_negative" if expected == "failed" else "true_negative"] += 1


def classification_metrics(counts, examples):
    tp, fp, fn = counts["true_positive"], counts["false_positive"], counts["false_negative"]
    return {"examples": examples, "counts": counts,
            "precision": tp / (tp + fp) if tp + fp else None,
            "recall": tp / (tp + fn) if tp + fn else None,
            # Preserve the historical unexpected-only rate for existing consumers.
            "unchecked_rate": counts["not_checked"] / examples if examples else None,
            "actual_unchecked_rate": (counts["not_checked"] + counts["expected_not_checked"]) / examples if examples else None}


def input_key(item, corpus=None):
    """Exact evaluated text, metadata and effective reference snapshots."""
    metadata = tuple(sorted(item["metadata"].items())) if "metadata" in item else None
    return item["text"], metadata, evidence_hash(corpus or {}, item)


def input_multiplicity(examples, corpus=None):
    """Count repeated evaluated inputs and groups with conflicting labels."""
    groups = {}
    for item in examples:
        key = input_key(item, corpus)
        size, labels = groups.get(key, (0, set()))
        labels.add(item["expected"])
        groups[key] = (size + 1, labels)
    duplicates = [group for group in groups.values() if group[0] > 1]
    return groups, {"unique_input_examples": sum(size == 1 for size, _ in groups.values()),
                    "duplicate_input_groups": len(duplicates),
                    "duplicate_input_examples": sum(size for size, _ in duplicates),
                    "conflicting_label_groups": sum(len(labels) > 1 for _, labels in duplicates)}


def normalized_split_overlap(examples, include_examples=False, input_format=None):
    """Count normalized cross-split matches; disclose identifiers only on request."""
    groups = {}
    for item in examples:
        normalized = " ".join(unicodedata.normalize("NFKC", example_content(item["text"], input_format)).casefold().split())
        digest = hashlib.sha256(normalized.encode("utf-8")).digest()
        if digest not in groups:
            groups[digest] = {"development": [], "holdout": []} if include_examples else {"development": 0, "holdout": 0}
        group = groups[digest]
        if include_examples:
            group[item["split"]].append(item["id"])
        else:
            group[item["split"]] += 1
    overlaps = [group for group in groups.values() if all(group.values())]
    count = len if include_examples else lambda value: value
    result = {"normalization": "nfkc-casefold-whitespace-v1",
              "cross_split_groups": len(overlaps),
              "development_examples": sum(count(group["development"]) for group in overlaps),
              "holdout_examples": sum(count(group["holdout"]) for group in overlaps)}
    if include_examples:
        result["groups"] = overlaps
    return result


def content_arguments(binary, corpus, directory):
    """Build the CLI invocation and optional policy file shared by corpus workflows."""
    arguments = [binary, "content", "-", "--preset", corpus["preset"], "--format", "json"]
    input_format = corpus.get("input_format")
    if input_format:
        arguments.extend(["--input-format", input_format])
    if corpus_projection(corpus) is not None:
        arguments.extend(["--html-scope", "main"])
    preset_source = None
    if "preset_toml" in corpus:
        preset_path = Path(directory) / "preset.toml"
        preset_path.write_text(corpus["preset_toml"], encoding="utf-8")
        preset_source = f"{corpus['preset']}={preset_path}"
        arguments.extend(["--preset-source", preset_source])
    return arguments, preset_source


def example_arguments(arguments, corpus, item, directory):
    """Attach exact reference and metadata snapshots for a single example."""
    result = list(arguments)
    for index, (name, snapshot) in enumerate(evidence_sources(corpus, item).items()):
        source_path = Path(directory) / f"evidence-{index}.txt"
        source_path.write_text(snapshot, encoding="utf-8")
        result.extend(["--evidence-source", f"{name}={source_path}"])
    if "metadata" in item:
        metadata_path = Path(directory) / "metadata.json"
        metadata_path.write_text(json.dumps(item["metadata"], ensure_ascii=False), encoding="utf-8")
        result.extend(["--metadata", str(metadata_path)])
    return result


def evaluate(binary, corpus, split, review_log=None, reject_normalized_overlap=False):
    validate_corpus(corpus)
    projection = corpus_projection(corpus)
    overlap = normalized_split_overlap(corpus["examples"], input_format=corpus.get("input_format"))
    if reject_normalized_overlap and overlap["cross_split_groups"]:
        raise ValueError("normalized example text appears in multiple splits")
    for item in corpus["examples"]:
        if item.get("review_status") == "reviewed":
            review_is_bound(item, projection, corpus, evidence_hash(corpus, item))
    examples = [item for item in corpus["examples"] if item["split"] == split]
    if not examples:
        raise ValueError("split must contain examples")
    input_groups, input_coverage = input_multiplicity(examples, corpus)
    counts = empty_counts()
    reviewed_counts = empty_counts()
    policy_reviewed_counts = empty_counts()
    policy_review_bindings = {"matching": 0, "different": 0, "unbound": 0, "unverified_input": 0, "unverified_run": 0, "unverified_format": 0}
    unique_counts = empty_counts()
    unique_reviewed_counts = empty_counts()
    unique_reviewed_examples = 0
    reviewed_examples = 0
    unbound_reviewed_examples = 0
    strata_results = {}
    durations = []
    with tempfile.TemporaryDirectory(prefix="aexeo-corpus-") as directory:
        arguments, preset_source = content_arguments(binary, corpus, directory)
        resolved_policy = resolve_policy(binary, corpus["preset"], preset_source)
        resolved_policy_hash = policy_hash(resolved_policy)
        resolved_typed_hash = typed_policy_hash(resolved_policy)
        review_metrics = aggregate_review_events(corpus, split, review_log, resolved_typed_hash) if review_log is not None else None
        for ordinal, item in enumerate(examples, 1):
            item_arguments = example_arguments(arguments, corpus, item, directory)
            expected_evidence = evidence_hash(corpus, item)
            if "extension_results" in item:
                extension_path = Path(directory) / "extension-results.json"
                extension_path.write_text(json.dumps(item["extension_results"], ensure_ascii=False, allow_nan=False), encoding="utf-8")
                item_arguments.extend(["--extension-results", str(extension_path)])
            started = time.perf_counter()
            result = subprocess.run(item_arguments, input=item["text"], text=True, capture_output=True, check=False)
            durations.append((time.perf_counter() - started) * 1000)
            if result.returncode not in (0, 1, 2):
                raise ValueError(f"CLI failed for {split} example {ordinal}: exit {result.returncode}")
            report = json.loads(result.stdout)
            check_projection(report, projection)
            check_input_format(report, corpus)
            report_has_policy = "resolved_policy_fingerprint" in report
            if report_has_policy:
                fingerprint = validate_policy_fingerprint(report["resolved_policy_fingerprint"])
                if fingerprint["sha256"] != resolved_typed_hash:
                    raise ValueError("evaluated report policy differs from resolved policy")
            input_fingerprint = report.get("input_fingerprint")
            report_has_input = "input_fingerprint" in report
            if report_has_input:
                expected_metadata = metadata_hash(item["metadata"]) if "metadata" in item else None
                if (not isinstance(input_fingerprint, dict) or type(input_fingerprint.get("version")) is not int
                        or input_fingerprint["version"] != 1
                        or input_fingerprint.get("text_sha256") != hashlib.sha256(item["text"].encode("utf-8")).hexdigest()
                        or "metadata_sha256" not in input_fingerprint
                        or input_fingerprint["metadata_sha256"] != expected_metadata):
                    raise ValueError("evaluated report input fingerprint differs from corpus example")
            if report_has_input and "evidence_sources_sha256" in input_fingerprint:
                if input_fingerprint["evidence_sources_sha256"] != expected_evidence:
                    raise ValueError("evaluated report evidence sources fingerprint differs from corpus")
            elif expected_evidence is not None:
                report_has_input = False
            gates = [gate for gate in report["gates"] if gate["gate_id"] == corpus["gate_id"]]
            if len(gates) != 1 or gates[0]["status"] not in {"passed", "failed", "not_checked"}:
                raise ValueError(f"missing or invalid gate for {split} example {ordinal}")
            actual, expected = gates[0]["status"], item["expected"]
            record_result(counts, actual, expected)
            bound_review = item.get("review_status") == "reviewed" and review_is_bound(item, projection, corpus, evidence_hash(corpus, item))
            for dimension, label in item.get("strata", {}).items():
                bucket = strata_results.setdefault(dimension, {}).setdefault(
                    label, {"counts": empty_counts(), "examples": 0,
                            "reviewed_counts": empty_counts(), "reviewed_examples": 0})
                bucket["examples"] += 1
                record_result(bucket["counts"], actual, expected)
                if bound_review:
                    bucket["reviewed_examples"] += 1
                    record_result(bucket["reviewed_counts"], actual, expected)
            unique = input_groups[input_key(item, corpus)][0] == 1
            if unique:
                record_result(unique_counts, actual, expected)
            if item.get("review_status") == "reviewed":
                if bound_review:
                    reviewed_examples += 1
                    record_result(reviewed_counts, actual, expected)
                    review = item["review"]
                    policy = review.get("resolved_policy_fingerprint")
                    if policy is None:
                        category = "unbound"
                    elif review.get("report_binding") != "verified":
                        category = "unverified_input"
                    elif policy["sha256"] != resolved_typed_hash:
                        category = "different"
                    elif not report_has_policy or not report_has_input:
                        category = "unverified_run"
                    elif "input_format" not in review or "input_format" not in report:
                        category = "unverified_format"
                    else:
                        category = "matching"
                        record_result(policy_reviewed_counts, actual, expected)
                    policy_review_bindings[category] += 1
                    if unique:
                        unique_reviewed_examples += 1
                        record_result(unique_reviewed_counts, actual, expected)
                else:
                    unbound_reviewed_examples += 1
        if policy_hash(resolve_policy(binary, corpus["preset"], preset_source)) != resolved_policy_hash:
            raise ValueError("resolved evaluation policy changed during the run")
    durations.sort()
    # A scope is part of the evaluation context, not the content fingerprint.
    result = {"version": 1, "resolved_policy_sha256": resolved_policy_hash,
              "resolved_policy_hash_format": "canonical-json-utf8-v1",
              "resolved_policy_fingerprint": {"version": 1, "sha256": resolved_typed_hash}, "metric_scope": "checked_examples_only", "split": split,
              **classification_metrics(counts, len(examples)), "reviewed_examples": reviewed_examples,
              "unbound_reviewed_examples": unbound_reviewed_examples,
              "source_group_coverage": {
                  "grouped_examples": sum("source_group" in item for item in examples),
                  "ungrouped_examples": sum("source_group" not in item for item in examples),
                  "distinct_groups": len({item["source_group"] for item in examples if "source_group" in item}),
              },
              "reviewed_metrics": classification_metrics(reviewed_counts, reviewed_examples),
              "review_policy_binding_counts": policy_review_bindings,
              "policy_bound_reviewed_metrics": classification_metrics(policy_reviewed_counts, policy_review_bindings["matching"]),
              "input_multiplicity": input_coverage,
              "normalized_split_overlap": overlap,
              "unique_input_metrics": classification_metrics(unique_counts, input_coverage["unique_input_examples"]),
              "unique_reviewed_input_metrics": classification_metrics(unique_reviewed_counts, unique_reviewed_examples),
              "fresh_process_p95_ms": durations[math.ceil(len(durations) * .95) - 1]}
    result["strata"] = {
        dimension: {
            "unlabeled_examples": len(examples) - sum(bucket["examples"] for bucket in buckets.values()),
            "unlabeled_reviewed_examples": reviewed_examples - sum(bucket["reviewed_examples"] for bucket in buckets.values()),
            "groups": {label: {
                "metrics": classification_metrics(bucket["counts"], bucket["examples"]),
                "reviewed_metrics": classification_metrics(bucket["reviewed_counts"], bucket["reviewed_examples"]),
            } for label, bucket in sorted(buckets.items())},
        } for dimension, buckets in sorted(strata_results.items())
    }
    if review_metrics is not None:
        result["historical_review_events"] = review_metrics
    if projection is not None:
        result["content_projection"] = projection.copy()
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("corpus", type=Path)
    parser.add_argument("--binary", help="Aexeo CLI binary (required except for --list-normalized-overlaps)")
    parser.add_argument("--split", choices=["development", "holdout"], default="holdout")
    parser.add_argument("--review-events", type=Path, help="Optional local historical review log")
    parser.add_argument("--assert-regression", action="store_true", help="Exit nonzero on mismatches or unchecked examples")
    parser.add_argument("--reject-normalized-overlap", action="store_true",
                        help="Reject cross-split text matches after Unicode, case and whitespace normalization")
    parser.add_argument("--list-normalized-overlaps", action="store_true",
                        help="List matching example IDs without evaluating; output is private")
    args = parser.parse_args()
    if not args.binary and not args.list_normalized_overlaps:
        parser.error("--binary is required for evaluation")
    if args.list_normalized_overlaps and (args.binary or args.review_events or args.assert_regression):
        parser.error("--list-normalized-overlaps cannot be combined with evaluation options")
    try:
        corpus = json.loads(args.corpus.read_text(encoding="utf-8"))
        if args.list_normalized_overlaps:
            validate_corpus(corpus)
            overlap = normalized_split_overlap(corpus["examples"], include_examples=True, input_format=corpus.get("input_format"))
            print(json.dumps({"version": 1, **overlap}, ensure_ascii=False, indent=2))
            if args.reject_normalized_overlap and overlap["cross_split_groups"]:
                parser.exit(1, "normalized cross-split overlap found\n")
            return
        review_log = json.loads(args.review_events.read_text(encoding="utf-8")) if args.review_events else None
        result = evaluate(args.binary, corpus, args.split, review_log, args.reject_normalized_overlap)
        print(json.dumps(result, indent=2))
        if args.assert_regression and any(result["counts"][key] for key in ("false_positive", "false_negative", "not_checked", "missed_not_checked")):
            parser.exit(1, "regression check failed: mismatches or unchecked examples\n")
    except (OSError, KeyError, ValueError, TypeError) as error:
        parser.exit(2, f"evaluation failed: {error}\n")


if __name__ == "__main__":
    main()
