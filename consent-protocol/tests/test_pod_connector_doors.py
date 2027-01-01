"""The owner's connector doors over real HTTP: connect, read, disconnect.

A login is kept only after the envelope opened, Google redeemed the code with PKCE,
the account was verified, the read scope was granted and a refresh token came back.
A refusal keeps earlier grants intact. The hub's consent token never opens these doors.
Admission settles
before the body is read, and no code, verifier or token reaches a response or a log.
"""

from __future__ import annotations

# ruff: noqa: S106 -- `consent_token="hub-consent"` names a test fixture, not a credential.
import base64
import json
import logging
import time
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from api.routes.one import pod_connectors, pod_session, pod_turn
from hushh_mcp.services import (
    pod_connector_credentials,
    pod_consent_client,
    pod_google_oauth,
    pod_hub_client,
    pod_memory_service,
    pod_self_registration,
)
from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog
from hushh_mcp.services.pod_connector_credential_seal import seal_connector_credential
from hushh_mcp.services.pod_connector_keypair_service import PodKeyPair
from hushh_mcp.services.pod_consent_client import ConsentVerdict
from hushh_mcp.services.pod_sealed_envelope import b64url_decode
from hushh_mcp.services.pod_session_authority import (
    LOCAL_TOKEN_PREFIX,
    SCOPE_POD_CONFIG,
    SCOPE_POD_STATUS,
)

VECTOR = json.loads(
    (Path(__file__).parent / "fixtures" / "connector_credential_seal_vector_v1.json").read_text()
)
OWNER = VECTOR["aad"]["hushhId"]
CLIENT = VECTOR["plaintext"]["clientId"]
CODE = VECTOR["plaintext"]["code"]
VERIFIER = VECTOR["plaintext"]["codeVerifier"]
REFRESH = "1//refresh-secret-never-echoed"
ACCESS = "ya29.access-secret-never-echoed"
POD = X25519PrivateKey.from_private_bytes(b64url_decode(VECTOR["podPrivateKey"]))
PATH = "/api/one/pod/connectors/gmail"
OWNER_SESSION = {"Authorization": "Bearer pod-session-fixture"}
HUB = {"X-Consent-Token": "hub-consent"}
_CLAIMS = {"role": "app", "scopes": [SCOPE_POD_CONFIG, SCOPE_POD_STATUS]}
TRANSITION = {"id": "gct_" + "a" * 32, "nonce": "b" * 43}
G = "https://www.googleapis.com/auth/"


def _now_ms() -> int:
    return int(time.time() * 1000)


def _id_token(**claims: Any) -> str:
    body = {
        "iss": "https://accounts.google.com",
        "aud": CLIENT,
        "sub": "1098765432",
        "exp": int(time.time()) + 600,
        **claims,
    }
    part = base64.urlsafe_b64encode(json.dumps(body).encode()).rstrip(b"=").decode()
    return f"e30.{part}.sig"


def _envelope(issued_at: int | None = None, **plaintext: Any) -> dict:
    sealed = seal_connector_credential(
        {**VECTOR["plaintext"], **plaintext},
        pod_public_key_raw=b64url_decode(VECTOR["podPublicKey"]),
        aad={**VECTOR["aad"], "issuedAtMs": issued_at or _now_ms()},
    )
    return {"envelope": sealed, "transition": TRANSITION}


class _Google:
    """Google's token and revoke endpoints, scripted, remembering every call."""

    def __init__(self) -> None:
        self.token_answer: tuple[int, dict] = (
            200,
            {
                "access_token": ACCESS,
                "refresh_token": REFRESH,
                "expires_in": 3600,
                "scope": f"openid email {G}gmail.readonly",
                "id_token": _id_token(),
            },
        )
        self.revoke_status = 200
        self.calls: list[tuple[str, dict]] = []

    async def __call__(self, url: str, form: Any) -> tuple[int, dict]:
        self.calls.append((url, dict(form)))
        if url == pod_google_oauth.REVOKE_URL:
            return self.revoke_status, {}
        return self.token_answer

    def revoked(self) -> list[str]:
        return [form["token"] for url, form in self.calls if url == pod_google_oauth.REVOKE_URL]


async def _owner_verifier(_token: str, *, expected_scope: str) -> ConsentVerdict:
    return ConsentVerdict(True, True, "owner-uid", OWNER, expected_scope)


class _OwnerSession:
    held_checks = 0

    def local_token(self, _claims: dict) -> str:
        return LOCAL_TOKEN_PREFIX + "fixture"

    def local_verifier(self, _claims: dict) -> Any:
        return _owner_verifier

    async def require_held(self) -> None:
        type(self).held_checks += 1


@pytest.fixture
def pod(monkeypatch, tmp_path):
    log = PodCommitLog(LocalObjectStore(str(tmp_path / "store")), b"\x42" * 32, owner_id=OWNER)
    keypair = PodKeyPair(
        private_key=POD,
        public_key_b64=base64.b64encode(b64url_decode(VECTOR["podPublicKey"])).decode(),
        key_id=VECTOR["podKeyId"],
    )
    google = _Google()
    monkeypatch.setenv("HUSSH_ID", OWNER)
    monkeypatch.setenv("GOOGLE_IOS_CONNECTOR_CLIENT_ID", CLIENT)
    monkeypatch.setattr(pod_self_registration, "_STATE", (True, keypair))
    monkeypatch.setattr(pod_turn, "pod_mode", lambda: True)
    monkeypatch.setattr(pod_turn, "pod_turn_enabled", lambda: True)
    monkeypatch.setattr(pod_memory_service, "_resolve_log", lambda: log)
    monkeypatch.setattr(pod_consent_client, "verify_consent", _owner_verifier)
    monkeypatch.setattr(pod_google_oauth, "http_post", google)

    def transition_post(_client, path, *, json):
        assert path == "/api/one/google/connect/transition/complete"
        assert json["connectFirst"] is True
        assert not any(key in json for key in ("code", "codeVerifier", "refreshToken"))
        payload = {"status": "completed"}
        if json["operation"] == "admit":
            payload = {
                "status": "admitted",
                "preparedAtMs": json["issuedAtMs"],
                "expiresAtMs": _now_ms() + 600_000,
            }
        return SimpleNamespace(status_code=200, json=lambda: payload)

    monkeypatch.setattr(pod_hub_client.PodHubClient, "post", transition_post)

    def _verified(authorization: Any, *, role: str, scope: Any = None) -> tuple:
        assert authorization == OWNER_SESSION["Authorization"] and role == "app"
        return _OwnerSession(), _CLAIMS

    monkeypatch.setattr(pod_session, "verified_session", _verified)
    _OwnerSession.held_checks = 0
    pod_connector_credentials.set_active_connector_credentials({})
    yield log, google
    pod_connector_credentials.set_active_connector_credentials({})


def _client() -> TestClient:
    app = FastAPI()
    app.include_router(pod_connectors.router)
    return TestClient(app, raise_server_exceptions=False)


def _local() -> dict:
    return {
        "consent_token": LOCAL_TOKEN_PREFIX + "fixture",
        "verifier": _owner_verifier,
        "session": _CLAIMS,
    }


async def _records(log) -> list[dict]:
    return [r for r in await log.replay() if r["kind"].startswith("pod_connector_credential")]


async def test_a_redeemed_login_is_sealed_into_the_log_and_never_echoed(pod, caplog):
    caplog.set_level(logging.DEBUG)
    log, google = pod
    client = _client()

    put = client.put(PATH, json=_envelope(), headers=OWNER_SESSION)
    got = client.get(PATH, headers=OWNER_SESSION)

    assert put.status_code == 200, put.text
    assert put.json() == {"connectorId": "gmail", "status": "connected"}
    assert got.json() == {
        "connectorId": "gmail",
        "status": "connected",
        "accessLevel": "read",
        "capabilities": {"read": True, "manage": False},
    }
    ((url, form),) = google.calls
    assert url == pod_google_oauth.TOKEN_URL
    assert form == {
        "grant_type": "authorization_code",
        "client_id": CLIENT,
        "code": CODE,
        "code_verifier": VERIFIER,
        "redirect_uri": VECTOR["plaintext"]["redirectUri"],
    }, "PKCE, and no client secret for Hussh's native client"
    (record,) = await _records(log)
    payload = record["payload"]
    assert (payload["refreshToken"], payload["accountSubject"]) == (REFRESH, "1098765432")
    assert payload["grantedScopes"] == ["openid", "email", G + "gmail.readonly"]
    assert payload["generation"] == 1 and payload["status"] == "connected"
    for text in (put.text, got.text, caplog.text):
        for secret in (REFRESH, ACCESS, CODE, VERIFIER):
            assert secret not in text
    assert _OwnerSession.held_checks == 1, "a write needs a held incarnation, a read does not"


async def test_the_hub_door_can_never_connect_read_or_disconnect(pod):
    log, google = pod
    client = _client()
    for response in (
        client.put(PATH, json=_envelope(), headers=HUB),
        client.get(PATH, headers=HUB),
        client.delete(PATH, headers=HUB),
        client.put(PATH, json=_envelope(), headers={**HUB, **OWNER_SESSION}),
    ):
        assert response.status_code == 403, response.request.method
        assert response.json() == {"detail": {"code": "OWNER_SESSION_REQUIRED"}}
    assert await _records(log) == [] and google.calls == []
    with pytest.raises(HTTPException) as refused:
        await pod_connectors.run_connector_put(
            "gmail", envelope=_envelope(), consent_token="hub-consent", verifier=_owner_verifier
        )
    assert refused.value.status_code == 403, "the core refuses a hub token on its own too"


async def test_admission_is_settled_before_the_envelope_is_read(pod, monkeypatch):
    read: list[bool] = []

    async def read_envelope() -> dict:
        read.append(True)
        return _envelope()

    with pytest.raises(HTTPException) as refused:
        await pod_connectors.run_connector_put(
            "gmail", read_envelope=read_envelope, consent_token=""
        )
    assert refused.value.status_code == 401 and read == []
    no_session = _client().put(PATH, json=_envelope())
    assert no_session.status_code == 401 and no_session.json() == {
        "detail": "consent token required"
    }, "an unadmitted caller learns nothing about the envelope"

    monkeypatch.setattr(pod_turn, "pod_turn_enabled", lambda: False)
    for method in ("put", "get", "delete"):
        response = getattr(_client(), method)(PATH, headers=OWNER_SESSION)
        assert response.status_code == 404, method


@pytest.mark.parametrize(
    ("answer", "code"),
    [
        ({"refresh_token": None}, "REFRESH_TOKEN_MISSING"),
        ({"scope": "openid email"}, "SCOPE_NOT_GRANTED"),
        (
            {"id_token": _id_token(aud="999-other.apps.googleusercontent.com")},
            "ACCOUNT_UNVERIFIED",
        ),
        ({"id_token": None}, "ACCOUNT_UNVERIFIED"),
    ],
    ids=["no_refresh_token", "scope_not_granted", "other_audience", "no_id_token"],
)
async def test_a_refused_login_never_revokes_provider_access(pod, answer, code):
    log, google = pod
    status, body = google.token_answer
    google.token_answer = (status, {k: v for k, v in {**body, **answer}.items() if v is not None})

    put = _client().put(PATH, json=_envelope(), headers=OWNER_SESSION)

    assert put.status_code == 422 and put.json() == {"code": code}
    assert await _records(log) == []
    assert google.revoked() == []


async def test_a_refused_code_and_exact_cleanup_retry_never_exchange_again(pod):
    log, google = pod
    google.token_answer = (400, {"error": "invalid_grant"})
    refused = _client().put(PATH, json=_envelope(), headers=OWNER_SESSION)
    assert refused.json() == {"code": "CODE_REFUSED"} and await _records(log) == []

    google.token_answer = _Google().token_answer
    issued = _now_ms()
    first = await pod_connectors.run_connector_put("gmail", envelope=_envelope(issued), **_local())
    assert first["status"] == "connected"
    replay = await pod_connectors.run_connector_put("gmail", envelope=_envelope(issued), **_local())
    assert replay == first
    assert len(google.calls) == 2, "the refused exchange and one successful exchange only"
    assert len(await _records(log)) == 1


async def test_native_login_requires_transition_before_google_exchange(pod):
    log, google = pod
    response = _client().put(PATH, json=_envelope()["envelope"], headers=OWNER_SESSION)
    assert response.status_code == 503
    assert response.json() == {"code": "GOOGLE_TRANSITION_UNAVAILABLE"}
    assert google.calls == [] and await _records(log) == []


@pytest.mark.parametrize("recovered", [False, True])
async def test_failed_startup_projection_heals_or_refuses_before_google_exchange(
    pod, monkeypatch, recovered
):
    """A failed startup read cannot turn a later durable save into a failed sign-in."""
    log, google = pod

    class BrokenLog:
        async def replay(self):
            raise OSError("store unavailable")

    broken = BrokenLog()
    await pod_connector_credentials.load_connector_credentials(broken)
    assert pod_connector_credentials.connector_states() is None
    if not recovered:
        monkeypatch.setattr(pod_memory_service, "_resolve_log", lambda: broken)
    response = _client().put(PATH, json=_envelope(), headers=OWNER_SESSION)
    if recovered:
        assert response.status_code == 200 and response.json()["status"] == "connected"
        assert len(await _records(log)) == 1 and len(google.calls) == 1
        assert pod_connector_credentials.active_connector_credential("gmail") is not None
    else:
        assert response.status_code == 503
        assert response.json()["detail"]["code"] == "CONNECTOR_STORE_UNAVAILABLE"
        assert not google.calls and not await _records(log)


@pytest.mark.parametrize("connected", [False, True])
async def test_disconnect_after_prepare_blocks_late_callback_even_after_reload(
    pod, monkeypatch, connected
):
    """The signed prepare time precedes the disconnect even when the envelope comes later."""
    log, google = pod
    client = _client()
    now = _now_ms()
    monkeypatch.setattr(pod_connector_credentials, "_now_ms", lambda: now)
    if connected:
        assert client.put(PATH, json=_envelope(now - 100), headers=OWNER_SESSION).status_code == 200
    prepared = now - 50

    def post(_client, _path, *, json):
        reply = {"status": "completed"}
        if json["operation"] == "admit":
            reply = {"status": "admitted", "preparedAtMs": prepared, "expiresAtMs": now + 600000}
        return SimpleNamespace(status_code=200, json=lambda: reply)

    monkeypatch.setattr(pod_hub_client.PodHubClient, "post", post)
    assert client.delete(PATH, headers=OWNER_SESSION).status_code == 200
    calls = list(google.calls)
    await pod_connector_credentials.load_connector_credentials(log, records=await log.replay())
    late = client.put(PATH, json=_envelope(now + 1), headers=OWNER_SESSION)
    assert late.status_code == 422 and late.json() == {"code": "STALE_CREDENTIAL"}
    assert google.calls == calls
    assert pod_connector_credentials.active_connector_credential("gmail") is None
    prepared = now + 2
    fresh = client.put(PATH, json=_envelope(now + 3), headers=OWNER_SESSION)
    assert fresh.status_code == 200 and fresh.json()["status"] == "connected"
    assert len(google.calls) == len(calls) + 1


async def test_disconnect_wins_first_login_append_race(pod, monkeypatch):
    """An empty slot must remember a concurrent disconnect through an append retry."""
    log, google = pod
    append = log.append

    async def competing_clear(kind, payload, *, expected_seq):
        monkeypatch.setattr(log, "append", append)
        await pod_connector_credentials.clear_connector_credential(
            log, hushh_id=OWNER, connector_id="gmail"
        )
        return await append(kind, payload, expected_seq=expected_seq)

    monkeypatch.setattr(log, "append", competing_clear)
    response = _client().put(PATH, json=_envelope(_now_ms() - 100), headers=OWNER_SESSION)
    assert response.status_code == 422 and response.json() == {"code": "STALE_CREDENTIAL"}
    held, _ = await pod_connector_credentials.read_connector_credentials(log, hushh_id=OWNER)
    assert not held and not google.revoked()
    assert [row["kind"] for row in await _records(log)] == [pod_connector_credentials.CLEARED_KIND]


async def test_local_disconnect_cannot_reactivate_the_default_hub_grant(pod, monkeypatch):
    """Losing local access must not silently select an older grant after a restart."""
    log, _ = pod
    store = pod_connector_credentials
    calls = []

    def broker(*, service, action, account_id):
        calls.append((service, action, account_id))
        return {"status": "connected", "credentialId": "older-hub-login"}

    monkeypatch.setattr(store, "_hub_bridge_active", lambda: True)
    monkeypatch.setattr(
        pod_hub_client,
        "get_pod_hub_client",
        lambda: SimpleNamespace(broker_google_connector_token=broker),
    )
    monkeypatch.setenv("HUSHH_POD_HUB_GRANT_TTL_S", "60")
    assert store.active_connector_credential("gmail").credential_id == "older-hub-login"

    class LateReload:
        async def replay(self):
            prior = await log.replay()
            await store.clear_connector_credential(log, hushh_id=OWNER, connector_id="gmail")
            return prior

    await store.load_connector_credentials(LateReload())
    assert store.active_connector_credential("gmail") is None
    await log.append(
        store.ACCOUNT_CLEARED_KIND,
        {
            "hushh_id": OWNER,
            "connectorId": "calendar",
            "accountId": "c" * 32,
            "issuedAtMs": 1,
            "clearedAtMs": _now_ms(),
        },
    )
    await store.load_connector_credentials(log, records=await log.replay())
    assert store.active_connector_credential("gmail", account_id="default") is None
    assert store.active_connector_account("gmail", "default", include_hub_bridge=True) is None
    assert store.connector_account_credentials("gmail", include_hub_bridge=True) == ()
    assert calls == [("gmail", "grant", "default")]
    assert store.active_connector_credential("calendar").credential_id == "older-hub-login"
    other = store.active_connector_credential("gmail", account_id="b" * 32)
    assert other.account_id == "b" * 32


async def test_cleanup_outage_retries_exact_sealed_request_without_new_authorization(
    pod, monkeypatch
):
    log, google = pod
    operations = []
    from hushh_mcp.services import pod_gmail_doorbell

    armed = []

    async def arm_watch(*, account_id):
        assert account_id == ""
        armed.append(pod_connector_credentials.active_connector_credential("gmail").credential_id)

    monkeypatch.setattr(pod_gmail_doorbell, "arm_watch_after_connect", arm_watch)

    def post(_client, _path, *, json):
        operations.append(json["operation"])
        if json["operation"] == "admit":
            payload = {
                "status": "admitted",
                "preparedAtMs": 1,
                "expiresAtMs": _now_ms() + 600_000,
            }
            return SimpleNamespace(status_code=200, json=lambda: payload)
        status = 503 if operations.count("complete") == 1 else 200
        return SimpleNamespace(status_code=status, json=lambda: {"status": "completed"})

    monkeypatch.setattr(pod_hub_client.PodHubClient, "post", post)
    sealed = _envelope()
    first = _client().put(PATH, json=sealed, headers=OWNER_SESSION)
    assert first.json() == {
        "connectorId": "gmail",
        "status": "connected",
        "legacyCleanup": "unconfirmed",
    }
    assert armed == [], "unconfirmed legacy custody must not start direct notifications"
    retried = _client().put(PATH, json=sealed, headers=OWNER_SESSION)
    assert retried.json() == {"connectorId": "gmail", "status": "connected"}
    assert operations == ["admit", "admit", "complete", "complete"]
    assert len(armed) == 1
    assert len(google.calls) == 1 and len(await _records(log)) == 1


async def test_authority_lost_during_exchange_prevents_the_save(pod, monkeypatch):
    """Only a still-authorized session can publish a redeemed login."""
    log, google = pod
    from hushh_mcp.services import google_connector_transition as transition

    async def revoke_admission(operation, *_args, **_kwargs):
        assert operation == "admit"
        if google.calls:
            raise transition.TransitionRefused("GOOGLE_TRANSITION_CONNECTION_CHANGED")
        return {"preparedAtMs": 1}

    monkeypatch.setattr(transition, "pod_transition", revoke_admission)
    response = _client().put(PATH, json=_envelope(), headers=OWNER_SESSION)
    assert response.status_code == 409
    assert len(google.calls) == 1 and not google.revoked() and not await _records(log)


@pytest.mark.parametrize("cleanup_error", [False, True])
async def test_concurrent_disconnect_cannot_return_connected(pod, monkeypatch, cleanup_error):
    """A stale in-memory projection cannot certify a removed login."""
    from hushh_mcp.services import google_connector_transition as transition

    log, google = pod

    async def disconnect_before_reply(operation, *_args, **_kwargs):
        if operation == "admit":
            return {"preparedAtMs": 1}
        if operation == "complete":
            # Simulate another process changing the sealed log after the initial check.
            prior = pod_connector_credentials.active_connector_credential("gmail")
            await pod_connector_credentials.clear_connector_credential(
                log, hushh_id=OWNER, connector_id="gmail"
            )
            pod_connector_credentials.set_active_connector_credentials({"gmail": prior})
            if cleanup_error:
                raise transition.TransitionRefused("GOOGLE_TRANSITION_UNAVAILABLE")

    monkeypatch.setattr(transition, "pod_transition", disconnect_before_reply)
    response = _client().put(PATH, json=_envelope(), headers=OWNER_SESSION)
    assert response.status_code == 409
    assert response.json() == {"code": "GOOGLE_TRANSITION_CONNECTION_CHANGED"}
    assert google.revoked() == []
    assert pod_connector_credentials.active_connector_credential("gmail") is None


@pytest.mark.parametrize("rejected", [True, False])
async def test_watch_refresh_cannot_report_a_rejected_login_as_connected(
    pod, monkeypatch, rejected
):
    """A token rotation stays usable and a rejected grant cannot produce a success receipt."""
    from hushh_mcp.services import pod_gmail_doorbell

    log, google = pod

    async def arm_watch(*, account_id):
        held = pod_connector_credentials.active_connector_credential("gmail")
        await pod_connector_credentials.advance_credential(
            log,
            hushh_id=OWNER,
            connector_id="gmail",
            expected_generation=held.generation,
            expected_credential_id=held.credential_id,
            needs_reauth=rejected,
            refresh_token=None if rejected else "rotated",
        )

    monkeypatch.setattr(pod_gmail_doorbell, "arm_watch_after_connect", arm_watch)
    response = _client().put(PATH, json=_envelope(), headers=OWNER_SESSION)
    assert response.status_code == (409 if rejected else 200)
    assert google.revoked() == []


async def test_a_lost_record_race_is_reported_without_revocation(pod, monkeypatch):
    from hushh_mcp.services.pod_commit_log import PodLogConflict

    _log, google = pod

    async def conflict(*_a, **_kw):
        raise PodLogConflict("synthetic conflict")

    monkeypatch.setattr(pod_connector_credentials, "record_connector_credential", conflict)
    refused = _client().put(PATH, json=_envelope(), headers=OWNER_SESSION)
    assert refused.status_code == 409
    assert refused.json() == {"detail": {"code": "CONNECTOR_NOT_RECORDED"}}
    assert google.revoked() == []


async def test_disconnect_clears_and_revokes_at_google(pod):
    log, google = pod
    client = _client()
    client.put(PATH, json=_envelope(), headers=OWNER_SESSION)

    deleted = client.delete(PATH, headers=OWNER_SESSION)

    assert deleted.json() == {"connectorId": "gmail", "status": "absent", "providerRevoked": True}
    assert google.revoked() == [REFRESH]
    assert client.get(PATH, headers=OWNER_SESSION).json()["status"] == "absent"
    assert [r["kind"] for r in await _records(log)][-1] == "pod_connector_credential_cleared_v1"


async def test_disconnect_while_google_is_down_still_stops_the_agent_and_says_so(pod):
    log, google = pod
    client = _client()
    client.put(PATH, json=_envelope(), headers=OWNER_SESSION)
    google.revoke_status = 503

    deleted = client.delete(PATH, headers=OWNER_SESSION)

    assert deleted.json()["providerRevoked"] is False and deleted.json()["status"] == "absent"
    assert pod_connector_credentials.active_connector_credential("gmail") is None


async def test_erasure_revokes_every_google_login_from_memory_even_with_the_log_fenced(
    pod, monkeypatch
):
    """Erasure's pre-step reads only the in-memory copy: a fenced log refuses reads."""
    from hushh_mcp.services.pod_connector_connect import revoke_all

    log, google = pod
    _client().put(PATH, json=_envelope(), headers=OWNER_SESSION)

    async def fenced() -> list:
        raise RuntimeError("fenced")

    monkeypatch.setattr(log, "replay", fenced)
    assert await revoke_all() == {"revoked": 1, "unrevoked": 0, "unavailable": 0}
    assert google.revoked() == [REFRESH]
    google.revoke_status = 503
    assert await revoke_all() == {"revoked": 0, "unrevoked": 1, "unavailable": 0}, "never a raise"


def test_calendar_status_names_the_connected_account_and_no_other_connector_does(pod):
    from dataclasses import replace

    from tests import pod_connector_harness as h

    shared = {"account_email": "owner@example.com"}
    pod_connector_credentials.set_active_connector_credentials(
        {
            "calendar": replace(h.credential("calendar", h.SCOPES["calendar"]), **shared),
            "gmail": replace(h.credential("gmail", h.SCOPES["gmail"]), **shared),
        }
    )
    client = _client()
    calendar = client.get("/api/one/pod/connectors/calendar", headers=OWNER_SESSION).json()
    assert calendar["status"] == "connected" and calendar["accountEmail"] == "owner@example.com"
    assert "accountEmail" not in client.get(PATH, headers=OWNER_SESSION).json()
    pod_connector_credentials.set_active_connector_credentials(
        {
            "calendar": replace(
                h.credential("calendar", h.SCOPES["calendar"], status="disconnected"), **shared
            )
        }
    )
    assert (
        "accountEmail"
        not in client.get("/api/one/pod/connectors/calendar", headers=OWNER_SESSION).json()
    )


async def test_confirmed_secondary_mail_connection_arms_only_its_own_watch(monkeypatch):
    from unittest.mock import AsyncMock

    from hushh_mcp.services import pod_gmail_doorbell

    arm = AsyncMock()
    monkeypatch.setattr(pod_gmail_doorbell, "arm_watch_after_connect", arm)
    named = SimpleNamespace(connector_id="gmail", account_id="b" * 32, status="connected")
    opened = SimpleNamespace(mail_account={"mode": "add"})
    await pod_connectors._connection_result(named, opened, False)
    arm.assert_not_awaited()
    await pod_connectors._connection_result(named, opened, True)
    arm.assert_awaited_once_with(account_id=named.account_id)
