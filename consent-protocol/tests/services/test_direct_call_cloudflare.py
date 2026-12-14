import json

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
    client = httpx.Client
    requests = []

    def handler(request):
        requests.append(request)
        return httpx.Response(status, stream=httpx.ByteStream(json.dumps(data).encode()))

    monkeypatch.setattr(
        "hushh_mcp.services.direct_call_cloudflare.httpx.Client",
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
