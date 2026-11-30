#!/usr/bin/env python3
"""Bind explicit editorial judgments to exact Aexeo content snapshots.

This adapter validates supplied observations; it does not infer their truth.
"""
import argparse
import hashlib
import json
import math
import sys

MAX_BYTES = 4 * 1024 * 1024
MAX_TEXT_BYTES = 200_000
RULES = {"idiom", "abstract", "nominalization", "register", "fidelity", "rewrites"}
REQUIRES_PRIOR = {"fidelity", "rewrites"}


class Unavailable(Exception):
    pass


def strict_json(data):
    def unique(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError("duplicate object key")
            result[key] = value
        return result

    def finite(value):
        value = float(value)
        if not math.isfinite(value):
            raise ValueError("nonfinite number")
        return value

    def constant(_):
        raise ValueError("invalid constant")

    return json.loads(data, object_pairs_hook=unique, parse_float=finite,
                      parse_constant=constant)


def load_json(path):
    with open(path, "rb") as handle:
        data = handle.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        raise ValueError("input exceeds size limit")
    return strict_json(data)


def digest(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def position(text, offset):
    prefix = text[:offset]
    return {"line": prefix.count("\n") + 1, "column": len(prefix.rsplit("\n", 1)[-1]) + 1}


def evaluate(input_data, configurations, observations, *, text_complete, prior_complete):
    if not isinstance(input_data, dict) or not isinstance(input_data.get("text"), str):
        raise Unavailable("candidate text unavailable")
    text = input_data["text"]
    if not text.strip() or len(text.encode("utf-8")) > MAX_TEXT_BYTES or not text_complete:
        raise Unavailable("candidate coverage unavailable")
    if not isinstance(configurations, list) or not 1 <= len(configurations) <= len(RULES):
        raise ValueError("expected a bounded configuration list")
    if not isinstance(observations, dict) or set(observations) != {"schema", "candidate_sha256", "locale", "judgments"}:
        raise ValueError("invalid observations envelope")
    if observations["schema"] != "aexeo.semantic-review/v1" or observations["candidate_sha256"] != digest(text):
        raise Unavailable("candidate observation binding differs")
    locale = observations["locale"]
    if not isinstance(locale, str) or not 1 <= len(locale) <= 35:
        raise ValueError("invalid locale")
    judgments = observations["judgments"]
    if not isinstance(judgments, list) or len(judgments) > len(RULES):
        raise ValueError("invalid judgments")
    by_rule = {}
    for item in judgments:
        if not isinstance(item, dict) or not {"rule", "outcome"} <= item.keys() or item.keys() - {"rule", "outcome", "offset", "prior_sha256", "register", "replacements"}:
            raise ValueError("invalid judgment")
        rule = item["rule"]
        if not isinstance(rule, str) or rule not in RULES or rule in by_rule or item["outcome"] not in (("observed", "unknown") if rule == "rewrites" else ("pass", "fail", "unknown")):
            raise ValueError("invalid or duplicate judgment")
        if (("register" in item and rule != "register")
                or ("prior_sha256" in item and rule not in REQUIRES_PRIOR)
                or ("replacements" in item and rule != "rewrites")):
            raise ValueError("judgment has unrelated fields")
        if "offset" in item and (type(item["offset"]) is not int or not 0 <= item["offset"] < len(text)):
            raise ValueError("invalid observation offset")
        by_rule[rule] = item
    seen = set()
    results = []
    for config in configurations:
        if not isinstance(config, dict) or not {"rule", "locale"} <= config.keys() or config.keys() - {"rule", "locale", "source", "register", "minimum", "criteria"}:
            raise ValueError("invalid gate parameters")
        if not all(isinstance(value, str) and value and len(value) <= (2048 if key == "criteria" else 128) for key, value in config.items()):
            raise ValueError("gate parameters must be bounded strings")
        rule = config["rule"]
        if rule not in RULES or rule in seen or (rule in REQUIRES_PRIOR) != ("source" in config) or (rule == "register") != ("register" in config) or ("criteria" in config and rule != "register") or (rule == "rewrites") != ("minimum" in config):
            raise ValueError("invalid or duplicate gate")
        if rule == "rewrites" and (not config["minimum"].isascii() or not config["minimum"].isdigit() or not 1 <= int(config["minimum"]) <= 100):
            raise ValueError("invalid replacement minimum")
        seen.add(rule)
        item = by_rule.get(rule)
        if config["locale"] != locale or item is None or item["outcome"] == "unknown":
            continue
        if rule == "register" and item.get("register") != config["register"]:
            continue
        if rule in REQUIRES_PRIOR:
            sources = input_data.get("evidence_sources")
            prior = sources.get(config["source"]) if isinstance(sources, dict) else None
            if not prior_complete or not isinstance(prior, str) or len(prior.encode("utf-8")) > MAX_TEXT_BYTES or item.get("prior_sha256") != digest(prior):
                continue
        outcome = item["outcome"]
        if rule == "rewrites":
            replacements = item.get("replacements")
            if not isinstance(replacements, list) or len(replacements) > 100:
                raise ValueError("invalid replacements")
            previous_ranges, current_ranges = [], []
            for pair in replacements:
                if not isinstance(pair, dict) or set(pair) != {"prior", "current"}:
                    raise ValueError("invalid replacement pair")
                for key, content, spans in (("prior", prior, previous_ranges), ("current", text, current_ranges)):
                    span = pair[key]
                    if not isinstance(span, list) or len(span) != 2 or any(type(x) is not int for x in span) or not 0 <= span[0] < span[1] <= len(content):
                        raise ValueError("invalid replacement range")
                    if any(span[0] < end and start < span[1] for start, end in spans):
                        raise ValueError("overlapping replacement ranges")
                    spans.append(span)
                if prior[slice(*pair["prior"])] == text[slice(*pair["current"])]:
                    raise ValueError("replacement text is unchanged")
            outcome = "pass" if len(replacements) >= int(config["minimum"]) else "fail"
        diagnostics = []
        if outcome == "fail":
            diagnostics = [{"message": f"The supplied {rule} observation requests editorial review; assess the passage in context.", **position(text, item.get("offset", 0))}]
        results.append({"extension": f"semantic.{rule}", "parameters": config, "input": input_data, "diagnostics": diagnostics})
    return results


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input")
    parser.add_argument("parameters")
    parser.add_argument("observations")
    parser.add_argument("--text-complete", action="store_true")
    parser.add_argument("--prior-complete", action="store_true")
    parser.add_argument("--telemetry", action="store_true", help="emit aggregate counts to stderr without content")
    args = parser.parse_args()
    try:
        input_data = load_json(args.input)
        configs = load_json(args.parameters)
        observations = load_json(args.observations)
        try:
            result = evaluate(input_data, configs, observations, text_complete=args.text_complete, prior_complete=args.prior_complete)
        except Unavailable:
            result = []
        output = json.dumps(result, ensure_ascii=False)
        if len(output.encode("utf-8")) > MAX_BYTES:
            result = []
            output = "[]"
        print(output)
        if args.telemetry:
            requested = len(configs) if isinstance(configs, list) else 0
            print(json.dumps({"schema": "aexeo.semantic-telemetry/v1", "requested": requested,
                              "observed": len(result),
                              "review_requested": sum(bool(item["diagnostics"]) for item in result),
                              "not_checked": max(0, requested - len(result))}), file=sys.stderr)
        return 0
    except (OSError, ValueError, TypeError, UnicodeError):
        print("semantic review adapter: invalid input", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
