import copy
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
import tomllib

import review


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

    def test_invalid_configs_rejected_without_judgment(self):
        self.config[-1]["minimum"] = "0"
        self.evidence["judgments"].pop()
        with self.assertRaises(ValueError):
            self.run_review()


if __name__ == "__main__":
    unittest.main()
