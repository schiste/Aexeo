import copy
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
import tomllib

import review
import audit


class SemanticReviewTests(unittest.TestCase):
    def setUp(self):
        self.input = {"text": "Save time. Protect teams.", "evidence_sources": {"prior": "Solve difficulties. Provide assistance."}}
        self.config = json.loads((Path(__file__).parent / "example-parameters.json").read_text())
        self.evidence = {"schema": "aexeo.semantic-review/v1", "candidate_sha256": review.digest(self.input["text"]), "locale": "en", "judgments": [
            {"rule": "idiom", "outcome": "pass"},
            {"rule": "abstract", "outcome": "fail", "offset": 11},
            {"rule": "nominalization", "outcome": "unknown"},
            {"rule": "register", "outcome": "pass", "register": "standard-b2b"},
            {"rule": "fidelity", "outcome": "pass", "prior_sha256": review.digest(self.input["evidence_sources"]["prior"])},
            {"rule": "rewrites", "outcome": "observed", "prior_sha256": review.digest(self.input["evidence_sources"]["prior"]), "replacements": [
                {"prior": [6, 18], "current": [5, 9]}, {"prior": [28, 38], "current": [11, 18]}
            ]},
        ]}

    def run_review(self, **kwargs):
        return review.evaluate(self.input, self.config, self.evidence, text_complete=kwargs.get("text_complete", True), prior_complete=kwargs.get("prior_complete", True))

    def test_example_and_observations_are_bound_and_individual(self):
        preset = tomllib.loads((Path(__file__).parent / "example.toml").read_text())
        self.assertEqual([gate["parameters"] for gate in preset["gates"] if gate["extension"].startswith("semantic.")], self.config)
        result = self.run_review()
        self.assertEqual([r["extension"] for r in result], ["semantic.idiom", "semantic.abstract", "semantic.register", "semantic.fidelity", "semantic.rewrites"])
        self.assertEqual(result[1]["diagnostics"][0]["column"], 12)
        self.assertEqual(result[-1]["diagnostics"], [])
        self.assertEqual(result[0]["input"], self.input)

    def test_french_example_parameters_match_and_are_locale_bound(self):
        root = Path(__file__).parent
        preset = tomllib.loads((root / "example-fr.toml").read_text())
        configs = json.loads((root / "example-fr-parameters.json").read_text())
        self.assertEqual([gate["parameters"] for gate in preset["gates"] if gate["extension"].startswith("semantic.")], configs)
        self.assertEqual(review.evaluate(self.input, configs, self.evidence, text_complete=True, prior_complete=True), [])
        self.evidence["locale"] = "fr"
        self.assertEqual(len(review.evaluate(self.input, configs, self.evidence, text_complete=True, prior_complete=True)), 5)

    def test_unknown_missing_coverage_and_snapshot_changes_do_not_pass(self):
        with self.assertRaises(review.Unavailable):
            self.run_review(text_complete=False)
        result = self.run_review(prior_complete=False)
        self.assertFalse(any(r["extension"] in ("semantic.rewrites", "semantic.fidelity") for r in result))
        self.input["text"] += " changed"
        with self.assertRaises(review.Unavailable):
            self.run_review()
        self.input["text"] = "Save time. Protect teams."
        self.input["evidence_sources"]["prior"] += " changed"
        result = self.run_review()
        self.assertFalse(any(r["extension"] in ("semantic.rewrites", "semantic.fidelity") for r in result))

    def test_literal_pairs_count_and_overlap_protection(self):
        pairs = self.evidence["judgments"][-1]["replacements"]
        pairs.pop()
        self.assertEqual(len(self.run_review()[-1]["diagnostics"]), 1)
        pairs.append(copy.deepcopy(pairs[0]))
        with self.assertRaises(ValueError):
            self.run_review()

    def test_empty_candidate_and_unrelated_fields_never_pass(self):
        self.input["text"] = "  "
        self.evidence["candidate_sha256"] = review.digest(self.input["text"])
        with self.assertRaises(review.Unavailable):
            self.run_review()
        self.input["text"] = "Save time. Protect teams."
        self.evidence["candidate_sha256"] = review.digest(self.input["text"])
        self.evidence["judgments"][0]["register"] = "standard-b2b"
        with self.assertRaises(ValueError):
            self.run_review()

    def test_register_and_locale_mismatch_remain_unchecked(self):
        self.evidence["judgments"][3]["register"] = "casual"
        self.assertNotIn("semantic.register", [r["extension"] for r in self.run_review()])
        self.evidence["locale"] = "fr"
        self.assertEqual(self.run_review(), [])

    def test_duplicate_keys_and_invalid_positions_are_rejected(self):
        with self.assertRaises(ValueError):
            review.strict_json('{"x":{"a":1,"a":2}}')
        self.evidence["judgments"][1]["offset"] = len(self.input["text"])
        with self.assertRaises(ValueError):
            self.run_review()

    def test_cli_respects_coverage_and_rejects_ambiguous_evidence(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            paths = [root / name for name in ("input.json", "params.json", "observations.json")]
            for path, data in zip(paths, (self.input, self.config, self.evidence)):
                path.write_text(json.dumps(data), encoding="utf-8")
            command = [sys.executable, str(Path(review.__file__)), *(str(path) for path in paths)]
            missing = subprocess.run(command, capture_output=True, text=True, check=True)
            self.assertEqual(json.loads(missing.stdout), [])
            checked = subprocess.run(command + ["--text-complete", "--prior-complete"], capture_output=True, text=True, check=True)
            self.assertEqual(len(json.loads(checked.stdout)), 5)
            paths[-1].write_text('{"schema":"x","schema":"y"}', encoding="utf-8")
            invalid = subprocess.run(command, capture_output=True, text=True)
            self.assertNotEqual(invalid.returncode, 0)
            self.assertEqual(invalid.stdout, "")

    def test_required_audit_fails_closed_and_rejects_ambiguous_reports(self):
        gate = lambda name, status: {"gate_id": name, "status": status}
        required = ["first", "second"]
        self.assertEqual(audit.audit({"gates": [gate("first", "passed"), gate("second", "passed")]}, required)["status"], "passed")
        self.assertEqual(audit.audit({"gates": [gate("first", "passed")]}, required)["status"], "not_checked")
        self.assertEqual(audit.audit({"gates": [gate("first", "failed")]}, required)["status"], "failed")
        self.assertEqual(audit.audit({"gates": [gate("first", "error")]}, required)["status"], "error")
        with self.assertRaises(ValueError):
            audit.audit({"gates": [gate("first", "passed"), gate("first", "passed")]}, required)
        with self.assertRaises(ValueError):
            audit.audit({"gates": [gate("first", "passed")]}, ["first", "first"])
        with self.assertRaises(ValueError):
            audit.audit({"gates": [gate("first", "mystery")]}, required)

    def test_optional_telemetry_contains_counts_not_content(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            paths = [root / name for name in ("input.json", "params.json", "observations.json")]
            for path, data in zip(paths, (self.input, self.config, self.evidence)):
                path.write_text(json.dumps(data), encoding="utf-8")
            output = subprocess.run([sys.executable, str(Path(review.__file__)), *(str(path) for path in paths), "--text-complete", "--prior-complete", "--telemetry"], capture_output=True, text=True, check=True)
            telemetry = json.loads(output.stderr)
            self.assertEqual((telemetry["requested"], telemetry["observed"], telemetry["not_checked"]), (6, 5, 1))
            self.assertEqual(telemetry["review_requested"], 1)
            self.assertNotIn(self.input["text"], output.stderr)
            self.assertNotIn(self.input["evidence_sources"]["prior"], output.stderr)

    def test_required_audit_cli_exit_codes(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "report.json"
            command = [sys.executable, str(Path(audit.__file__)), str(path), "--require", "only"]
            for gates, expected in (([{"gate_id": "only", "status": "passed"}], 0),
                                    ([{"gate_id": "only", "status": "failed"}], 1),
                                    ([], 2), ([{"gate_id": "only", "status": "error"}], 3)):
                path.write_text(json.dumps({"gates": gates}), encoding="utf-8")
                output = subprocess.run(command, capture_output=True, text=True)
                self.assertEqual(output.returncode, expected)
            path.write_text('{"gates":[],"gates":[]}', encoding="utf-8")
            output = subprocess.run(command, capture_output=True, text=True)
            self.assertEqual(output.returncode, 3)
            self.assertEqual(output.stdout, "")

    def test_requested_rules_audit_requires_every_gate(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "report.json"
            command = [sys.executable, str(Path(audit.__file__)), str(path), "--requested-rules"]
            gates = [{"gate_id": gate, "status": "passed"} for gate in audit.REQUESTED_GATES]
            path.write_text(json.dumps({"gates": gates}), encoding="utf-8")
            result = subprocess.run(command, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0)
            self.assertEqual(len(json.loads(result.stdout)["checks"]), len(audit.REQUESTED_GATES))
            for omitted in gates:
                path.write_text(json.dumps({"gates": [gate for gate in gates if gate != omitted]}), encoding="utf-8")
                result = subprocess.run(command, capture_output=True, text=True)
                self.assertEqual(result.returncode, 2, omitted["gate_id"])
                self.assertEqual(json.loads(result.stdout)["status"], "not_checked")
            result = subprocess.run(command + ["--require", "other"], capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(result.stdout, "")

    def test_invalid_configs_rejected_without_judgment(self):
        self.config[-1]["minimum"] = "0"
        self.evidence["judgments"].pop()
        with self.assertRaises(ValueError):
            self.run_review()


if __name__ == "__main__":
    unittest.main()
