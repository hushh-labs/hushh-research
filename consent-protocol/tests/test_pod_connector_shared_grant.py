"""Google revokes whole grants, so the agent never revokes one a working login still uses.

Gmail, Calendar, Drive and Contacts sign in through native clients in one project, so
one account shares one Google grant: revoking any of its refresh tokens kills them
all. The fake Google here behaves as documented (a revoke kills the whole
(project, account) grant, and a refresh on a dead grant answers ``invalid_grant``), so
each test proves the sibling login still works afterwards, not only that no revoke
call was made.
"""

from __future__ import annotations

# ruff: noqa: S105, S106 -- token strings here are synthetic fixtures, not credentials.
import json
import secrets
import time
import uuid
from dataclasses import replace
from typing import Any, Awaitable, Callable, Optional
from urllib.parse import parse_qsl

import pytest

from hushh_mcp.services import pod_connector_credentials as store
from hushh_mcp.services import pod_google_oauth, pod_memory_service
from hushh_mcp.services.pod_commit_log import PodLogConflict
from hushh_mcp.services.pod_connector_connect import (
    _revoke_unless_shared,
    revoke_all,
    revoke_fenced,
)
from hushh_mcp.services.pod_connector_credential_seal import (
    OpenedConnectorCredential,
    seal_connector_credential,
)
from hushh_mcp.services.pod_connector_tokens import ConnectorTokenError, google_token_source
from hushh_mcp.services.pod_sealed_envelope import b64url_decode
from tests.test_pod_connector_doors import (  # noqa: F401 - `pod` is a fixture
    CLIENT,
    OWNER,
    OWNER_SESSION,
    TRANSITION,
    VECTOR,
    G,
    _client,
    _id_token,
    pod,
)

ACCOUNT = "1098765432"
OTHER_ACCOUNT = "2222222222"
SCOPES = {
    "gmail": ["openid", "email", G + "gmail.readonly"],
    "calendar": ["openid", "email", G + "calendar.events.readonly", G + "calendar.freebusy"],
    "drive": ["openid", "email", G + "drive.readonly"],
}


class _GrantGoogle:
    """Google as documented: a revoke kills every token of that (client, account)."""

    def __init__(self) -> None:
        self.account = ACCOUNT
        self.answer: dict[str, Any] = {}
        self.issued: dict[str, tuple[str, str]] = {}
        self.dead: set[tuple[str, str]] = set()
        self.invalid_tokens: set[str] = set()
        self.revoked: list[str] = []
        self.on_revoke: Optional[Callable[[], Awaitable[None]]] = None
        self.after_revoke: Optional[Callable[[], Awaitable[None]]] = None

    async def __call__(
        self, url: str, form: Any, *, connector: str | None = None
    ) -> tuple[int, dict]:
        form = dict(form)
        if url == pod_google_oauth.REVOKE_URL:
            self.revoked.append(form["token"])
            if self.on_revoke is not None:
                await self.on_revoke()
            grant = self.issued.get(form["token"])
            if grant is not None:
                self.dead.add(grant)
                self.invalid_tokens.update(
                    token for token, issued in self.issued.items() if issued == grant
                )
            if self.after_revoke is not None:
                await self.after_revoke()
            return 200, {}
        return self.exchange(form)

    def exchange(self, form: dict[str, str]) -> tuple[int, dict]:
        if form["grant_type"] == "refresh_token":
            if (
                form["refresh_token"] in self.invalid_tokens
                or self.issued.get(form["refresh_token"]) in self.dead
            ):
                return 400, {"error": "invalid_grant"}
            return 200, {"access_token": "ya29.a", "expires_in": 3600, "scope": form["scope"]}
        refresh = f"1//refresh-{self.account}-{len(self.issued) + 1}"
        self.issued[refresh] = (pod_google_oauth.oauth_project_id(form["client_id"]), self.account)
        self.dead.discard(self.issued[refresh])
        body = {
            "access_token": "ya29.a",
            "refresh_token": refresh,
            "expires_in": 3600,
            "id_token": _id_token(sub=self.account, aud=form["client_id"]),
            **self.answer,
        }
        return 200, {k: v for k, v in body.items() if v is not None}


@pytest.fixture
def google(pod, monkeypatch):  # noqa: F811 - the imported fixture
    fake = _GrantGoogle()
    monkeypatch.setattr(pod_google_oauth, "http_post", fake)
    google_token_source()._cache.clear()
    yield fake
    google_token_source()._cache.clear()


def _sealed(connector: str, scopes: Optional[list[str]] = None, **options: Any) -> dict:
    sealed = seal_connector_credential(
        {**VECTOR["plaintext"], "scopes": scopes or SCOPES[connector], **options},
        pod_public_key_raw=b64url_decode(VECTOR["podPublicKey"]),
        aad={
            **VECTOR["aad"],
            "connectorId": connector,
            "credentialId": str(uuid.uuid4()),
            "issuedAtMs": int(time.time() * 1000),
        },
    )
    return {"envelope": sealed, "transition": TRANSITION}


def _connect(connector: str) -> Any:
    return _client().put(
        f"/api/one/pod/connectors/{connector}", json=_sealed(connector), headers=OWNER_SESSION
    )


def _connected(google: _GrantGoogle, connector: str, **answer: Any) -> None:
    google.answer = {"scope": " ".join(SCOPES[connector]), **answer}
    response = _connect(connector)
    assert response.status_code == 200, response.text


def _delete(connector: str) -> dict:
    return _client().delete(f"/api/one/pod/connectors/{connector}", headers=OWNER_SESSION).json()


async def _still_works(connector: str) -> None:
    google_token_source().forget(connector)
    assert await google_token_source().access_token(connector) == "ya29.a"


async def test_disconnecting_one_connector_keeps_the_shared_grant_for_the_others(google):
    _connected(google, "gmail")
    _connected(google, "calendar")

    gmail = _delete("gmail")

    assert gmail == {"connectorId": "gmail", "status": "absent", "providerRevoked": None}
    assert google.revoked == [], "Google would have revoked Calendar's grant too"
    assert store.active_connector_credential("calendar").status == "connected"
    await _still_works("calendar")

    calendar = _delete("calendar")
    assert calendar["providerRevoked"] is True and len(google.revoked) == 1, "the last one revokes"
    assert google.dead == {(CLIENT.split("-", 1)[0], ACCOUNT)}


@pytest.mark.parametrize(
    "answer",
    [
        {"scope": "openid email"},
        {"refresh_token": None},
        {"id_token": _id_token(aud="999-other.apps.googleusercontent.com")},
    ],
    ids=["scope_not_granted", "refresh_token_missing", "account_unverified"],
)
async def test_a_failed_connect_never_revokes_the_grant_behind_a_working_login(google, answer):
    _connected(google, "gmail")
    google.answer = {"scope": " ".join(SCOPES["calendar"]), **answer}

    refused = _connect("calendar")

    assert refused.status_code == 422
    assert google.revoked == [] and google.dead == set()
    await _still_works("gmail")


async def test_a_lost_record_race_never_revokes_a_shared_grant(google, monkeypatch):
    _connected(google, "gmail")

    async def lost_race(*_args: Any, **_kwargs: Any) -> None:
        raise PodLogConflict("lost")

    monkeypatch.setattr(store, "record_connector_credential", lost_race)
    google.answer = {"scope": " ".join(SCOPES["calendar"])}
    assert _connect("calendar").status_code == 409
    assert google.revoked == []
    await _still_works("gmail")


async def test_a_failed_first_connect_cannot_revoke_a_grant_used_outside_this_pod(google):
    google.answer = {"scope": "openid email"}
    assert _connect("calendar").json() == {"code": "SCOPE_NOT_GRANTED"}
    assert not google.revoked and not store.active_connector_credential("calendar")


async def test_reconnect_renews_the_same_account_without_replacing_it_with_another(google):
    _connected(google, "gmail")
    prior = store.active_connector_credential("gmail")
    _connected(google, "gmail")
    current = store.active_connector_credential("gmail")
    assert current.generation == prior.generation + 1
    assert current.gmail_mailbox_id == prior.gmail_mailbox_id
    google.account = OTHER_ACCOUNT
    assert _connect("gmail").json() == {"code": "MAIL_ACCOUNT_MISMATCH"}
    assert not google.revoked and store.active_connector_credential("gmail") == current
    await _still_works("gmail")


@pytest.mark.parametrize(
    ("service", "base", "extra"),
    [
        ("gmail", ["gmail.readonly"], "gmail.modify"),
        ("calendar", ["calendar.events.readonly", "calendar.freebusy"], "calendar.events"),
        ("calendar", ["calendar.events", "calendar.freebusy"], "calendar.calendarlist.readonly"),
        ("contacts", ["contacts.readonly"], "contacts.other.readonly"),
        ("drive", ["drive.readonly"], "drive"),
    ],
)
async def test_partial_consent_cannot_downgrade_a_saved_login(google, service, base, extra):
    """Refuse a missing request or saved capability before changing durable authority."""
    path = f"/api/one/pod/connectors/{service}"
    initial = ["openid", "email", *(G + item for item in base)]
    expanded = [*initial, G + extra]

    def attempt(requested, returned):
        google.answer = {"scope": " ".join(returned)}
        return _client().put(path, json=_sealed(service, requested), headers=OWNER_SESSION)

    assert attempt(expanded, initial).json() == {"code": "SCOPE_NOT_GRANTED"}
    assert store.active_connector_credential(service) is None
    assert attempt(expanded, expanded).status_code == 200
    prior = store.active_connector_credential(service)
    assert attempt(initial, initial).json() == {"code": "SCOPE_NOT_GRANTED"}
    assert store.active_connector_credential(service) == prior and not google.revoked
    # Returning a combined grant preserves the old capability on the same account.
    assert attempt(initial, expanded).status_code == 200
    assert store.active_connector_credential(service).granted_scopes == tuple(expanded)
    await _still_works(service)


@pytest.mark.parametrize("web", [False, True])
async def test_combined_google_grant_cannot_add_unrequested_authority(google, monkeypatch, web):
    """One service's new sign-in cannot enable other tools or a higher access level."""
    options = {}
    if web:
        monkeypatch.setenv("GOOGLE_WEB_OAUTH_CLIENT_ID", CLIENT)
        monkeypatch.setenv("HUSHH_DEPLOY_ENV", "dev")
        monkeypatch.setattr(pod_google_oauth, "hosted_web_oauth_exchange", google)
        options = {
            "clientProfile": "hussh_web",
            "redirectUri": "https://dev.one.hussh.si",
            "codeVerifier": None,
        }
    combined = [*SCOPES["gmail"], G + "drive", G + "gmail.modify"]
    if not web:
        combined.append(G + "contacts.readonly")
    google.answer = {"scope": " ".join(combined)}
    response = _client().put(
        "/api/one/pod/connectors/gmail", json=_sealed("gmail", **options), headers=OWNER_SESSION
    )
    assert response.status_code == 200, response.text
    saved = store.active_connector_credential("gmail")
    assert saved.granted_scopes == tuple(SCOPES["gmail"])
    assert not store.connector_permissions(saved)["capabilities"]["manage"]
    assert not google.revoked


@pytest.mark.parametrize("when", ["admission", "exchange"])
async def test_disconnect_during_exchange_cannot_resurrect_the_saved_login(
    google, monkeypatch, when
):
    """A later owner disconnect wins over a pending approval, even on a valid Google response."""
    _connected(google, "gmail")
    log = pod_memory_service._resolve_log()

    async def disconnect_first(url, form):
        await store.clear_connector_credential(log, hushh_id=OWNER, connector_id="gmail")
        return await google(url, form)

    if when == "admission":
        from hushh_mcp.services import google_connector_transition as transition

        async def clear_during_admission(operation, *_args, **_kwargs):
            if operation == "admit":
                await store.clear_connector_credential(log, hushh_id=OWNER, connector_id="gmail")
            return {"preparedAtMs": 1}

        monkeypatch.setattr(transition, "pod_transition", clear_during_admission)
    else:
        monkeypatch.setattr(pod_google_oauth, "http_post", disconnect_first)
    response = _connect("gmail")
    assert response.status_code == 422 and not google.revoked
    saved, _ = await store.read_connector_credentials(log, hushh_id=OWNER)
    assert not saved


async def test_a_login_recorded_while_its_grant_was_revoked_is_marked_needs_reauth(google):
    log = pod_memory_service._resolve_log()
    _connected(google, "gmail")

    async def calendar_lands_mid_revoke() -> None:
        google.issued["1//calendar-raced"] = (CLIENT.split("-", 1)[0], ACCOUNT)
        await store.record_connector_credential(
            log,
            hushh_id=OWNER,
            opened=OpenedConnectorCredential(
                kind="authorization_code",
                connector_id="calendar",
                provider="google",
                credential_id=str(uuid.uuid4()),
                issued_at_ms=int(time.time() * 1000),
                client_profile="hussh_ios",
                scopes=tuple(SCOPES["calendar"]),
                client_id=CLIENT,
            ),
            account_subject=ACCOUNT,
            granted_scopes=tuple(SCOPES["calendar"]),
            refresh_token="1//calendar-raced",
        )

    google.on_revoke = calendar_lands_mid_revoke
    assert _delete("gmail")["providerRevoked"] is True
    assert store.active_connector_credential("calendar").status == "needs_reauth"
    with pytest.raises(ConnectorTokenError) as refused:
        await google_token_source().access_token("calendar")
    assert refused.value.code == "NEEDS_REAUTH"


async def test_a_fresh_grant_after_revocation_survives_sibling_validation(google):
    log = pod_memory_service._resolve_log()
    _connected(google, "gmail")
    fresh_id = str(uuid.uuid4())

    async def fresh_calendar_authorization():
        _, body = await google(
            pod_google_oauth.TOKEN_URL, {"grant_type": "authorization_code", "client_id": CLIENT}
        )
        await store.record_connector_credential(
            log,
            hushh_id=OWNER,
            opened=OpenedConnectorCredential(
                kind="authorization_code",
                connector_id="calendar",
                provider="google",
                credential_id=fresh_id,
                issued_at_ms=int(time.time() * 1000),
                client_profile="hussh_ios",
                scopes=tuple(SCOPES["calendar"]),
                client_id=CLIENT,
            ),
            account_subject=ACCOUNT,
            granted_scopes=tuple(SCOPES["calendar"]),
            refresh_token=body["refresh_token"],
        )

    google.after_revoke = fresh_calendar_authorization
    assert _delete("gmail")["providerRevoked"] is True
    current = store.active_connector_credential("calendar")
    assert current.credential_id == fresh_id and current.status == store.STATUS_CONNECTED
    assert len(google.revoked) == 1
    await _still_works("calendar")


async def test_erasure_revokes_each_grant_once_and_says_when_it_could_not_look(google, monkeypatch):
    _connected(google, "gmail")
    _connected(google, "calendar")

    assert await revoke_all() == {"revoked": 1, "unrevoked": 0, "unavailable": 0}
    assert len(google.revoked) == 1, "one grant, one revocation"

    monkeypatch.setattr(store, "_LOAD_FAILED", True)
    assert await revoke_all() == {"revoked": 0, "unrevoked": 0, "unavailable": 1}


async def test_different_native_clients_in_one_project_share_the_revocation_boundary(
    google, monkeypatch
):
    android = f"{CLIENT.split('-', 1)[0]}-aaaaaaaaaaaaaaaa.apps.googleusercontent.com"
    monkeypatch.setenv("GOOGLE_ANDROID_CONNECTOR_CLIENT_ID", android)
    _connected(google, "gmail")
    _connected(google, "calendar")
    calendar = store.active_connector_credential("calendar")
    # A token from the other configured client belongs to the same project grant.
    store.set_active_connector_credentials(
        {
            "gmail": store.active_connector_credential("gmail"),
            "calendar": replace(calendar, client_id=android, client_profile="hussh_android"),
        }
    )
    log = pod_memory_service._resolve_log()
    await log.append(
        store.RECORD_KIND, store._payload(OWNER, store.active_connector_credential("calendar"))
    )
    assert _delete("gmail")["providerRevoked"] is None
    assert google.revoked == [], "a client-id comparison would kill the sibling grant"
    assert await revoke_all() == {"revoked": 1, "unrevoked": 0, "unavailable": 0}
    assert len(google.revoked) == 1, "project+account, rather than client+account, is one grant"


async def test_an_unavailable_sibling_check_is_never_reported_as_known_sharing(google):
    class Broken:
        async def replay(self):
            raise OSError("unavailable")

    result = await _revoke_unless_shared(
        Broken(),
        hushh_id=OWNER,
        token="synthetic-token",
        client_id=CLIENT,
        subject=ACCOUNT,
    )
    assert result is False and google.revoked == []


async def test_disconnect_does_not_delete_a_login_that_arrives_during_provider_revocation(google):
    _connected(google, "gmail")
    log = pod_memory_service._resolve_log()
    newer_id = str(uuid.uuid4())

    async def reconnect_during_revoke():
        await store.record_connector_credential(
            log,
            hushh_id=OWNER,
            opened=OpenedConnectorCredential(
                kind="authorization_code",
                connector_id="gmail",
                provider="google",
                credential_id=newer_id,
                issued_at_ms=int(time.time() * 1000) + 1,
                client_profile="hussh_ios",
                scopes=tuple(SCOPES["gmail"]),
                client_id=CLIENT,
            ),
            account_subject=OTHER_ACCOUNT,
            granted_scopes=tuple(SCOPES["gmail"]),
            refresh_token="1//new-account-login",
        )

    google.on_revoke = reconnect_during_revoke
    assert _delete("gmail")["providerRevoked"] is True
    assert store.active_connector_credential("gmail").credential_id == newer_id
    assert store.active_connector_credential("gmail").status == store.STATUS_CONNECTED


async def test_fenced_erasure_uses_verified_latest_records_after_restart(google):
    _connected(google, "gmail")
    _connected(google, "calendar")
    log = pod_memory_service._resolve_log()
    await log.fence_for_erasure(owner_id=OWNER, attempt_id="erase-fixture")
    store.set_active_connector_credentials({})  # a fresh process has no in-memory login
    result = await revoke_fenced(log, owner_id=OWNER, attempt_id="erase-fixture", hushh_id=OWNER)
    assert result["revoked"] == 1 and result["unavailable"] == 0
    assert len(result["receipts"]) == 1 and result["receipts"][0]["outcome"] == "confirmed"
    assert ACCOUNT not in str(result) and "1//" not in str(result)
    assert len(google.revoked) == 1
    refused = await revoke_fenced(log, owner_id=OWNER, attempt_id="other", hushh_id=OWNER)
    assert refused == {"revoked": 0, "unrevoked": 0, "unavailable": 1, "receipts": []}
    assert len(google.revoked) == 1, "wrong erasure authority must not reach Google"


async def test_empty_fenced_erasure_is_a_noop_without_provider_calls(google):
    log = pod_memory_service._resolve_log()
    await log.fence_for_erasure(owner_id=OWNER, attempt_id="erase-empty")
    result = await revoke_fenced(log, owner_id=OWNER, attempt_id="erase-empty", hushh_id=OWNER)
    assert result == {"revoked": 0, "unrevoked": 0, "unavailable": 0, "receipts": []}
    assert google.revoked == []


@pytest.fixture
def hosted_check(monkeypatch):
    from unittest.mock import AsyncMock, Mock

    from hushh_mcp.services import pod_gmail_doorbell, pod_hub_client, pod_owner_cloud

    monkeypatch.setattr(pod_owner_cloud, "hosted_ace_runtime", lambda: True)
    monkeypatch.setattr(pod_owner_cloud, "owner_cloud_agent", lambda: False)
    monkeypatch.setattr(pod_gmail_doorbell, "arm_watch_after_connect", AsyncMock())
    check = Mock(return_value={"status": "absent"})
    monkeypatch.setattr(pod_hub_client.PodHubClient, "broker_google_connector_token", check)
    return check


async def test_hosted_google_sign_in_through_sentinel_preserves_sibling_grants(
    google, hosted_check, monkeypatch, tmp_path
):
    """A combined grant must reach only the requested tool, including after a failed reconnect."""
    from hushh_mcp.services.agent_sandbox.sentinel_proxy_server import SentinelProxyRuntime

    monkeypatch.setenv("GOOGLE_WEB_OAUTH_CLIENT_ID", CLIENT)
    monkeypatch.setenv("GOOGLE_WEB_OAUTH_CLIENT_SECRET", "synthetic-google-client-secret")
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "dev")
    refreshes: list[tuple[str, set[str]]] = []
    refusal: str | None = None

    def upstream(url, method, headers, body):
        assert url == pod_google_oauth.TOKEN_URL and method == "POST"
        form = dict(parse_qsl(body.decode(), strict_parsing=True))
        if form["grant_type"] == "authorization_code" and refusal == "provider":
            return 403, {}, b'{"error":"access_denied"}'
        status, answer = google.exchange(form)
        if form["grant_type"] == "authorization_code":
            answer["access_token"] = "synthetic-overbroad"
        if form["grant_type"] == "refresh_token":
            refreshes.append((form["refresh_token"], set(form["scope"].split())))
            if refusal == "broad":
                answer["scope"] += " " + G + "contacts.readonly"
        return status, {}, json.dumps(answer).encode()

    def sign_in(service, requested=None):
        envelope = _sealed(
            service,
            requested,
            clientProfile="hussh_web",
            redirectUri="https://dev.one.hussh.ai",
            codeVerifier=None,
            code=str(uuid.uuid4()),
        )
        return _client().put(
            f"/api/one/pod/connectors/{service}", json=envelope, headers=OWNER_SESSION
        )

    gateway = SentinelProxyRuntime(
        hmac_key=b"S" * 32,
        control_token=secrets.token_urlsafe(24),
        audit_log_path=tmp_path / "audit.jsonl",
        proxy_port=0,
        control_port=0,
        model_gateway_port=0,
        upstream_transport=upstream,
    )
    gateway.start_background()
    try:
        gateway.set_lease_policy("lease", {}, owner_id=OWNER, pod_ip="127.0.0.1")
        surrogate, _ = gateway.mint_model_surrogate(lease_id="lease", owner_id=OWNER)
        monkeypatch.setenv("HUSSH_MODEL_GATEWAY_TOKEN", surrogate)
        monkeypatch.setenv(
            "HUSSH_MODEL_GATEWAY_URL", f"http://127.0.0.1:{gateway.model_gateway_port}"
        )
        prior = ["userinfo.profile", "contacts.readonly", "drive.file", "gmail.modify"]
        for service, scopes in SCOPES.items():
            google.answer = {"scope": " ".join([*scopes, *(G + name for name in prior)])}
            reply = sign_in(service)
            assert reply.status_code == 200, reply.text
            assert reply.json() == {"connectorId": service, "status": "connected"}
            held = store.active_connector_credential(service)
            assert held is not None and set(held.granted_scopes) == set(scopes)
            assert not store.connector_permissions(held)["capabilities"]["manage"]
            assert all(
                scope.startswith(G + service + ".") or scope == G + service
                for scope in refreshes[-1][1]
            )
            await _still_works(service)
            assert refreshes[-1] == (held.refresh_token, set(scopes) - {"openid", "email"})
        for service, requested in {
            "gmail": ["gmail.modify"],
            "calendar": ["calendar.events", "calendar.freebusy", "calendar.calendarlist.readonly"],
            "drive": ["drive"],
        }.items():
            expanded = ["openid", "email", *(G + name for name in requested)]
            google.answer = {"scope": " ".join([*expanded, *(G + name for name in prior)])}
            reply = sign_in(service, expanded)
            assert reply.status_code == 200, reply.text
            held = store.active_connector_credential(service)
            assert held and set(held.granted_scopes) == set(expanded)
            assert store.connector_permissions(held)["capabilities"]["manage"]
            await _still_works(service)
        log = pod_memory_service._resolve_log()
        saved, _ = await store.read_connector_credentials(log, hushh_id=OWNER)
        assert set(saved) == set(SCOPES)
        for refusal, code in (("provider", "CODE_REFUSED"), ("broad", "GOOGLE_SCOPE_CONFLICT")):
            reply = sign_in("drive")
            assert reply.status_code == 422, refusal
            assert reply.json() == {"code": code}
            current, _ = await store.read_connector_credentials(log, hushh_id=OWNER)
            assert current == saved and not google.revoked
        refusal = None
        for service in SCOPES:
            await _still_works(service)
    finally:
        gateway.stop()


@pytest.mark.parametrize("case", ["absent", "same", "different", "downgrade", "extra", "unknown"])
async def test_first_local_login_preserves_an_active_broker_account(google, hosted_check, case):
    """Even first Add must preserve the hosted account, list permissions and other calendars."""
    import hashlib

    from hushh_mcp.services.pod_connector_connect import google_login_constraints

    scopes = SCOPES["calendar"]
    google.answer = {"scope": " ".join(scopes)}
    if case in {"same", "different", "downgrade"}:
        subject = OTHER_ACCOUNT if case == "different" else ACCOUNT
        hosted_check.return_value = google_login_constraints(
            OWNER,
            "calendar",
            hashlib.sha256(subject.encode()).hexdigest(),
            [*scopes, G + "calendar.calendarlist.readonly"] if case == "downgrade" else scopes,
        )
    if case == "extra":
        hosted_check.return_value = {"status": "additional_calendars"}
    if case == "unknown":
        hosted_check.return_value = {"status": "connected", "accountSubject": ACCOUNT}
    response = _client().put(
        "/api/one/pod/connectors/calendar",
        json=_sealed("calendar", mailAccount={"mode": "add"}),
        headers=OWNER_SESSION,
    )
    hosted_check.assert_called_once_with(service="calendar", action="sign_in_check")
    saved, _ = await store.read_connector_credentials(
        pod_memory_service._resolve_log(), hushh_id=OWNER
    )
    assert not google.revoked
    if case in {"absent", "same"}:
        assert response.status_code == 200 and saved["calendar"].account_subject == ACCOUNT
        # An explicit secondary Add after local custody cannot be mistaken for replacement.
        google.account = OTHER_ACCOUNT
        added = _client().put(
            "/api/one/pod/connectors/calendar",
            json=_sealed("calendar", mailAccount={"mode": "add"}),
            headers=OWNER_SESSION,
        )
        assert (
            added.status_code == 200 and len(store.connector_account_credentials("calendar")) == 2
        )
        hosted_check.assert_called_once()
    else:
        assert not saved and response.status_code == 422
        assert (
            response.json()["code"]
            == {
                "different": "MAIL_ACCOUNT_MISMATCH",
                "downgrade": "SCOPE_NOT_GRANTED",
                "extra": "GOOGLE_TRANSITION_ADDITIONAL_CALENDARS",
                "unknown": "GOOGLE_TRANSITION_UNAVAILABLE",
            }[case]
        )


async def test_owner_cloud_login_never_reads_a_hub_account(google, hosted_check, monkeypatch):
    """Owner-cloud identities never mix with hosted login metadata."""
    from hushh_mcp.services import pod_owner_cloud

    monkeypatch.setattr(pod_owner_cloud, "owner_cloud_agent", lambda: True)
    _connected(google, "gmail")
    hosted_check.assert_not_called()


@pytest.mark.parametrize("prior", ["absent", "selected", "other", "invalid_selected"])
async def test_hosted_drive_first_save_keeps_picker_access_bound_to_its_owner(
    google, hosted_check, prior
):
    """A Picker account can upgrade only its own login and cannot claim existing full access."""
    import hashlib

    from hushh_mcp.services.pod_connector_connect import google_login_constraints

    scopes = ["openid", "email", G + "drive"]
    google.answer = {"scope": " ".join(scopes)}
    if prior != "absent":
        subject = OTHER_ACCOUNT if prior == "other" else ACCOUNT
        receipt = google_login_constraints(
            OWNER, "drive", hashlib.sha256(subject.encode()).hexdigest(), [G + "drive.file"]
        )
        receipt["status"] = "selected"
        if prior == "invalid_selected":
            receipt["levels"] = ["read", "manage"]
        hosted_check.return_value = receipt
    response = _client().put(
        "/api/one/pod/connectors/drive", json=_sealed("drive", scopes), headers=OWNER_SESSION
    )
    hosted_check.assert_called_once_with(service="drive", action="sign_in_check")
    saved, _ = await store.read_connector_credentials(
        pod_memory_service._resolve_log(), hushh_id=OWNER
    )
    assert not google.revoked
    if prior in {"absent", "selected"}:
        assert response.status_code == 200 and saved["drive"].account_subject == ACCOUNT
    else:
        assert response.status_code == 422 and not saved
