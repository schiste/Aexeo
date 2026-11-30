#!/usr/bin/env python3
"""Summarize required Aexeo gate statuses without treating missing checks as passes."""
import argparse
import json
import re
import sys

from review import load_json

DEFAULT_GATES = (
    "editorial.short_colon_opening",
    "syntax.coordinated_nouns",
    "syntax.opening_pos",
    "semantic.rewrites",
    "editorial.sentence_asymmetry",
)

# Fixed policy rather than deriving it from the report: omitted gates must not pass.
REQUESTED_GATES = (
    "editorial.short_colon_opening",
    "syntax.colon_pos_pattern",
    "syntax.coordinated_nouns",
    "syntax.opening_pos",
    "semantic.idiom",
    "semantic.abstract",
    "semantic.nominalization",
    "semantic.register",
    "semantic.fidelity",
    "semantic.rewrites",
    "editorial.sentence_asymmetry",
    "editorial.medium_sentence_pairs",
    "syntax.clause_alternation",
)



def audit(report, required):
    if (not isinstance(required, list) or not 1 <= len(required) <= 32
            or any(not isinstance(gate, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}", gate) for gate in required)
            or len(set(required)) != len(required)):
        raise ValueError("invalid required gate list")
    if not isinstance(report, dict) or not isinstance(report.get("gates"), list) or len(report["gates"]) > 1000:
        raise ValueError("invalid report")
    found = {}
    for gate in report["gates"]:
        if not isinstance(gate, dict) or not isinstance(gate.get("gate_id"), str) or gate["gate_id"] in found:
            raise ValueError("invalid or duplicate gate")
        status = gate.get("status")
        if status not in ("passed", "failed", "not_checked", "error"):
            raise ValueError("invalid gate status")
        found[gate["gate_id"]] = status
    checks = [{"gate_id": gate, "status": found.get(gate, "not_checked")} for gate in required]
    statuses = {check["status"] for check in checks}
    result = ("error" if "error" in statuses else "failed" if "failed" in statuses
              else "not_checked" if "not_checked" in statuses else "passed")
    return {"schema": "aexeo.required-gates/v1", "status": result, "checks": checks}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("report")
    selection = parser.add_mutually_exclusive_group()
    selection.add_argument("--require", action="append", dest="required", help="required gate ID; repeat to override the five example checks")
    selection.add_argument("--requested-rules", action="store_true", help="require all gates covering the requested writing rules")
    args = parser.parse_args()
    try:
        result = audit(load_json(args.report), list(REQUESTED_GATES) if args.requested_rules else args.required or list(DEFAULT_GATES))
    except (OSError, ValueError, TypeError, UnicodeError):
        print("required-gate audit: invalid report or configuration", file=sys.stderr)
        return 3
    print(json.dumps(result))
    return {"passed": 0, "failed": 1, "not_checked": 2, "error": 3}[result["status"]]


if __name__ == "__main__":
    sys.exit(main())
