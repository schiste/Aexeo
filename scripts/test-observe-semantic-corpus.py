import copy
import contextlib
import io
import importlib.util
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("semantic_corpus", Path(__file__).with_name("observe-semantic-corpus.py"))
subject = importlib.util.module_from_spec(spec)
spec.loader.exec_module(subject)


class SemanticCorpusTests(unittest.TestCase):
    def setUp(self):
        self.corpus = {"version": 1, "preset": "review", "gate_id": "semantic.idiom",
                       "evidence_sources": {"prior": "shared prior"}, "examples": [
                           {"id": "a", "split": "development", "text": "first private", "expected": "failed"},
                           {"id": "b", "split": "development", "text": "second private", "expected": "passed",
                            "evidence_sources": {"prior": "distinct prior"}},
                           {"id": "c", "split": "holdout", "text": "holdout private", "expected": "passed"},
                       ]}
        self.configs = [{"rule": "idiom", "locale": "en"}]

    def test_projected_inputs_only_and_per_example_prior_are_used(self):
        original = copy.deepcopy(self.corpus)
        requests = []
        def run(args, **kwargs):
            if "--export-adapter-input" in args:
                prior = Path(args[args.index("--evidence-source") + 1].split("=", 1)[1]).read_text()
                return SimpleNamespace(returncode=0, stdout=json.dumps({"text": kwargs["input"], "evidence_sources": {"prior": prior}}))
            data = json.loads(Path(args[2]).read_text())
            requests.append(data)
            return SimpleNamespace(returncode=0, stdout=json.dumps([{"input": data}]), stderr='{"provider_errors": 0}')
        with patch.object(subject.evaluator, "resolve_policy", return_value={"gates": []}), patch.object(subject.subprocess, "run", side_effect=run):
            result, summary = subject.observe(self.corpus, self.configs, "cli", "model:tag", "development",
                                              text_complete=True, prior_complete=True)
        self.assertEqual(self.corpus, original)
        self.assertEqual([r["evidence_sources"]["prior"] for r in requests], ["shared prior", "distinct prior"])
        self.assertNotIn("expected", json.dumps(requests))
        self.assertNotIn("holdout private", json.dumps(requests))
        self.assertEqual(summary, {"examples": 2, "requested_results": 2, "observed_results": 2, "not_checked": 0, "provider_errors": 0})
        self.assertEqual(result["examples"][0]["expected"], "failed")
        self.assertNotIn("extension_results", result["examples"][2])
        self.assertTrue(result["semantic_observation_runs"][0]["text_complete_asserted"])

    def test_existing_results_and_provider_errors_never_create_a_pass(self):
        self.corpus["examples"][0]["extension_results"] = []
        with self.assertRaisesRegex(ValueError, "already have"):
            subject.observe(self.corpus, self.configs, "cli", "model:tag", "development", text_complete=True, prior_complete=False)
        del self.corpus["examples"][0]["extension_results"]
        def run(args, **kwargs):
            if "--export-adapter-input" in args:
                return SimpleNamespace(returncode=0, stdout='{"text":"first private"}')
            return SimpleNamespace(returncode=2, stdout="", stderr="private provider error")
        with patch.object(subject.evaluator, "resolve_policy", return_value={"gates": []}), patch.object(subject.subprocess, "run", side_effect=run):
            with self.assertRaisesRegex(ValueError, "observer failed"):
                subject.observe(self.corpus, self.configs, "cli", "model:tag", "development", text_complete=True, prior_complete=False)
        self.assertNotIn("extension_results", self.corpus["examples"][0])

    def test_output_is_private_and_existing_file_never_replaced(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            corpus, configs, output = root / "corpus.json", root / "config.json", root / "out.json"
            corpus.write_text(json.dumps(self.corpus))
            configs.write_text(json.dumps(self.configs))
            args = ["observe", str(corpus), "--parameters", str(configs), "--binary", "cli", "--model", "m:t", "--output", str(output)]
            with patch.object(sys, "argv", args), patch.object(subject, "observe", return_value=(self.corpus, {"examples": 2})), contextlib.redirect_stdout(io.StringIO()):
                subject.main()
            self.assertEqual(os.stat(output).st_mode & 0o777, 0o600)
            previous = output.read_bytes()
            with patch.object(sys, "argv", args), patch.object(subject, "observe") as observer, contextlib.redirect_stderr(io.StringIO()):
                with self.assertRaises(SystemExit) as error:
                    subject.main()
                self.assertEqual(error.exception.code, 2)
                observer.assert_not_called()
            self.assertEqual(output.read_bytes(), previous)


if __name__ == "__main__":
    unittest.main()
