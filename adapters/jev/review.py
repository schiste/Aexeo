#!/usr/bin/env python3
"""Create an Aexeo evidence review using an explicitly invoked Jev request."""
import argparse
import json
from env import require_api_key
from json_input import loads as strict_json
from support_policy import LABELS, PROTOCOLS, is_probability, require_threshold, support_decision
from pathlib import Path
import sys
from http.client import HTTPException, IncompleteRead
import urllib.error
import urllib.request

ENDPOINT = "https://api.typesafe.ai/v1/systemone"
MAX_RESPONSE_BYTES = 1024 * 1024


def request_body(claim, source, model):
    return {
        "model": model,
        "state": {"claim": claim, "source": source},
        "questions": {
            "support": {
                "type": "choice",
                "instructions": "Does the source passage support, contradict, or leave the claim unresolved? Judge only what follows from the passage.",
                "criteria": {
                    "supported": "The passage directly supports the full claim.",
                    "contradicted": "The passage directly contradicts the claim.",
                    "uncertain": "The passage is insufficient, ambiguous, or unrelated.",
                },
            }
        },
    }


def review_from_response(claim, source, reliability, threshold, response, provider="jev"):
    if not isinstance(provider, str) or provider not in PROTOCOLS:
        raise ValueError("unsupported provider")
    require_threshold(threshold)
    actual_model = response["model"]
    if not isinstance(actual_model, str) or not actual_model.strip():
        raise ValueError("invalid response model")
    answer = response["answers"]["support"]
    choice = answer["choice"]
    if answer["type"] != "choice" or not isinstance(choice, str) or choice not in LABELS:
        raise ValueError("invalid support response")
    probability = answer["probabilities"][choice]
    if not is_probability(probability):
        raise ValueError("invalid choice probability")
    return {"claim": claim, "source_text": source,
            "support": support_decision(choice, probability, threshold),
            "reliability": reliability, "reviewer": provider + ":" + actual_model,
            "provenance": {"protocol": PROTOCOLS[provider], "model_choice": choice, "model_probability": str(probability), "threshold": str(threshold)}}


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def request_json(request):
    try:
        with urllib.request.build_opener(NoRedirect()).open(request, timeout=30) as response:
            # HTTPResponse.length accounts for chunked transfer and is decremented
            # by read(). Preserve the original value to detect truncated replies.
            expected = getattr(response, "length", None)
            if expected is not None and expected > MAX_RESPONSE_BYTES:
                raise ValueError("provider response exceeds size limit")
            data = response.read(MAX_RESPONSE_BYTES + 1)
            if len(data) > MAX_RESPONSE_BYTES:
                raise ValueError("provider response exceeds size limit")
            if expected is not None and len(data) < expected:
                raise IncompleteRead(data, expected - len(data))
            return strict_json(data)
    except urllib.error.HTTPError as error:
        # HTTP failures own a response too, but never enter the with block.
        try:
            error.close()
        except OSError as cleanup_error:
            raise error from cleanup_error
        raise


def fetch_review(claim, source, model, reliability, threshold, key):
    require_threshold(threshold)
    payload = json.dumps(request_body(claim, source, model)).encode("utf-8")
    request = urllib.request.Request(ENDPOINT, data=payload,
        headers={"Authorization": "Bearer " + key, "Content-Type": "application/json"}, method="POST")
    result = request_json(request)
    if result["model"] != model:
        raise ValueError("unexpected model")
    return review_from_response(claim, source, reliability, threshold, result)


def add_source_assessment_arguments(parser):
    parser.add_argument("--source-reliability", choices=("reliable", "unreliable", "uncertain"), default="uncertain",
                        help="Your independent assessment; defaults to uncertain")
    parser.add_argument("--source-reviewer", help="Identifier of the independent source reviewer")
    parser.add_argument("--source-review-reason", help="Basis for the independent source assessment")


def validate_source_assessment(parser, args):
    if args.source_reliability != "uncertain" and not all(
        value and value.strip() for value in (args.source_reviewer, args.source_review_reason)
    ):
        parser.error("a source reviewer and reason are required for a reliable or unreliable assessment")
    if args.source_reliability == "uncertain" and (args.source_reviewer or args.source_review_reason):
        parser.error("source reviewer and reason require a reliable or unreliable assessment")


def add_source_assessment(review, args):
    if args.source_reliability != "uncertain":
        review["provenance"]["source_reliability_reviewer"] = args.source_reviewer
        review["provenance"]["source_reliability_reason"] = args.source_review_reason


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--claim", required=True, help="Exact text to review")
    parser.add_argument("--source", required=True, type=Path, help="UTF-8 source snapshot to send")
    parser.add_argument("--model", required=True, help="Explicit Jev model version")
    parser.add_argument("--minimum-probability", required=True, type=float,
                        help="Threshold selected and calibrated for your evaluation data")
    add_source_assessment_arguments(parser)
    args = parser.parse_args()
    if not args.claim.strip() or not args.model.strip():
        parser.error("claim and model must be nonempty")
    if not is_probability(args.minimum_probability):
        parser.error("minimum probability must be between 0 and 1")
    validate_source_assessment(parser, args)
    key = require_api_key(parser)
    try:
        with args.source.open(encoding="utf-8", newline="") as source_file:
            source = source_file.read()
        review = fetch_review(args.claim, source, args.model, args.source_reliability,
                              args.minimum_probability, key)
        add_source_assessment(review, args)
        print(json.dumps(review, ensure_ascii=False))
    except (HTTPException, OSError, KeyError, TypeError, ValueError, urllib.error.URLError) as error:
        # Avoid printing provider bodies or request headers, which may contain sensitive data.
        print("review failed: " + type(error).__name__, file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
