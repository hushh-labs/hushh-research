import ast
import io
import json
import signal
import socket
import sys
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, redirect_stderr, redirect_stdout
from http.client import HTTPResponse
from pathlib import Path
from unittest.mock import patch

import responder

NOTICE = (
    "One is temporarily unavailable. SOS and live location are off. "
    "If you need emergency help, call local emergency services now."
)


class MaintenanceTest(unittest.TestCase):
    def setUp(self) -> None:
        for name in (
            "socket.socket.connect_ex",
            "socket.socket.sendto",
            "socket.create_connection",
            "socket.getaddrinfo",
            "socket.getfqdn",
        ):
            self.enterContext(patch(name, side_effect=AssertionError(name)))
        self.server = responder.Server(("127.0.0.1", 0), responder.Handler)
        self.addCleanup(self.server.server_close)
        local = ("127.0.0.1", self.server.server_port)
        connect = socket.socket.connect

        def local_only(client: socket.socket, address: tuple[str, int]) -> None:
            self.assertEqual(address, local)
            connect(client, address)

        self.enterContext(patch.object(socket.socket, "connect", local_only))
        thread = threading.Thread(target=self.server.serve_forever, args=(0.01,))
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(self.server.shutdown)

    def connect(self) -> socket.socket:
        client = socket.socket()
        client.settimeout(3)
        client.connect(("127.0.0.1", self.server.server_port))
        return client

    def exchange(
        self,
        method: str,
        target: str,
        headers: str = "",
        payload: bytes = b"",
        separate: bool = False,
    ) -> tuple[HTTPResponse, bytes]:
        with self.connect() as client:
            request = (
                f"{method} {target} HTTP/1.1\r\nHost: local\r\n{headers}\r\n".encode()
            )
            if separate:
                client.sendall(request)
                client.sendall(payload)
            else:
                client.sendall(request + payload)
            # Parse HEAD as GET so an accidental body cannot be hidden by HTTPResponse.
            response = HTTPResponse(client)
            response.begin()
            body = response.read() if method != "HEAD" else response.fp.read()
            response.close()
            self.assertEqual(response.getheader("Cache-Control"), "no-store")
            self.assertEqual(response.getheader("Connection"), "close")
            if method == "HEAD" or response.status == 204:
                self.assertEqual(body, b"")
            else:
                self.assertEqual(
                    int(response.getheader("Content-Length") or 0), len(body)
                )
            return response, body

    def test_exact_health(self) -> None:
        expected = b'{"status":"ok","mode":"maintenance"}'
        for method in ("GET", "HEAD"):
            response, body = self.exchange(method, "/health", "Accept: text/html\r\n")
            self.assertEqual(response.status, 200)
            self.assertEqual(response.getheader("Content-Type"), "application/json")
            self.assertEqual(response.getheader("Content-Length"), str(len(expected)))
            self.assertIsNone(response.getheader("Retry-After"))
            self.assertEqual(body, expected if method == "GET" else b"")

    def test_all_other_requests(self) -> None:
        detail = {"code": "MAINTENANCE", "message": NOTICE}
        for method in (
            "GET",
            "HEAD",
            "POST",
            "PUT",
            "PATCH",
            "DELETE",
            "OPTIONS",
            "TRACE",
            "CONNECT",
            "PROPFIND",
            "get",
        ):
            for path in (
                "/",
                "/health",
                "/health/",
                "/health/extra",
                "//health",
                "/health?probe",
                "/%68ealth",
                "/HEALTH",
                "/api/sos",
            ):
                if method in {"GET", "HEAD"} and path == "/health":
                    continue
                with self.subTest(method=method, path=path):
                    response, body = self.exchange(method, path)
                    self.assertEqual(response.status, 503)
                    self.assertEqual(response.getheader("Retry-After"), "60")
                    self.assertEqual(response.getheader("Vary"), "Origin, Accept")
                    self.assertEqual(
                        response.getheader("Content-Type"), "application/json"
                    )
                    if method != "HEAD":
                        self.assertEqual(json.loads(body), {**detail, "detail": detail})

    def test_accept(self) -> None:
        for accept, html in (
            ("text/html,application/xhtml+xml,*/*;q=0.8", True),
            ("application/json;q=0.3, TEXT/HTML; q=0.9", True),
            ("text/html;q=0.1,application/json", False),
            ("text/html,application/json", False),
            ("text/html;q=0,*/*", False),
            ("text/html;q=invalid", False),
            ("*/*", False),
        ):
            with self.subTest(accept=accept):
                headers = f"Accept: {accept}\r\n"
                response, body = self.exchange("GET", "/", headers)
                head, _ = self.exchange("HEAD", "/", headers)
                self.assertEqual(response.status, 503)
                self.assertEqual(response.getheaders(), head.getheaders())
                self.assertIn(NOTICE.encode(), body)
                self.assertEqual(body.startswith(b"<!doctype html>"), html)
                self.assertEqual(
                    response.getheader("Content-Type"),
                    "text/html; charset=utf-8" if html else "application/json",
                )
                self.assertNotIn(b"http", body)

    def test_uploads(self) -> None:
        for method in ("POST", "PUT", "PATCH"):
            for size in (0, 200, 5 * 1024, 200 * 1024, 2 * 1024 * 1024):
                for separate in (False, True):
                    with self.subTest(method=method, size=size, separate=separate):
                        response, body = self.exchange(
                            method,
                            "/sos",
                            f"Content-Length: {size}\r\n",
                            bytes(size),
                            separate,
                        )
                        self.assertEqual(response.status, 503)
                        self.assertEqual(json.loads(body)["detail"]["message"], NOTICE)

    def test_simultaneous_sos_posts(self) -> None:
        burst = threading.Barrier(40, timeout=3)
        request = (
            b"POST /sos HTTP/1.1\r\nHost: local\r\nContent-Length: 200\r\n\r\n"
            + bytes(200)
        )

        def post() -> None:
            with self.connect() as client:
                burst.wait()
                client.sendall(request)
                with HTTPResponse(client) as response:
                    response.begin()
                    self.assertEqual(response.status, 503)
                    self.assertEqual(response.read(), responder.JSON)

        with ThreadPoolExecutor(max_workers=burst.parties) as pool:
            replies = [pool.submit(post) for _ in range(burst.parties)]
            for index, reply in enumerate(replies):
                with self.subTest(client=index):
                    reply.result()

    def test_health_while_stalled(self) -> None:
        with ExitStack() as stack:
            for _ in range(3):
                client = stack.enter_context(self.connect())
                client.sendall(b"POST /slow HTTP/1.1\r\nHost: local\r\n")
            start = time.monotonic()
            response, body = self.exchange("GET", "/health")
            self.assertLess(time.monotonic() - start, 0.5)
            self.assertEqual(response.status, 200)
            self.assertEqual(body, responder.HEALTH)

    def test_connection_cap_and_recovery(self) -> None:
        with ExitStack() as stack:
            for _ in range(responder.MAX_CONNECTIONS):
                client = stack.enter_context(self.connect())
                client.sendall(b"GET /")
            with self.connect() as overflow:
                overflow.settimeout(0.5)
                self.assertEqual(overflow.recv(1), b"")
        self.wait_for_workers(1.5)
        self.assertEqual(self.exchange("GET", "/health")[0].status, 200)

    def wait_for_workers(self, timeout: float) -> None:
        deadline = time.monotonic() + timeout
        with ExitStack() as stack:
            for _ in range(responder.MAX_CONNECTIONS):
                self.assertTrue(
                    self.server.slots.acquire(timeout=deadline - time.monotonic())
                )
                stack.callback(self.server.slots.release)

    def test_drain_limits(self) -> None:
        # Keep sending side open. With no EOF, only the byte or time limit frees the slot.
        for size in (1, responder.MAX_BODY):
            with self.connect() as client:
                request = b"POST /sos HTTP/1.1\r\nHost: local\r\nContent-Length: 99999999\r\n\r\n"
                client.sendall(request + bytes(size))
                with HTTPResponse(client) as response:
                    response.begin()
                    self.assertEqual(response.status, 503)
                    self.assertEqual(response.read(), responder.JSON)
                self.assertEqual(client.recv(1), b"")
                self.wait_for_workers(1.0 if size == 1 else 0.4)

    def test_oversized_upload_is_cut_off(self) -> None:
        with self.connect() as client:
            client.sendall(b"PUT / HTTP/1.1\r\nContent-Length: 99999999\r\n\r\n")
            with HTTPResponse(client) as response:
                response.begin()
                self.assertEqual(response.status, 503)
                self.assertEqual(response.read(), responder.JSON)
            try:
                client.sendall(bytes(responder.MAX_BODY * 2))
            except ConnectionError:
                pass
            self.wait_for_workers(0.4)

    def test_allowed_origins(self) -> None:
        for origin in (
            "app://localhost",
            "capacitor://localhost",
            "https://localhost",
            "https://one.hussh.ai",
            "https://one.hussh.si",
            "https://one.hushh.ai",
        ):
            headers = f"Origin: {origin}\r\n"
            preflight = headers + (
                "Access-Control-Request-Method: POST\r\n"
                "Access-Control-Request-Headers: Authorization, content-type, X-Request-Id\r\n"
            )
            options, empty = self.exchange("OPTIONS", "/sos", preflight)
            self.assertEqual(options.status, 204)
            self.assertEqual(empty, b"")
            self.assertEqual(
                options.getheader("Access-Control-Allow-Methods"),
                "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS",
            )
            self.assertEqual(
                options.getheader("Access-Control-Allow-Headers"),
                "authorization, content-type, x-request-id",
            )
            self.assertEqual(options.getheader("Access-Control-Max-Age"), "0")
            self.assertEqual(
                options.getheader("Vary"),
                "Origin, Access-Control-Request-Method, Access-Control-Request-Headers",
            )
            response, body = self.exchange("POST", "/sos", headers)
            self.assertEqual(response.status, 503)
            self.assertIn(NOTICE.encode(), body)
            self.assertEqual(
                response.getheader("Access-Control-Expose-Headers"), "Retry-After"
            )
            self.assertEqual(response.getheader("Vary"), "Origin, Accept")
            for reply in (options, response):
                self.assertEqual(reply.getheader("Access-Control-Allow-Origin"), origin)
                self.assertEqual(
                    reply.getheader("Access-Control-Allow-Credentials"), "true"
                )
                self.assertIsNone(reply.getheader("Set-Cookie"))

    def test_target_isolation(self) -> None:
        native = {"app://localhost", "capacitor://localhost", "https://localhost"}
        production = {
            "https://one.hussh.si",
            "https://one.hussh.ai",
            "https://one.hushh.ai",
        }
        uat = {
            "https://uat.one.hussh.si",
            "https://uat.one.hussh.ai",
            "https://uat.one.hushh.ai",
        }
        self.assertEqual(responder.ORIGINS, native | production)
        with self.assertRaises(ValueError):
            responder.allowed_origins("unknown")
        for target, web in (("production", production), ("uat", uat)):
            origins = responder.allowed_origins(target)
            self.assertEqual(origins, native | web)
            with patch.object(responder, "ORIGINS", origins):
                for origin in native | production | uat | {"https://example.org"}:
                    headers = f"Origin: {origin}\r\nAccess-Control-Request-Method: GET\r\n"
                    for method in ("GET", "OPTIONS"):
                        reply, body = self.exchange(method, "/vault", headers)
                        allowed = origin in native | web
                        self.assertEqual(
                            reply.status, 204 if allowed and method == "OPTIONS" else 503
                        )
                        self.assertEqual(
                            reply.getheader("Access-Control-Allow-Origin"),
                            origin if allowed else None,
                        )
                        self.assertNotIn("404", reply.reason)
                        self.assertNotIn(b"404", body)

    def test_no_cors_grant(self) -> None:
        for origin in (
            "null",
            "https://one.hussh.ai.example",
            "http://localhost",
            "*",
            "https://localhost\r\nOrigin: app://localhost",
        ):
            for method in ("GET", "OPTIONS"):
                response, _ = self.exchange(
                    method,
                    "/",
                    f"Origin: {origin}\r\nAccess-Control-Request-Method: GET\r\n",
                )
                self.assertEqual(response.status, 503)
                self.assertFalse(
                    any(
                        k.lower().startswith("access-control-")
                        for k, _ in response.getheaders()
                    )
                )
        for extra in (
            "",
            "Access-Control-Request-Method: TRACE\r\n",
            "Access-Control-Request-Method: POST\r\nAccess-Control-Request-Headers: Authorization, X-Unknown\r\n",
        ):
            response, _ = self.exchange(
                "OPTIONS", "/", "Origin: app://localhost\r\n" + extra
            )
            self.assertEqual(response.status, 503)
            self.assertIsNone(response.getheader("Access-Control-Allow-Methods"))
            self.assertIsNone(response.getheader("Access-Control-Allow-Headers"))

    def test_bounded_headers_and_no_logging(self) -> None:
        with self.connect() as client:
            client.sendall(b"GET /health HTTP/1.1\r\nX: " + b"x" * responder.MAX_HEAD)
            try:
                self.assertEqual(client.recv(1), b"")
            except ConnectionResetError:
                pass
        logs = io.StringIO()
        with redirect_stdout(logs), redirect_stderr(logs):
            _, body = self.exchange(
                "POST",
                "/?x=fixture",
                "Authorization: Bearer fixture\r\nCookie: x=fixture\r\n"
                "Expect: 100-continue\r\nContent-Length: 7\r\n",
                b"fixture",
            )
        self.assertEqual(logs.getvalue(), "")
        self.assertNotIn(b"fixture", body)

    def test_only_stdlib(self) -> None:
        for node in ast.walk(ast.parse(Path(responder.__file__).read_bytes())):
            if isinstance(node, ast.ImportFrom):
                self.assertIn(
                    (node.module or "").split(".")[0], sys.stdlib_module_names
                )
            if isinstance(node, ast.Import):
                for alias in node.names:
                    self.assertIn(alias.name.split(".")[0], sys.stdlib_module_names)

    def test_sigterm_closes_server(self) -> None:
        previous = signal.getsignal(signal.SIGTERM)
        self.addCleanup(signal.signal, signal.SIGTERM, previous)
        with (
            patch("socket.socket.bind"),
            patch("socket.socket.listen"),
            patch.object(
                responder.Server,
                "serve_forever",
                side_effect=lambda: signal.raise_signal(signal.SIGTERM),
            ),
            patch.object(responder.Server, "server_close", autospec=True) as close,
            self.assertRaises(SystemExit) as exited,
        ):
            responder.main()
        self.assertEqual(exited.exception.code, 0)
        close.assert_called_once()
        close.call_args.args[0].socket.close()
