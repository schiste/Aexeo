#!/usr/bin/env python3
"""Measure saved model reviews against independently labeled examples, offline."""
import argparse
import json
from json_input import loads as strict_json
import math
from pathlib import Path

LABELS = {"supported", "contradicted", "uncertain"}


def _required_text(record: object, field: str) -> str:
    value = record.get(field) if isinstance(record, dict) else None
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{field} must be a nonempty string")
    return value


def _index_by_id(records):
    by_id = {}
    for record in records:
        key = _required_text(record, "id")
        if key in by_id:
            raise ValueError("duplicate id")
        by_id[key] = record
    return by_id


def validate_review(example, review):
    """Check a bound review without requiring or inventing an accuracy label."""
    for field in ("claim", "source_text"):
        if _required_text(review, field) != _required_text(example, field):
            raise ValueError("review does not match example")
    reviewer = review["reviewer"]
    provenance = review["provenance"]
    protocol = provenance["protocol"]
    prefixes = {"aexeo-jev-support-v1": "jev:", "aexeo-clef-support-v1": "clef:"}
    prefix = prefixes.get(protocol)
    if not prefix or not isinstance(reviewer, str) or not reviewer.startswith(prefix) or not reviewer[len(prefix):].strip():
        raise ValueError("unsupported reviewer or protocol")
    choice = provenance["model_choice"]
    if not isinstance(provenance["model_probability"], str) or not isinstance(provenance["threshold"], str):
        raise ValueError("probability and threshold must be strings")
    probability = float(provenance["model_probability"])
    threshold = float(provenance["threshold"])
    if choice not in LABELS or not math.isfinite(probability) or not 0 <= probability <= 1 or not math.isfinite(threshold) or not 0 <= threshold <= 1:
        raise ValueError("invalid model decision or probability")
    expected_output = choice if probability >= threshold else "uncertain"
    if review["support"] != expected_output:
        raise ValueError("review does not match model decision and threshold")
    return reviewer, threshold, protocol, choice, probability


def validate_saved(examples, reviews):
    """Validate saved reviews against input snapshots without assigning labels."""
    by_id = _index_by_id(examples)
    seen = set()
    identity = None
    for item in reviews:
        key = _required_text(item, "id")
        if key in seen or key not in by_id:
            raise ValueError("duplicate or unknown review id")
        seen.add(key)
        reviewer, threshold, protocol, _, _ = validate_review(by_id[key], item["review"])
        current = (reviewer, threshold, protocol)
        if identity is not None and current != identity:
            raise ValueError("reviews must use one model version and threshold")
        identity = current
    return identity


def evaluate(examples, reviews):
    if not isinstance(examples, list) or not examples or not isinstance(reviews, list):
        raise ValueError("examples and reviews must be nonempty arrays")
    by_id = _index_by_id(reviews)
    matched = set()
    correct = accepted = accepted_correct = approvals = false_approvals = 0
    brier = 0.0
    label_counts = {label: 0 for label in sorted(LABELS)}
    label_correct = {label: 0 for label in sorted(LABELS)}
    label_decisive = {label: 0 for label in sorted(LABELS)}
    evaluation_model = None
    evaluation_threshold = None
    evaluation_protocol = None
    for example in examples:
        key = _required_text(example, "id")
        if key in matched or key not in by_id or example["label"] not in LABELS:
            raise ValueError("duplicate, missing, or invalid example")
        matched.add(key)
        review = by_id[key]["review"]
        reviewer, threshold, protocol, choice, probability = validate_review(example, review)
        if evaluation_model is None:
            evaluation_model, evaluation_threshold, evaluation_protocol = reviewer, threshold, protocol
        elif reviewer != evaluation_model or threshold != evaluation_threshold or protocol != evaluation_protocol:
            raise ValueError("reviews must use one model version and threshold")
        label = example["label"]
        is_correct = choice == label
        label_counts[label] += 1
        label_correct[label] += is_correct
        correct += is_correct
        brier += (probability - int(is_correct)) ** 2
        if probability >= threshold and choice != "uncertain":
            accepted += 1
            label_decisive[label] += 1
            accepted_correct += is_correct
            if choice == "supported":
                approvals += 1
                false_approvals += not is_correct
    if len(matched) != len(by_id):
        raise ValueError("unmatched reviews")
    count = len(examples)
    return {"examples": count, "reviewer": evaluation_model, "threshold": evaluation_threshold,
            "protocol": evaluation_protocol, "raw_choice_accuracy": correct / count,
            "by_label": {label: {"examples": label_counts[label],
                                  "raw_choice_accuracy": label_correct[label] / label_counts[label] if label_counts[label] else None,
                                  "decisive_coverage": label_decisive[label] / label_counts[label] if label_counts[label] else None}
                         for label in sorted(LABELS)},
            "confidence_brier": brier / count, "decisive_coverage": accepted / count,
            "decisive_accuracy": accepted_correct / accepted if accepted else None,
            "support_approvals": approvals, "false_approvals": false_approvals,
            "false_approval_fraction": false_approvals / approvals if approvals else None}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("examples", type=Path)
    parser.add_argument("reviews", type=Path)
    args = parser.parse_args()
    try:
        examples = strict_json(args.examples.read_text(encoding="utf-8"))
        reviews = strict_json(args.reviews.read_text(encoding="utf-8"))
        print(json.dumps(evaluate(examples, reviews), indent=2))
    except (OSError, ValueError, KeyError, TypeError) as error:
        parser.exit(2, "evaluation failed: " + str(error) + "\n")


if __name__ == "__main__":
    main()
