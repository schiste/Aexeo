import json
from pathlib import Path
import unittest

import evaluate


class EvaluationTests(unittest.TestCase):
    def inputs(self):
        examples = [
            {"id": "one", "claim": "claim one", "source_text": "source one", "label": "supported"},
            {"id": "two", "claim": "claim two", "source_text": "source two", "label": "contradicted"},
        ]
        reviews = [
            {"id": "one", "review": {"claim": "claim one", "source_text": "source one", "support": "supported", "reviewer": "jev:pinned", "provenance": {"protocol": "aexeo-jev-support-v1", "model_choice": "supported", "model_probability": "0.9", "threshold": "0.8"}}},
            {"id": "two", "review": {"claim": "claim two", "source_text": "source two", "support": "uncertain", "reviewer": "jev:pinned", "provenance": {"protocol": "aexeo-jev-support-v1", "model_choice": "supported", "model_probability": "0.6", "threshold": "0.8"}}},
        ]
        return examples, reviews

    def test_synthetic_fixture_has_unique_ids_and_all_labels(self):
        examples = json.loads((Path(__file__).parent / "fixtures/source-support-smoke.json").read_text())
        self.assertEqual(len({item["id"] for item in examples}), len(examples))
        self.assertEqual({item["label"] for item in examples}, evaluate.LABELS)
        self.assertTrue(all(item["claim"] and item["source_text"] for item in examples))

    def test_metrics_measure_abstention_and_confidence_error(self):
        report = evaluate.evaluate(*self.inputs())
        self.assertEqual(report["examples"], 2)
        self.assertEqual(report["reviewer"], "jev:pinned")
        self.assertEqual(report["threshold"], 0.8)
        self.assertEqual(report["raw_choice_accuracy"], 0.5)
        self.assertEqual(report["decisive_coverage"], 0.5)
        self.assertEqual(report["decisive_accuracy"], 1.0)
        self.assertEqual(report["support_approvals"], 1)
        self.assertEqual(report["false_approvals"], 0)
        self.assertAlmostEqual(report["confidence_brier"], 0.185)
        self.assertEqual(report["by_label"]["supported"], {"examples": 1, "raw_choice_accuracy": 1.0, "decisive_coverage": 1.0})
        self.assertEqual(report["by_label"]["contradicted"], {"examples": 1, "raw_choice_accuracy": 0.0, "decisive_coverage": 0.0})
        self.assertEqual(report["by_label"]["uncertain"], {"examples": 0, "raw_choice_accuracy": None, "decisive_coverage": None})

    def test_invalid_identity_and_snapshots_cannot_match_by_python_equality(self):
        for check in (evaluate.evaluate, evaluate.validate_saved):
            for field, value, recorded in (
                ("id", True, 1), ("id", "", ""), ("id", "   ", "   "),
                ("claim", None, None), ("source_text", [], []), ("source_text", " ", " "),
            ):
                examples, reviews = self.inputs()
                examples[0][field] = value
                target = reviews[0] if field == "id" else reviews[0]["review"]
                target[field] = recorded
                with self.subTest(check=check.__name__, field=field, value=value), self.assertRaises(ValueError):
                    check(examples, reviews)

    def test_saved_inventory_is_unique_and_allows_cases_without_a_review(self):
        examples, reviews = self.inputs()
        with self.assertRaises(ValueError):
            evaluate.validate_saved(examples + examples[:1], reviews)
        del examples[1]["source_text"]
        self.assertEqual(evaluate.validate_saved(examples, reviews[:1]),
                         ("jev:pinned", 0.8, "aexeo-jev-support-v1"))

    def test_stale_or_unmatched_review_is_rejected(self):
        examples, reviews = self.inputs()
        reviews[0]["review"]["source_text"] = "changed"
        with self.assertRaises(ValueError):
            evaluate.evaluate(examples, reviews)
        examples, reviews = self.inputs()
        reviews.append(reviews[0])
        with self.assertRaises(ValueError):
            evaluate.evaluate(examples, reviews)

    def test_mixed_models_thresholds_and_protocols_are_rejected(self):
        for field, value in (("reviewer", "jev:other"), ("threshold", "0.95"), ("protocol", "other")):
            examples, reviews = self.inputs()
            record = reviews[1]["review"]
            if field == "reviewer":
                record[field] = value
            else:
                record["provenance"][field] = value
            with self.subTest(field=field), self.assertRaises(ValueError):
                evaluate.evaluate(examples, reviews)

    def test_tampered_threshold_result_is_rejected(self):
        examples, reviews = self.inputs()
        reviews[1]["review"]["support"] = "supported"
        with self.assertRaises(ValueError):
            evaluate.evaluate(examples, reviews)


if __name__ == "__main__":
    unittest.main()
