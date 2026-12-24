"""Selected mailbox receipt custody, admission and cancellation boundaries."""

# ruff: noqa: S106 -- synthetic credentials only.
from __future__ import annotations

import asyncio
import json
from dataclasses import replace
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from starlette.requests import Request

from api.routes.one import pod_commands
from api.routes.one import pod_mail_receipts as route
from hushh_mcp.services import pod_connector_credentials as store
from hushh_mcp.services import pod_mail_receipts as service
from hushh_mcp.services.gmail_receipts_service import GmailApiError
from hushh_mcp.services.pod_connector_tokens import ConnectorTokenError
from hushh_mcp.services.pod_mail_accounts import public_account_id
from tests.pod_connector_harness import SCOPES, credential


@pytest.fixture
def mail(monkeypatch):
    first = credential("gmail", SCOPES["gmail"])
    second = replace(
        first,
        account_id="b" * 32,
        account_subject="other-subject",
        credential_id="22222222-2222-4333-8444-555555555555",
    )
    held = {"gmail": first, "gmail:" + second.account_id: second}
    store.set_active_connector_credentials(held)
    tokens = SimpleNamespace(
        access_token=AsyncMock(return_value="synthetic-access"), forget=lambda *a, **k: None
    )
    monkeypatch.setattr(service, "google_token_source", lambda: tokens)
    authority = SimpleNamespace(require_held=AsyncMock())
    claims = {"user_id": "owner", "role": "app", "scopes": ["pkm.read"]}

    def verified(auth, *, role, scope):
        if auth != "Bearer owner" or role != "app" or scope != "pkm.read":
            raise HTTPException(403, detail="owner session required")
        return authority, claims

    for module in (route, pod_commands):
        monkeypatch.setattr(module, "verified_session", verified)
    monkeypatch.setattr(route, "_require_enabled", lambda: None)
    permit = SimpleNamespace(release=AsyncMock())
    monkeypatch.setattr(
        pod_commands, "ADMISSION", SimpleNamespace(acquire_turn=AsyncMock(return_value=permit))
    )
    monkeypatch.setattr(pod_commands, "pod_incarnation", lambda: "synthetic-incarnation")

    # Test the real account adapter and route; replace only model/extraction I/O.
    def factory(connection, require_access, **_):
        async def current():
            await require_access()
            connection.current()

        async def scan(**kwargs):
            await kwargs["require_access"]()
            await connection.get_read_access_token(user_id="owner")
            assert kwargs["expected_account"] == public_account_id(second)
            return {"items": []}

        return SimpleNamespace(_scan_page=scan), current

    monkeypatch.setattr(route, "owner_receipt_service", factory)
    app = FastAPI()
    app.include_router(route.router)
    client = TestClient(app, raise_server_exceptions=False)
    yield SimpleNamespace(
        first=first, second=second, held=held, tokens=tokens, client=client, permit=permit
    )
    store.set_active_connector_credentials({})


def target(mail):
    return "/connectors/gmail/accounts/" + public_account_id(mail.second) + "/receipts/scan"


def test_streamed_body_is_admitted_once_and_only_the_selected_token_is_used(mail):
    body = json.dumps({"credential_id": mail.second.credential_id})
    denied = mail.client.post(target(mail), content=body, headers={"Authorization": "Bearer hub"})
    assert denied.status_code == 403
    mail.tokens.access_token.assert_not_awaited()
    response = mail.client.post(
        target(mail),
        content=iter([body[:20].encode(), body[20:].encode()]),
        headers={"Authorization": "Bearer owner"},
    )
    assert response.status_code == 200, response.text
    assert response.headers["cache-control"] == "no-store"
    mail.tokens.access_token.assert_awaited_once_with(
        "gmail", "read", account_id=mail.second.account_id
    )
    mail.permit.release.assert_awaited_once()
    stale = mail.client.post(
        target(mail),
        json={"credential_id": mail.first.credential_id},
        headers={"Authorization": "Bearer owner"},
    )
    assert stale.status_code == 409 and stale.json()["detail"]["code"] == "GMAIL_CONNECTION_CHANGED"


def test_revoked_refresh_is_a_typed_reauth_result_and_never_a_server_error(mail):
    mail.tokens.access_token.side_effect = ConnectorTokenError("NEEDS_REAUTH")
    response = mail.client.post(
        target(mail),
        json={"credential_id": mail.second.credential_id},
        headers={"Authorization": "Bearer owner"},
    )
    assert response.status_code == 409 and response.json() == {
        "detail": {"code": "GMAIL_REAUTH_REQUIRED"}
    }
    assert (
        mail.client.post(
            target(mail), content=b"x" * 49153, headers={"Authorization": "Bearer owner"}
        ).status_code
        == 413
    )


async def test_reconnect_and_owner_ai_revision_fence_extraction(mail, monkeypatch):
    from hushh_mcp.services import gmail_live_receipts_service as runtime
    from hushh_mcp.services import pod_ai_selection

    revision = [1]
    monkeypatch.setattr(pod_ai_selection, "ai_selection_revision", lambda: revision[0])
    model = object()
    monkeypatch.setattr(service, "owner_receipt_model", lambda: model)
    monkeypatch.setattr(service, "receipt_source_key", lambda: b"x" * 32)
    runner = AsyncMock(return_value={"is_receipt": False})
    monkeypatch.setattr(runtime, "run_email_gene", runner)
    connection = service.PodReceiptConnection(
        "owner", public_account_id(mail.second), mail.second.credential_id
    )
    receipts, current = service.owner_receipt_service(connection, AsyncMock())
    await current()
    await receipts._extractor({}, "owner", "invocation-label")
    assert runner.await_args.kwargs["model"] is model
    revision[0] += 1
    with pytest.raises(GmailApiError, match="model changed"):
        await current()
    revision[0] -= 1
    store.set_active_connector_credentials({"gmail": mail.first})
    with pytest.raises(GmailApiError, match="Reconnect"):
        await current()
    assert receipts._gmail is connection
    with pytest.raises(RuntimeError, match="hub tables"):
        _ = connection.db


def test_ephemeral_key_and_managed_model_are_refused(monkeypatch):
    from api.routes.one import pod_turn
    from hushh_mcp.services import pod_self_registration

    monkeypatch.setattr(pod_self_registration, "pod_key_is_durable", lambda: False)
    with pytest.raises(GmailApiError) as refused:
        service.receipt_source_key()
    assert refused.value.code == "GMAIL_RECEIPT_STORE_UNAVAILABLE"
    monkeypatch.setattr(pod_turn, "_resolve_model", lambda: ("gemini", "synthetic-model"))
    monkeypatch.setattr(
        pod_turn,
        "_resolve_owner_target",
        lambda request, *args: (request, ("gemini", "synthetic-model", "hushh_managed_vertex")),
    )
    with pytest.raises(GmailApiError) as refused:
        service.owner_receipt_model()
    assert refused.value.code == "GMAIL_OWNER_MODEL_REQUIRED"


async def test_disconnect_cancels_extraction_and_releases_admission_and_scan_lock(
    mail, monkeypatch
):
    started = asyncio.Event()
    disconnected = asyncio.Event()

    def factory(connection, require_access, **_):
        async def scan(**kwargs):
            started.set()
            await asyncio.Event().wait()

        return SimpleNamespace(_scan_page=scan), require_access

    monkeypatch.setattr(route, "owner_receipt_service", factory)
    body_sent = False

    async def receive():
        nonlocal body_sent
        if not body_sent:
            body_sent = True
            return {
                "type": "http.request",
                "body": json.dumps({"credential_id": mail.second.credential_id}).encode(),
                "more_body": False,
            }
        await disconnected.wait()
        return {"type": "http.disconnect"}

    request = Request(
        {"type": "http", "method": "POST", "path": target(mail), "headers": []}, receive
    )
    task = asyncio.create_task(
        route.receipt_read(public_account_id(mail.second), "scan", request, "Bearer owner")
    )
    await asyncio.wait_for(started.wait(), 2)
    disconnected.set()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(task, 2)
    assert not route._SCANS.locked()
    mail.permit.release.assert_awaited_once()


@pytest.mark.asyncio
async def test_mail_state_compare_and_set_and_mailbox_partition():
    from hushh_mcp.services.pod_commit_log import PodLogConflict
    from hushh_mcp.services.pod_mail_private_state import latest_mail_state, save_mail_state

    class Log:
        def __init__(self):
            self.rows = []

        async def replay(self):
            return list(self.rows)

        async def append(self, kind, payload, *, expected_seq):
            if expected_seq != len(self.rows):
                raise PodLogConflict("head advanced")
            self.rows.append({"seq": expected_seq + 1, "kind": kind, "payload": payload})

    from unittest.mock import AsyncMock

    log = Log()
    current = AsyncMock()
    original = ["owner-1", "mailbox-a", "grant-a", "tracking"]
    rotated = ["owner-1", "mailbox-a", "grant-b", "tracking"]
    sealed = {"ciphertext": "fixture-ciphertext", "iv": "fixture-iv", "tag": "fixture-tag"}
    assert await save_mail_state(log, original, 0, sealed, current) == 1
    with pytest.raises(PodLogConflict):
        await save_mail_state(log, original, 0, sealed, current)
    assert (await latest_mail_state(log, original))[0] == {"revision": 1, "sealed": sealed}
    assert (await latest_mail_state(log, rotated))[0] is None
    current.assert_awaited_once()


async def test_overlapping_scan_fails_fast_409_without_queueing_behind_admission(mail, monkeypatch):
    started = asyncio.Event()
    release = asyncio.Event()
    scan_calls = 0

    def factory(connection, require_access, **_):
        async def scan(**kwargs):
            nonlocal scan_calls
            scan_calls += 1
            started.set()
            await release.wait()
            return {"items": []}

        return SimpleNamespace(_scan_page=scan), require_access

    monkeypatch.setattr(route, "owner_receipt_service", factory)

    def make_request():
        sent = False

        async def receive():
            nonlocal sent
            if not sent:
                sent = True
                return {
                    "type": "http.request",
                    "body": json.dumps({"credential_id": mail.second.credential_id}).encode(),
                    "more_body": False,
                }
            await asyncio.Event().wait()
            return {"type": "http.disconnect"}

        return Request(
            {"type": "http", "method": "POST", "path": target(mail), "headers": []}, receive
        )

    first = asyncio.create_task(
        route.receipt_read(public_account_id(mail.second), "scan", make_request(), "Bearer owner")
    )
    await asyncio.wait_for(started.wait(), 2)
    second = await asyncio.wait_for(
        route.receipt_read(public_account_id(mail.second), "scan", make_request(), "Bearer owner"),
        2,
    )
    assert second.status_code == 409
    assert json.loads(second.body) == {"detail": {"code": "GMAIL_RECEIPT_SCAN_IN_PROGRESS"}}
    assert scan_calls == 1
    assert pod_commands.ADMISSION.acquire_turn.await_count == 1
    release.set()
    first_resp = await asyncio.wait_for(first, 2)
    assert first_resp.status_code == 200


async def test_scan_refuses_llm_launch_when_admission_queue_ate_budget(mail, monkeypatch):
    scan_calls = 0

    def factory(connection, require_access, **_):
        async def scan(**kwargs):
            nonlocal scan_calls
            scan_calls += 1
            return {"items": []}

        return SimpleNamespace(_scan_page=scan), require_access

    monkeypatch.setattr(route, "owner_receipt_service", factory)
    times = iter([1000.0, 1130.0])
    monkeypatch.setattr(route, "_monotonic", lambda: next(times, 1130.0))

    sent = False

    async def receive():
        nonlocal sent
        if not sent:
            sent = True
            return {
                "type": "http.request",
                "body": json.dumps({"credential_id": mail.second.credential_id}).encode(),
                "more_body": False,
            }
        await asyncio.Event().wait()
        return {"type": "http.disconnect"}

    req = Request({"type": "http", "method": "POST", "path": target(mail), "headers": []}, receive)
    resp = await asyncio.wait_for(
        route.receipt_read(public_account_id(mail.second), "scan", req, "Bearer owner"), 2
    )
    assert resp.status_code == 503
    assert json.loads(resp.body) == {"detail": {"code": "GMAIL_RECEIPT_SCAN_BUSY"}}
    assert scan_calls == 0


@pytest.mark.parametrize("kind", ["receipt_prefs", "receipt_answers"])
def test_private_mail_state_ingress_and_roundtrip(mail, monkeypatch, kind):
    from api.middlewares.pod_ingress import is_app_surface
    from hushh_mcp.services import pod_mail_private_state, pod_memory_service
    from hushh_mcp.services.pod_commit_log import PodLogConflict

    acct_id = public_account_id(mail.first)
    assert is_app_surface(f"/api/one/pod/connectors/gmail/accounts/{acct_id}/state/{kind}/read")
    assert is_app_surface(f"/api/one/pod/connectors/gmail/accounts/{acct_id}/state/{kind}/write")
    assert not is_app_surface(
        f"/api/one/pod/connectors/gmail/accounts/{acct_id}/state/unreviewed/write"
    )

    authority = SimpleNamespace(require_held=AsyncMock())
    claims = {"user_id": "owner", "role": "app", "scopes": ["pkm.read", "pod.act"]}

    def verified_both(auth, *, role, scope):
        if auth != "Bearer owner" or role != "app" or scope not in {"pkm.read", "pod.act"}:
            raise HTTPException(403, detail="owner session required")
        return authority, claims

    monkeypatch.setattr(route, "verified_session", verified_both)
    monkeypatch.setattr(pod_memory_service, "_resolve_log", lambda: object())
    saved_state: dict[str, dict] = {}

    async def fake_save(_log, binding, expected_revision, sealed, current):
        await current()
        key = "|".join(binding)
        existing = saved_state.get(key)
        current_rev = existing["revision"] if existing else 0
        if expected_revision != current_rev:
            raise PodLogConflict("stale")
        saved_state[key] = {"revision": current_rev + 1, "sealed": sealed}
        return current_rev + 1

    async def fake_latest(_log, binding):
        return saved_state.get("|".join(binding)), None

    monkeypatch.setattr(pod_mail_private_state, "save_mail_state", fake_save)
    monkeypatch.setattr(pod_mail_private_state, "latest_mail_state", fake_latest)

    app = FastAPI()
    app.include_router(route.router)
    client = TestClient(app)
    headers = {"Authorization": "Bearer owner"}
    sealed = {
        "ciphertext": "QUJDREVGRw==",
        "iv": "MTIzNDU2Nzg5MDEy",
        "tag": "MTIzNDU2Nzg5MDEyMzQ1Ng==",
    }

    write_resp = client.post(
        f"/connectors/gmail/accounts/{acct_id}/state/{kind}/write",
        headers=headers,
        json={"credential_id": mail.first.credential_id, "expected_revision": 0, "sealed": sealed},
    )
    assert write_resp.status_code == 200
    assert write_resp.json() == {"revision": 1}

    conflict_resp = client.post(
        f"/connectors/gmail/accounts/{acct_id}/state/{kind}/write",
        headers=headers,
        json={"credential_id": mail.first.credential_id, "expected_revision": 0, "sealed": sealed},
    )
    assert conflict_resp.status_code == 409
    assert conflict_resp.json()["detail"]["code"] == "MAIL_STATE_CONFLICT"

    read_resp = client.post(
        f"/connectors/gmail/accounts/{acct_id}/state/{kind}/read",
        headers=headers,
        json={"credential_id": mail.first.credential_id},
    )
    assert read_resp.status_code == 200
    assert read_resp.json() == {"revision": 1, "sealed": sealed}


def test_pod_ingress_allowlist_and_sync_hint_route(mail, monkeypatch):
    from api.middlewares.pod_ingress import is_app_surface

    acct_id = public_account_id(mail.second)
    assert is_app_surface(f"/api/one/pod/connectors/gmail/accounts/{acct_id}/receipts/resolve")
    assert is_app_surface(f"/api/one/pod/connectors/gmail/accounts/{acct_id}/receipts/sync-hint")
    assert not is_app_surface(
        f"/api/one/pod/connectors/gmail/accounts/{acct_id}/receipts/unreviewed"
    )

    hint_payload = {
        "pending_count": 3,
        "latest_history_id": "998877",
        "watch_active": True,
        "watch_expires_ms": 1900000000000,
        "recovery_required": False,
        "watch_scope": "all_mail",
    }
    fake_bell = SimpleNamespace(get_receipt_sync_hint=AsyncMock(return_value=hint_payload))
    monkeypatch.setattr(route, "pod_gmail_doorbell", lambda: fake_bell)

    resp = mail.client.get(
        f"/connectors/gmail/accounts/{acct_id}/receipts/sync-hint",
        params={"credential_id": mail.second.credential_id},
        headers={"Authorization": "Bearer owner"},
    )
    assert resp.status_code == 200
    assert resp.headers["cache-control"] == "private, no-store"
    assert resp.json() == hint_payload
    fake_bell.get_receipt_sync_hint.assert_awaited_once_with(
        account_id=acct_id, credential_id=mail.second.credential_id
    )

    stale = mail.client.get(
        f"/connectors/gmail/accounts/{acct_id}/receipts/sync-hint",
        params={"credential_id": mail.first.credential_id},
        headers={"Authorization": "Bearer owner"},
    )
    assert stale.status_code == 409
    assert stale.json()["detail"]["code"] == "GMAIL_CONNECTION_CHANGED"


async def test_pod_resolve_route_succeeds_and_returns_503_when_semaphore_saturated(
    mail, monkeypatch
):
    acct_id = public_account_id(mail.second)
    resolve_payload = {
        "status": "resolved",
        "item": None,
        "tools_used": ["read_same_thread_messages"],
        "reason_code": "resolved",
    }

    def factory(connection, require_access, **_):
        async def current():
            await require_access()
            connection.current()

        async def resolve(**kwargs):
            await kwargs["require_access"]()
            assert kwargs["source_id"] == "gmail_live_abc.sig"
            assert kwargs["expected_account"] == acct_id
            return resolve_payload

        return SimpleNamespace(resolve=resolve), current

    monkeypatch.setattr(route, "owner_receipt_service", factory)

    ok = mail.client.post(
        f"/connectors/gmail/accounts/{acct_id}/receipts/resolve",
        json={"credential_id": mail.second.credential_id, "source_id": "gmail_live_abc.sig"},
        headers={"Authorization": "Bearer owner"},
    )
    assert ok.status_code == 200
    assert ok.headers["cache-control"] == "private, no-store"
    assert ok.json() == resolve_payload

    # Negative control: saturate _RESOLVE_SEMAPHORE(2) -> 503 GMAIL_RECEIPT_RESOLVE_BUSY.
    saturated = asyncio.Semaphore(2)
    await saturated.acquire()
    await saturated.acquire()
    monkeypatch.setattr(route, "_RESOLVE_SEMAPHORE", saturated)
    busy = mail.client.post(
        f"/connectors/gmail/accounts/{acct_id}/receipts/resolve",
        json={"credential_id": mail.second.credential_id, "source_id": "gmail_live_abc.sig"},
        headers={"Authorization": "Bearer owner"},
    )
    assert busy.status_code == 503
    assert busy.headers["cache-control"] == "private, no-store"
    assert busy.json() == {"detail": {"code": "GMAIL_RECEIPT_RESOLVE_BUSY"}}
    saturated.release()
    saturated.release()


async def test_pod_session_refused_mid_resolve_and_mid_scan_returns_typed_status_never_500(
    mail, monkeypatch
):
    from hushh_mcp.services.pod_session_authority import PodSessionRefused

    acct_id = public_account_id(mail.second)

    # First require_held succeeds (entry check); second raises PodSessionRefused (mid-flight revocation).
    def install_revoking_session(status_code: int, code: str):
        calls = 0

        async def require_held():
            nonlocal calls
            calls += 1
            if calls >= 2:
                raise PodSessionRefused(
                    code, "owner session revoked mid-request", status=status_code
                )

        auth = SimpleNamespace(require_held=require_held)
        claims = {"user_id": "owner", "role": "app", "scopes": ["pkm.read"]}

        def verified(header, *, role, scope):
            return auth, claims

        for module in (route, pod_commands):
            monkeypatch.setattr(module, "verified_session", verified)

    def resolve_factory(connection, require_access):
        async def current():
            await require_access()

        async def resolve(**kwargs):
            await kwargs["require_access"]()
            return {
                "status": "unchanged",
                "item": None,
                "tools_used": [],
                "reason_code": "no_new_evidence",
            }

        return SimpleNamespace(resolve=resolve), current

    monkeypatch.setattr(route, "owner_receipt_service", resolve_factory)
    install_revoking_session(401, "POD_SESSION_REVOKED")
    res_resolve = mail.client.post(
        f"/connectors/gmail/accounts/{acct_id}/receipts/resolve",
        json={"credential_id": mail.second.credential_id, "source_id": "gmail_live_abc.sig"},
        headers={"Authorization": "Bearer owner"},
    )
    assert res_resolve.status_code == 401
    assert res_resolve.json() == {"detail": {"code": "POD_SESSION_REVOKED"}}

    def scan_factory(connection, require_access):
        async def current():
            await require_access()

        async def scan(**kwargs):
            await kwargs["require_access"]()
            return {"items": []}

        return SimpleNamespace(_scan_page=scan), current

    monkeypatch.setattr(route, "owner_receipt_service", scan_factory)
    install_revoking_session(403, "POD_SESSION_LOCKED")
    res_scan = mail.client.post(
        f"/connectors/gmail/accounts/{acct_id}/receipts/scan",
        json={"credential_id": mail.second.credential_id},
        headers={"Authorization": "Bearer owner"},
    )
    assert res_scan.status_code == 403
    assert res_scan.json() == {"detail": {"code": "POD_SESSION_LOCKED"}}


async def test_pod_resolve_semaphore_concurrent_race_and_cancel_timeout_permit_recovery(
    mail, monkeypatch
):
    acct_id = public_account_id(mail.second)
    sem = asyncio.Semaphore(1)
    monkeypatch.setattr(route, "_RESOLVE_SEMAPHORE", sem)

    entered_current = asyncio.Event()
    proceed_current = asyncio.Event()
    in_resolve = asyncio.Event()
    finish_resolve = asyncio.Event()
    current_waiters = 0

    def racing_factory(connection, require_access):
        async def current():
            nonlocal current_waiters
            await require_access()
            current_waiters += 1
            if current_waiters == 2:
                entered_current.set()
            await proceed_current.wait()

        async def resolve(**kwargs):
            in_resolve.set()
            await finish_resolve.wait()
            return {
                "status": "resolved",
                "item": None,
                "tools_used": [],
                "reason_code": "resolved",
            }

        return SimpleNamespace(resolve=resolve), current

    monkeypatch.setattr(route, "owner_receipt_service", racing_factory)

    def make_resolve_request():
        sent = False

        async def receive():
            nonlocal sent
            if not sent:
                sent = True
                return {
                    "type": "http.request",
                    "body": json.dumps(
                        {
                            "credential_id": mail.second.credential_id,
                            "source_id": "gmail_live_abc.sig",
                        }
                    ).encode(),
                    "more_body": False,
                }
            await asyncio.Event().wait()
            return {"type": "http.disconnect"}

        return Request(
            {
                "type": "http",
                "method": "POST",
                "path": f"/connectors/gmail/accounts/{acct_id}/receipts/resolve",
                "headers": [],
            },
            receive,
        )

    t1 = asyncio.create_task(route.receipt_resolve(acct_id, make_resolve_request(), "Bearer owner"))
    t2 = asyncio.create_task(route.receipt_resolve(acct_id, make_resolve_request(), "Bearer owner"))
    await asyncio.wait_for(entered_current.wait(), timeout=2.0)
    proceed_current.set()
    await asyncio.wait_for(in_resolve.wait(), timeout=2.0)

    # One request wins the single permit; the racing peer fails fast with 503 without blocking!
    done, pending = await asyncio.wait({t1, t2}, timeout=2.0, return_when=asyncio.FIRST_COMPLETED)
    assert len(done) == 1 and len(pending) == 1
    loser = next(iter(done))
    winner = next(iter(pending))
    assert loser.result().status_code == 503
    assert json.loads(loser.result().body) == {"detail": {"code": "GMAIL_RECEIPT_RESOLVE_BUSY"}}

    # Cancel winner mid-resolve and confirm semaphore permit recovers cleanly.
    winner.cancel()
    with pytest.raises(asyncio.CancelledError):
        await winner
    assert not sem.locked()

    # Timeout inside resolve also releases permit cleanly.
    def timeout_factory(connection, require_access):
        async def current():
            await require_access()

        async def resolve(**kwargs):
            raise TimeoutError("resolver timed out")

        return SimpleNamespace(resolve=resolve), current

    monkeypatch.setattr(route, "owner_receipt_service", timeout_factory)
    to_resp = await route.receipt_resolve(acct_id, make_resolve_request(), "Bearer owner")
    assert to_resp.status_code == 200
    assert json.loads(to_resp.body)["reason_code"] == "timeout"
    assert not sem.locked()


def test_private_invoice_preview_is_bound_to_selected_mailbox_and_detail_action(mail, monkeypatch):
    detail = AsyncMock(return_value={"invoice_pdf": {"index": 0, "base64": "JVBERi0xLjQ="}})

    def factory(connection, require_access, **_):
        async def current():
            await require_access()
            connection.current()

        return SimpleNamespace(detail=detail), current

    monkeypatch.setattr(route, "owner_receipt_service", factory)
    url = target(mail).removesuffix("scan") + "detail"
    headers = {"Authorization": "Bearer owner"}
    args = {
        "credential_id": mail.second.credential_id,
        "source_id": "grs1_fixture",
        "invoice_index": 0,
    }
    assert (
        mail.client.post(url, json={**args, "invoice_index": 2}, headers=headers).status_code == 422
    )
    assert mail.client.post(target(mail), json=args, headers=headers).status_code == 422
    assert (
        mail.client.post(
            url, json={**args, "credential_id": mail.first.credential_id}, headers=headers
        ).status_code
        == 409
    )
    detail.assert_not_awaited()
    result = mail.client.post(url, json=args, headers=headers)
    assert result.status_code == 200 and result.headers["cache-control"] == "no-store"
    assert detail.await_args.kwargs["invoice_index"] == 0
    assert detail.await_args.kwargs["source_id"] == "grs1_fixture"


ROW = {"message_id": "19a0b1c2d3e4f5a6", "thread_id": "19a0b1c2d3e4f5a7", "shop": "Oak Lane"}


def test_a_month_is_added_up_for_the_selected_mailbox_only(mail, monkeypatch):
    import time

    from hushh_mcp.services import byoc_key_custody
    from hushh_mcp.services.mail_source_identity import open_source_id

    asked = AsyncMock(
        return_value={"net": [], "counted": 0, "not_counted": 0, "partial": False, "rows": [ROW]}
    )
    monkeypatch.setattr(route, "receipts_since", asked)

    def post(**body):
        return mail.client.post(
            target(mail).replace("/scan", "/month"),
            json={"credential_id": mail.second.credential_id, **body},
            headers={"Authorization": "Bearer owner"},
        )

    now = int(time.time())
    # No start, one too far back to read, and one in the future are refused before anything is read.
    for body in ({}, {"since": now - 370 * 86400}, {"since": now + 3 * 86400}, {"since": 2**32}):
        assert post(**body).status_code == 422
    for start, end in [(370, 338), (50, 51), (50, 50)]:
        assert post(since=now - start * 86400, before=now - end * 86400).status_code == 422
    assert post(before=now).status_code == 422
    asked.assert_not_awaited()
    monkeypatch.setattr(byoc_key_custody, "resolve_pod_log_key", lambda: b"k" * 32)
    assert post(since=now - 365 * 86400).status_code == 200
    assert asked.await_args.kwargs["mailbox"] == mail.second.gmail_mailbox_id
    assert post(since=now - 365 * 86400, before=now - 335 * 86400).status_code == 200
    assert asked.await_args.kwargs["before"].timestamp() == now - 335 * 86400
    answer = post(since=now - 20 * 86400)
    assert answer.json()["counted"] == 0
    # Gmail's own identifiers never leave: the row opens by the Inbox's sealed reference.
    [row] = answer.json()["rows"]
    assert set(row) == {"shop", "source", "thread_ref"}
    assert ROW["message_id"] not in answer.text and ROW["thread_id"] not in answer.text
    opened = open_source_id(row["source"], key=b"k" * 32, owner_user_id="owner")
    assert (opened.message_id, opened.account) == (ROW["message_id"], mail.second.gmail_mailbox_id)
    assert asked.await_args.kwargs["account_id"] == public_account_id(mail.second)
    # A start on any other read is refused too.
    refused = mail.client.post(
        target(mail),
        json={"credential_id": mail.second.credential_id, "since": now},
        headers={"Authorization": "Bearer owner"},
    )
    assert refused.status_code == 422


def test_a_month_is_added_up_without_a_model(mail, monkeypatch):
    import time

    from hushh_mcp.services import byoc_key_custody
    from hushh_mcp.services import pod_mail_receipts as service

    def no_model():
        raise service.GmailApiError("none", status_code=503, code="GMAIL_OWNER_MODEL_REQUIRED")

    monkeypatch.setattr(service, "owner_receipt_model", no_model)
    monkeypatch.setattr(service, "receipt_source_key", lambda: b"k" * 32)
    monkeypatch.setattr(byoc_key_custody, "resolve_pod_log_key", lambda: b"k" * 32)
    monkeypatch.setattr(route, "owner_receipt_service", service.owner_receipt_service)
    total = {"net": [], "counted": 0, "not_counted": 0, "partial": False, "rows": []}
    monkeypatch.setattr(route, "receipts_since", AsyncMock(return_value=total))

    def post(operation, **body):
        return mail.client.post(
            target(mail).replace("/scan", f"/{operation}"),
            json={"credential_id": mail.second.credential_id, **body},
            headers={"Authorization": "Bearer owner"},
        )

    assert post("month", since=int(time.time()) - 86400).json() == total
    assert post("scan").json()["detail"]["code"] == "GMAIL_OWNER_MODEL_REQUIRED"
