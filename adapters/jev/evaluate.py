#!/usr/bin/env python3
"""Measure saved model reviews against independently labeled examples, offline."""
import argparse
import json
from json_input import loads as strict_json
from pathlib import Path
from support_policy import LABELS, PROTOCOLS, is_probability, support_decision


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
    provider, _, model = reviewer.partition(":") if isinstance(reviewer, str) else ("", "", "")
    if provider not in PROTOCOLS or protocol != PROTOCOLS[provider] or not model.strip():
        raise ValueError("unsupported reviewer or protocol")
    choice = provenance["model_choice"]
    if not isinstance(provenance["model_probability"], str) or not isinstance(provenance["threshold"], str):
        raise ValueError("probability and threshold must be strings")
    probability = float(provenance["model_probability"])
    threshold = float(provenance["threshold"])
    if not isinstance(choice, str) or choice not in LABELS or not is_probability(probability) or not is_probability(threshold):
        raise ValueError("invalid model decision or probability")
    expected_output = support_decision(choice, probability, threshold)
    if review["support"] != expected_output:
        raise ValueError("review does not match model decision and threshold")
    return reviewer, threshold, protocol, choice, probability


def _consistent_identity(previous, reviewer, threshold, protocol):
    current = (reviewer, threshold, protocol)
    if previous is not None and current != previous:
        raise ValueError("reviews must use one model version and threshold")
    return current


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
        identity = _consistent_identity(identity, reviewer, threshold, protocol)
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
    identity = None
    for example in examples:
        key = _required_text(example, "id")
        if key in matched or key not in by_id or example["label"] not in LABELS:
            raise ValueError("duplicate, missing, or invalid example")
        matched.add(key)
        review = by_id[key]["review"]
        reviewer, threshold, protocol, choice, probability = validate_review(example, review)
        identity = _consistent_identity(identity, reviewer, threshold, protocol)
        label = example["label"]
        is_correct = choice == label
        label_counts[label] += 1
        label_correct[label] += is_correct
        correct += is_correct
        brier += (probability - int(is_correct)) ** 2
        if review["support"] != "uncertain":
            accepted += 1
            label_decisive[label] += 1
            accepted_correct += is_correct
            if choice == "supported":
                approvals += 1
                false_approvals += not is_correct
    if len(matched) != len(by_id):
        raise ValueError("unmatched reviews")
    count = len(examples)
    evaluation_model, evaluation_threshold, evaluation_protocol = identity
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
