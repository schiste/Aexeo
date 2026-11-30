#!/usr/bin/env python3
"""Create a private corpus copy with explicit local semantic observations."""
import argparse
import copy
import hashlib
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location("content_gate_evaluation", ROOT / "evaluate-content-gates.py")
evaluator = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(evaluator)
OBSERVER = ROOT.parent / "adapters/semantic/ollama_review.py"


def observe(corpus, configs, binary, model, split, *, text_complete, prior_complete,
            port=11434, timeout=300, batch=False):
    """Observe only projected content, preserving labels and prior observations."""
    evaluator.validate_corpus(corpus)
    if split not in {"development", "holdout"} or not isinstance(configs, list) or not configs:
        raise ValueError("invalid split or semantic parameters")
    selected = [item for item in corpus["examples"] if item["split"] == split]
    if not selected:
        raise ValueError("split must contain examples")
    if any("extension_results" in item for item in selected):
        raise ValueError("selected examples already have extension results")
    if "semantic_observation_runs" in corpus and not isinstance(corpus["semantic_observation_runs"], list):
        raise ValueError("invalid observation history")
    result = copy.deepcopy(corpus)
    count = observed = provider_errors = 0
    with tempfile.TemporaryDirectory(prefix="aexeo-semantic-corpus-") as directory:
        arguments, preset_source = evaluator.content_arguments(binary, corpus, directory)
        policy = evaluator.resolve_policy(binary, corpus["preset"], preset_source)
        policy_hash = evaluator.policy_hash(policy)
        config_path = Path(directory) / "parameters.json"
        config_path.write_text(json.dumps(configs, ensure_ascii=False, allow_nan=False), encoding="utf-8")
        projection_path = Path(directory) / "projection.json"
        for item in result["examples"]:
            if item["split"] != split:
                continue
            args = evaluator.example_arguments(arguments, corpus, item, directory)
            projection = subprocess.run(args + ["--export-adapter-input"], input=item["text"],
                                        text=True, capture_output=True, check=False, timeout=30)
            if projection.returncode != 0:
                raise ValueError("CLI projection failed")
            data = json.loads(projection.stdout)
            if not isinstance(data, dict):
                raise ValueError("CLI projection is invalid")
            projection_path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
            command = [sys.executable, str(OBSERVER), str(projection_path), str(config_path),
                       "--model", model, "--port", str(port), "--timeout", str(timeout), "--telemetry"]
            if text_complete:
                command.append("--text-complete")
            if prior_complete:
                command.append("--prior-complete")
            if batch:
                command.append("--batch")
            response = subprocess.run(command, text=True, capture_output=True, check=False)
            if response.returncode != 0:
                raise ValueError("semantic observer failed")
            records, telemetry = json.loads(response.stdout), json.loads(response.stderr)
            if not isinstance(records, list) or len(records) > len(configs) or not isinstance(telemetry, dict):
                raise ValueError("semantic observer returned invalid results")
            errors = telemetry.get("provider_errors", 0)
            if type(errors) is not int or errors < 0:
                raise ValueError("semantic observer returned invalid telemetry")
            item["extension_results"] = records
            count += 1
            observed += len(records)
            provider_errors += errors
        if evaluator.policy_hash(evaluator.resolve_policy(binary, corpus["preset"], preset_source)) != policy_hash:
            raise ValueError("evaluation policy changed during observation")
    summary = {"examples": count, "requested_results": count * len(configs), "observed_results": observed,
               "not_checked": count * len(configs) - observed, "provider_errors": provider_errors}
    result.setdefault("semantic_observation_runs", []).append({
        "version": 1, "model_tag": model, "split": split, "batch": batch,
        "text_complete_asserted": text_complete, "prior_complete_asserted": prior_complete,
        "policy_sha256": policy_hash, **summary,
        "parameters_sha256": hashlib.sha256(json.dumps(configs, ensure_ascii=False, sort_keys=True,
                                                       separators=(",", ":"), allow_nan=False).encode("utf-8")).hexdigest(),
    })
    return result, summary


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("corpus", type=Path)
    parser.add_argument("--parameters", required=True, type=Path)
    parser.add_argument("--binary", required=True)
    parser.add_argument("--model", required=True)
    parser.add_argument("--output", required=True, type=Path, help="new private output file; never overwritten")
    parser.add_argument("--split", choices=("development", "holdout"), default="development")
    parser.add_argument("--port", type=int, default=11434)
    parser.add_argument("--timeout", type=int, default=300)
    parser.add_argument("--batch", action="store_true")
    parser.add_argument("--text-complete", action="store_true")
    parser.add_argument("--prior-complete", action="store_true")
    args = parser.parse_args()
    try:
        if os.path.lexists(args.output):
            raise ValueError("output already exists")
        corpus = json.loads(args.corpus.read_text(encoding="utf-8"))
        configs = json.loads(args.parameters.read_text(encoding="utf-8"))
        result, summary = observe(corpus, configs, args.binary, args.model, args.split,
                                  text_complete=args.text_complete, prior_complete=args.prior_complete,
                                  port=args.port, timeout=args.timeout, batch=args.batch)
        payload = json.dumps(result, ensure_ascii=False, indent=2, allow_nan=False) + "\n"
        fd = os.open(args.output, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as output:
            output.write(payload)
        print(json.dumps(summary))
    except (OSError, ValueError, TypeError, KeyError, subprocess.TimeoutExpired):
        parser.exit(2, "semantic corpus observation failed; no usable output was produced\n")


if __name__ == "__main__":
    main()
