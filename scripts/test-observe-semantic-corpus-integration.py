"""Exercise the real CLI and observer against a synthetic local provider."""
import json
import subprocess
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent
cli = str(Path(sys.argv[1]).resolve())
requests = []


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        request = json.loads(payload["prompt"])
        requests.append(request)
        candidate = request["candidate"]
        outcome = "pass" if candidate.startswith("First") else "fail"
        judgment = {"rule": "fidelity", "outcome": outcome,
                    "quote": "" if outcome == "pass" else "Second", "replacements": []}
        body = json.dumps({"model": payload["model"], "done": True, "done_reason": "stop",
                           "response": json.dumps({"judgments": [judgment]})}).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


preset = '''version = 1
name = "test"
[[gates]]
id = "semantic.fidelity"
kind = "custom"
extension = "semantic.fidelity"
blocking = false
[gates.parameters]
rule = "fidelity"
locale = "en"
source = "prior"
'''
corpus = {"version": 1, "preset": "test", "preset_toml": preset, "gate_id": "semantic.fidelity",
          "input_format": "text", "examples": [
              {"id": "a", "split": "development", "text": "First draft.", "expected": "passed",
               "evidence_sources": {"prior": "First prior."}},
              {"id": "b", "split": "development", "text": "Second draft.", "expected": "failed",
               "evidence_sources": {"prior": "Second prior."}},
          ]}
with tempfile.TemporaryDirectory(prefix="aexeo-observe-integration-") as directory:
    root = Path(directory)
    source, params, output = root / "source.json", root / "params.json", root / "observed.json"
    source.write_text(json.dumps(corpus), encoding="utf-8")
    params.write_text(json.dumps([{"rule": "fidelity", "locale": "en", "source": "prior"}]), encoding="utf-8")
    server = HTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        run = subprocess.run([sys.executable, str(ROOT / "observe-semantic-corpus.py"), str(source),
                              "--parameters", str(params), "--binary", cli, "--model", "test:local",
                              "--port", str(server.server_port), "--timeout", "10", "--text-complete",
                              "--prior-complete", "--output", str(output)], capture_output=True, text=True, check=True)
    finally:
        server.shutdown()
        thread.join()
        server.server_close()
    assert json.loads(run.stdout) == {"examples": 2, "requested_results": 2, "observed_results": 2, "not_checked": 0, "provider_errors": 0}
    assert [r["prior_sources"]["prior"] for r in requests] == ["First prior.", "Second prior."]
    assert all("expected" not in request for request in requests)
    report = subprocess.run([sys.executable, str(ROOT / "evaluate-content-gates.py"), str(output),
                             "--binary", cli, "--split", "development", "--assert-regression"],
                            capture_output=True, text=True, check=True)
    counts = json.loads(report.stdout)["counts"]
    assert counts["true_negative"] == 1 and counts["true_positive"] == 1
    assert json.loads(source.read_text(encoding="utf-8")) == corpus
    unavailable = root / "unavailable.json"
    unchecked = subprocess.run([sys.executable, str(ROOT / "observe-semantic-corpus.py"), str(source),
                                "--parameters", str(params), "--binary", cli, "--model", "test:local",
                                "--port", str(server.server_port), "--timeout", "1", "--output", str(unavailable)],
                               capture_output=True, text=True, check=True)
    assert json.loads(unchecked.stdout)["observed_results"] == 0
    assert all(item["extension_results"] == [] for item in json.loads(unavailable.read_text())["examples"])
print("Semantic corpus integration passed (synthetic provider)")
