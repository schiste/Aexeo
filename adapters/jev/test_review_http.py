import io
import json
import threading
import unittest
from http.client import IncompleteRead
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import patch
from urllib.error import HTTPError

import review


class LocalServer:
    def __init__(self, handler):
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    def __enter__(self):
        self.thread.start()
        return f"http://127.0.0.1:{self.server.server_port}"

    def __exit__(self, *args):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=5)


class HttpReviewTests(unittest.TestCase):
    def test_local_http_request_uses_provider_schema(self):
        seen = []
        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                body = self.rfile.read(int(self.headers["Content-Length"]))
                seen.append((self.path, self.headers.get("Authorization"), json.loads(body)))
                data = json.dumps({"model": "jev-pinned", "answers": {"support": {
                    "type": "choice", "choice": "supported", "probabilities": {"supported": 0.95}}}}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(data)
            def log_message(self, *args):
                pass
        with LocalServer(Handler) as endpoint, patch.object(review, "ENDPOINT", endpoint + "/v1/systemone"):
            result = review.fetch_review("claim", "source", "jev-pinned", "uncertain", 0.9, "fake-key")
        path, authorization, body = seen[0]
        self.assertEqual(path, "/v1/systemone")
        self.assertEqual(authorization, "Bearer fake-key")
        self.assertEqual(body["state"], {"claim": "claim", "source": "source"})
        self.assertEqual(result["support"], "supported")
        self.assertEqual(result["reliability"], "uncertain")

    def test_provider_reply_budget_includes_whitespace_and_closes_streams(self):
        limit = 1024 * 1024
        exact = b"{}".ljust(limit)
        for size, declared in [(limit, None), (limit + 1, None), (limit + 1, limit + 1)]:
            response = io.BytesIO(exact.ljust(size))
            response.length = declared
            with (self.subTest(size=size, declared=declared),
                  patch("urllib.request.build_opener") as opener,
                  patch.object(response, "read", wraps=response.read) as read):
                opener.return_value.open.return_value = response
                if size == limit:
                    self.assertEqual(review.request_json("mock"), {})
                else:
                    with self.assertRaisesRegex(ValueError, "response exceeds"):
                        review.request_json("mock")
                self.assertTrue(response.closed)
                if declared is None:
                    read.assert_called_once_with(limit + 1)
                else:
                    read.assert_not_called()

    def test_truncated_reply_fails_even_when_received_json_is_complete(self):
        class Truncated(BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(200)
                self.send_header("Content-Length", "4")
                self.end_headers()
                self.wfile.write(b"{}")

            def log_message(self, *args):
                pass

        with LocalServer(Truncated) as endpoint, self.assertRaises(IncompleteRead):
            review.request_json(endpoint)

    def test_redirect_is_rejected_without_forwarding_key(self):
        destination_requests = []
        class Destination(BaseHTTPRequestHandler):
            def do_POST(self):
                destination_requests.append(self.headers.get("Authorization"))
                self.send_response(200)
                self.end_headers()
            def log_message(self, *args):
                pass
        with LocalServer(Destination) as destination:
            class Redirect(BaseHTTPRequestHandler):
                def do_POST(self):
                    self.send_response(307)
                    self.send_header("Location", destination + "/capture")
                    self.end_headers()
                def log_message(self, *args):
                    pass
            with LocalServer(Redirect) as endpoint, patch.object(review, "ENDPOINT", endpoint + "/v1/systemone"):
                with self.assertRaises(HTTPError) as redirect:
                    review.fetch_review("claim", "source", "jev-pinned", "uncertain", 0.9, "fake-key")
                self.assertTrue(redirect.exception.closed)
        self.assertEqual(destination_requests, [])


if __name__ == "__main__":
    unittest.main()
