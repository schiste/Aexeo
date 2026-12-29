"""HTTP protocol errors must not expose untrusted status lines to callers."""
from contextlib import redirect_stderr, redirect_stdout
from http.client import BadStatusLine, IncompleteRead
from io import StringIO
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

import batch
import clef
import review


class ProtocolTests(unittest.TestCase):
    def test_incomplete_and_malformed_replies_have_sanitized_cli_errors(self):
        with tempfile.TemporaryDirectory() as root:
            source = Path(root) / "input.json"
            source.write_text("[]", encoding="utf-8")
            single = ["--claim", "claim", "--source", str(source)]
            model = ["--model", "test"]
            for command, fetch, args in (
                (review, "fetch_review", single + model),
                (batch, "run_cases", [str(source), "--max-cases", "1", *model]),
                (clef, "fetch_review", single),
            ):
                for error in (BadStatusLine("private status line"), IncompleteRead(b"private body")):
                    with self.subTest(command=command.__name__, error=type(error).__name__):
                        argv = [command.__name__, "--minimum-probability", "0.9", *args]
                        with (patch.object(sys, "argv", argv),
                              patch.object(command, fetch, side_effect=error),
                              patch.object(command, "require_api_key", return_value="test", create=True),
                              redirect_stdout(StringIO()) as out, redirect_stderr(StringIO()) as err):
                            self.assertEqual(command.main(), 2)
                        self.assertEqual(out.getvalue(), "")
                        self.assertIn(type(error).__name__, err.getvalue())
                        self.assertNotIn("private", err.getvalue())
