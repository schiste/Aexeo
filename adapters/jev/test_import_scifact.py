import gc
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import weakref

import import_scifact


class ImportSciFactTests(unittest.TestCase):
    def setUp(self):
        self.corpus = [{"doc_id": 12, "abstract": ["First sentence.", "Second sentence."]}]
        self.claims = [{"id": 5, "claim": "Claim", "evidence": {"12": [
            {"label": "SUPPORT", "sentences": [1, 0]},
            {"label": "CONTRADICT", "sentences": [0]},
        ]}}, {"id": 6, "claim": "No evidence", "evidence": {}}]

    def test_rationales_and_labels_are_preserved(self):
        cases, skipped = import_scifact.convert(self.claims, self.corpus)
        self.assertEqual(skipped, 1)
        self.assertEqual([case["label"] for case in cases], ["supported", "contradicted"])
        self.assertEqual(cases[0]["source_text"], "Second sentence.\nFirst sentence.")
        self.assertEqual(cases[0]["id"], "scifact:5:12:0")

    def test_stream_releases_unused_sentences_from_selected_and_unselected_documents(self):
        class Sentence(str):
            pass

        def corpus():
            unused = Sentence("Not in the evidence")
            unrelated = Sentence("Unrelated paper")
            refs = [weakref.ref(unused), weakref.ref(unrelated)]
            yield {"doc_id": 12, "abstract": ["First.", "Second.", unused]}
            yield {"doc_id": 13, "abstract": [unrelated]}
            del unused, unrelated
            # Advance past both documents before testing what the importer kept.
            yield {"doc_id": 14, "abstract": []}
            gc.collect()
            self.assertTrue(all(ref() is None for ref in refs))

        cases, skipped = import_scifact.convert(iter(self.claims), corpus())
        self.assertEqual(skipped, 1)
        self.assertEqual([case["source_text"] for case in cases], ["Second.\nFirst.", "First."])

    def test_multiple_claims_share_sentences_without_reordering_or_deduping_output(self):
        self.claims[1]["evidence"] = {"12": [{"label": "SUPPORT", "sentences": [0, 0]}]}
        cases, skipped = import_scifact.convert(iter(self.claims), iter(self.corpus))
        self.assertEqual(skipped, 0)
        self.assertEqual([case["claim_id"] for case in cases], ["5", "5", "6"])
        self.assertEqual(cases[-1]["source_text"], "First sentence.\nFirst sentence.")

    def test_unreferenced_rows_still_enforce_shape_and_unique_document_ids(self):
        extra = {"doc_id": 13, "abstract": ["Not used"]}
        for row in ({"doc_id": "13", "abstract": []}, {"doc_id": 14, "abstract": [False]}):
            with self.subTest(row=row), self.assertRaisesRegex(ValueError, "duplicate document or invalid abstract"):
                import_scifact.convert(self.claims, iter(self.corpus + [extra, row]))

    def test_missing_or_invalid_evidence_is_not_silently_accepted(self):
        for indices in ([2], [-1], [True], []):
            self.claims[0]["evidence"]["12"][0]["sentences"] = indices
            with self.subTest(indices=indices), self.assertRaises(ValueError):
                import_scifact.convert(self.claims, self.corpus)
        with self.assertRaises(ValueError):
            import_scifact.convert(self.claims, [])

    def test_cli_reads_jsonl_and_emits_review_cases(self):
        with tempfile.TemporaryDirectory() as folder:
            claims = Path(folder) / "claims.jsonl"
            corpus = Path(folder) / "corpus.jsonl"
            claims.write_text("\n".join(json.dumps(item) for item in self.claims), encoding="utf-8")
            corpus.write_text("\n".join(json.dumps(item) for item in self.corpus), encoding="utf-8")
            output = subprocess.run([sys.executable, str(Path(import_scifact.__file__)), str(claims), str(corpus)], capture_output=True, text=True, check=True)
            self.assertEqual(len(json.loads(output.stdout)), 2)
            self.assertIn("skipped 1 claims", output.stderr)

    def test_duplicate_claim_and_document_ids_are_rejected(self):
        with self.assertRaises(ValueError):
            import_scifact.convert(self.claims, self.corpus + self.corpus)
        with self.assertRaises(ValueError):
            import_scifact.convert(self.claims + self.claims, self.corpus)


if __name__ == "__main__":
    unittest.main()
