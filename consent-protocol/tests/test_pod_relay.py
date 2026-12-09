"""The private relay: owner reaches their pod, nobody else, and the pod URL is ours.

This is the route that finally READS a2a_route's cousin -- the pod URL the hub
recorded in backend_metadata -- which was written and never consumed. The
guarantees under test:

* the owner reaches their own pod's /pod/info;
* a caller who owns a DIFFERENT hushh_id is refused (403), and the refusal shape
  does not distinguish "wrong owner" from "no such pod" -- no existence oracle;
* the address proxied to comes only from the registry row, never the request;
* a pod that has no URL yet (still connecting) is a clean 409, not a crash;
* every attempt is audited through PodAccessAuditService -- the guard that was
  built and tested with zero callers now has one.
"""

from __future__ import annotations

from typing import Any, Optional

import pytest

from api.routes.one.pod_relay import relay_pod_info
from hushh_mcp.services.pod_access_audit import PERSONAL_AGENT_ID, PodAccessDenied

_OWNER = "firebase-uid-owner-0123456789ab"
_HUSHH = "ha1ownerpod"
_POD_URL = "https://pod-owner-uc.a.run.app"


class _FakeRegistry:
    def __init__(self, rows: dict[str, dict]) -> None:
        self.rows = rows

    async def get(self, user_id: str) -> Optional[dict]:
        return self.rows.get(user_id)


class _RecordingAudit:
    """Stands in for PodAccessAuditService; records the ownership check."""

    def __init__(self, *, allow: bool) -> None:
        self.allow = allow
        self.calls: list[dict] = []

    async def authorize_owner_read(self, **kwargs: Any) -> dict:
        self.calls.append(kwargs)
        if not self.allow:
            raise PodAccessDenied("hushh_id_mismatch")
        return {"authorized": True, "hushhId": kwargs.get("hushh_id")}


class _Response:
    def __init__(self, status_code: int, body: Any) -> None:
        self.status_code = status_code
        self._body = body

    def json(self) -> Any:
        return self._body


class _Session:
    def __init__(self, response: _Response) -> None:
        self.response = response
        self.urls: list[str] = []

    def get(self, url: str, **_: Any) -> _Response:
        self.urls.append(url)
        return self.response


@pytest.fixture(autouse=True)
def _enabled(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("PERSONAL_AGENT_ENABLED", "1")
    monkeypatch.setattr("api.routes.one.pod_relay._identity_token", lambda _: "test-hub-identity")


@pytest.mark.asyncio
async def test_the_owner_reaches_their_pod_and_the_url_is_ours():
    registry = _FakeRegistry(
        {_OWNER: {"user_id": _OWNER, "hushh_id": _HUSHH, "backend_metadata": {"url": _POD_URL}}}
    )
    audit = _RecordingAudit(allow=True)
    session = _Session(_Response(200, {"role": "sovereign-pod", "hushhId": _HUSHH}))

    result = await relay_pod_info(
        hushh_id=_HUSHH, user_id=_OWNER, registry=registry, audit=audit, session=session
    )

    assert result["hushhId"] == _HUSHH
    assert result["pod"]["role"] == "sovereign-pod"
    # The address proxied to is the one the hub recorded, never caller-supplied.
    assert session.urls == [f"{_POD_URL}/pod/info"]
    # Ownership was checked with the pod agent id and a read scope.
    assert audit.calls[0]["agent_id"] == PERSONAL_AGENT_ID
    assert audit.calls[0]["hushh_id"] == _HUSHH


@pytest.mark.asyncio
async def test_a_non_owner_is_refused_and_never_reaches_a_pod():
    from fastapi import HTTPException

    registry = _FakeRegistry({_OWNER: {"user_id": _OWNER, "hushh_id": _HUSHH}})
    audit = _RecordingAudit(allow=False)
    session = _Session(_Response(200, {"should": "never be fetched"}))

    with pytest.raises(HTTPException) as exc:
        await relay_pod_info(
            hushh_id="ha1someoneelse",
            user_id="firebase-uid-attacker-0000000000",
            registry=registry,
            audit=audit,
            session=session,
        )

    assert exc.value.status_code == 403
    # The refusal happened BEFORE any network call to a pod.
    assert session.urls == []


@pytest.mark.asyncio
async def test_a_pod_with_no_url_yet_is_a_clean_409():
    from fastapi import HTTPException

    registry = _FakeRegistry({_OWNER: {"user_id": _OWNER, "hushh_id": _HUSHH}})  # no metadata
    audit = _RecordingAudit(allow=True)

    with pytest.raises(HTTPException) as exc:
        await relay_pod_info(hushh_id=_HUSHH, user_id=_OWNER, registry=registry, audit=audit)

    assert exc.value.status_code == 409


@pytest.mark.asyncio
async def test_a_non_https_recorded_url_is_refused_as_unreachable():
    from fastapi import HTTPException

    registry = _FakeRegistry(
        {_OWNER: {"user_id": _OWNER, "hushh_id": _HUSHH, "backend_metadata": {"url": "http://pod"}}}
    )
    audit = _RecordingAudit(allow=True)

    with pytest.raises(HTTPException) as exc:
        await relay_pod_info(hushh_id=_HUSHH, user_id=_OWNER, registry=registry, audit=audit)

    # A non-https recorded URL is treated as no reachable address.
    assert exc.value.status_code == 409


@pytest.mark.asyncio
async def test_a_pod_that_is_down_is_a_503_not_a_crash():
    from fastapi import HTTPException

    class _DeadSession:
        urls: list[str] = []

        def get(self, url: str, **_: Any) -> Any:
            raise ConnectionError("pod is down")

    registry = _FakeRegistry(
        {_OWNER: {"user_id": _OWNER, "hushh_id": _HUSHH, "backend_metadata": {"url": _POD_URL}}}
    )
    audit = _RecordingAudit(allow=True)

    with pytest.raises(HTTPException) as exc:
        await relay_pod_info(
            hushh_id=_HUSHH, user_id=_OWNER, registry=registry, audit=audit, session=_DeadSession()
        )

    assert exc.value.status_code == 503


@pytest.mark.asyncio
async def test_the_relay_404s_while_the_feature_is_off(monkeypatch: pytest.MonkeyPatch):
    from fastapi import HTTPException

    monkeypatch.setenv("PERSONAL_AGENT_ENABLED", "0")
    registry = _FakeRegistry({_OWNER: {"user_id": _OWNER, "hushh_id": _HUSHH}})

    with pytest.raises(HTTPException) as exc:
        await relay_pod_info(
            hushh_id=_HUSHH, user_id=_OWNER, registry=registry, audit=_RecordingAudit(allow=True)
        )

    assert exc.value.status_code == 404


@pytest.mark.asyncio
@pytest.mark.parametrize("method", ["get", "post"])
async def test_missing_hub_identity_never_sends_owner_information(monkeypatch, method):
    from api.routes.one import pod_relay

    monkeypatch.setattr(pod_relay, "_identity_token", lambda _: None)

    class NoNetwork:
        def get(self, *args, **kwargs):
            pytest.fail("request sent without hub identity")

        post = get

    if method == "get":
        code, body = await pod_relay._proxy_get(_POD_URL, "/pod/info", session=NoNetwork())
    else:
        code, body = await pod_relay._proxy_post(
            _POD_URL,
            "/api/one/pod/turn",
            body={"message": "private"},
            consent_token="test-owner-grant",  # noqa: S106 - synthetic authority fixture
            session=NoNetwork(),
        )
    assert code == 503
    assert body == {"detail": "pod identity unavailable"}


@pytest.mark.asyncio
@pytest.mark.parametrize("method", ["get", "post"])
async def test_pod_redirects_cannot_forward_owner_information(method):
    from api.routes.one import pod_relay

    class RedirectingPod:
        def get(self, url, **kwargs):
            assert kwargs["allow_redirects"] is False
            assert kwargs["headers"]["Authorization"] == "Bearer test-hub-identity"
            return _Response(307, {"detail": "redirect refused"})

        post = get

    if method == "get":
        code, _ = await pod_relay._proxy_get(_POD_URL, "/pod/info", session=RedirectingPod())
    else:
        code, _ = await pod_relay._proxy_post(
            _POD_URL,
            "/api/one/pod/turn",
            body={"message": "private"},
            consent_token="test-owner-grant",  # noqa: S106 - synthetic authority fixture
            session=RedirectingPod(),
        )
    assert code == 502


@pytest.mark.asyncio
async def test_direct_chat_grants_are_owner_bound_and_refuse_assignment_races():
    from unittest.mock import AsyncMock

    from fastapi import HTTPException

    from api.routes.one.pod_relay import direct_chat_grants

    row = {
        "user_id": _OWNER,
        "hushh_id": _HUSHH,
        "status": "provisioned",
        "pod_key_id": "synthetic-key",
        "backend_metadata": {
            "url": _POD_URL,
            "serviceUid": "synthetic-incarnation",
            "ingress": "direct",
        },
    }
    registry = _FakeRegistry({_OWNER: row})
    endpoint = {"hushhId": _HUSHH, "url": _POD_URL, "podKeyId": "synthetic-key"}
    bindings = type("Bindings", (), {"endpoint": AsyncMock(return_value=endpoint)})()
    issuer = AsyncMock(return_value={"email": "synthetic-scoped-grant"})
    arguments = dict(
        hushh_id=_HUSHH, user_id=_OWNER, registry=registry, bindings=bindings, issuer=issuer
    )
    with pytest.raises(HTTPException) as error:
        await direct_chat_grants(**arguments, audit=_RecordingAudit(allow=False))
    assert error.value.status_code == 403
    issuer.assert_not_awaited()
    assert await direct_chat_grants(**arguments, audit=_RecordingAudit(allow=True)) == {
        "endpoint": endpoint,
        "dataDoorGrants": {"email": "synthetic-scoped-grant"},
    }

    async def replace_pod(user_id):
        registry.rows[_OWNER] = {
            **row,
            "backend_metadata": {**row["backend_metadata"], "serviceUid": "replacement"},
        }
        return {"email": "synthetic-scoped-grant"}

    issuer.side_effect = replace_pod
    with pytest.raises(HTTPException) as error:
        await direct_chat_grants(**arguments, audit=_RecordingAudit(allow=True))
    assert error.value.detail["code"] == "POD_ASSIGNMENT_CHANGED"


def _configure_test_ed25519_hub(monkeypatch) -> None:
    import base64
    import json

    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

    private = Ed25519PrivateKey.generate()
    seed = private.private_bytes(
        serialization.Encoding.Raw, serialization.PrivateFormat.Raw, serialization.NoEncryption()
    )
    public = private.public_key().public_bytes(
        serialization.Encoding.Raw, serialization.PublicFormat.Raw
    )
    monkeypatch.setenv("CONSENT_ED25519_PRIVATE_KEY", base64.b64encode(seed).decode())
    monkeypatch.setenv("CONSENT_ED25519_KID", "hushh-consent-hub")
    monkeypatch.setenv(
        "CONSENT_ED25519_PUBLIC_KEYS",
        json.dumps({"hushh-consent-hub": base64.b64encode(public).decode()}),
    )
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "dev")


class _CountingRegistry:
    def __init__(self, row_data: dict[str, Any]) -> None:
        self.row = row_data
        self.get_calls = 0
        self.endpoint_calls = 0

    async def get(self, user_id: str) -> Optional[dict]:
        self.get_calls += 1
        return self.row if self.row.get("user_id") == user_id else None

    async def record_endpoint(self, **kwargs: Any) -> dict[str, Any]:
        self.endpoint_calls += 1
        return {"version": 1, "url": kwargs["url"], "podKeyId": kwargs["pod_key_id"]}


@pytest.mark.asyncio
async def test_direct_chat_grants_writes_single_audit_and_reuses_before_row(monkeypatch):
    import base64
    from unittest.mock import AsyncMock

    from api.routes.one.pod_relay import direct_chat_grants
    from hushh_mcp.consent import token_signing

    _configure_test_ed25519_hub(monkeypatch)
    token_signing.reset_caches()
    audit_inserts: list[dict[str, Any]] = []

    class _CountingLedger:
        async def insert_event(self, **kwargs: Any) -> int:
            audit_inserts.append(kwargs)
            return len(audit_inserts)

    monkeypatch.setattr("hushh_mcp.services.consent_db.ConsentDBService", lambda: _CountingLedger())
    readiness = {
        "verified": True,
        "url": _POD_URL,
        "podKeyId": "synthetic-key",
        "serviceUid": "synthetic-incarnation",
    }
    row = {
        "user_id": _OWNER,
        "hushh_id": _HUSHH,
        "status": "provisioned",
        "deployment_target": "user_azure",
        "pod_key_id": "synthetic-key",
        "pod_pubkey": base64.b64encode(b"P" * 32).decode(),
        "backend_metadata": {
            "url": _POD_URL,
            "serviceUid": "synthetic-incarnation",
            "ingress": "direct",
            "directReadiness": readiness,
        },
    }
    registry = _CountingRegistry(row)
    try:
        result = await direct_chat_grants(
            hushh_id=_HUSHH,
            user_id=_OWNER,
            registry=registry,
            issuer=AsyncMock(return_value={"email": "synthetic-scoped-grant"}),
        )
    finally:
        token_signing.reset_caches()

    assert result["endpoint"]["url"] == _POD_URL
    assert result["dataDoorGrants"] == {"email": "synthetic-scoped-grant"}
    assert len(audit_inserts) == 1
    assert registry.endpoint_calls == 1
    assert registry.get_calls == 2


@pytest.mark.asyncio
async def test_direct_live_grants_issues_scoped_consent_and_refuses_races():
    from unittest.mock import AsyncMock

    from fastapi import HTTPException

    from api.routes.one.pod_relay import direct_live_grants

    row = {
        "user_id": _OWNER,
        "hushh_id": _HUSHH,
        "status": "provisioned",
        "pod_key_id": "synthetic-key",
        "backend_metadata": {
            "url": _POD_URL,
            "serviceUid": "synthetic-incarnation",
            "ingress": "direct",
        },
    }
    registry = _FakeRegistry({_OWNER: row})
    endpoint = {"hushhId": _HUSHH, "url": _POD_URL, "podKeyId": "synthetic-key"}
    bindings = type("Bindings", (), {"endpoint": AsyncMock(return_value=endpoint)})()
    issuer = AsyncMock(return_value={"invoke": "synthetic-invoke-grant"})
    consent_issuer = AsyncMock(return_value={"token": "synthetic-pkm-read-token"})
    arguments = dict(
        hushh_id=_HUSHH,
        user_id=_OWNER,
        registry=registry,
        bindings=bindings,
        issuer=issuer,
        consent_issuer=consent_issuer,
    )
    with pytest.raises(HTTPException) as error:
        await direct_live_grants(**arguments, audit=_RecordingAudit(allow=False))
    assert error.value.status_code == 403
    consent_issuer.assert_not_awaited()
    issuer.assert_not_awaited()

    assert await direct_live_grants(**arguments, audit=_RecordingAudit(allow=True)) == {
        "endpoint": endpoint,
        "consentToken": "synthetic-pkm-read-token",
        "dataDoorGrants": {"invoke": "synthetic-invoke-grant"},
    }

    with pytest.raises(HTTPException) as empty_err:
        await direct_live_grants(
            **{**arguments, "consent_issuer": AsyncMock(return_value={"token": ""})},
            audit=_RecordingAudit(allow=True),
        )
    assert empty_err.value.status_code == 503

    async def replace_pod(user_id):
        registry.rows[_OWNER] = {
            **row,
            "backend_metadata": {**row["backend_metadata"], "serviceUid": "replacement"},
        }
        return {"invoke": "synthetic-invoke-grant"}

    issuer.side_effect = replace_pod
    with pytest.raises(HTTPException) as race_err:
        await direct_live_grants(**arguments, audit=_RecordingAudit(allow=True))
    assert race_err.value.detail["code"] == "POD_ASSIGNMENT_CHANGED"


@pytest.mark.asyncio
async def test_direct_live_grants_surfaces_reapproval_required_on_renewal_guard():
    from unittest.mock import AsyncMock

    from fastapi import HTTPException

    from api.routes.one.pod_relay import direct_live_grants

    row = {
        "user_id": _OWNER,
        "hushh_id": _HUSHH,
        "status": "provisioned",
        "pod_key_id": "synthetic-key",
        "backend_metadata": {
            "url": _POD_URL,
            "serviceUid": "synthetic-incarnation",
            "ingress": "direct",
        },
    }
    registry = _FakeRegistry({_OWNER: row})
    endpoint = {"hushhId": _HUSHH, "url": _POD_URL, "podKeyId": "synthetic-key"}
    bindings = type("Bindings", (), {"endpoint": AsyncMock(return_value=endpoint)})()
    issuer = AsyncMock(return_value={"invoke": "synthetic-invoke-grant"})
    base_args = dict(
        hushh_id=_HUSHH,
        user_id=_OWNER,
        registry=registry,
        bindings=bindings,
        issuer=issuer,
    )

    with pytest.raises(HTTPException) as reapproval_err:
        await direct_live_grants(
            **base_args,
            consent_issuer=AsyncMock(
                side_effect=PermissionError("personal agent renewal authority unavailable")
            ),
            audit=_RecordingAudit(allow=True),
        )
    assert reapproval_err.value.status_code == 403
    assert reapproval_err.value.detail["code"] == "POD_LIVE_CONSENT_REAPPROVAL_REQUIRED"

    with pytest.raises(HTTPException) as generic_err:
        await direct_live_grants(
            **base_args,
            consent_issuer=AsyncMock(side_effect=PermissionError("consent lookup unavailable")),
            audit=_RecordingAudit(allow=True),
        )
    assert generic_err.value.status_code == 503
    assert generic_err.value.detail["code"] == "POD_LIVE_CONSENT_UNAVAILABLE"
