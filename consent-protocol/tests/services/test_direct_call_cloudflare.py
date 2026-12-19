import asyncio
import json
import time

import httpx
import pytest

from hushh_mcp.services.direct_call_cloudflare import CloudflareRelay
from hushh_mcp.services.direct_call_policy import CallError
from hushh_mcp.services.direct_calls_service import relay_config
from mcp_modules.log_redaction import redact_log_value

UDP = "turn:turn.cloudflare.com:3478?transport=udp"
TLS = "turns:turn.cloudflare.com:443?transport=tcp"


def response(urls=None):
    return {
        "iceServers": [
            {"urls": ["stun:stun.cloudflare.com:3478", "stun:stun.cloudflare.com:443"]},
            {
                "urls": urls if urls is not None else [UDP, TLS],
                "username": "user",
                "credential": "secret",
            },
        ]
    }


def invoke(monkeypatch, data, status=201):
    client = httpx.AsyncClient
    requests = []

    def handler(request):
        requests.append(request)
        return httpx.Response(status, stream=httpx.ByteStream(json.dumps(data).encode()))

    monkeypatch.setattr(
        "hushh_mcp.services.direct_call_cloudflare.httpx.AsyncClient",
        lambda **kwargs: client(transport=httpx.MockTransport(handler), **kwargs),
    )
    result = CloudflareRelay("fakekey", "fake-token").credentials(
        call_id="call", device_id="device", now=100, expires_at=3700
    )
    return result, requests


def test_cloudflare_filters_stun_and_bounds_credentials(monkeypatch):
    result, requests = invoke(monkeypatch, response())
    assert result == {
        "iceTransportPolicy": "relay",
        "expiresAt": 3689,
        "iceServers": [{"urls": [UDP, TLS], "username": "user", "credential": "secret"}],
    }
    assert json.loads(requests[0].content) == {"ttl": 3589}
    assert "fakekey" not in str(redact_log_value(str(requests[0].url)))
    assert "fake-token" not in repr(CloudflareRelay("fakekey", "fake-token"))


@pytest.mark.parametrize(
    "body,status",
    [
        (response([UDP]), 201),
        (response([UDP, TLS, "turn:evil.example:443?transport=tcp"]), 201),
        (response([UDP, "stun:stun.cloudflare.com:443", TLS]), 201),
        ({"iceServers": []}, 201),
        ({"iceServers": "bad"}, 201),
        (response(), 302),
        (response(), 500),
    ],
)
def test_cloudflare_fails_closed(monkeypatch, body, status):
    with pytest.raises(CallError, match="unavailable"):
        invoke(monkeypatch, body, status)


def test_cloudflare_selection_requires_complete_explicit_configuration(monkeypatch):
    monkeypatch.setenv("DIRECT_CALLS_TURN_PROVIDER", "cloudflare")
    monkeypatch.delenv("DIRECT_CALLS_CLOUDFLARE_TURN_KEY_ID", raising=False)
    monkeypatch.delenv("DIRECT_CALLS_CLOUDFLARE_TURN_API_TOKEN", raising=False)
    with pytest.raises(CallError):
        relay_config()
    monkeypatch.setenv("DIRECT_CALLS_CLOUDFLARE_TURN_KEY_ID", "fakekey")
    monkeypatch.setenv("DIRECT_CALLS_CLOUDFLARE_TURN_API_TOKEN", "fake-token")
    assert isinstance(relay_config(), CloudflareRelay)
    monkeypatch.setenv("DIRECT_CALLS_TURN_PROVIDER", "unrecognized")
    with pytest.raises(CallError):
        relay_config()


@pytest.mark.parametrize("phase", ["headers", "body"])
def test_cloudflare_total_deadline_cancels_slow_responses(monkeypatch, phase):
    client = httpx.AsyncClient

    class SlowBody(httpx.AsyncByteStream):
        async def __aiter__(self):
            while True:
                await asyncio.sleep(0.01)
                yield b"x"

    async def handler(_request):
        if phase == "headers":
            await asyncio.sleep(1)
        return httpx.Response(201, stream=SlowBody())

    monkeypatch.setattr("hushh_mcp.services.direct_call_cloudflare._REQUEST_BUDGET", 0.1)
    monkeypatch.setattr(
        "hushh_mcp.services.direct_call_cloudflare.httpx.AsyncClient",
        lambda **kwargs: client(transport=httpx.MockTransport(handler), **kwargs),
    )
    start = time.monotonic()
    with pytest.raises(CallError, match="unavailable"):
        CloudflareRelay("fakekey", "fake-token").credentials(
            call_id="call", device_id="device", now=100, expires_at=1000
        )
    assert time.monotonic() - start < 1


def test_cloudflare_rejects_oversized_response(monkeypatch):
    with pytest.raises(CallError, match="unavailable"):
        invoke(monkeypatch, {"iceServers": [], "padding": "x" * 20000})


def test_cloudflare_deadline_does_not_wait_for_stuck_dns_executor(monkeypatch):
    client = httpx.AsyncClient

    async def handler(_request):
        # DNS resolution uses the loop's executor, whose work cannot be
        # cancelled immediately after an async timeout.
        await asyncio.to_thread(time.sleep, 1)
        return httpx.Response(201, json=response())

    monkeypatch.setattr("hushh_mcp.services.direct_call_cloudflare._REQUEST_BUDGET", 0.1)
    monkeypatch.setattr(
        "hushh_mcp.services.direct_call_cloudflare.httpx.AsyncClient",
        lambda **kwargs: client(transport=httpx.MockTransport(handler), **kwargs),
    )
    start = time.monotonic()
    with pytest.raises(CallError, match="unavailable"):
        CloudflareRelay("fakekey", "fake-token").credentials(
            call_id="call", device_id="device", now=100, expires_at=1000
        )
    assert time.monotonic() - start < 0.7


def test_cloudflare_does_not_expose_provider_exception(monkeypatch):
    client = httpx.AsyncClient

    def handler(_request):
        raise httpx.ConnectError("fake-token")

    monkeypatch.setattr(
        "hushh_mcp.services.direct_call_cloudflare.httpx.AsyncClient",
        lambda **kwargs: client(transport=httpx.MockTransport(handler), **kwargs),
    )
    with pytest.raises(CallError) as exc:
        CloudflareRelay("fakekey", "fake-token").credentials(
            call_id="call", device_id="device", now=100, expires_at=1000
        )
    assert "fake-token" not in str(exc.value)
    assert exc.value.__cause__ is None
