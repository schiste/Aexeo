import hashlib
import importlib.util
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("content-review-note.py")
spec = importlib.util.spec_from_file_location("content_review_note", SCRIPT)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class FeedbackTests(unittest.TestCase):
    def setUp(self):
        self.text = "Private text\r\n"
        self.report = {"gates": [{"gate_id": "length", "status": "failed"}]}
        self.corpus = {"version": 1, "gate_id": "length", "examples": [
            {"id": "e1", "split": "development", "text": self.text, "expected": "passed"}]}

    def test_blind_reviews_bind_per_example_reference_overrides(self):
        self.corpus["evidence_sources"] = {"earlier": "shared"}
        self.corpus["examples"][0]["evidence_sources"] = {"earlier": "private original"}
        packet = module.blind_packet(self.corpus, "development", "Compare the draft with its prior version")
        self.assertEqual(packet["examples"][0]["evidence_sources"], {"earlier": "private original"})
        packet["examples"][0]["human_status"] = "passed"
        bound, _, _ = module.bind_blind_reviews(self.corpus, packet, "person", "manual")
        item = bound["examples"][0]
        self.assertEqual(item["review"]["evidence_sources_sha256"], module._corpus_module().evidence_hash(bound, item))
        log = module.combine_blind_reviews(self.corpus, [(packet, "person", "manual")])
        self.assertNotIn("private original", json.dumps(log))
        self.corpus["examples"][0]["evidence_sources"]["earlier"] = "modified"
        with self.assertRaisesRegex(ValueError, "evidence sources"):
            module.bind_blind_reviews(self.corpus, packet, "person", "manual")
        with self.assertRaisesRegex(ValueError, "evidence sources"):
            module._corpus_module().aggregate_review_events(self.corpus, "development", log)

    def test_reference_fingerprints_follow_notes_and_blind_reviews(self):
        sources = {"earlier": "Texte privé", "other": "snapshot"}
        self.corpus["evidence_sources"] = sources
        digest = module._corpus_module().evidence_hash(self.corpus)
        self.report["input_fingerprint"] = {"version": 1, "text_sha256": hashlib.sha256(self.text.encode()).hexdigest(),
                                            "metadata_sha256": None, "evidence_sources_sha256": digest}
        note = module.capture(self.text, self.report, "length", "e1", "passed", "person", "manual", evidence_sources=sources)
        event = module.export_review(self.corpus, note)["events"][0]
        self.assertEqual(event["evidence_sources_sha256"], digest)
        self.assertNotIn("Texte privé", json.dumps(event))
        bound = module.bind_review(self.corpus, note)
        self.assertEqual(bound["examples"][0]["review"]["evidence_sources_sha256"], digest)
        packet = module.blind_packet(self.corpus, "development", "Check the draft against its prior version")
        self.assertEqual(packet["evidence_sources"], sources)
        packet["examples"][0]["human_status"] = "passed"
        blind, _, _ = module.bind_blind_reviews(self.corpus, packet, "person", "manual")
        self.assertEqual(blind["examples"][0]["review"]["evidence_sources_sha256"], digest)
        log = module.combine_blind_reviews(self.corpus, [(packet, "person", "manual")])
        self.assertEqual(log["events"][0]["evidence_sources_sha256"], digest)
        self.assertNotIn("Texte privé", json.dumps(log))
        self.corpus["evidence_sources"]["earlier"] = "changed"
        for action in (lambda: module.export_review(self.corpus, note),
                       lambda: module.bind_blind_reviews(self.corpus, packet, "person", "manual"),
                       lambda: module._corpus_module().aggregate_review_events(self.corpus, "development", log)):
            with self.assertRaisesRegex(ValueError, "evidence sources"):
                action()
        with self.assertRaisesRegex(ValueError, "evidence sources"):
            module.capture(self.text, self.report, "length", "e1", evidence_sources=self.corpus["evidence_sources"])

    def test_report_format_is_preserved_and_rejects_corpus_mismatch(self):
        self.report["input_format"] = "paragraph-text"
        self.corpus["input_format"] = "paragraph-text"
        note = module.capture(self.text, self.report, "length", "e1", "passed", "person", "manual")
        event = module.export_review(self.corpus, note)["events"][0]
        self.assertEqual(event["input_format"], "paragraph-text")
        bound = module.bind_review(self.corpus, note)
        self.assertEqual(bound["examples"][0]["review"]["input_format"], "paragraph-text")
        self.corpus["input_format"] = "markdown"
        with self.assertRaisesRegex(ValueError, "input format"):
            module.export_review(self.corpus, note)
        self.corpus["input_format"] = "paragraph-text"
        event["input_format"] = "text"
        with self.assertRaisesRegex(ValueError, "input format"):
            module._corpus_module().aggregate_review_events(self.corpus, "development", {"version": 1, "gate_id": "length", "events": [event]})
        self.report["input_format"] = None
        with self.assertRaisesRegex(ValueError, "input format"):
            module.capture(self.text, self.report, "length", "e1")

    def test_adapter_feedback_is_bound_to_exact_json_and_format(self):
        self.text = '{"schema":"aexeo.content-adapter/v1","text":"Hello","lists":[]}'
        self.corpus["examples"][0]["text"] = self.text
        self.report["input_format"] = self.corpus["input_format"] = "adapter-json"
        self.report["input_fingerprint"] = {"version": 1, "text_sha256": hashlib.sha256(self.text.encode()).hexdigest(), "metadata_sha256": None}
        note = module.capture(self.text, self.report, "length", "e1", "passed", "person", "manual")
        self.assertEqual(note["report_binding"], "verified")
        self.assertEqual(module.export_review(self.corpus, note)["events"][0]["input_format"], "adapter-json")
        unbound = dict(note)
        del unbound["input_format"]
        with self.assertRaisesRegex(ValueError, "input format"):
            module.export_review(self.corpus, unbound)
        self.corpus["examples"][0]["text"] = self.text.replace('"lists":[]', '"lists":null')
        with self.assertRaisesRegex(ValueError, "text"):
            module.export_review(self.corpus, note)

    def test_adapter_blind_packet_preserves_and_requires_format(self):
        self.corpus["input_format"] = "adapter-json"
        self.corpus["examples"][0]["text"] = '{"schema":"aexeo.content-adapter/v1","text":"Hello"}'
        packet = module.blind_packet(self.corpus, "development", "Review the content.")
        packet["examples"][0]["human_status"] = "passed"
        self.assertEqual(packet["input_format"], "adapter-json")
        bound, _, _ = module.bind_blind_reviews(self.corpus, packet, "person", "manual")
        self.assertEqual(bound["examples"][0]["review"]["input_format"], "adapter-json")
        self.assertEqual(module.combine_blind_reviews(self.corpus, [(packet, "person", "manual")])["events"][0]["input_format"], "adapter-json")
        del packet["input_format"]
        with self.assertRaisesRegex(ValueError, "input format"):
            module.bind_blind_reviews(self.corpus, packet, "person", "manual")
        packet["input_format"] = "text"
        with self.assertRaisesRegex(ValueError, "input format"):
            module.combine_blind_reviews(self.corpus, [(packet, "person", "manual")])

    def test_projection_is_preserved_and_cannot_be_exported_as_raw_text(self):
        self.report["content_projection"] = {"format": "html", "scope": "main"}
        note = module.capture(self.text, self.report, "length", "e1", "passed", "person", "manual")
        self.assertEqual(note["content_projection"], self.report["content_projection"])
        with self.assertRaisesRegex(ValueError, "projection"):
            module.export_review(self.corpus, note)
        for projection in (None, {"format": "html", "scope": "other"}, {"format": "html", "scope": "main", "extra": 1}):
            self.report["content_projection"] = projection
            with self.assertRaisesRegex(ValueError, "projection"):
                module.capture(self.text, self.report, "length", "e1")

    def test_scoped_feedback_and_blind_reviews_require_matching_projection(self):
        projection = {"format":"html", "scope":"main"}
        self.corpus["input_format"] = "html"
        self.corpus["content_projection"] = projection
        self.report["content_projection"] = projection
        note = module.capture(self.text, self.report, "length", "e1", "passed", "person", "manual")
        event = module.export_review(self.corpus, note)["events"][0]
        self.assertEqual(event["content_projection"], projection)
        bound = module.bind_review(self.corpus, note)
        self.assertEqual(bound["examples"][0]["review"]["content_projection"], projection)
        packet = module.blind_packet(self.corpus, "development", "Review only the main element.")
        self.assertEqual(packet["content_projection"], projection)
        packet["examples"][0]["human_status"] = "passed"
        blind, _, _ = module.bind_blind_reviews(self.corpus, packet, "person", "manual")
        self.assertEqual(blind["examples"][0]["review"]["content_projection"], projection)
        log = module.combine_blind_reviews(self.corpus, [(packet, "person", "manual")])
        self.assertEqual(log["events"][0]["content_projection"], projection)
        del log["events"][0]["content_projection"]
        with self.assertRaisesRegex(ValueError, "projection"):
            module._corpus_module().aggregate_review_events(self.corpus, "development", log)
        del bound["examples"][0]["review"]["content_projection"]
        with self.assertRaisesRegex(ValueError, "projection"):
            module._corpus_module().validate_corpus(bound)
        del packet["content_projection"]
        with self.assertRaisesRegex(ValueError, "projection"):
            module.bind_blind_reviews(self.corpus, packet, "person", "manual")
        del note["content_projection"]
        with self.assertRaisesRegex(ValueError, "projection"):
            module.export_review(self.corpus, note)

    def test_combines_blind_opinions_without_fabricating_model_verdicts(self):
        self.corpus["examples"][0]["metadata"] = {"lang": "fr"}
        first = module.blind_packet(self.corpus, "development", "Assess length.")
        second = module.blind_packet(self.corpus, "development", "Assess length.")
        third = module.blind_packet(self.corpus, "development", "Assess length.")
        first["examples"][0]["human_status"] = "passed"
        second["examples"][0]["human_status"] = "failed"
        third["examples"][0]["human_status"] = "uncertain"
        log = module.combine_blind_reviews(self.corpus, [(first, "r1", "manual"), (second, "r2", "manual"), (third, "r3", "manual")])
        self.assertEqual(log["version"], 4)
        self.assertNotIn("model_status", json.dumps(log))
        self.assertNotIn(self.text, json.dumps(log))
        evaluation = module._corpus_module().aggregate_review_events(self.corpus, "development", log, "a" * 64)
        self.assertEqual(evaluation["events"], 3)
        self.assertEqual(evaluation["disagreed_examples"], 1)
        self.assertEqual(evaluation["multiple_reviewed_examples"], 1)
        self.assertEqual(evaluation["uncertain_reviews"], 1)
        self.assertFalse(evaluation["model_comparison_available"])
        self.assertIsNone(evaluation["override_rate"])
        self.assertIsNone(evaluation["counts"])
        self.assertEqual(module._corpus_module().aggregate_review_events(self.corpus, "holdout", log)["events"], 0)
        with self.assertRaisesRegex(ValueError, "duplicate"):
            module.combine_blind_reviews(self.corpus, [(first, "r1", "manual"), (second, " r1 ", "manual")])
        second["rubric"] = "Different rubric"
        with self.assertRaisesRegex(ValueError, "different rubrics"):
            module.combine_blind_reviews(self.corpus, [(first, "r1", "manual"), (second, "r2", "manual")])
        first["examples"][0]["metadata"]["lang"] = "en"
        with self.assertRaisesRegex(ValueError, "metadata"):
            module.combine_blind_reviews(self.corpus, [(first, "r1", "manual")])

    def test_combined_blind_cli_produces_private_log_and_aggregate_telemetry(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            corpus = base / "corpus.json"
            corpus.write_text(json.dumps(self.corpus))
            packet = module.blind_packet(self.corpus, "development", "Assess length.")
            packet["examples"][0]["human_status"] = "uncertain"
            path = base / "packet.json"
            path.write_text(json.dumps(packet))
            output = base / "log.json"
            command = [sys.executable, str(SCRIPT), "combine-blind-reviews", "--corpus", str(corpus), "--packet", str(path), "--reviewer", "person", "--method", "manual", "--output", str(output), "--telemetry"]
            process = subprocess.run(command, capture_output=True, text=True)
            self.assertEqual(process.returncode, 0, process.stderr)
            self.assertEqual(output.stat().st_mode & 0o777, 0o600)
            self.assertEqual(json.loads(output.read_text())["events"][0]["reviewer_status"], "uncertain")
            self.assertEqual(json.loads(process.stderr)["review_count"], 1)
            self.assertNotIn("person", process.stderr)
            self.assertNotIn("Private", process.stderr)
            self.assertNotEqual(subprocess.run(command, capture_output=True).returncode, 0)

    def test_blind_packet_hides_labels_and_binds_actual_reported_review(self):
        self.corpus["examples"][0]["metadata"] = {"title": "Private title"}
        self.corpus["examples"].append({"id": "e2", "split": "development", "text": "Other", "expected": "failed"})
        packet = module.blind_packet(self.corpus, "development", "Assess the length.")
        serialized = json.dumps(packet)
        self.assertNotIn('"expected"', serialized)
        self.assertNotIn('"split"', serialized)
        self.assertNotIn('"model_status"', serialized)
        packet["examples"][0]["human_status"] = "failed"
        packet["examples"][1]["human_status"] = "uncertain"
        with self.assertRaisesRegex(ValueError, "differs"):
            module.bind_blind_reviews(self.corpus, packet, "person", "blind manual")
        result, applied, uncertain = module.bind_blind_reviews(self.corpus, packet, "person", "blind manual", True)
        self.assertEqual((applied, uncertain), (1, 1))
        self.assertEqual(result["examples"][0]["review"]["previous_expected"], "passed")
        self.assertEqual(result["examples"][0]["expected"], "failed")
        self.assertEqual(result["examples"][1]["expected"], "failed")
        self.assertNotIn("review", self.corpus["examples"][0])
        self.assertNotIn("review", result["examples"][1])
        self.assertNotIn("model_status", result["examples"][0]["review"])
        evaluator = module._corpus_module()
        self.assertTrue(evaluator.review_is_bound(result["examples"][0]))

    def test_blind_packet_rejects_stale_duplicate_or_unattributed_review(self):
        self.corpus["examples"][0]["metadata"] = {"lang": "fr"}
        packet = module.blind_packet(self.corpus, "development", "Assess.")
        packet["examples"][0]["human_status"] = "passed"
        with self.assertRaisesRegex(ValueError, "provenance"):
            module.bind_blind_reviews(self.corpus, packet, "", "manual")
        packet["examples"][0]["metadata"]["lang"] = "en"
        with self.assertRaisesRegex(ValueError, "metadata"):
            module.bind_blind_reviews(self.corpus, packet, "r", "manual")
        packet = module.blind_packet(self.corpus, "development", "Assess.")
        packet["examples"][0]["human_status"] = "passed"
        packet["examples"].append(dict(packet["examples"][0]))
        with self.assertRaisesRegex(ValueError, "duplicate"):
            module.bind_blind_reviews(self.corpus, packet, "r", "manual")
        self.corpus["fixture_kind"] = "synthetic_regression"
        with self.assertRaisesRegex(ValueError, "synthetic"):
            module.blind_packet(self.corpus, "development", "Assess.")

    def test_blind_cli_uses_private_new_files_and_aggregate_telemetry(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            corpus = base / "corpus.json"
            rubric = base / "rubric.txt"
            packet = base / "packet.json"
            reviewed = base / "reviewed.json"
            corpus.write_text(json.dumps(self.corpus), encoding="utf-8")
            rubric.write_text("Assess length.", encoding="utf-8")
            create = subprocess.run([sys.executable, str(SCRIPT), "blind-packet", "--corpus", str(corpus), "--split", "development", "--rubric-file", str(rubric), "--output", str(packet), "--telemetry"], capture_output=True, text=True)
            self.assertEqual(create.returncode, 0, create.stderr)
            self.assertEqual(packet.stat().st_mode & 0o777, 0o600)
            data = json.loads(packet.read_text())
            data["examples"][0]["human_status"] = "passed"
            packet.write_text(json.dumps(data), encoding="utf-8")
            command = [sys.executable, str(SCRIPT), "bind-blind-reviews", "--corpus", str(corpus), "--packet", str(packet), "--reviewer", "person", "--method", "manual", "--output", str(reviewed), "--telemetry"]
            completed = subprocess.run(command, capture_output=True, text=True)
            self.assertEqual(completed.returncode, 0, completed.stderr)
            self.assertEqual(reviewed.stat().st_mode & 0o777, 0o600)
            self.assertEqual(json.loads(completed.stderr)["applied_count"], 1)
            self.assertNotIn("Private", completed.stderr)
            self.assertNotEqual(subprocess.run(command, capture_output=True).returncode, 0)

    def test_note_preserves_hash_not_content_and_exports_explicit_review(self):
        note = module.capture(self.text, self.report, "length", "e1", "passed", "reviewer-1", "manual")
        self.assertEqual(note["text_sha256"], hashlib.sha256(self.text.encode()).hexdigest())
        self.assertNotIn(self.text, json.dumps(note))
        note["reason"] = "private justification"
        exported = module.export_review(self.corpus, note)
        self.assertEqual(exported["events"][0]["reviewer_status"], "passed")
        self.assertEqual(exported["events"][0]["report_binding"], "unverified")
        self.assertEqual(exported["events"][0]["report_binding_scope"], "none")
        self.assertNotIn("private justification", json.dumps(exported))

    def test_report_fingerprint_rejects_stale_inputs_and_marks_legacy(self):
        self.assertEqual(module.capture(self.text, self.report, "length", "e1")["report_binding"], "unverified")
        self.report["input_fingerprint"] = {"version": 1, "text_sha256": hashlib.sha256(self.text.encode()).hexdigest(), "metadata_sha256": None}
        self.assertEqual(module.capture(self.text, self.report, "length", "e1")["report_binding"], "verified")
        note = module.capture(self.text, self.report, "length", "e1", "passed", "reviewer", "manual")
        self.assertEqual(note["report_binding_scope"], "text_and_metadata")
        event = module.export_review(self.corpus, note)["events"][0]
        self.assertEqual(event["report_binding_scope"], "text_and_metadata")
        bound = module.bind_review(self.corpus, note)
        self.assertEqual(bound["examples"][0]["review"]["report_binding_scope"], "text_and_metadata")
        bound["examples"][0]["review"]["report_binding_scope"] = "none"
        with self.assertRaisesRegex(ValueError, "binding scope"):
            module._corpus_module().validate_corpus(bound)
        for invalid in ("none", None, "complete"):
            note["report_binding_scope"] = invalid
            with self.assertRaisesRegex(ValueError, "binding scope"):
                module.export_review(self.corpus, note)
        with self.assertRaisesRegex(ValueError, "fingerprint"):
            module.capture(self.text + "changed", self.report, "length", "e1")
        with self.assertRaisesRegex(ValueError, "fingerprint"):
            module.capture(self.text, self.report, "length", "e1", metadata={"lang": "fr"})
        del self.report["input_fingerprint"]["metadata_sha256"]
        with self.assertRaisesRegex(ValueError, "fingerprint"):
            module.capture(self.text, self.report, "length", "e1")

    def test_policy_fingerprint_is_retained_in_export(self):
        fingerprint = {"version": 1, "sha256": "a" * 64}
        self.report["resolved_policy_fingerprint"] = fingerprint
        note = module.capture(self.text, self.report, "length", "e1", "passed", "r", "manual")
        self.assertEqual(module.export_review(self.corpus, note)["events"][0]["resolved_policy_fingerprint"], fingerprint)
        self.report["resolved_policy_fingerprint"] = {"version": 1, "sha256": "bad"}
        with self.assertRaisesRegex(ValueError, "invalid policy"):
            module.capture(self.text, self.report, "length", "e1")

    def test_metadata_is_bound_without_being_recorded(self):
        metadata = {"titre": "Été", "lang": "fr"}
        self.corpus["examples"][0]["metadata"] = metadata
        note = module.capture(self.text, self.report, "length", "e1", "passed", "r", "manual", metadata=metadata)
        self.assertEqual(note["metadata_sha256"], "c2dd6ca92cc1c5c1a1208812e55ddfac14cbdbcb54ef0f9441d0deb31e3d541e")
        self.assertNotIn("Été", json.dumps(note, ensure_ascii=False))
        self.assertEqual(module.export_review(self.corpus, note)["events"][0]["metadata_sha256"], note["metadata_sha256"])
        metadata["lang"] = "en"
        with self.assertRaisesRegex(ValueError, "metadata"):
            module.export_review(self.corpus, note)

    def test_bind_review_requires_matching_explicit_human_verdict_and_keeps_source(self):
        metadata = {"title": "Private title"}
        self.corpus["examples"][0]["metadata"] = metadata
        note = module.capture(self.text, self.report, "length", "e1", "passed", "r", "manual", metadata=metadata)
        bound = module.bind_review(self.corpus, note)
        self.assertNotIn("review_status", self.corpus["examples"][0])
        review = bound["examples"][0]["review"]
        self.assertEqual(review["text_sha256"], note["text_sha256"])
        self.assertEqual(review["metadata_sha256"], note["metadata_sha256"])
        self.assertEqual(review["expected"], "passed")
        self.assertNotIn("Private title", json.dumps(review))
        with self.assertRaisesRegex(ValueError, "already has a review"):
            module.bind_review(bound, note)
        note["human_status"] = "failed"
        with self.assertRaisesRegex(ValueError, "differs"):
            module.bind_review(self.corpus, note)
        note["human_status"] = "uncertain"
        with self.assertRaisesRegex(ValueError, "explicit human"):
            module.bind_review(self.corpus, note)
        note["human_status"] = "passed"
        self.corpus["examples"][0]["metadata"]["title"] = "Changed"
        with self.assertRaisesRegex(ValueError, "metadata"):
            module.bind_review(self.corpus, note)

    def test_bind_review_preserves_report_and_policy_provenance(self):
        fingerprint = {"version": 1, "sha256": "a" * 64}
        self.report["input_fingerprint"] = {"version": 1, "text_sha256": hashlib.sha256(self.text.encode()).hexdigest(), "metadata_sha256": None}
        self.report["resolved_policy_fingerprint"] = fingerprint
        note = module.capture(self.text, self.report, "length", "e1", "passed", "r", "manual")
        result = module.bind_review(self.corpus, note)
        review = result["examples"][0]["review"]
        self.assertEqual(review["report_binding"], "verified")
        self.assertEqual(review["resolved_policy_fingerprint"], fingerprint)
        fingerprint["sha256"] = "b" * 64
        self.assertEqual(review["resolved_policy_fingerprint"]["sha256"], "a" * 64)

    def test_bind_review_explicitly_resolves_conflict_without_changing_source(self):
        note = module.capture(self.text, self.report, "length", "e1", "failed", "editor", "manual")
        with self.assertRaisesRegex(ValueError, "differs"):
            module.bind_review(self.corpus, note)
        result = module.bind_review(self.corpus, note, accept_human_label=True)
        item = result["examples"][0]
        self.assertEqual(self.corpus["examples"][0]["expected"], "passed")
        self.assertEqual(item["expected"], "failed")
        self.assertEqual(item["review"]["previous_expected"], "passed")
        self.assertEqual(item["review"]["expected"], "failed")
        self.assertEqual(item["review"]["text_sha256"], note["text_sha256"])
        self.assertEqual(item["review"]["reviewer"], "editor")
        spec = importlib.util.spec_from_file_location("content_gate_evaluation", Path(__file__).with_name("evaluate-content-gates.py"))
        evaluator = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(evaluator)
        evaluator.validate_corpus(result)
        self.assertTrue(evaluator.review_is_bound(item))
        with self.assertRaisesRegex(ValueError, "already has a review"):
            module.bind_review(result, note, accept_human_label=True)
        note["human_status"] = "uncertain"
        with self.assertRaisesRegex(ValueError, "explicit human"):
            module.bind_review(self.corpus, note, accept_human_label=True)

    def test_cli_requires_opt_in_for_conflicting_label(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            note = module.capture(self.text, self.report, "length", "e1", "failed", "editor", "manual")
            (root / "note").write_text(json.dumps(note))
            (root / "corpus").write_text(json.dumps(self.corpus))
            command = [sys.executable, str(SCRIPT), "bind-review", "--note", str(root / "note"), "--corpus", str(root / "corpus"), "--output", str(root / "bound")]
            self.assertEqual(subprocess.run(command, capture_output=True).returncode, 2)
            self.assertFalse((root / "bound").exists())
            output = subprocess.run(command + ["--accept-human-label", "--telemetry"], capture_output=True, text=True)
            self.assertEqual(output.returncode, 0, output.stderr)
            self.assertEqual(json.loads((root / "bound").read_text())["examples"][0]["review"]["previous_expected"], "passed")
            self.assertNotIn("editor", output.stderr)
            self.assertTrue(json.loads(output.stderr)["label_changed"])
            self.assertEqual((root / "bound").stat().st_mode & 0o077, 0)

    def test_bind_review_rejects_synthetic_fixture(self):
        self.corpus["fixture_kind"] = "synthetic_regression"
        note = module.capture(self.text, self.report, "length", "e1", "passed", "r", "manual")
        with self.assertRaisesRegex(ValueError, "synthetic"):
            module.bind_review(self.corpus, note)

    def test_unresolved_stale_wrong_gate_and_missing_provenance_are_rejected(self):
        note = module.capture(self.text, self.report, "length", "e1")
        with self.assertRaisesRegex(ValueError, "explicit human"):
            module.export_review(self.corpus, note)
        note["human_status"] = "uncertain"
        with self.assertRaisesRegex(ValueError, "explicit human"):
            module.export_review(self.corpus, note)
        note["human_status"] = "passed"
        with self.assertRaisesRegex(ValueError, "provenance"):
            module.export_review(self.corpus, note)
        note.update(reviewer="reviewer-1", method="manual", text_sha256="stale")
        with self.assertRaisesRegex(ValueError, "current example"):
            module.export_review(self.corpus, note)
        note["gate_id"] = "other"
        with self.assertRaisesRegex(ValueError, "gate"):
            module.export_review(self.corpus, note)

    def test_unknown_example_duplicate_corpus_and_wrong_report_are_rejected(self):
        note = module.capture(self.text, self.report, "length", "unknown", "failed", "r", "manual")
        with self.assertRaisesRegex(ValueError, "unknown or duplicate"):
            module.export_review(self.corpus, note)
        self.corpus["examples"].append(dict(self.corpus["examples"][0]))
        with self.assertRaisesRegex(ValueError, "unique"):
            module.export_review(self.corpus, note)
        with self.assertRaisesRegex(ValueError, "exactly one"):
            module.capture(self.text, {"gates": []}, "length", "e1")

    def test_export_rejects_cross_split_duplicate_text(self):
        self.corpus["examples"].append({"id": "other", "split": "holdout", "text": self.text, "expected": "passed"})
        note = module.capture(self.text, self.report, "length", "e1", "passed", "r", "manual")
        with self.assertRaisesRegex(ValueError, "multiple splits"):
            module.export_review(self.corpus, note)

    def test_combines_distinct_reviews_preserving_disagreement_and_rejects_duplicates(self):
        first = module.capture(self.text, self.report, "length", "e1", "passed", "editor-a", "manual")
        second = module.capture(self.text, self.report, "length", "e1", "failed", "editor-b", "manual")
        log = module.export_reviews(self.corpus, [first, second])
        self.assertEqual(log["version"], 2)
        self.assertEqual([event["reviewer_status"] for event in log["events"]], ["passed", "failed"])
        evaluator_spec = importlib.util.spec_from_file_location("evaluator", Path(__file__).with_name("evaluate-content-gates.py"))
        evaluator = importlib.util.module_from_spec(evaluator_spec)
        evaluator_spec.loader.exec_module(evaluator)
        summary = evaluator.aggregate_review_events(self.corpus, "development", log)
        self.assertEqual(summary["events"], 2)
        self.assertEqual(summary["reviewed_examples"], 1)
        self.assertEqual(summary["disagreed_examples"], 1)
        self.assertEqual(evaluator.aggregate_review_events(self.corpus, "holdout", log)["reviewed_examples"], 0)
        duplicate = dict(second, reviewer="  editor-a  ")
        with self.assertRaisesRegex(ValueError, "duplicate"):
            module.export_reviews(self.corpus, [first, duplicate])
        stale = dict(second, text_sha256="stale")
        with self.assertRaisesRegex(ValueError, "current example"):
            module.export_reviews(self.corpus, [first, stale])
        with self.assertRaisesRegex(ValueError, "at least one"):
            module.export_reviews(self.corpus, [])
        with self.assertRaisesRegex(ValueError, "duplicate"):
            evaluator.aggregate_review_events(self.corpus, "development", dict(log, version=1))

    def test_uncertain_review_is_preserved_without_becoming_a_verdict(self):
        uncertain = module.capture(self.text, self.report, "length", "e1", "uncertain", "editor-a", "manual")
        passed = module.capture(self.text, self.report, "length", "e1", "passed", "editor-b", "manual")
        log = module.export_reviews(self.corpus, [uncertain, passed])
        self.assertEqual(log["version"], 3)
        self.assertEqual(log["events"][0]["reviewer_status"], "uncertain")
        evaluator_spec = importlib.util.spec_from_file_location("evaluator", Path(__file__).with_name("evaluate-content-gates.py"))
        evaluator = importlib.util.module_from_spec(evaluator_spec)
        evaluator_spec.loader.exec_module(evaluator)
        metrics = evaluator.aggregate_review_events(self.corpus, "development", log, "a" * 64)
        self.assertEqual((metrics["events"], metrics["reviewed_examples"], metrics["uncertain_reviews"], metrics["uncertain_examples"]), (2, 1, 1, 1))
        self.assertEqual(metrics["disagreed_examples"], 0)
        self.assertEqual(metrics["override_rate"], 1.0)
        self.assertEqual(metrics["policy_decisions"]["unbound"]["uncertain"], 1)
        only_uncertain = module.export_reviews(self.corpus, [uncertain])
        only_uncertain["events"][0]["model_status"] = "not_checked"
        metrics = evaluator.aggregate_review_events(self.corpus, "development", only_uncertain)
        self.assertIsNone(metrics["override_rate"])
        self.assertEqual(metrics["counts"]["resolved_unchecked"], 0)
        with self.assertRaisesRegex(ValueError, "status"):
            evaluator.aggregate_review_events(self.corpus, "development", dict(log, version=2))
        with self.assertRaisesRegex(ValueError, "explicit human"):
            module.bind_review(self.corpus, uncertain, accept_human_label=True)

    def test_cli_combines_uncertain_reviews_without_counting_disagreement(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "corpus").write_text(json.dumps(self.corpus))
            for reviewer, status in [("one", "passed"), ("two", "uncertain")]:
                note = module.capture(self.text, self.report, "length", "e1", status, reviewer, "manual")
                (root / reviewer).write_text(json.dumps(note))
            command = [sys.executable, str(SCRIPT), "combine-reviews", "--corpus", str(root / "corpus"),
                       "--note", str(root / "one"), "--note", str(root / "two"), "--output", str(root / "log"), "--telemetry"]
            result = subprocess.run(command, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(json.loads((root / "log").read_text())["version"], 3)
            telemetry = json.loads(result.stderr)
            self.assertEqual((telemetry["disagreement_count"], telemetry["uncertain_count"], telemetry["uncertain_example_count"]), (0, 1, 1))
            self.assertNotIn("e1", result.stderr)

    def test_cli_combines_reviews_privately_and_does_not_overwrite(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "corpus").write_text(json.dumps(self.corpus))
            for reviewer, status in [("one", "passed"), ("two", "failed")]:
                note = module.capture(self.text, self.report, "length", "e1", status, reviewer, "manual", reason="private reason")
                (root / reviewer).write_text(json.dumps(note))
            command = [sys.executable, str(SCRIPT), "combine-reviews", "--corpus", str(root / "corpus"),
                       "--note", str(root / "one"), "--note", str(root / "two"), "--output", str(root / "log"), "--telemetry"]
            result = subprocess.run(command, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            metrics = json.loads(result.stderr)
            self.assertEqual((metrics["review_count"], metrics["example_count"], metrics["disagreement_count"]), (2, 1, 1))
            self.assertNotIn("private reason", (root / "log").read_text())
            self.assertNotIn("e1", result.stderr)
            self.assertEqual((root / "log").stat().st_mode & 0o077, 0)
            self.assertEqual(subprocess.run(command, capture_output=True).returncode, 2)

    def test_cli_preserves_crlf_and_does_not_overwrite(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "text").write_bytes(self.text.encode())
            (root / "report").write_text(json.dumps(self.report))
            (root / "corpus").write_text(json.dumps(self.corpus))
            command = [sys.executable, str(SCRIPT), "capture", "--text", str(root / "text"), "--report", str(root / "report"), "--gate", "length", "--example", "e1", "--human-status", "passed", "--reviewer", "r", "--method", "manual", "--output", str(root / "note")]
            result = subprocess.run(command + ["--telemetry"], capture_output=True, text=True)
            self.assertEqual(result.returncode, 0)
            self.assertEqual(json.loads(result.stderr)["operation"], "capture")
            self.assertNotIn("Private text", result.stderr)
            self.assertNotIn("e1", result.stderr)
            self.assertEqual((root / "note").stat().st_mode & 0o077, 0)
            self.assertEqual(json.loads((root / "note").read_text())["text_sha256"], hashlib.sha256(self.text.encode()).hexdigest())
            self.assertEqual(subprocess.run(command, capture_output=True).returncode, 2)
            export = [sys.executable, str(SCRIPT), "export-review", "--note", str(root / "note"), "--corpus", str(root / "corpus"), "--output", str(root / "review")]
            self.assertEqual(subprocess.run(export, capture_output=True).returncode, 0)
            self.assertNotIn("Private text", (root / "review").read_text())
            bind = [sys.executable, str(SCRIPT), "bind-review", "--note", str(root / "note"), "--corpus", str(root / "corpus"), "--output", str(root / "bound")]
            output = subprocess.run(bind + ["--telemetry"], capture_output=True, text=True)
            self.assertEqual(output.returncode, 0)
            self.assertEqual(json.loads(output.stderr)["operation"], "bind-review")
            self.assertFalse(json.loads(output.stderr)["label_changed"])
            self.assertEqual(json.loads((root / "bound").read_text())["examples"][0]["review_status"], "reviewed")
            self.assertEqual(subprocess.run(bind, capture_output=True).returncode, 2)


if __name__ == "__main__":
    unittest.main()
