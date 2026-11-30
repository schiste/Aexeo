import importlib.util
import contextlib
import io
import hashlib
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from types import SimpleNamespace

spec = importlib.util.spec_from_file_location("gate_evaluation", Path(__file__).with_name("evaluate-content-gates.py"))
eval_module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(eval_module)


class EvaluateTests(unittest.TestCase):
    def setUp(self):
        self.policy_patch = patch.object(eval_module, "resolve_policy", return_value={"name": "test", "gates": []})
        self.policy_patch.start()
        self.addCleanup(self.policy_patch.stop)

    def test_extension_results_are_supplied_per_example_without_leaking_into_summary(self):
        corpus = {"version": 1, "preset": "x", "gate_id": "g", "examples": [
            {"id": "a", "split": "holdout", "text": "private one", "expected": "passed",
             "extension_results": [{"extension": "private.rule", "input": {"text": "private one"}}]},
            {"id": "b", "split": "holdout", "text": "private two", "expected": "not_checked",
             "extension_results": []},
            {"id": "c", "split": "holdout", "text": "private three", "expected": "not_checked"},
        ]}
        seen = []
        def run(args, **kwargs):
            if "--extension-results" in args:
                seen.append(json.loads(Path(args[args.index("--extension-results") + 1]).read_text()))
            else:
                seen.append(None)
            status = "passed" if len(seen) == 1 else "not_checked"
            return SimpleNamespace(returncode=0, stdout=json.dumps({"gates": [{"gate_id": "g", "status": status}]}))
        with patch.object(eval_module.subprocess, "run", side_effect=run):
            result = eval_module.evaluate("cli", corpus, "holdout")
        self.assertEqual(seen, [corpus["examples"][0]["extension_results"], [], None])
        self.assertNotIn("private", json.dumps(result))
        corpus["examples"][0]["extension_results"] = {}
        with self.assertRaisesRegex(ValueError, "extension results must be an array"):
            eval_module.validate_corpus(corpus)

    def test_blind_log_evaluates_without_false_model_comparison(self):
        text = "private example"
        corpus = {"version": 1, "preset": "x", "gate_id": "g", "examples": [
            {"id": "e", "split": "holdout", "text": text, "expected": "passed"}]}
        base = {"example_id": "e", "reviewer": "r1", "method": "manual", "reviewer_status": "passed",
                "text_sha256": hashlib.sha256(text.encode()).hexdigest(), "rubric_sha256": "a" * 64}
        log = {"version": 4, "gate_id": "g", "events": [base, dict(base, reviewer="r2", reviewer_status="failed")]}
        response = SimpleNamespace(returncode=0, stdout='{"gates":[{"gate_id":"g","status":"passed"}]}')
        with patch.object(eval_module.subprocess, "run", return_value=response):
            result = eval_module.evaluate("cli", corpus, "holdout", review_log=log)
        self.assertEqual(result["historical_review_events"]["disagreed_examples"], 1)
        self.assertIsNone(result["historical_review_events"]["override_rate"])
        self.assertNotIn("private", json.dumps(result))
        log["events"][0]["model_status"] = "passed"
        with self.assertRaisesRegex(ValueError, "model verdict"):
            eval_module.aggregate_review_events(corpus, "holdout", log)
        del log["events"][0]["model_status"]
        corpus["fixture_kind"] = "synthetic_regression"
        with self.assertRaisesRegex(ValueError, "synthetic"):
            eval_module.aggregate_review_events(corpus, "holdout", log)

    def test_repeated_inputs_are_reported_and_excluded_from_unique_metrics(self):
        text = "private repeated text"
        reviewed = {"reviewer": "r", "method": "manual", "text_sha256": hashlib.sha256(text.encode()).hexdigest(), "expected": "passed"}
        items = [
            {"id": "private-a", "split": "holdout", "text": text, "expected": "passed", "review_status": "reviewed", "review": reviewed},
            {"id": "private-b", "split": "holdout", "text": text, "expected": "failed"},
            {"id": "private-c", "split": "holdout", "text": text, "metadata": {}, "expected": "passed"},
            {"id": "private-d", "split": "holdout", "text": "unique reviewed", "expected": "passed", "review_status": "reviewed", "review": {"reviewer": "r", "method": "manual", "text_sha256": hashlib.sha256(b"unique reviewed").hexdigest(), "expected": "passed"}},
        ]
        corpus = {"version": 1, "preset": "x", "gate_id": "g", "examples": items}
        response = SimpleNamespace(returncode=0, stdout='{"gates":[{"gate_id":"g","status":"passed"}]}')
        with patch.object(eval_module.subprocess, "run", return_value=response):
            result = eval_module.evaluate("cli", corpus, "holdout")
        self.assertEqual(result["input_multiplicity"], {"unique_input_examples": 2, "duplicate_input_groups": 1, "duplicate_input_examples": 2, "conflicting_label_groups": 1})
        self.assertEqual(result["counts"]["false_negative"], 1)
        self.assertEqual(result["reviewed_metrics"]["examples"], 2)
        self.assertEqual(result["unique_input_metrics"]["examples"], 2)
        self.assertEqual(result["unique_input_metrics"]["counts"]["false_negative"], 0)
        self.assertEqual(result["unique_reviewed_input_metrics"]["examples"], 1)
        self.assertNotIn("private", json.dumps(result))
        corpus["examples"] = items[:2]
        with patch.object(eval_module.subprocess, "run", return_value=response):
            result = eval_module.evaluate("cli", corpus, "holdout")
        self.assertEqual(result["unique_input_metrics"]["examples"], 0)
        self.assertIsNone(result["unique_input_metrics"]["recall"])
        self.assertIsNone(result["unique_reviewed_input_metrics"]["unchecked_rate"])

    def test_normalized_cross_split_overlap_is_reported_and_can_be_rejected(self):
        items = [
            {"id": "private-a", "split": "development", "text": "  Café\nSTRAẞE  ", "expected": "passed"},
            {"id": "private-b", "split": "development", "text": "CAFÉ STRASSE", "expected": "passed"},
            {"id": "private-c", "split": "holdout", "text": "cafe\u0301 strasse", "expected": "passed"},
            {"id": "private-d", "split": "holdout", "text": "Different", "expected": "passed"},
        ]
        corpus = {"version": 1, "preset": "x", "gate_id": "g", "examples": items}
        response = SimpleNamespace(returncode=0, stdout='{"gates":[{"gate_id":"g","status":"passed"}]}')
        with patch.object(eval_module.subprocess, "run", return_value=response):
            result = eval_module.evaluate("cli", corpus, "holdout")
            self.assertEqual(result["normalized_split_overlap"], {
                "normalization": "nfkc-casefold-whitespace-v1", "cross_split_groups": 1,
                "development_examples": 2, "holdout_examples": 1})
            self.assertNotIn("private", json.dumps(result))
            self.assertNotIn("strasse", json.dumps(result).lower())
            with self.assertRaisesRegex(ValueError, "normalized example text"):
                eval_module.evaluate("cli", corpus, "holdout", reject_normalized_overlap=True)
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "corpus.json"
            path.write_text(json.dumps(corpus), encoding="utf-8")
            run = subprocess.run([sys.executable, str(Path(__file__).with_name("evaluate-content-gates.py")),
                                  str(path), "--binary", "missing-binary", "--reject-normalized-overlap"],
                                 text=True, capture_output=True, check=False)
            self.assertEqual(run.returncode, 2)
            self.assertIn("normalized example text", run.stderr)
            self.assertNotIn("private", run.stderr)
        items[2]["text"] = "unrelated"
        self.assertEqual(eval_module.normalized_split_overlap(items)["cross_split_groups"], 0)
        with patch.object(eval_module.subprocess, "run", return_value=response):
            result = eval_module.evaluate("cli", corpus, "holdout", reject_normalized_overlap=True)
        self.assertEqual(result["normalized_split_overlap"]["cross_split_groups"], 0)

    def test_overlap_curation_cli_lists_only_cross_split_ids_without_evaluator(self):
        corpus = {"version": 1, "examples": [
            {"id": "dev-a", "split": "development", "text": "Private Café", "expected": "passed"},
            {"id": "dev-b", "split": "development", "text": "  PRIVATE CAFÉ ", "expected": "failed"},
            {"id": "hold-a", "split": "holdout", "text": "private cafe\u0301", "expected": "passed", "metadata": {"secret": "value"}},
            {"id": "hold-b", "split": "holdout", "text": "different private text", "expected": "passed"},
        ]}
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "corpus.json"
            path.write_text(json.dumps(corpus), encoding="utf-8")
            command = [sys.executable, str(Path(__file__).with_name("evaluate-content-gates.py")),
                       str(path), "--list-normalized-overlaps"]
            result = subprocess.run(command, text=True, capture_output=True, check=False)
            self.assertEqual(result.returncode, 0, result.stderr)
            report = json.loads(result.stdout)
            self.assertEqual(report["groups"], [{"development": ["dev-a", "dev-b"], "holdout": ["hold-a"]}])
            self.assertEqual(report["cross_split_groups"], 1)
            self.assertNotIn("Private", result.stdout)
            self.assertNotIn("secret", result.stdout)
            self.assertNotIn("hold-b", result.stdout)
            strict = subprocess.run(command + ["--reject-normalized-overlap"], text=True, capture_output=True, check=False)
            self.assertEqual(strict.returncode, 1)
            self.assertEqual(json.loads(strict.stdout), report)
            self.assertNotIn("dev-a", strict.stderr)
            incompatible = subprocess.run(command + ["--binary", "cli"], text=True, capture_output=True, check=False)
            self.assertEqual(incompatible.returncode, 2)
            corpus["examples"][2]["text"] = "unrelated"
            path.write_text(json.dumps(corpus), encoding="utf-8")
            clean = subprocess.run(command + ["--reject-normalized-overlap"], text=True, capture_output=True, check=False)
            self.assertEqual(clean.returncode, 0)
            self.assertEqual(json.loads(clean.stdout)["groups"], [])

    def test_strata_metrics_separate_reviewed_and_unlabeled_examples(self):
        reviewed = {"reviewer": "r", "method": "manual", "text_sha256": hashlib.sha256(b"private one").hexdigest(), "expected": "failed"}
        items = [
            {"id": "a", "split": "holdout", "text": "private one", "expected": "failed", "strata": {"language": "fr", "type": "article"}, "review_status": "reviewed", "review": reviewed},
            {"id": "b", "split": "holdout", "text": "private two", "expected": "passed", "strata": {"language": "fr"}},
            {"id": "c", "split": "holdout", "text": "private three", "expected": "failed", "strata": {"language": "en"}},
            {"id": "d", "split": "holdout", "text": "private four", "expected": "passed"},
        ]
        corpus = {"version": 1, "preset": "x", "gate_id": "g", "examples": items}
        results = [SimpleNamespace(returncode=0, stdout=json.dumps({"gates": [{"gate_id": "g", "status": status}]})) for status in ("failed", "failed", "not_checked", "passed")]
        with patch.object(eval_module.subprocess, "run", side_effect=results):
            result = eval_module.evaluate("cli", corpus, "holdout")
        french = result["strata"]["language"]["groups"]["fr"]
        self.assertEqual(french["metrics"]["precision"], .5)
        self.assertEqual(french["reviewed_metrics"]["precision"], 1)
        self.assertEqual(french["reviewed_metrics"]["examples"], 1)
        self.assertEqual(result["strata"]["language"]["unlabeled_examples"], 1)
        self.assertEqual(result["strata"]["type"]["unlabeled_examples"], 3)
        self.assertEqual(result["strata"]["type"]["unlabeled_reviewed_examples"], 0)
        self.assertEqual(result["strata"]["language"]["groups"]["en"]["metrics"]["unchecked_rate"], 1)
        self.assertNotIn("private", json.dumps(result))
        for invalid in [{"language": "private text"}, {"language": ""}, {"language": 2}, {str(i): "x" for i in range(9)}]:
            items[0]["strata"] = invalid
            with self.assertRaisesRegex(ValueError, "strata"):
                eval_module.validate_corpus(corpus)

    def test_reviewed_metrics_separate_policy_and_input_bindings(self):
        policy = {"name": "test", "gates": []}
        fingerprint = {"version": 1, "sha256": eval_module.typed_policy_hash(policy)}
        def item(i, policy_value=None, binding=None):
            text = f"private {i}"
            review = {"reviewer": "r", "method": "manual", "text_sha256": hashlib.sha256(text.encode()).hexdigest(), "expected": "passed", "input_format": "text"}
            if policy_value is not None:
                review["resolved_policy_fingerprint"] = policy_value
            if binding is not None:
                review["report_binding"] = binding
            return {"id": str(i), "split": "holdout", "text": text, "expected": "passed", "review_status": "reviewed", "review": review}
        items = [item(1, fingerprint, "verified"), item(2, {"version": 1, "sha256": "0" * 64}, "verified"), item(3), item(4, fingerprint, "unverified"), item(5, fingerprint, "verified"), item(6, fingerprint, "verified"), item(7, fingerprint, "verified")]
        del items[5]["review"]["input_format"]
        corpus = {"version": 1, "preset": "x", "gate_id": "g", "examples": items}
        def response(i, with_fingerprint=True, with_format=True):
            report = {"gates": [{"gate_id": "g", "status": "passed"}], "input_fingerprint": {"version": 1, "text_sha256": hashlib.sha256(f"private {i}".encode()).hexdigest(), "metadata_sha256": None}}
            if with_fingerprint:
                report["resolved_policy_fingerprint"] = fingerprint
            if with_format:
                report["input_format"] = "text"
            return SimpleNamespace(returncode=0, stdout=json.dumps(report))
        with patch.object(eval_module.subprocess, "run", side_effect=[response(1), response(2), response(3), response(4), response(5, False), response(6), response(7, with_format=False)]):
            result = eval_module.evaluate("cli", corpus, "holdout")
        self.assertEqual(result["review_policy_binding_counts"], {"matching": 1, "different": 1, "unbound": 1, "unverified_input": 1, "unverified_run": 1, "unverified_format": 2})
        self.assertEqual(result["policy_bound_reviewed_metrics"]["examples"], 1)
        self.assertEqual(result["reviewed_metrics"]["examples"], 7)
        self.assertNotIn("private", json.dumps(result))
        items[0]["review"]["resolved_policy_fingerprint"] = {"version": 1, "sha256": "bad"}
        with self.assertRaisesRegex(ValueError, "policy fingerprint"):
            eval_module.validate_corpus(corpus)
        items[0]["review"]["resolved_policy_fingerprint"] = fingerprint
        items[0]["review"]["report_binding"] = []
        with self.assertRaisesRegex(ValueError, "report binding"):
            eval_module.validate_corpus(corpus)

    def test_evaluation_rejects_mismatched_input_fingerprints(self):
        item = {"id": "x", "split": "holdout", "text": "body", "metadata": {"title": "t"}, "expected": "passed"}
        corpus = {"version": 1, "preset": "x", "gate_id": "g", "examples": [item]}
        valid = {"version": 1, "text_sha256": hashlib.sha256(b"body").hexdigest(), "metadata_sha256": eval_module.metadata_hash(item["metadata"])}
        for invalid in (None, {**valid, "text_sha256": "0" * 64}, {**valid, "metadata_sha256": None}, {"version": 1, "text_sha256": valid["text_sha256"]}):
            report = {"gates": [{"gate_id": "g", "status": "passed"}], "input_fingerprint": invalid}
            with patch.object(eval_module.subprocess, "run", return_value=SimpleNamespace(returncode=0, stdout=json.dumps(report))):
                with self.assertRaisesRegex(ValueError, "input fingerprint"):
                    eval_module.evaluate("cli", corpus, "holdout")

    def test_policy_hash_is_canonical_and_detects_changes(self):
        first = {"name": "Été", "gates": [{"id": "g", "min_words": 5}]}
        reordered = {"gates": [{"min_words": 5, "id": "g"}], "name": "Été"}
        changed = {"name": "Été", "gates": [{"id": "g", "min_words": 6}]}
        self.assertEqual(eval_module.policy_hash(first), eval_module.policy_hash(reordered))
        self.assertNotEqual(eval_module.policy_hash(first), eval_module.policy_hash(changed))
        self.assertNotEqual(eval_module.policy_hash(first), eval_module.policy_hash({"name": "Été", "gates": []}))

    def test_evaluation_reports_policy_and_rejects_mid_run_change(self):
        corpus = {"version": 1, "preset": "x", "gate_id": "g", "examples": [
            {"id": "a", "split": "holdout", "text": "a", "expected": "passed"}]}
        response = SimpleNamespace(returncode=0, stdout='{"gates":[{"gate_id":"g","status":"passed"}]}')
        first = {"name": "x", "gates": [{"id": "g", "min_words": 1}]}
        changed = {"name": "x", "gates": [{"id": "g", "min_words": 2}]}
        with patch.object(eval_module.subprocess, "run", return_value=response), \
             patch.object(eval_module, "resolve_policy", side_effect=[first, first]):
            metrics = eval_module.evaluate("cli", corpus, "holdout")
        self.assertEqual(metrics["resolved_policy_sha256"], eval_module.policy_hash(first))
        self.assertEqual(metrics["resolved_policy_hash_format"], "canonical-json-utf8-v1")
        with patch.object(eval_module.subprocess, "run", return_value=response), \
             patch.object(eval_module, "resolve_policy", side_effect=[first, changed]):
            with self.assertRaisesRegex(ValueError, "policy changed"):
                eval_module.evaluate("cli", corpus, "holdout")

    def test_review_policy_counts_and_mismatched_run(self):
        vector = {"z": [None, True, False, -2, 18446744073709551615, 1e-6, -0.0, "Été"], "a": {"x": []}}
        self.assertEqual(eval_module.typed_policy_hash(vector), "559524b71198cb4b0b14d0728e4f901dad0a00d9bf3bd8bcdee1ee0552189280")
        policy = {"name": "x", "gates": [{"id": "g", "threshold": 0.000001}]}
        digest = eval_module.typed_policy_hash(policy)
        self.assertEqual(digest, eval_module.typed_policy_hash({"gates": [{"threshold": 0.000001, "id": "g"}], "name": "x"}))
        self.assertNotEqual(digest, eval_module.typed_policy_hash({"name": "x", "gates": [{"id": "g", "threshold": 1}]}))
        items = [{"id": str(i), "split": "holdout", "text": str(i), "expected": "passed"} for i in range(3)]
        corpus = {"version": 1, "preset": "x", "gate_id": "g", "examples": items}
        def event(item):
            return {"example_id": item["id"], "text_sha256": hashlib.sha256(item["text"].encode()).hexdigest(), "model_status": "passed", "reviewer_status": "passed", "reviewer": "r", "method": "manual"}
        events = [event(item) for item in items]
        events[0]["resolved_policy_fingerprint"] = {"version": 1, "sha256": digest}
        events[1]["resolved_policy_fingerprint"] = {"version": 1, "sha256": "0" * 64}
        log = {"version": 1, "gate_id": "g", "events": events}
        metrics = eval_module.aggregate_review_events(corpus, "holdout", log, digest)
        self.assertEqual(metrics["policy_binding_counts"], {"matching": 1, "different": 1, "unbound": 1})
        self.assertEqual(metrics["policy_decisions"]["matching"]["agreed"], 1)
        response = SimpleNamespace(returncode=0, stdout=json.dumps({"gates": [{"gate_id": "g", "status": "passed"}], "resolved_policy_fingerprint": events[1]["resolved_policy_fingerprint"]}))
        with patch.object(eval_module, "resolve_policy", return_value=policy), patch.object(eval_module.subprocess, "run", return_value=response):
            with self.assertRaisesRegex(ValueError, "report policy differs"):
                eval_module.evaluate("cli", corpus, "holdout")
        events[0]["resolved_policy_fingerprint"]["sha256"] = "broken"
        with self.assertRaisesRegex(ValueError, "invalid policy"):
            eval_module.aggregate_review_events(corpus, "holdout", log, digest)

    def test_policy_resolution_uses_cli_and_validates_output(self):
        self.policy_patch.stop()
        response = SimpleNamespace(returncode=0, stdout='{"name":"x","gates":[]}')
        with patch.object(eval_module.subprocess, "run", return_value=response) as run:
            self.assertEqual(eval_module.resolve_policy("cli", "x", "x=/tmp/preset"), {"name": "x", "gates": []})
            self.assertEqual(run.call_args.args[0], ["cli", "content", "--preset", "x", "--format", "json", "--explain", "--preset-source", "x=/tmp/preset"])
        for response in (SimpleNamespace(returncode=1, stdout=""), SimpleNamespace(returncode=0, stdout="not json"), SimpleNamespace(returncode=0, stdout="{}")):
            with patch.object(eval_module.subprocess, "run", return_value=response):
                with self.assertRaises(ValueError):
                    eval_module.resolve_policy("cli", "x")

    def test_example_metadata_is_isolated_and_reviews_bind_it(self):
        items = [
            {"id": "a", "split": "holdout", "text": "one", "metadata": {"titre": "Été", "lang": "fr"}, "expected": "passed"},
            {"id": "b", "split": "holdout", "text": "two", "expected": "not_checked"},
            {"id": "c", "split": "holdout", "text": "three", "metadata": {}, "expected": "failed"},
        ]
        corpus = {"version": 1, "preset": "x", "gate_id": "g", "examples": items}
        observed = []
        def run(arguments, **_):
            observed.append(json.loads(Path(arguments[arguments.index("--metadata") + 1]).read_text()) if "--metadata" in arguments else None)
            status = ("passed", "not_checked", "failed")[len(observed) - 1]
            return SimpleNamespace(returncode=0, stdout=json.dumps({"gates": [{"gate_id": "g", "status": status}]}))
        with patch.object(eval_module.subprocess, "run", side_effect=run):
            eval_module.evaluate("cli", corpus, "holdout")
        self.assertEqual(observed, [items[0]["metadata"], None, {}])
        digest = eval_module.metadata_hash(items[0]["metadata"])
        self.assertEqual(digest, "c2dd6ca92cc1c5c1a1208812e55ddfac14cbdbcb54ef0f9441d0deb31e3d541e")
        event = {"example_id": "a", "text_sha256": hashlib.sha256(b"one").hexdigest(), "metadata_sha256": digest,
                 "model_status": "passed", "reviewer_status": "passed", "reviewer": "r", "method": "manual"}
        log = {"version": 1, "gate_id": "g", "events": [event]}
        self.assertEqual(eval_module.aggregate_review_events(corpus, "holdout", log)["events"], 1)
        items[0]["metadata"]["lang"] = "en"
        with self.assertRaisesRegex(ValueError, "metadata"):
            eval_module.aggregate_review_events(corpus, "holdout", log)
        items[0]["metadata"] = {"lang": 1}
        with self.assertRaisesRegex(ValueError, "string"):
            eval_module.validate_corpus(corpus)

    def test_metrics_include_unchecked_without_counting_it_as_a_pass(self):
        corpus = {"version": 1, "preset": "x", "gate_id": "g", "examples": [
            {"id": "a", "split": "holdout", "text": "a", "expected": "failed", "review_status": "reviewed", "review": {"reviewer": "reviewer-1", "method": "manual", "text_sha256": hashlib.sha256(b"a").hexdigest(), "expected": "failed"}},
            {"id": "b", "split": "holdout", "text": "b", "expected": "passed"},
            {"id": "c", "split": "holdout", "text": "c", "expected": "failed"},
        ]}
        results = [SimpleNamespace(returncode=0, stdout=json.dumps({"gates": [{"gate_id": "g", "status": status}]})) for status in ("failed", "failed", "not_checked")]
        with patch.object(eval_module.subprocess, "run", side_effect=results):
            report = eval_module.evaluate("cli", corpus, "holdout")
        self.assertEqual(report["counts"]["true_positive"], 1)
        self.assertEqual(report["counts"]["false_positive"], 1)
        self.assertEqual(report["counts"]["not_checked"], 1)
        self.assertEqual(report["precision"], 0.5)
        self.assertEqual(report["recall"], 1)
        self.assertEqual(report["unchecked_rate"], 1 / 3)
        self.assertEqual(report["reviewed_examples"], 1)
        self.assertEqual(report["reviewed_metrics"]["examples"], 1)
        self.assertEqual(report["reviewed_metrics"]["counts"]["true_positive"], 1)
        self.assertEqual(report["reviewed_metrics"]["counts"]["false_positive"], 0)
        self.assertEqual(report["reviewed_metrics"]["precision"], 1)
        self.assertEqual(report["reviewed_metrics"]["recall"], 1)
        self.assertEqual(report["reviewed_metrics"]["unchecked_rate"], 0)

    def test_expected_not_checked_is_separate_from_an_unexpected_one(self):
        corpus = {"version": 1, "preset": "x", "gate_id": "g", "examples": [
            {"id": "a", "split": "holdout", "text": "a", "expected": "not_checked"},
            {"id": "b", "split": "holdout", "text": "b", "expected": "not_checked"},
            {"id": "c", "split": "holdout", "text": "c", "expected": "passed"},
        ]}
        results = [SimpleNamespace(returncode=2, stdout=json.dumps({"gates": [{"gate_id": "g", "status": status}]})) for status in ("not_checked", "passed", "not_checked")]
        with patch.object(eval_module.subprocess, "run", side_effect=results):
            result = eval_module.evaluate("cli", corpus, "holdout")
            counts = result["counts"]
        self.assertEqual(counts["expected_not_checked"], 1)
        self.assertEqual(counts["missed_not_checked"], 1)
        self.assertEqual(counts["not_checked"], 1)
        self.assertEqual(result["unchecked_rate"], 1 / 3)
        self.assertEqual(result["actual_unchecked_rate"], 2 / 3)
        self.assertIsNone(result["reviewed_metrics"]["actual_unchecked_rate"])

    def test_synthetic_fixture_rejects_declared_review(self):
        corpus = {"version": 1, "fixture_kind": "synthetic_regression", "examples": [
            {"id": "a", "split": "holdout", "text": "a", "expected": "passed", "review_status": "reviewed",
             "review": {"reviewer": "reviewer-1", "method": "manual"}},
        ]}
        with self.assertRaisesRegex(ValueError, "synthetic"):
            eval_module.validate_corpus(corpus)

    def test_evidence_references_bind_review_and_run_fingerprints(self):
        text = "draft"
        item = {"id": "a", "split": "holdout", "text": text, "expected": "passed", "review_status": "reviewed",
                "review": {"reviewer": "r", "method": "manual", "text_sha256": hashlib.sha256(text.encode()).hexdigest(), "expected": "passed"}}
        corpus = {"version": 1, "preset": "x", "gate_id": "g", "evidence_sources": {"prior": "secret"}, "examples": [item]}
        digest = eval_module.evidence_hash(corpus)
        report = {"gates": [{"gate_id": "g", "status": "passed"}], "input_fingerprint": {"version": 1,
                  "text_sha256": hashlib.sha256(text.encode()).hexdigest(), "metadata_sha256": None, "evidence_sources_sha256": digest}}
        def run():
            with patch.object(eval_module.subprocess, "run", return_value=SimpleNamespace(returncode=0, stdout=json.dumps(report))):
                return eval_module.evaluate("cli", corpus, "holdout")
        self.assertEqual(run()["unbound_reviewed_examples"], 1)
        item["review"]["evidence_sources_sha256"] = digest
        self.assertEqual(run()["reviewed_examples"], 1)
        report["input_fingerprint"]["evidence_sources_sha256"] = "0" * 64
        with self.assertRaisesRegex(ValueError, "evidence sources"):
            run()
        report["input_fingerprint"]["evidence_sources_sha256"] = digest
        corpus["evidence_sources"]["prior"] = "changed"
        with self.assertRaisesRegex(ValueError, "evidence sources"):
            run()
        self.assertEqual(eval_module.evidence_hash({"evidence_sources": {"z": "2", "a": "1"}}),
                         eval_module.evidence_hash({"evidence_sources": {"a": "1", "z": "2"}}))

    def test_legacy_historical_review_with_references_is_explicitly_unverified(self):
        text = "draft"
        corpus = {"version": 1, "preset": "x", "gate_id": "g", "evidence_sources": {"prior": "reference"},
                  "examples": [{"id": "a", "split": "holdout", "text": text, "expected": "passed"}]}
        event = {"example_id": "a", "reviewer": "r", "method": "manual", "model_status": "passed", "reviewer_status": "passed",
                 "text_sha256": hashlib.sha256(text.encode()).hexdigest(), "report_binding": "verified",
                 "report_binding_scope": "text_and_metadata", "resolved_policy_fingerprint": {"version": 1, "sha256": "a" * 64}}
        log = {"version": 1, "gate_id": "g", "events": [event]}
        metrics = eval_module.aggregate_review_events(corpus, "holdout", log, "a" * 64)
        self.assertEqual(metrics["report_binding_counts"], {"verified": 0, "unverified": 1})
        self.assertEqual(metrics["policy_binding_counts"]["unbound"], 1)
        event["evidence_sources_sha256"] = eval_module.evidence_hash(corpus)
        metrics = eval_module.aggregate_review_events(corpus, "holdout", log, "a" * 64)
        self.assertEqual(metrics["report_binding_counts"]["verified"], 1)
        self.assertEqual(metrics["policy_binding_counts"]["matching"], 1)

    def test_example_reference_overrides_are_independent_and_bound(self):
        corpus = {"version": 1, "preset": "x", "gate_id": "g", "evidence_sources": {"prior": "shared"},
                  "examples": [
                      {"id": "a", "split": "holdout", "text": "same", "expected": "passed"},
                      {"id": "b", "split": "holdout", "text": "same", "expected": "passed", "evidence_sources": {"prior": "second"}},
                      {"id": "c", "split": "holdout", "text": "same", "expected": "passed", "evidence_sources": {}},
                  ]}
        seen = []
        def run(arguments, **_):
            values = [Path(arguments[index + 1].split("=", 1)[1]).read_text(encoding="utf-8")
                      for index, argument in enumerate(arguments) if argument == "--evidence-source"]
            seen.append(values)
            digest = eval_module.evidence_hash(corpus, corpus["examples"][len(seen) - 1])
            report = {"gates": [{"gate_id": "g", "status": "passed"}],
                      "input_fingerprint": {"version": 1, "text_sha256": hashlib.sha256(b"same").hexdigest(),
                                            "metadata_sha256": None, "evidence_sources_sha256": digest}}
            return SimpleNamespace(returncode=0, stdout=json.dumps(report))
        with patch.object(eval_module.subprocess, "run", side_effect=run):
            result = eval_module.evaluate("cli", corpus, "holdout")
        self.assertEqual(seen, [["shared"], ["second"], []])
        self.assertEqual(result["input_multiplicity"]["unique_input_examples"], 3)
        self.assertNotIn("second", json.dumps(result))
        item = corpus["examples"][1]
        item["review_status"] = "reviewed"
        item["review"] = {"reviewer": "person", "method": "manual", "expected": "passed",
                          "text_sha256": hashlib.sha256(b"same").hexdigest(),
                          "evidence_sources_sha256": eval_module.evidence_hash(corpus, item)}
        item["evidence_sources"]["prior"] = "changed"
        with self.assertRaisesRegex(ValueError, "evidence sources"):
            eval_module.review_is_bound(item, corpus=corpus)
        item["evidence_sources"] = []
        with self.assertRaisesRegex(ValueError, "evidence sources"):
            eval_module.validate_corpus(corpus)

    def test_evidence_sources_reach_the_cli_as_local_files(self):
        corpus = {"version": 1, "preset": "x", "gate_id": "g", "evidence_sources": {"s": "snapshot"}, "examples": [
            {"id": "a", "split": "holdout", "text": "a", "expected": "passed"},
        ]}
        seen = []
        def run(arguments, **_):
            seen.append(Path(arguments[arguments.index("--evidence-source") + 1].split("=", 1)[1]).read_text(encoding="utf-8"))
            return SimpleNamespace(returncode=0, stdout='{"gates":[{"gate_id":"g","status":"passed"}]}')
        with patch.object(eval_module.subprocess, "run", side_effect=run):
            eval_module.evaluate("cli", corpus, "holdout")
        self.assertEqual(seen, ["snapshot"])

    def test_reviewed_metrics_are_null_without_reviewed_examples(self):
        corpus = {"version": 1, "preset": "x", "gate_id": "g", "examples": [
            {"id": "a", "split": "holdout", "text": "a", "expected": "passed"},
        ]}
        result = SimpleNamespace(returncode=0, stdout='{"gates":[{"gate_id":"g","status":"passed"}]}')
        with patch.object(eval_module.subprocess, "run", return_value=result):
            metrics = eval_module.evaluate("cli", corpus, "holdout")["reviewed_metrics"]
        self.assertEqual(metrics["examples"], 0)
        self.assertIsNone(metrics["precision"])
        self.assertIsNone(metrics["recall"])
        self.assertIsNone(metrics["unchecked_rate"])

    def test_reviewed_metrics_require_current_bound_text_metadata_and_label(self):
        item = {"id": "a", "split": "holdout", "text": "abc", "metadata": {"title": "x"}, "expected": "passed",
                "review_status": "reviewed", "review": {"reviewer": "r", "method": "manual"}}
        corpus = {"version": 1, "preset": "x", "gate_id": "g", "examples": [item]}
        result = SimpleNamespace(returncode=0, stdout='{"gates":[{"gate_id":"g","status":"passed"}]}')
        with patch.object(eval_module.subprocess, "run", return_value=result):
            report = eval_module.evaluate("cli", corpus, "holdout")
            self.assertEqual(report["reviewed_examples"], 0)
            self.assertEqual(report["unbound_reviewed_examples"], 1)
            item["review"].update(text_sha256=hashlib.sha256(b"abc").hexdigest(),
                                  metadata_sha256=eval_module.metadata_hash(item["metadata"]), expected="passed")
            report = eval_module.evaluate("cli", corpus, "holdout")
            self.assertEqual(report["reviewed_examples"], 1)
            self.assertEqual(report["unbound_reviewed_examples"], 0)
            for field, value in (("text", "changed"), ("metadata", {"title": "changed"}), ("expected", "failed")):
                original = item[field]
                item[field] = value
                with self.assertRaisesRegex(ValueError, "review .* does not match"):
                    eval_module.evaluate("cli", corpus, "holdout")
                item[field] = original
            del item["metadata"]
            with self.assertRaisesRegex(ValueError, "metadata is absent"):
                eval_module.evaluate("cli", corpus, "holdout")

    def test_html_main_corpus_replays_and_requires_matching_report_scope(self):
        projection = {"format": "html", "scope": "main"}
        corpus = {"version": 1, "preset": "x", "gate_id": "g", "input_format": "html", "content_projection": projection,
                  "examples": [{"id": "a", "split": "holdout", "text": "<main>article</main>", "expected": "passed"}]}
        def run(arguments, **kwargs):
            self.assertEqual(arguments[arguments.index("--input-format") + 1], "html")
            self.assertEqual(arguments[arguments.index("--html-scope") + 1], "main")
            return SimpleNamespace(returncode=0, stdout=json.dumps({"gates": [{"gate_id":"g", "status":"passed"}], "content_projection": projection}))
        with patch.object(eval_module.subprocess, "run", side_effect=run):
            result = eval_module.evaluate("cli", corpus, "holdout")
        self.assertEqual(result["content_projection"], projection)
        self.assertEqual(result["counts"]["true_negative"], 1)
        with patch.object(eval_module.subprocess, "run", return_value=SimpleNamespace(returncode=0, stdout='{"gates":[{"gate_id":"g","status":"passed"}]}')):
            with self.assertRaisesRegex(ValueError, "projection"):
                eval_module.evaluate("cli", corpus, "holdout")
        for invalid in (None, {"format":"html", "scope":"document"}, {"format":"html", "scope":"main", "extra": 1}):
            corpus["content_projection"] = invalid
            with self.assertRaisesRegex(ValueError, "projection"):
                eval_module.validate_corpus(corpus)
        corpus["input_format"] = "text"
        corpus["content_projection"] = projection
        with self.assertRaisesRegex(ValueError, "projection"):
            eval_module.validate_corpus(corpus)

    def test_paragraph_text_corpus_replays_with_paragraph_adapter(self):
        corpus = {"version": 1, "preset": "x", "gate_id": "g", "input_format": "paragraph-text",
                  "examples": [{"id": "a", "split": "development", "text": "First.\n\nSecond.", "expected": "passed"}]}
        def run(arguments, **kwargs):
            self.assertEqual(arguments[arguments.index("--input-format") + 1], "paragraph-text")
            return SimpleNamespace(returncode=0, stdout='{"gates":[{"gate_id":"g","status":"passed"}]}')
        with patch.object(eval_module.subprocess, "run", side_effect=run):
            self.assertEqual(eval_module.evaluate("cli", corpus, "development")["counts"]["true_negative"], 1)
        corpus["content_projection"] = {"format": "html", "scope": "main"}
        with self.assertRaisesRegex(ValueError, "projection"):
            eval_module.validate_corpus(corpus)

    def test_adapter_corpus_checks_projected_text_and_replays_exact_json(self):
        raw = '{"schema":"aexeo.content-adapter/v1","text":"Café ","lists":[]}'
        corpus = {"version": 1, "preset": "x", "gate_id": "g", "input_format": "adapter-json",
                  "examples": [{"id": "a", "split": "development", "text": raw, "expected": "passed"}]}
        def run(arguments, **kwargs):
            self.assertEqual(arguments[arguments.index("--input-format") + 1], "adapter-json")
            self.assertEqual(kwargs["input"], raw)
            return SimpleNamespace(returncode=0, stdout='{"input_format":"adapter-json","gates":[{"gate_id":"g","status":"passed"}]}')
        with patch.object(eval_module.subprocess, "run", side_effect=run):
            self.assertEqual(eval_module.evaluate("cli", corpus, "development")["counts"]["true_negative"], 1)
        corpus["examples"].append({"id": "b", "split": "holdout", "text": '{"schema":"aexeo.content-adapter/v1","text":"Café ","lists":null}', "expected": "passed"})
        with self.assertRaisesRegex(ValueError, "multiple splits"):
            eval_module.validate_corpus(corpus)
        corpus["examples"][1]["text"] = '{"schema":"aexeo.content-adapter/v1","text":"cafe\\u0301"}'
        self.assertEqual(eval_module.normalized_split_overlap(corpus["examples"], input_format="adapter-json")["cross_split_groups"], 1)
        with self.assertRaisesRegex(ValueError, "normalized example text"):
            eval_module.evaluate("cli", corpus, "development", reject_normalized_overlap=True)
        for raw_invalid in ('{"schema":"aexeo.content-adapter/v1","text":null}',
                            '{"schema":"aexeo.content-adapter/v1","text":"a","text":"b"}',
                            '{"schema":"wrong","text":"a"}'):
            corpus["examples"][0]["text"] = raw_invalid
            with self.assertRaises(ValueError):
                eval_module.validate_corpus(corpus)

    def test_rejects_report_with_different_input_format(self):
        corpus = {"version": 1, "preset": "x", "gate_id": "g", "input_format": "paragraph-text",
                  "examples": [{"id": "a", "split": "development", "text": "First.\n\nSecond.", "expected": "passed"}]}
        report = {"input_format": "text", "gates": [{"gate_id": "g", "status": "passed"}]}
        with patch.object(eval_module.subprocess, "run", return_value=SimpleNamespace(returncode=0, stdout=json.dumps(report))):
            with self.assertRaisesRegex(ValueError, "input format"):
                eval_module.evaluate("cli", corpus, "development")

    def test_markdown_and_embedded_preset_reach_cli(self):
        corpus = {"version": 1, "preset": "custom", "preset_toml": "name='example'", "input_format": "markdown", "gate_id": "g", "examples": [
            {"id": "a", "split": "holdout", "text": "# heading", "expected": "passed"},
        ]}
        def run(arguments, **kwargs):
            self.assertEqual(arguments[arguments.index("--input-format") + 1], "markdown")
            source = arguments[arguments.index("--preset-source") + 1]
            name, filename = source.split("=", 1)
            self.assertEqual(name, "custom")
            self.assertEqual(Path(filename).read_text(), "name='example'")
            return SimpleNamespace(returncode=0, stdout='{"gates":[{"gate_id":"g","status":"passed"}]}')
        with patch.object(eval_module.subprocess, "run", side_effect=run):
            self.assertEqual(eval_module.evaluate("cli", corpus, "holdout")["counts"]["true_negative"], 1)

    def test_rejects_split_leakage_and_unsubstantiated_review_status(self):
        base = {"id": "dev", "split": "development", "text": "same text", "expected": "passed"}
        holdout = {"id": "test", "split": "holdout", "text": "same text", "expected": "passed"}
        corpus = {"version": 1, "preset": "x", "gate_id": "g", "examples": [base, holdout]}
        with self.assertRaisesRegex(ValueError, "multiple splits"):
            eval_module.evaluate("cli", corpus, "holdout")
        holdout["text"] = "different text"
        holdout["id"] = "dev"
        with self.assertRaisesRegex(ValueError, "unique across"):
            eval_module.evaluate("cli", corpus, "holdout")
        holdout["id"] = "test"
        holdout["review_status"] = "reviewed"
        with self.assertRaisesRegex(ValueError, "provenance"):
            eval_module.evaluate("cli", corpus, "holdout")
        holdout["review"] = {"reviewer": "reviewer-1", "method": "manual"}
        eval_module.validate_corpus(corpus)

    def test_source_groups_prevent_leakage_and_report_coverage_without_ids(self):
        examples = [
            {"id": "a", "split": "development", "text": "first excerpt", "expected": "passed", "source_group": "private-source"},
            {"id": "b", "split": "holdout", "text": "different excerpt", "expected": "passed", "source_group": "private-source"},
        ]
        corpus = {"version": 1, "preset": "x", "gate_id": "g", "examples": examples}
        with self.assertRaisesRegex(ValueError, "source group appears in multiple splits"):
            eval_module.validate_corpus(corpus)
        examples[1]["split"] = "development"
        examples.append({"id": "c", "split": "development", "text": "other", "expected": "passed"})
        response = SimpleNamespace(returncode=0, stdout='{"gates":[{"gate_id":"g","status":"passed"}]}')
        with patch.object(eval_module.subprocess, "run", return_value=response):
            metrics = eval_module.evaluate("cli", corpus, "development")
        self.assertEqual(metrics["source_group_coverage"], {"grouped_examples": 2, "ungrouped_examples": 1, "distinct_groups": 1})
        self.assertNotIn("private-source", json.dumps(metrics))
        for invalid in [None, "", " ", "é", "a/b", "a" * 129]:
            examples[0]["source_group"] = invalid
            with self.assertRaisesRegex(ValueError, "source_group"):
                eval_module.validate_corpus(corpus)

    def test_review_events_track_overrides_and_resolved_unchecked(self):
        items = [{"id": ident, "split": "holdout", "text": text, "expected": "passed"} for ident, text in [("a", "one"), ("b", "two"), ("c", "three")]]
        corpus = {"version": 1, "preset": "x", "gate_id": "g", "examples": items}
        def event(item, model, reviewer):
            return {"example_id": item["id"], "text_sha256": hashlib.sha256(item["text"].encode()).hexdigest(), "model_status": model, "reviewer_status": reviewer, "reviewer": "editor", "method": "manual"}
        log = {"version": 1, "gate_id": "g", "events": [event(items[0], "failed", "passed"), event(items[1], "not_checked", "failed"), event(items[2], "passed", "passed")]}
        log["events"][0]["report_binding"] = "verified"
        result = eval_module.aggregate_review_events(corpus, "holdout", log)
        self.assertEqual(result["report_binding_counts"], {"verified": 1, "unverified": 2})
        log["events"][0]["report_binding_scope"] = "text_and_metadata"
        eval_module.aggregate_review_events(corpus, "holdout", log)
        for invalid in ("none", None, "complete"):
            log["events"][0]["report_binding_scope"] = invalid
            with self.assertRaisesRegex(ValueError, "binding scope"):
                eval_module.aggregate_review_events(corpus, "holdout", log)
        del log["events"][0]["report_binding_scope"]
        self.assertEqual(result["counts"], {"agreed": 1, "overrides_to_pass": 1, "overrides_to_fail": 0, "resolved_unchecked": 1})
        self.assertEqual(result["override_rate"], 0.5)
        self.assertNotIn("editor", json.dumps(result))
        self.assertNotIn("one", json.dumps(result))
        response = SimpleNamespace(returncode=0, stdout='{"gates":[{"gate_id":"g","status":"passed"}]}')
        with patch.object(eval_module.subprocess, "run", return_value=response):
            report = eval_module.evaluate("cli", corpus, "holdout", log)
        self.assertEqual(report["historical_review_events"]["counts"], result["counts"])
        self.assertEqual(report["historical_review_events"]["policy_binding_counts"], {"matching": 0, "different": 0, "unbound": 3})
        log["events"][0]["text_sha256"] = "stale"
        with self.assertRaisesRegex(ValueError, "current example text"):
            eval_module.aggregate_review_events(corpus, "holdout", log)
        log["events"][0] = event(items[0], "failed", "passed")
        log["events"].append(log["events"][0])
        with self.assertRaisesRegex(ValueError, "duplicate"):
            eval_module.aggregate_review_events(corpus, "holdout", log)

    def test_cli_accepts_review_log_and_outputs_aggregate_only(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            item = {"id": "private-id", "split": "holdout", "text": "private text", "expected": "passed"}
            corpus = {"version": 1, "preset": "x", "gate_id": "g", "examples": [item]}
            event = {"example_id": item["id"], "text_sha256": hashlib.sha256(item["text"].encode()).hexdigest(), "model_status": "failed", "reviewer_status": "passed", "reviewer": "private reviewer", "method": "manual"}
            (root / "corpus.json").write_text(json.dumps(corpus))
            (root / "reviews.json").write_text(json.dumps({"version": 1, "gate_id": "g", "events": [event]}))
            binary = root / "cli"
            binary.write_text("#!/bin/sh\nprintf '%s\\n' '{\"gates\":[{\"gate_id\":\"g\",\"status\":\"passed\"}]}'\n")
            binary.chmod(0o700)
            output = subprocess.run([sys.executable, str(Path(eval_module.__file__)), str(root / "corpus.json"), "--binary", str(binary), "--review-events", str(root / "reviews.json")], text=True, capture_output=True, check=True)
            report = json.loads(output.stdout)
            self.assertEqual(report["historical_review_events"]["counts"]["overrides_to_pass"], 1)
            self.assertNotIn("private", output.stdout)
            self.assertEqual(output.stderr, "")
            second = dict(event, reviewer="another reviewer", reviewer_status="failed")
            (root / "reviews.json").write_text(json.dumps({"version": 2, "gate_id": "g", "events": [event, second]}))
            output = subprocess.run([sys.executable, str(Path(eval_module.__file__)), str(root / "corpus.json"), "--binary", str(binary), "--review-events", str(root / "reviews.json")], text=True, capture_output=True, check=True)
            historical = json.loads(output.stdout)["historical_review_events"]
            self.assertEqual((historical["events"], historical["reviewed_examples"], historical["disagreed_examples"]), (2, 1, 1))
            self.assertNotIn("private", output.stdout)
            self.assertNotIn("another reviewer", output.stdout)
            uncertain = dict(event, reviewer="third reviewer", reviewer_status="uncertain", model_status="not_checked")
            (root / "reviews.json").write_text(json.dumps({"version": 3, "gate_id": "g", "events": [event, second, uncertain]}))
            output = subprocess.run([sys.executable, str(Path(eval_module.__file__)), str(root / "corpus.json"), "--binary", str(binary), "--review-events", str(root / "reviews.json")], text=True, capture_output=True, check=True)
            historical = json.loads(output.stdout)["historical_review_events"]
            self.assertEqual((historical["events"], historical["reviewed_examples"], historical["disagreed_examples"], historical["uncertain_reviews"], historical["uncertain_examples"]), (3, 1, 1, 1, 1))
            self.assertEqual(historical["counts"]["resolved_unchecked"], 0)
            self.assertEqual(historical["policy_decisions"]["unbound"]["uncertain"], 1)
            self.assertNotIn("reviewer", output.stdout)

    def test_assert_regression_exits_on_unchecked_and_mismatches(self):
        for key in ("false_positive", "false_negative", "not_checked"):
            with self.subTest(key=key), tempfile.TemporaryDirectory() as directory:
                path = Path(directory) / "corpus.json"
                path.write_text("{}")
                counts = {"false_positive": 0, "false_negative": 0, "not_checked": 0}
                counts[key] = 1
                with patch.object(sys, "argv", ["evaluate", str(path), "--binary", "cli", "--assert-regression"]), \
                     patch.object(eval_module, "evaluate", return_value={"counts": counts}), \
                     contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                    with self.assertRaises(SystemExit) as result:
                        eval_module.main()
                    self.assertEqual(result.exception.code, 1)

    def test_rejects_duplicate_ids_and_invalid_gates(self):
        case = {"id": "a", "split": "holdout", "text": "a", "expected": "passed"}
        corpus = {"version": 1, "preset": "x", "gate_id": "g", "examples": [case, case]}
        with self.assertRaises(ValueError):
            eval_module.evaluate("cli", corpus, "holdout")
        corpus["examples"] = [case]
        with patch.object(eval_module.subprocess, "run", return_value=SimpleNamespace(returncode=0, stdout='{"gates":[]}')):
            with self.assertRaises(ValueError):
                eval_module.evaluate("cli", corpus, "holdout")


if __name__ == "__main__":
    unittest.main()
