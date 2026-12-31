"""Fixed maintenance responses. One request per connection, no application runtime."""

import io
import json
import os
import signal
import socket
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, HTTPServer
from socketserver import TCPServer

NOTICE = (
    "One is temporarily unavailable. SOS and live location are off. "
    "If you need emergency help, call local emergency services now."
)
HEALTH = b'{"status":"ok","mode":"maintenance"}'
DETAIL = {"code": "MAINTENANCE", "message": NOTICE}
JSON = json.dumps({**DETAIL, "detail": DETAIL}, separators=(",", ":")).encode()
HTML = (
    '<!doctype html><html lang="en"><meta charset="utf-8">'
    '<meta name="viewport" content="width=device-width,initial-scale=1">'
    "<title>One is temporarily unavailable</title>"
    "<style>body{font:1.25rem/1.55 system-ui;margin:15vh auto;padding:0 1.5rem;"
    "max-width:32em;color-scheme:light dark}</style>"
    f"<main><h1>One</h1><p>{NOTICE}</p></main></html>"
).encode()
MAX_HEAD = 32768
MAX_BODY = 2 * 1024 * 1024
DRAIN_SECONDS = 0.5
MAX_CONNECTIONS = 64


def allowed_origins(target: str) -> frozenset[str]:
    if target not in ("production", "uat"):
        raise ValueError("MAINTENANCE_TARGET must be production or uat")
    prefix = "uat." if target == "uat" else ""
    return frozenset(
        {
            "app://localhost",
            "capacitor://localhost",
            "https://localhost",
            f"https://{prefix}one.hussh.ai",
            f"https://{prefix}one.hussh.si",
            f"https://{prefix}one.hushh.ai",
        }
    )


ORIGINS = allowed_origins(os.getenv("MAINTENANCE_TARGET", "production"))
METHODS = ("GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS")
# Standalone snapshot of http_security_headers.CORS_ALLOWED_HEADERS at 12c3a9d477.
HEADERS = frozenset(
    """
Accept Accept-Language Authorization Baggage Cache-Control Content-Language Content-Type
Idempotency-Key If-Match If-Modified-Since If-None-Match Last-Event-Id
Mcp-Protocol-Version Mcp-Session-Id Origin Pragma Range Traceparent Tracestate
X-Agent-Conversation-Id X-Agent-Model X-Api-Key X-Browser-Pod-Incarnation
X-Browser-Task-Id X-Calendar-Hold X-Cipher-Mime-Type X-Cipher-Plaintext-Bytes
X-Cipher-Sha256 X-Cipher-Ttl-Seconds X-Client-Id X-Client-Version X-Cloud-Trace-Context
X-Connection-Person-Ref X-Consent-Token X-Correlation-Id X-Export-Revision X-Feature-Flags
X-Files-Library-Id X-Files-Mutation-Lease X-Hushh-Auth-Refresh-Retry
X-Hushh-Client-Version X-Hushh-Consent X-Hushh-Developer-Token X-Hushh-Maintenance-Token
X-Hushh-Pod-Id X-Hushh-Proxy-Authorization X-Hushh-Screen X-Hushh-Tech-Client-Ip
X-Hussh-Calendar-Grant X-Hussh-Chat-Key X-Hussh-Client-Version X-Hussh-Email-Grant
X-Hussh-Hub-Proof X-Hussh-Invoke-Grant X-Hussh-Local-Uid X-Hussh-Location-Grant
X-Hussh-Marketplace-Grant X-Hussh-Nav-Grant X-Hussh-Pod-Key-Id X-Hussh-Pwm-Usage
X-Hussh-Voice-Session X-Identity-Verification X-Mcp-Developer-Token X-Metrics-Signature
X-Metrics-Timestamp X-One-Chat-Transport X-One-Gmail-Access-Token X-Pkm-Chunk-Index
X-Pkm-Ingestion-Id X-Plg-Signature X-Plg-Timestamp X-Plg-Version X-Pod-Session
X-Request-Id X-Request-Timestamp-Ms X-Requested-With X-Session-Token X-Trace-Id
X-Voice-Turn-Id
""".lower().split()
)


def prefers_html(accept: str) -> bool:
    weights: dict[str, float] = {}
    for item in accept.lower().split(","):
        media, *params = item.split(";")
        weight = 1.0
        for param in params:
            key, _, value = param.partition("=")
            if key.strip() == "q":
                try:
                    weight = float(value)
                except ValueError:
                    weight = 0.0
                break
        weights[media.strip()] = weight if 0 <= weight <= 1 else 0.0
    default = weights.get("*/*", 0.0)
    return weights.get("text/html", weights.get("text/*", default)) > weights.get(
        "application/json", weights.get("application/*", default)
    )


class Handler(BaseHTTPRequestHandler):
    timeout = 1

    def log_message(self, format: str, *args: object) -> None:
        pass

    def handle(self) -> None:
        # No buffered socket reads beyond the end of headers, even with a pipelined body.
        deadline = time.monotonic() + self.timeout
        head = bytearray()
        while not head.endswith((b"\n\n", b"\n\r\n")):
            if len(head) >= MAX_HEAD or time.monotonic() >= deadline:
                return
            byte = self.connection.recv(1)
            if not byte:
                return
            head.extend(byte)
        self.rfile.close()
        self.rfile = io.BytesIO(head)
        self.raw_requestline = self.rfile.readline()
        if not self.parse_request():
            return

        # parse_request normalizes leading double slashes. Health requires the raw target.
        healthy = (
            self.command in {"GET", "HEAD"} and self.requestline.split()[1] == "/health"
        )
        origins = self.headers.get_all("Origin", [])
        origin = origins[0] if len(origins) == 1 and origins[0] in ORIGINS else None
        if self.command == "OPTIONS" and origin and self.preflight(origin):
            return

        html = not healthy and prefers_html(
            ",".join(self.headers.get_all("Accept", []))
        )
        body = HEALTH if healthy else HTML if html else JSON
        self.send_response_only(200 if healthy else 503)
        self.send_header(
            "Content-Type", "text/html; charset=utf-8" if html else "application/json"
        )
        self.send_header("Content-Length", str(len(body)))
        if not healthy:
            self.send_header("Retry-After", "60")
            self.send_header("Vary", "Origin, Accept")
            if origin:
                self.send_header("Access-Control-Expose-Headers", "Retry-After")
        self.finish_headers(None if healthy else origin)
        if self.command != "HEAD":
            self.wfile.write(body)

    def preflight(self, origin: str) -> bool:
        methods = self.headers.get_all("Access-Control-Request-Method", [])
        names = [
            name.strip(" \t").lower()
            for line in self.headers.get_all("Access-Control-Request-Headers", [])
            for name in line.split(",")
        ]
        if (
            len(methods) != 1
            or methods[0] not in METHODS
            or not HEADERS.issuperset(names)
        ):
            return False
        self.send_response_only(204)
        self.send_header("Access-Control-Allow-Methods", ", ".join(METHODS))
        if names:
            self.send_header("Access-Control-Allow-Headers", ", ".join(names))
        self.send_header("Access-Control-Max-Age", "0")
        self.send_header(
            "Vary",
            "Origin, Access-Control-Request-Method, Access-Control-Request-Headers",
        )
        self.finish_headers(origin)
        return True

    def finish_headers(self, origin: str | None) -> None:
        if origin:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Access-Control-Allow-Credentials", "true")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self.end_headers()


class Server(HTTPServer):
    request_queue_size = 128

    def __init__(self, address: tuple[str, int], handler: type[Handler]) -> None:
        self.pool = ThreadPoolExecutor(max_workers=MAX_CONNECTIONS)
        self.slots = threading.BoundedSemaphore(MAX_CONNECTIONS)
        super().__init__(address, handler)

    def server_bind(self) -> None:
        # HTTPServer.server_bind would perform a reverse DNS lookup.
        TCPServer.server_bind(self)
        self.server_name = str(self.server_address[0])
        self.server_port = self.server_address[1]

    def process_request(
        self,
        request: socket.socket | tuple[bytes, socket.socket],
        client_address: tuple[str, int],
    ) -> None:
        assert isinstance(request, socket.socket)
        if not self.slots.acquire(blocking=False):
            self.shutdown_request(request)
            return
        self.pool.submit(self.serve_connection, request, client_address)

    def serve_connection(
        self, request: socket.socket, address: tuple[str, int]
    ) -> None:
        try:
            with request:
                self.finish_request(request, address)
                # Closing with unread uploads can reset TCP and discard the SOS response.
                request.shutdown(socket.SHUT_WR)
                deadline = time.monotonic() + DRAIN_SECONDS
                remaining = MAX_BODY
                while remaining and (budget := deadline - time.monotonic()) > 0:
                    request.settimeout(budget)
                    chunk = request.recv(min(65536, remaining))
                    if not chunk:
                        break
                    remaining -= len(chunk)
        except OSError:
            pass
        finally:
            self.slots.release()

    def server_close(self) -> None:
        super().server_close()
        self.pool.shutdown()


def main() -> None:
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    with Server(("0.0.0.0", int(os.environ.get("PORT", "8080"))), Handler) as server:
        server.serve_forever()


if __name__ == "__main__":
    main()
