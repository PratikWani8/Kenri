"""Tests for the zero-dependency Kenri SDK (SynthReaper/Kenri#200)."""

from __future__ import annotations

import json
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer

from kenri_client import AsyncClient, KenriApiError, KenriClient


class _Handler(BaseHTTPRequestHandler):
    body = b""
    status = 200
    content_type = "application/json"

    def do_GET(self):  # noqa: N802 - http.server API
        self.send_response(self.status)
        self.send_header("Content-Type", self.content_type)
        self.send_header("Content-Length", str(len(self.body)))
        self.end_headers()
        self.wfile.write(self.body)

    def log_message(self, *args):  # keep the test output quiet
        pass


class KenriClientErrorTests(unittest.TestCase):
    def _serve(self, status: int, body: bytes, content_type: str = "application/json") -> str:
        handler = type("Handler", (_Handler,), {"body": body, "status": status, "content_type": content_type})
        server = HTTPServer(("127.0.0.1", 0), handler)
        threading.Thread(target=server.handle_request, daemon=True).start()
        self.addCleanup(server.server_close)
        return f"http://127.0.0.1:{server.server_address[1]}"

    def test_error_details_are_preserved(self):
        body = json.dumps({"error": {"code": "invalid_rulepack", "message": "bad", "details": {"field": "as_of"}}}).encode()
        client = KenriClient(self._serve(400, body))
        with self.assertRaises(KenriApiError) as caught:
            client.list_schemes()
        self.assertEqual(caught.exception.code, "invalid_rulepack")
        self.assertEqual(caught.exception.details, {"field": "as_of"})

    def test_a_non_json_error_body_is_still_an_api_error(self):
        # A proxy or gateway answers with plain text or HTML on failure; the SDK
        # must report the HTTP error, not crash with a JSONDecodeError.
        client = KenriClient(self._serve(502, b"<html>Bad Gateway</html>", "text/html"))
        with self.assertRaises(KenriApiError) as caught:
            client.list_schemes()
        self.assertEqual(caught.exception.status, 502)
        self.assertEqual(caught.exception.code, "unknown_error")

    def test_a_json_error_body_that_is_not_an_object_is_still_an_api_error(self):
        # Valid JSON that is not an object used to raise AttributeError on .get().
        for body in (b"[]", b"null", b"42", b'"oops"', b'{"error": []}', b'{"error": "text"}', b'{"error": null}'):
            with self.subTest(body=body):
                client = KenriClient(self._serve(500, body))
                with self.assertRaises(KenriApiError) as caught:
                    client.list_schemes()
                self.assertEqual(caught.exception.status, 500)
                self.assertEqual(caught.exception.code, "unknown_error")
                self.assertIsNone(caught.exception.details)


class KenriClientQueryTests(unittest.TestCase):
    def test_zero_valued_params_are_preserved(self):
        client = KenriClient("http://localhost")
        client._request = lambda path, method="GET", payload=None: path  # type: ignore[method-assign]
        self.assertEqual(client.list_schemes(page=0, per_page=0), "/v1/schemes?page=0&per_page=0")
        self.assertEqual(client.list_schemes(jurisdiction="IN"), "/v1/schemes?jurisdiction=IN&page=1&per_page=20")

    def test_url_scheme_validation(self):
        for bad in ("", "file:///etc/passwd", "ftp://example.com", "javascript:alert(1)", "http:///nohost"):
            with self.assertRaises(ValueError, msg=bad):
                KenriClient(bad)
            with self.assertRaises(ValueError, msg=bad):
                AsyncClient(bad)
        self.assertEqual(KenriClient("http://localhost:8080/").base_url, "http://localhost:8080")
        self.assertEqual(KenriClient("https://api.example.com").base_url, "https://api.example.com")

    def test_non_json_200_raises_api_error(self):
        handler = type("Handler", (_Handler,), {"body": b"<html>ok</html>", "status": 200, "content_type": "text/html"})
        server = HTTPServer(("127.0.0.1", 0), handler)
        threading.Thread(target=server.handle_request, daemon=True).start()
        self.addCleanup(server.server_close)
        client = KenriClient(f"http://127.0.0.1:{server.server_address[1]}")
        with self.assertRaises(KenriApiError) as caught:
            client.list_schemes()
        self.assertEqual(caught.exception.status, 200)
        self.assertEqual(caught.exception.code, "invalid_json")

    def test_evaluate_and_screen_optional_params(self):
        captured: list[tuple[str, str, dict | None]] = []
        client = KenriClient("http://localhost")
        client._request = lambda path, method="GET", payload=None: captured.append((path, method, payload))  # type: ignore[method-assign]

        client.evaluate({"id": "s1"}, {}, "2026-12-20")
        self.assertEqual(captured[-1][2], {"rulepack": {"id": "s1"}, "inputs": {}, "as_of": "2026-12-20"})

        client.evaluate({"id": "s1"}, {}, "2026-12-20", include_hints=True)
        self.assertEqual(
            captured[-1][2],
            {"rulepack": {"id": "s1"}, "inputs": {}, "as_of": "2026-12-20", "include_hints": True},
        )

        with self.assertRaises(ValueError):
            client.evaluate({"id": "s1"}, {}, "2026-12-20", provenances={"dob": "verified"})

        with self.assertRaises(ValueError):
            client.screen([{"id": "s1"}], {}, "2026-12-20", provenances={"dob": "verified"})

        client.screen([{"id": "s1"}], {}, "2026-12-20", include_hints=False)
        self.assertEqual(captured[-1][2], {"rulepacks": [{"id": "s1"}], "inputs": {}, "as_of": "2026-12-20", "include_hints": False})

        client.screen([{"id": "s1"}], {}, "2026-12-20", jurisdiction="IN")
        self.assertEqual(captured[-1][2], {"rulepacks": [{"id": "s1"}], "inputs": {}, "as_of": "2026-12-20", "jurisdiction": "IN"})

        # An empty jurisdiction is not sent, same as before.
        client.screen([{"id": "s1"}], {}, "2026-12-20", jurisdiction="")
        self.assertNotIn("jurisdiction", captured[-1][2])

    def test_async_screen_forwards_jurisdiction(self):
        import asyncio

        client = AsyncClient("http://localhost")
        seen: dict = {}
        client._sync.screen = lambda *args, **kwargs: seen.update(kwargs) or {"data": []}  # type: ignore[method-assign]
        asyncio.run(client.screen([], {}, "2026-12-20", jurisdiction="UK"))
        self.assertEqual(seen["jurisdiction"], "UK")

    def test_invalid_utf8_200_raises_api_error(self):
        handler = type("Handler", (_Handler,), {"body": b'{"data":{"scheme_id":"caf\xff"}}', "status": 200, "content_type": "application/json"})
        server = HTTPServer(("127.0.0.1", 0), handler)
        threading.Thread(target=server.handle_request, daemon=True).start()
        self.addCleanup(server.server_close)
        client = KenriClient(f"http://127.0.0.1:{server.server_address[1]}")
        with self.assertRaises(KenriApiError) as caught:
            client.list_schemes()
        self.assertEqual(caught.exception.status, 200)
        self.assertEqual(caught.exception.code, "invalid_json")

    def test_generate_packet_sync_and_async(self):
        import asyncio

        captured: list[tuple[str, str, dict | None]] = []
        sync_client = KenriClient("http://localhost")
        sync_client._request = lambda path, method="GET", payload=None: captured.append((path, method, payload)) or {"data": {}}  # type: ignore[method-assign]
        res = sync_client.generate_packet("s1", "0.1.0", {"dob": "2005-01-01"}, "2026-12-20", True)
        self.assertEqual(res, {"data": {}})
        self.assertEqual(captured[-1][0], "/v1/packets")
        self.assertEqual(captured[-1][1], "POST")
        self.assertEqual(captured[-1][2]["consent"], True)

        async def _run():
            async with AsyncClient("http://localhost") as client:
                client._sync._request = lambda path, method="GET", payload=None: {"data": {"ok": True}}  # type: ignore[method-assign]
                out = await client.generate_packet("s1", "0.1.0", {}, "2026-12-20", True)
                self.assertEqual(out, {"data": {"ok": True}})
                eval_out = await client.evaluate({"id": "s1"}, {}, "2026-12-20", include_hints=True)
                self.assertEqual(eval_out, {"data": {"ok": True}})
            with self.assertRaises(RuntimeError):
                await client.list_schemes()

        asyncio.run(_run())


class KenriClientRetryTests(unittest.TestCase):
    def _serve_sequence(self, responses):
        state = {"calls": 0}

        class SeqHandler(BaseHTTPRequestHandler):
            def do_GET(self):  # noqa: N802
                self._respond()

            def do_POST(self):  # noqa: N802
                self._respond()

            def _respond(self):
                idx = min(state["calls"], len(responses) - 1)
                state["calls"] += 1
                status, headers, payload = responses[idx]
                self.send_response(status)
                for k, v in headers.items():
                    self.send_header(k, v)
                self.send_header("Content-Type", "application/json")
                body = json.dumps(payload).encode("utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        server = HTTPServer(("127.0.0.1", 0), SeqHandler)
        threading.Thread(
            target=lambda: [server.handle_request() for _ in responses],
            daemon=True,
        ).start()
        self.addCleanup(server.server_close)
        return f"http://127.0.0.1:{server.server_address[1]}", state

    def test_retries_on_429_and_503_with_retry_after(self):
        base_url, state = self._serve_sequence([
            (429, {"Retry-After": "0"}, {"error": {"code": "rate_limited", "message": "slow down"}}),
            (503, {}, {"error": {"code": "unavailable", "message": "retry me"}}),
            (200, {}, {"data": {"outcome": "eligible"}}),
        ])
        client = KenriClient(base_url, max_retries=2, retry_base_delay=0.001, max_retry_delay=0.005)
        res = client.evaluate({"id": "s1"}, {}, "2026-12-20")
        self.assertEqual(res["data"]["outcome"], "eligible")
        self.assertEqual(state["calls"], 3)

    def test_does_not_retry_non_retryable_status_and_raises_after_exhaustion(self):
        base_url, state = self._serve_sequence([
            (400, {}, {"error": {"code": "bad_request", "message": "nope"}}),
        ])
        client = KenriClient(base_url, max_retries=2, retry_base_delay=0.001)
        with self.assertRaises(KenriApiError) as caught:
            client.list_schemes()
        self.assertEqual(caught.exception.status, 400)
        self.assertEqual(state["calls"], 1)

        exhaust_url, exhaust_state = self._serve_sequence([
            (503, {}, {"error": {"code": "unavailable", "message": "down"}}),
            (503, {}, {"error": {"code": "unavailable", "message": "still down"}}),
        ])
        exhaust_client = KenriClient(exhaust_url, max_retries=1, retry_base_delay=0.001, max_retry_delay=0.002)
        with self.assertRaises(KenriApiError) as caught2:
            exhaust_client.list_schemes()
        self.assertEqual(caught2.exception.status, 503)
        self.assertEqual(exhaust_state["calls"], 2)

    def test_validates_max_retries_in_init_and_request(self):
        for bad in (-1, True, "2", 1.5):
            with self.assertRaises(ValueError):
                KenriClient("http://localhost", max_retries=bad)  # type: ignore[arg-type]
        client = KenriClient("http://localhost")
        with self.assertRaises(ValueError):
            client._request("/v1/schemes", max_retries=-1)

    def test_async_client_forwards_retry_configuration(self):
        import asyncio

        base_url, state = self._serve_sequence([
            (429, {"Retry-After": "0"}, {"error": {"code": "rate_limited", "message": "slow down"}}),
            (200, {}, {"data": [{"scheme_id": "s1", "outcome": "eligible"}]}),
        ])

        async def _run():
            async with AsyncClient(base_url, max_retries=1, retry_base_delay=0.001) as client:
                return await client.screen([{"id": "s1"}], {}, "2026-12-20")

        res = asyncio.run(_run())
        self.assertEqual(res["data"][0]["outcome"], "eligible")
        self.assertEqual(state["calls"], 2)

    def test_retries_support_http_date_retry_after_with_controlled_clock(self):
        from datetime import datetime, timezone
        from email.utils import format_datetime
        from unittest.mock import patch

        from kenri_client import _parse_retry_after_seconds

        fixed_now = 1_700_000_000.0
        with patch("kenri_client.time.time", return_value=fixed_now):
            future_5s = format_datetime(datetime.fromtimestamp(fixed_now + 5, tz=timezone.utc), usegmt=True)
            future_30s = format_datetime(datetime.fromtimestamp(fixed_now + 30, tz=timezone.utc), usegmt=True)
            past_5s = format_datetime(datetime.fromtimestamp(fixed_now - 5, tz=timezone.utc), usegmt=True)

            self.assertAlmostEqual(_parse_retry_after_seconds(future_5s), 5.0, places=2)
            self.assertEqual(_parse_retry_after_seconds(future_30s), 10.0)
            self.assertEqual(_parse_retry_after_seconds(past_5s), 0.0)
            self.assertIsNone(_parse_retry_after_seconds("not-a-valid-http-date"))

            sleep_calls: list[float] = []
            base_url, state = self._serve_sequence([
                (503, {"Retry-After": future_5s}, {"error": {"code": "unavailable", "message": "wait"}}),
                (200, {}, {"data": {"outcome": "eligible"}}),
            ])
            with patch("kenri_client.time.sleep", side_effect=sleep_calls.append):
                client = KenriClient(base_url, max_retries=1, retry_base_delay=0.1)
                res = client.list_schemes()
            self.assertEqual(res["data"]["outcome"], "eligible")
            self.assertEqual(state["calls"], 2)
            self.assertEqual(len(sleep_calls), 1)
            self.assertAlmostEqual(sleep_calls[0], 5.0, places=2)


if __name__ == "__main__":
    unittest.main()
