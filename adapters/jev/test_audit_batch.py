import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import audit_batch
import review


class BatchAuditTests(unittest.TestCase):
    def setUp(self):
        self.cases = [
            {"id": "a", "claim": "Count is 14.", "source_text": "Count is 14."},
            {"id": "b", "claim": "Count is 15.", "source_text": "Count is 15."},
        ]
        response = {"model": "test", "answers": {"support": {"type": "choice",
                    "choice": "supported", "probabilities": {"supported": 0.95}}}}
        self.record = review.review_from_response("Count is 14.", "Count is 14.",
                                                  "reliable", 0.9, response)
        self.reviews = [{"id": "a", "review": self.record}]

    def test_invalid_inventory_is_rejected_before_running_cli(self):
        bad_cases = self.cases + [self.cases[0]]
        changed = [{"id": "a", "review": {**self.record, "source_text": "different"}}]
        unsourced = [{"id": "a", "claim": "Count is 14."}]
        empty_source = [{"id": "a", "claim": "Count is 14.", "source_text": ""}]
        for cases, records in ((bad_cases, self.reviews), (self.cases, changed),
                               (self.cases, self.reviews + self.reviews),
                               (unsourced, self.reviews), (empty_source, [])):
            with self.subTest(cases=cases, records=records), patch("audit_batch.subprocess.run") as runner:
                with self.assertRaises(ValueError):
                    audit_batch.audit("article", cases, records, "cli", "text")
                runner.assert_not_called()

    def test_unexpected_cli_report_is_rejected(self):
        with patch("audit_batch.subprocess.run") as runner:
            runner.return_value.returncode = 0
            runner.return_value.stdout = b'{"gates":[]}'
            with self.assertRaises(ValueError):
                audit_batch.audit("article", self.cases, self.reviews, "cli", "text")

    def test_cli_buffers_only_json_and_still_propagates_process_failure(self):
        with patch("audit_batch.subprocess.run") as runner:
            runner.return_value.returncode = 3
            with self.assertRaisesRegex(ValueError, "Aexeo evaluation failed"):
                audit_batch.audit("article", self.cases, self.reviews, "cli", "text")
        self.assertEqual(runner.call_args.kwargs.get("stdout"), subprocess.PIPE)
        self.assertEqual(runner.call_args.kwargs.get("stderr"), subprocess.DEVNULL)

    @unittest.skipUnless(os.environ.get("AEXEO_TEST_CLI"), "real CLI not supplied")
    def test_real_cli_reports_known_and_missing_reviews(self):
        with tempfile.TemporaryDirectory() as folder:
            article = Path(folder) / "article.txt"
            article.write_text("Count is 14. Count is 15.", encoding="utf-8")
            cases = self.cases + [{"id": "c", "claim": "An unsourced claim."},
                                  {"id": "d", "claim": "Another claim.", "source_text": None}]
            result = audit_batch.audit(article, cases, self.reviews,
                                       os.environ["AEXEO_TEST_CLI"], "text")
            self.assertEqual(result["coverage"]["article_claim_inventory"], "not_established")
            self.assertEqual(result["coverage"]["claims_without_review"], 3)
            self.assertEqual(result["coverage"]["claims_without_source"], 2)
            self.assertEqual([item["source_supplied"] for item in result["claims"]],
                             [True, True, False, False])
            gates = result["report"]["gates"]
            self.assertEqual([gate["status"] for gate in gates], ["passed", "not_checked", "not_checked", "not_checked"])
            self.record["support"] = "contradicted"
            self.record["provenance"]["model_choice"] = "contradicted"
            result = audit_batch.audit(article, cases, self.reviews,
                                       os.environ["AEXEO_TEST_CLI"], "text")
            self.assertEqual([gate["status"] for gate in result["report"]["gates"]],
                             ["failed", "not_checked", "not_checked", "not_checked"])


if __name__ == "__main__":
    unittest.main()
