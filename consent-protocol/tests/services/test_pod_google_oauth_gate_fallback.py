"""A Sentinel gate with no Google web client must not take Gmail offline.

On 2026-11-27 every private-mailbox read on UAT failed with 503: the pod's token refresh went
to the Sentinel gate, which held no web client and answered 400, and the exchange (unlike the
readiness check) never fell back to the pod's own sidecar.
"""

from __future__ import annotations

import json
import secrets
from pathlib import Path
from urllib.parse import parse_qsl

import httpx
import pytest

from hushh_mcp.services import pod_google_oauth
from hushh_mcp.services.agent_sandbox.sentinel_proxy_server import (
    GOOGLE_OAUTH_GATE_UNCONFIGURED,
    ModelSurrogateGrant,
    SentinelProxyRuntime,
)
from tests.test_pod_connector_doors import G, _id_token

TOKEN_URL = pod_google_oauth.TOKEN_URL
GATE = "http://gate.test"
REFRESH = {
    "grant_type": "refresh_token",
    "client_id": "123456789-abcdefghij.apps.googleusercontent.com",
    "refresh_token": "1//refresh",
    "scope": "https://www.googleapis.com/auth/gmail.readonly",
}


@pytest.fixture
def pod(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr("hushh_mcp.services.pod_owner_cloud.hosted_ace_runtime", lambda: True)
    monkeypatch.setenv("HUSSH_MODEL_GATEWAY_URL", GATE)
    monkeypatch.setenv("HUSSH_MODEL_GATEWAY_TOKEN", "surrogate")
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "uat")
    calls: list[str] = []
    answers: dict[str, tuple[int, dict]] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(str(request.url))
        status, body = answers[str(request.url)]
        return httpx.Response(status, json=body)

    real = httpx.AsyncClient

    class Client(real):  # type: ignore[misc, valid-type]
        def __init__(self, *args, **kwargs):
            kwargs["transport"] = httpx.MockTransport(handler)
            super().__init__(*args, **kwargs)

    monkeypatch.setattr(httpx, "AsyncClient", Client)
    return calls, answers


GATE_EXCHANGE = f"{GATE}/v1/oauth/google/exchange"
SIDECAR = "http://127.0.0.1:8764/exchange"
GRANT = {"access_token": "ya29.ok", "scope": REFRESH["scope"], "expires_in": 3599}


@pytest.mark.asyncio
async def test_a_gate_without_a_client_hands_the_exchange_to_the_uat_sidecar(pod) -> None:
    calls, answers = pod
    answers[GATE_EXCHANGE] = (503, {"error": GOOGLE_OAUTH_GATE_UNCONFIGURED})
    answers[SIDECAR] = (200, GRANT)
    status, body = await pod_google_oauth.hosted_web_oauth_exchange(TOKEN_URL, REFRESH)
    assert (status, body) == (200, GRANT)
    assert calls == [GATE_EXCHANGE, SIDECAR]


@pytest.mark.asyncio
async def test_a_configured_gate_answers_alone_and_a_real_refusal_is_final(pod) -> None:
    calls, answers = pod
    answers[GATE_EXCHANGE] = (200, GRANT)
    assert (await pod_google_oauth.hosted_web_oauth_exchange(TOKEN_URL, REFRESH))[0] == 200
    answers[GATE_EXCHANGE] = (400, {"error": "invalid_grant"})
    status, body = await pod_google_oauth.hosted_web_oauth_exchange(TOKEN_URL, REFRESH)
    assert (status, body) == (400, {"error": "invalid_grant"})
    # Google's own refusal is never retried through the sidecar.
    assert SIDECAR not in calls


@pytest.mark.asyncio
async def test_outside_uat_an_unconfigured_gate_is_reported_not_bypassed(
    pod, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls, answers = pod
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "production")
    answers[GATE_EXCHANGE] = (503, {"error": GOOGLE_OAUTH_GATE_UNCONFIGURED})
    status, body = await pod_google_oauth.hosted_web_oauth_exchange(TOKEN_URL, REFRESH)
    assert (status, body) == (503, {"error": GOOGLE_OAUTH_GATE_UNCONFIGURED})
    assert SIDECAR not in calls


def test_the_gate_names_an_unconfigured_client_instead_of_refusing_the_request(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    for name in (
        "GOOGLE_WEB_OAUTH_CLIENT_ID",
        "GOOGLE_WEB_OAUTH_CLIENT_SECRET",
        "GOOGLE_UAT_MAIL_WEB_CLIENT_ID",
        "GOOGLE_UAT_MAIL_WEB_CLIENT_SECRET",
        "GOOGLE_OAUTH_CLIENT_ID",
        "GOOGLE_OAUTH_CLIENT_SECRET",
    ):
        monkeypatch.delenv(name, raising=False)
    runtime = SentinelProxyRuntime(
        hmac_key=b"S" * 32,
        control_token="ctrl-gate-unconfigured-01",  # noqa: S106 - synthetic test token
        audit_log_path=tmp_path / "audit.jsonl",
        proxy_port=0,
        control_port=0,
        model_gateway_port=0,
        upstream_transport=lambda *_: pytest.fail("an unconfigured gate must not reach Google"),
    )
    grant = type("Grant", (), {"lease_id": "lease", "owner_id": "owner"})()
    status, body = runtime.handle_google_oauth_exchange(grant=grant, form=REFRESH)
    # The pod reads this exact code; the two copies of it must not drift apart.
    assert (status, body) == (503, {"error": pod_google_oauth.GOOGLE_OAUTH_GATE_UNCONFIGURED})
    assert body == {"error": GOOGLE_OAUTH_GATE_UNCONFIGURED}
    assert runtime.handle_google_oauth_ready() == (503, {})
    # A malformed request is still a bad request, configured or not.
    assert runtime.handle_google_oauth_exchange(grant=grant, form={"": ""})[0] == 400


CODE = {
    "grant_type": "authorization_code",
    "client_id": REFRESH["client_id"],
    "code": "synthetic-once",
    "redirect_uri": "https://dev.one.hussh.ai",
}
CALENDAR = f"{G}calendar.events {G}calendar.freebusy {G}calendar.calendarlist.readonly"
MIXED = f"openid email {CALENDAR} {G}gmail.modify {G}gmail.settings.basic {G}contacts.readonly"


@pytest.fixture
def exchange(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("GOOGLE_WEB_OAUTH_CLIENT_ID", CODE["client_id"])
    monkeypatch.setenv("GOOGLE_WEB_OAUTH_CLIENT_SECRET", "test-only")
    calls: list[dict[str, str]] = []
    responses: list[tuple[int, object]] = []

    def upstream(url, method, _headers, raw):
        calls.append(dict(parse_qsl(raw.decode(), strict_parsing=True)))
        if url != TOKEN_URL or method != "POST" or not responses:
            pytest.fail("unexpected Google request")
        status, body = responses.pop(0)
        return status, {}, json.dumps(body).encode()

    runtime = SentinelProxyRuntime(
        hmac_key=b"S" * 32,
        control_token=secrets.token_urlsafe(24),
        audit_log_path=tmp_path / "audit.jsonl",
        proxy_port=0,
        control_port=0,
        model_gateway_port=0,
        upstream_transport=upstream,
    )

    def run(*answers, connector="calendar", form=CODE):
        responses.extend(answers)
        reply = runtime.handle_google_oauth_exchange(
            grant=ModelSurrogateGrant("test", "owner", "lease", 1), form=form, connector=connector
        )
        assert not responses
        return reply, calls

    return run


def _mixed_grant():
    return {
        "access_token": "broad",
        "refresh_token": "new",
        "id_token": _id_token(aud=CODE["client_id"], email_verified=True),
        "scope": MIXED,
    }


@pytest.mark.parametrize("scope", [MIXED, f"openid email {CALENDAR} {G}drive"])
def test_mixed_grant_releases_only_a_verified_calendar_token_and_rotation(exchange, scope):
    """Narrow with the new grant and retain the original account proof across rotation."""
    original = {**_mixed_grant(), "scope": scope}
    narrowed = {
        **GRANT,
        "scope": CALENDAR,
        "id_token": _id_token(aud=CODE["client_id"]),
        "refresh_token": "rotated",
        "debug": "private",
    }
    reply, calls = exchange((200, original), (200, narrowed))
    assert [call["grant_type"] for call in calls] == ["authorization_code", "refresh_token"]
    assert calls[1]["refresh_token"] == "new"
    assert set(calls[1]["scope"].split()) == set(CALENDAR.split())
    assert reply == (
        200,
        {
            **GRANT,
            "scope": f"openid email {CALENDAR}",
            "id_token": original["id_token"],
            "refresh_token": "rotated",
        },
    )


@pytest.mark.parametrize(
    "change",
    [
        {"scope": f"{CALENDAR} {G}gmail.modify"},
        {"scope": f"{CALENDAR} {G}contacts.readonly"},
        {"scope": f"{G}calendar.events"},
        {"access_token": "broad"},
        {"refresh_token": " "},
    ],
)
def test_scope_labels_alone_cannot_release_a_mixed_grant(exchange, change):
    """Refuse missing, extra or relabeled authority before forwarding any credential."""
    reply, _ = exchange((200, _mixed_grant()), (200, {**GRANT, "scope": CALENDAR, **change}))
    assert reply == (403, {"error": "invalid_scope"})


def test_narrowing_rejects_a_rotation_for_another_account(exchange):
    """A new refresh token must not replace the selected account with another identity."""
    other = _id_token(aud=CODE["client_id"], sub="2222222222")
    changed = {**GRANT, "scope": CALENDAR, "id_token": other, "refresh_token": "rotated"}
    reply, _ = exchange((200, _mixed_grant()), (200, changed))
    assert reply == (400, {"error": "provider_refused"})


@pytest.mark.parametrize(
    ("connector", "scope"),
    [(None, MIXED), ("calendar", MIXED + f" {G}cloud-platform"), ("drive", MIXED)],
)
def test_unbound_unknown_or_missing_grants_are_never_refreshed(exchange, connector, scope):
    """An unrelated permission alone cannot authorize a narrower grant."""
    reply, _ = exchange((200, {**_mixed_grant(), "scope": scope}), connector=connector)
    assert reply == (403, {"error": "invalid_scope"})


def test_contacts_cannot_use_the_hosted_gate(exchange):
    """Reject unsupported connectors before sending a code to Google."""
    reply, _ = exchange(connector="contacts")
    assert reply == (400, {"error": "invalid_request"})


def test_bound_refresh_rejects_sibling_request_before_calling_google(exchange):
    """A Calendar-bound refresh cannot ask for a Gmail token."""
    reply, calls = exchange(form=REFRESH, connector="calendar")
    assert reply == (400, {"error": "invalid_request"})
    assert not calls


def test_bound_refresh_refuses_a_hosted_sibling_in_the_response(exchange):
    """Do not return Drive access to Gmail even if the provider combines grants."""
    grant = {**GRANT, "scope": f"{REFRESH['scope']} {G}drive"}
    reply, calls = exchange((200, grant), form=REFRESH, connector="gmail")
    assert reply == (403, {"error": "invalid_scope"})
    assert len(calls) == 1


def test_existing_refresh_cannot_trigger_a_second_grant(exchange):
    """A mixed response during routine refresh must never release the token or retry."""
    reply, _ = exchange((200, _mixed_grant()), form=REFRESH, connector=None)
    assert reply == (403, {"error": "invalid_scope"})


@pytest.mark.parametrize("during_refresh", [False, True])
@pytest.mark.parametrize(
    ("provider", "expected"),
    [
        ((200, []), (503, {"error": "temporarily_unavailable"})),
        ((400, {"error": "invalid_grant"}), (400, {"error": "invalid_grant"})),
        ((403, {"error": "access_denied"}), (403, {"error": "provider_refused"})),
    ],
)
def test_provider_errors_are_final_at_either_step(exchange, during_refresh, provider, expected):
    """A refusal or malformed reply must not replay a code or invite a scoped retry."""
    answers = [(200, _mixed_grant())] if during_refresh else []
    reply, _ = exchange(*answers, provider)
    assert reply == expected


def test_legacy_pod_keeps_existing_hosted_access_without_a_connector_hint(exchange):
    """Existing browser grants still refresh under the original hosted allowlist."""
    grant = {**GRANT, "scope": f"{REFRESH['scope']} {G}drive"}
    reply, calls = exchange((200, grant), connector=None, form=REFRESH)
    assert reply == (200, grant)
    assert len(calls) == 1
