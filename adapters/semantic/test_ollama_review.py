import copy
import contextlib
import io
import tempfile
from pathlib import Path
from unittest.mock import patch
import json
import unittest

import ollama_review as local
import review


class MockResponse:
    status = 200

    def __init__(self, body):
        self.body = body

    def read(self, limit):
        return self.body[:limit]


class MockConnection:
    def __init__(self, host, port, timeout, body):
        self.host, self.port, self.timeout, self.body = host, port, timeout, body
        self.requested = None
        self.closed = False

    def request(self, method, path, body, headers):
        self.requested = (method, path, json.loads(body), headers)

    def getresponse(self):
        return MockResponse(self.body)

    def close(self):
        self.closed = True


class LocalSemanticTests(unittest.TestCase):
    def setUp(self):
        self.input = {"text": "Save time. Protect teams.", "evidence_sources": {"prior": "Solve difficulties. Provide assistance."}}
        self.configs = [
            {"rule": "abstract", "locale": "en"},
            {"rule": "register", "locale": "en", "register": "standard-b2b"},
            {"rule": "fidelity", "locale": "en", "source": "prior"},
            {"rule": "rewrites", "locale": "en", "source": "prior", "minimum": "2"},
        ]
        self.response = {"judgments": [
            {"rule": "abstract", "outcome": "fail", "quote": "Save time", "replacements": []},
            {"rule": "register", "outcome": "pass", "quote": "", "replacements": []},
            {"rule": "fidelity", "outcome": "pass", "quote": "", "replacements": []},
            {"rule": "rewrites", "outcome": "observed", "quote": "", "replacements": [
                {"prior": "difficulties", "current": "time"},
                {"prior": "Provide assistance", "current": "Protect teams"},
            ]},
        ]}

    def evidence(self, response=None, *, prior_complete=True):
        return local.observations(self.input, self.configs, self.response if response is None else response, prior_complete=prior_complete)

    def test_prepares_all_rubrics_and_binds_valid_model_judgments(self):
        request = local.prepare(self.input, self.configs, text_complete=True, prior_complete=True)
        self.assertEqual(request["prior_sources"], self.input["evidence_sources"])
        self.assertEqual(len(request["checks"]), 4)
        register = next(item for item in request["checks"] if item["rule"] == "register")
        self.assertIn("50 words", register["register_criteria"])
        result = review.evaluate(self.input, self.configs, self.evidence(), text_complete=True, prior_complete=True)
        self.assertEqual(len(result), 4)
        self.assertEqual(result[0]["diagnostics"][0]["column"], 1)
        self.assertEqual(result[-1]["diagnostics"], [])

    def test_built_in_register_rubrics_and_unknown_register(self):
        for name, expected in [("standard-b2b", "50 words"), ("conversational", "contractions"), ("minimalist", "filler adverbs"), ("custom", "return unknown")]:
            self.configs[1]["register"] = name
            request = local.prepare(self.input, self.configs, text_complete=True, prior_complete=True)
            register = next(item for item in request["checks"] if item["rule"] == "register")
            self.assertIn(expected, register["register_criteria"])

    def test_custom_register_without_criteria_cannot_pass(self):
        self.configs[1]["register"] = "custom"
        evidence = self.evidence()
        self.assertNotIn("register", {item["rule"] for item in evidence["judgments"]})
        self.configs[1]["criteria"] = "A precise local policy."
        evidence = self.evidence()
        self.assertIn("register", {item["rule"] for item in evidence["judgments"]})

    def test_configurable_register_criteria_bind_to_results(self):
        self.configs[1]["criteria"] = "Use the newsroom's formal register."
        request = local.prepare(self.input, self.configs, text_complete=True, prior_complete=True)
        register = next(item for item in request["checks"] if item["rule"] == "register")
        self.assertEqual(register["register_criteria"], self.configs[1]["criteria"])
        result = review.evaluate(self.input, self.configs, self.evidence(), text_complete=True, prior_complete=True)
        self.assertEqual(result[1]["parameters"], self.configs[1])
        self.configs[0]["criteria"] = "not applicable"
        with self.assertRaises(ValueError):
            local.prepare(self.input, self.configs, text_complete=True, prior_complete=True)

    def test_changed_snapshot_binding(self):
        evidence = self.evidence()
        self.input["text"] += " changed"
        with self.assertRaises(review.Unavailable):
            review.evaluate(self.input, self.configs, evidence, text_complete=True, prior_complete=True)

    def test_missing_coverage_and_prior_skip_checks(self):
        with self.assertRaises(review.Unavailable):
            local.prepare(self.input, self.configs, text_complete=False, prior_complete=True)
        request = local.prepare(self.input, self.configs, text_complete=True, prior_complete=False)
        self.assertEqual(request["prior_sources"], {})
        evidence = self.evidence(prior_complete=False)
        self.assertEqual({j["rule"] for j in evidence["judgments"]}, {"abstract", "register"})

    def test_unmatched_or_ambiguous_quotes_are_not_checked(self):
        self.response["judgments"][0]["quote"] = "invented text"
        self.response["judgments"][-1]["replacements"][0]["current"] = "invented"
        evidence = self.evidence()
        self.assertEqual({j["rule"] for j in evidence["judgments"]}, {"register", "fidelity"})
        self.input["text"] = "Save time. Save time."
        self.assertIsNone(local.unique_span(self.input["text"], "Save time"))

    def test_rejects_invalid_or_duplicate_judgments(self):
        self.response["judgments"].append(copy.deepcopy(self.response["judgments"][0]))
        with self.assertRaises(ValueError):
            self.evidence()
        self.response["judgments"].pop()
        self.response["judgments"][1]["quote"] = "Save time"
        with self.assertRaises(ValueError):
            self.evidence()
        self.configs[0]["locale"] = "fr"
        with self.assertRaises(ValueError):
            local.prepare(self.input, self.configs, text_complete=True, prior_complete=True)

    def test_missing_and_unknown_never_become_passes(self):
        response = {"judgments": [{"rule": "abstract", "outcome": "unknown", "quote": "", "replacements": []}]}
        result = review.evaluate(self.input, self.configs, self.evidence(response), text_complete=True, prior_complete=True)
        self.assertEqual(result, [])

    def test_cli_converts_provider_response_and_never_calls_without_coverage(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            input_file, params_file = root / "input.json", root / "params.json"
            input_file.write_text(json.dumps(self.input), encoding="utf-8")
            params_file.write_text(json.dumps(self.configs), encoding="utf-8")
            argv = ["ollama_review.py", str(input_file), str(params_file), "--model", "qwen2.5:7b", "--telemetry"]
            stdout, stderr = io.StringIO(), io.StringIO()
            with patch("sys.argv", argv), patch.object(local, "run_ollama") as call, contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                self.assertEqual(local.main(), 0)
                call.assert_not_called()
                self.assertEqual(json.loads(stdout.getvalue()), [])
                self.assertEqual(json.loads(stderr.getvalue())["not_checked"], 4)
            stdout, stderr = io.StringIO(), io.StringIO()
            with patch("sys.argv", argv + ["--text-complete", "--prior-complete"]), patch.object(local, "run_ollama", return_value=self.response) as call, contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                self.assertEqual(local.main(), 0)
                call.assert_called_once()
            self.assertEqual(len(json.loads(stdout.getvalue())), 4)
            telemetry = json.loads(stderr.getvalue())
            self.assertEqual((telemetry["requested"], telemetry["observed"]), (4, 4))
            self.assertNotIn(self.input["text"], stderr.getvalue())
            self.assertNotIn(self.input["evidence_sources"]["prior"], stderr.getvalue())

    def test_cli_provider_failure_has_no_output_or_private_error(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            input_file, params_file = root / "input.json", root / "params.json"
            input_file.write_text(json.dumps(self.input), encoding="utf-8")
            params_file.write_text(json.dumps(self.configs), encoding="utf-8")
            argv = ["ollama_review.py", str(input_file), str(params_file), "--model", "qwen2.5:7b", "--text-complete", "--telemetry"]
            stdout, stderr = io.StringIO(), io.StringIO()
            with patch("sys.argv", argv), patch.object(local, "run_ollama", side_effect=OSError("private provider error")), contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                self.assertEqual(local.main(), 2)
            self.assertEqual(stdout.getvalue(), "")
            self.assertEqual(json.loads(stderr.getvalue())["status"], "error")
            self.assertNotIn("private provider error", stderr.getvalue())
            self.assertNotIn(self.input["text"], stderr.getvalue())

    def test_local_http_schema_and_fail_closed_envelope(self):
        response = {"model": "qwen2.5:7b", "done": True, "done_reason": "stop", "response": json.dumps(self.response)}
        conn = MockConnection("", 0, 0, json.dumps(response).encode())
        def factory(host, port, timeout):
            conn.host, conn.port, conn.timeout = host, port, timeout
            return conn
        self.assertEqual(local.run_ollama({"candidate": "x"}, "qwen2.5:7b", 11434, connection_factory=factory), self.response)
        self.assertEqual((conn.host, conn.port, conn.timeout), ("127.0.0.1", 11434, 120))
        self.assertEqual(conn.requested[0:2], ("POST", "/api/generate"))
        self.assertEqual(conn.requested[2]["format"], local.SCHEMA)
        self.assertEqual(conn.requested[2]["options"]["temperature"], 0)
        self.assertEqual(conn.requested[2]["options"]["seed"], 0)
        self.assertTrue(conn.closed)
        response["done_reason"] = "length"
        conn.body = json.dumps(response).encode()
        with self.assertRaises(ValueError):
            local.run_ollama({}, "qwen2.5:7b", 11434, connection_factory=factory)
        conn.body = b'{"model":"x","model":"y"}'
        with self.assertRaises(ValueError):
            local.run_ollama({}, "qwen2.5:7b", 11434, connection_factory=factory)
        with self.assertRaises(ValueError):
            local.run_ollama({}, "qwen2.5:cloud", 11434, connection_factory=factory)


if __name__ == "__main__":
    unittest.main()
