"""Real PostgreSQL serialization of binding publication and device revocation."""

from __future__ import annotations

import asyncio
import json
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest
from sqlalchemy import create_engine, event, text

from db.db_client import DatabaseClient
from hushh_mcp.services.personal_agent_direct_admission import record_binding, record_endpoint
from hushh_mcp.services.trusted_device_service import PostgresTrustedDeviceStore
from tests.pkm_conformance import postgres_harness

pytestmark = pytest.mark.skipif(
    not postgres_harness.database_available(), reason="PostgreSQL unavailable"
)


@pytest.fixture(scope=postgres_harness.FIXTURE_SCOPE)
def pg():
    old = postgres_harness.MIGRATIONS
    postgres_harness.MIGRATIONS = []
    server = postgres_harness.TempPostgres(shared=True)
    try:
        server.start()
        base = Path(__file__).resolve().parents[1] / "db/migrations"
        for name in (
            "parked/900_personal_agent_registry.sql",
            "parked/906_personal_agent_user_cloud.sql",
            "121_trusted_devices.sql",
        ):
            server.apply_file(base / name)
        server.execute("CREATE TABLE agent_chat_conversations (id UUID PRIMARY KEY)")
        server.execute(
            "CREATE TABLE one_adk_sessions (app_name TEXT, user_id TEXT, session_id TEXT, PRIMARY KEY(app_name,user_id,session_id))"
        )
        for name in (
            "114_one_action_directive_ledger.sql",
            "248_adk_chat_action_authority.sql",
            "parked/945_pod_mcp_action_authority.sql",
            "parked/966_pod_browser_action_authority.sql",
        ):
            server.apply_file(base / name)
        yield server
    finally:
        postgres_harness.MIGRATIONS = old
        server.stop()


@pytest.fixture
def db(pg):
    engine = create_engine(pg.database_url.set(drivername="postgresql+psycopg2"))
    with engine.begin() as conn:
        conn.execute(text("DELETE FROM one_action_directive_ledger"))
        conn.execute(text("DELETE FROM trusted_devices"))
        conn.execute(text("DELETE FROM personal_agent_registry"))
        conn.execute(
            text(
                "INSERT INTO personal_agent_registry (user_id,hushh_id,status,deployment_target,user_cloud_project,pod_key_id,pod_pubkey,backend_metadata) VALUES ('u','ha1_test','provisioned','user_gcp','synthetic-project','podk_test','public',CAST(:meta AS jsonb))"
            ),
            {
                "meta": json.dumps(
                    {
                        "url": "https://pod.example",
                        "serviceUid": "uid-1",
                        "runtime_service_account": "pod@synthetic.iam.gserviceaccount.com",
                        "ingress": "direct",
                        "directReadiness": {
                            "verified": True,
                            "serviceUid": "uid-1",
                            "podKeyId": "podk_test",
                            "url": "https://pod.example",
                        },
                        "bindings": {"other": {"version": 9}},
                        "retained": "keep",
                    }
                )
            },
        )
        conn.execute(
            text(
                "INSERT INTO trusted_devices (device_id,user_id,device_public_key,device_name,platform,created_at) VALUES ('tdv_test','u','device-public','Synthetic','web',1)"
            )
        )
    yield DatabaseClient(engine)
    engine.dispose()


def record(version=1):
    return {
        "version": version,
        "serviceUid": "uid-1",
        "envelope": {
            "binding": {
                "user_id": "u",
                "subject_id": "tdv_test",
                "subject_public_key": "device-public",
                "platform": "web",
                "hushh_id": "ha1_test",
                "deployment_target": "user_gcp",
                "pod_key_id": "podk_test",
                "pod_public_key": "public",
                "url": "https://pod.example",
                "version": version,
            }
        },
    }


def issue(db, version=1):
    return asyncio.run(
        record_binding(db, user_id="u", device_id="tdv_test", record=record(version))
    )


def revoke(db):
    store = PostgresTrustedDeviceStore.__new__(PostgresTrustedDeviceStore)
    store._db = db
    return store.revoke_device(user_id="u", device_id="tdv_test", now_ms=2)


def publish_endpoint(db, url="https://pod.example"):
    return asyncio.run(
        record_endpoint(
            db,
            user_id="u",
            hushh_id="ha1_test",
            pod_key_id="podk_test",
            pod_public_key="public",
            service_uid="uid-1",
            url=url,
        )
    )


def test_simultaneous_endpoint_discovery_reuses_one_committed_version(db):
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _: publish_endpoint(db), range(2)))
    assert results == [{"version": 1, "url": "https://pod.example", "podKeyId": "podk_test"}] * 2
    with db.engine.connect() as conn:
        meta = conn.execute(
            text("SELECT backend_metadata FROM personal_agent_registry WHERE user_id='u'")
        ).scalar_one()
    assert meta["retained"] == "keep"
    assert meta["bindings"]["other"] == {"version": 9}


@pytest.mark.parametrize("change", ["replacement", "readiness", "deleted"])
def test_waiting_discovery_cannot_publish_after_authority_changes(db, change):
    assert publish_endpoint(db)["version"] == 1
    reached_lock = threading.Event()

    def observe(_conn, _cursor, statement, _params, _context, _many):
        if "personal_agent_registry" in statement and "FOR UPDATE" in statement:
            reached_lock.set()

    event.listen(db.engine, "before_cursor_execute", observe)
    try:
        with db.engine.begin() as conn, ThreadPoolExecutor(max_workers=1) as pool:
            if change == "replacement":
                conn.execute(
                    text(
                        "UPDATE personal_agent_registry SET backend_metadata = jsonb_set(jsonb_set(backend_metadata, '{url}', '\"https://new-pod.example\"'), '{directReadiness,url}', '\"https://new-pod.example\"') WHERE user_id='u'"
                    )
                )
            elif change == "readiness":
                conn.execute(
                    text(
                        "UPDATE personal_agent_registry SET backend_metadata = jsonb_set(backend_metadata, '{directReadiness,verified}', 'false') WHERE user_id='u'"
                    )
                )
            else:
                conn.execute(text("DELETE FROM personal_agent_registry WHERE user_id='u'"))
            result = pool.submit(publish_endpoint, db)
            assert reached_lock.wait(5)
            conn.commit()
            assert result.result(timeout=5) is None
        if change == "replacement":
            assert publish_endpoint(db, "https://new-pod.example")["version"] == 2
            assert publish_endpoint(db) is None
            assert publish_endpoint(db, "https://new-pod.example")["version"] == 2
    finally:
        event.remove(db.engine, "before_cursor_execute", observe)


def test_competing_issuers_publish_one_version_and_preserve_other_metadata(db):
    with ThreadPoolExecutor(max_workers=2) as pool:
        assert sorted(pool.map(lambda _: issue(db), range(2))) == [False, True]
    assert issue(db, 2)
    with db.engine.connect() as conn:
        meta = conn.execute(
            text("SELECT backend_metadata FROM personal_agent_registry WHERE user_id='u'")
        ).scalar_one()
    assert meta["bindings"]["tdv_test"]["version"] == 2
    assert meta["bindings"]["other"] == {"version": 9}
    assert meta["retained"] == "keep"


def test_revocation_commit_while_issuer_waits_prevents_publication(db):
    reached_device = threading.Event()

    def observe(_conn, _cursor, statement, _params, _context, _many):
        if statement.startswith("SELECT device_public_key"):
            reached_device.set()

    event.listen(db.engine, "before_cursor_execute", observe)
    try:
        with db.engine.connect() as conn, ThreadPoolExecutor(max_workers=1) as pool:
            tx = conn.begin()
            conn.execute(
                text("UPDATE trusted_devices SET status='revoked' WHERE device_id='tdv_test'")
            )
            result = pool.submit(issue, db)
            assert reached_device.wait(5)
            tx.commit()
            assert result.result(timeout=5) is False
    finally:
        event.remove(db.engine, "before_cursor_execute", observe)


def test_issuer_commit_precedes_waiting_revoke_and_ceiling_is_retained(db):
    publishing = threading.Event()
    release = threading.Event()
    revoking = threading.Event()

    def hold(_conn, _cursor, statement, _params, _context, _many):
        if statement.startswith("UPDATE personal_agent_registry"):
            publishing.set()
            assert release.wait(5)
        elif statement.startswith("UPDATE trusted_devices"):
            revoking.set()

    event.listen(db.engine, "before_cursor_execute", hold)
    try:
        with ThreadPoolExecutor(max_workers=2) as pool:
            issued = pool.submit(issue, db)
            assert publishing.wait(5)
            revoked = pool.submit(revoke, db)
            assert revoking.wait(5)
            release.set()
            assert issued.result(timeout=5) is True
            assert revoked.result(timeout=5) is True
        assert issue(db, 2) is False
        with db.engine.connect() as conn:
            assert (
                conn.execute(
                    text(
                        "SELECT backend_metadata->'bindings'->'tdv_test'->>'version' FROM personal_agent_registry WHERE user_id='u'"
                    )
                ).scalar_one()
                == "1"
            )
    finally:
        release.set()
        event.remove(db.engine, "before_cursor_execute", hold)


@pytest.mark.parametrize("changed", ["key", "pod", "erasure"])
def test_changed_authority_refuses_signed_candidate(db, changed):
    with db.engine.begin() as conn:
        if changed == "key":
            conn.execute(text("UPDATE trusted_devices SET device_public_key='replaced'"))
        elif changed == "pod":
            conn.execute(text("UPDATE personal_agent_registry SET pod_key_id='replaced'"))
        else:
            conn.execute(
                text(
                    "UPDATE personal_agent_registry SET backend_metadata=backend_metadata || '{\"erasure\":{}}'::jsonb"
                )
            )
    assert issue(db) is False


def test_canonical_trailing_slash_url_is_accepted(db):
    with db.engine.begin() as conn:
        conn.execute(
            text(
                "UPDATE personal_agent_registry SET backend_metadata=jsonb_set(backend_metadata,'{url}','\" https://pod.example/ \"'::jsonb)"
            )
        )
    assert issue(db)


def test_database_failure_is_sanitized():
    from contextlib import contextmanager
    from types import SimpleNamespace

    from sqlalchemy.exc import OperationalError

    from db.db_client import DatabaseExecutionError

    @contextmanager
    def unavailable():
        raise OperationalError(
            "synthetic SQL", {"sensitive": "must-not-leak"}, Exception("driver details")
        )
        yield

    broken = SimpleNamespace(engine=SimpleNamespace(begin=unavailable))
    with pytest.raises(DatabaseExecutionError) as caught:
        issue(broken)
    assert caught.value.code == "POD_BINDING_STORAGE_UNAVAILABLE"
    assert "must-not-leak" not in str(caught.value)
    assert caught.value.__suppress_context__ is True


def test_courier_acknowledgment_preserves_concurrent_append_and_unknown_entries(db):
    from hushh_mcp.services.personal_agent_registry_repo import PersonalAgentRegistryRepo

    repo = PersonalAgentRegistryRepo()
    repo._db = lambda: db
    a = {"intent": {"intentId": "a"}}
    b = {"intent": {"intentId": "b"}}
    asyncio.run(repo.append_pending_tombstone(user_id="u", entry=a))
    clearing = threading.Event()

    def observe(conn, cursor, statement, parameters, context, executemany):
        if "jsonb_agg(item ORDER BY ordinal)" in statement:
            clearing.set()

    event.listen(db.engine, "before_cursor_execute", observe)
    try:
        with ThreadPoolExecutor(max_workers=1) as pool:
            with db.engine.begin() as conn:
                # Hold the row with an append that has not committed when clear
                # starts. Its UPDATE must filter the row after our commit.
                conn.execute(
                    text(
                        "UPDATE personal_agent_registry SET backend_metadata = "
                        "jsonb_set(backend_metadata, '{pendingTombstones}', "
                        "backend_metadata->'pendingTombstones' || CAST(:entries AS jsonb)) "
                        "WHERE user_id='u'"
                    ),
                    {"entries": json.dumps([b, {"unknown": True}])},
                )
                future = pool.submit(
                    lambda: asyncio.run(
                        repo.clear_pending_tombstones(hushh_id="ha1_test", intent_ids=["a"])
                    )
                )
                assert clearing.wait(5)
            future.result(timeout=5)
        row = asyncio.run(repo.get("u"))
        assert row["backend_metadata"]["pendingTombstones"] == [b, {"unknown": True}]
        assert row["backend_metadata"]["retained"] == "keep"
        asyncio.run(repo.clear_pending_tombstones(hushh_id="ha1_test", intent_ids=["a"]))
        assert asyncio.run(repo.get("u"))["backend_metadata"] == row["backend_metadata"]
    finally:
        event.remove(db.engine, "before_cursor_execute", observe)


def test_private_mcp_ledger_binds_exact_terms_and_consumes_once_without_hub_history(
    db, monkeypatch
):
    from hushh_mcp.services import pod_binding_service, pod_mcp_approval
    from hushh_mcp.services.action_directive_ledger import (
        ActionDirectiveAuthorityError,
        ActionDirectiveStore,
    )

    monkeypatch.setattr(pod_binding_service, "hub_environment", lambda: "dev")
    monkeypatch.setattr(
        ActionDirectiveStore, "hmac_key", property(lambda _: b"synthetic-ledger-key")
    )
    principal = pod_mcp_approval.VerifiedOwnerPod(
        "ha1_test", "pod@synthetic.iam.gserviceaccount.com"
    )
    review = pod_mcp_approval.PodMcpTerms(
        ownerId="u",
        hushhId="ha1_test",
        podKeyId="podk_test",
        environment="dev",
        epoch=1,
        conversationId="private-thread",
        connectorId="custom_test",
        toolName="mcp_" + "a" * 40,
        callId="call",
        catalogRevision="rev1",
        commitment="b" * 64,
    )

    def invoke(operation, terms, **kwargs):
        return asyncio.run(
            pod_mcp_approval.mutate_review(
                operation,
                pod_mcp_approval.PodMcpMutation(review=terms, **kwargs),
                principal=principal,
                db=db,
            )
        )

    issued = invoke("issue", review)
    bound = pod_mcp_approval.PodMcpTerms.model_validate(issued["podReview"])
    assert bound.serviceUid == "uid-1"
    for field, changed in (
        ("ownerId", "other"),
        ("hushhId", "other"),
        ("podKeyId", "other"),
        ("serviceUid", "other"),
        ("environment", "prod"),
        ("epoch", 2),
        ("conversationId", "other"),
        ("connectorId", "other"),
        ("callId", "other"),
        ("catalogRevision", "rev2"),
        ("commitment", "c" * 64),
    ):
        with pytest.raises(ActionDirectiveAuthorityError):
            invoke(
                "confirm",
                bound.model_copy(update={field: changed}),
                directiveId=issued["directiveId"],
            )
    confirmed = invoke("confirm", bound, directiveId=issued["directiveId"])

    def consume():
        try:
            return invoke(
                "consume", bound, directiveId=issued["directiveId"], receipt=confirmed["receipt"]
            )
        except ActionDirectiveAuthorityError:
            return "refused"

    with ThreadPoolExecutor(max_workers=2) as pool:
        outcomes = list(pool.map(lambda _: consume(), range(2)))
    assert outcomes.count({"status": "consumed"}) == 1
    assert outcomes.count("refused") == 1
    with db.engine.begin() as conn:
        assert conn.execute(text("SELECT count(*) FROM one_adk_sessions")).scalar() == 0
        row = conn.execute(text("SELECT * FROM one_action_directive_ledger")).mappings().one()
        assert row["channel"] == "pod_chat" and row["adk_app_name"] is None
        assert row["slots_hmac"] != bound.commitment
    # Rotate only the runtime account after authentication: no issue or consume may commit.
    pending = invoke("issue", review)
    pending_terms = pod_mcp_approval.PodMcpTerms.model_validate(pending["podReview"])
    approved = invoke("confirm", pending_terms, directiveId=pending["directiveId"])
    with db.engine.begin() as conn:
        conn.execute(
            text(
                "UPDATE personal_agent_registry SET backend_metadata=jsonb_set(backend_metadata,'{runtime_service_account}','\"rotated@synthetic.iam.gserviceaccount.com\"')"
            )
        )
    with pytest.raises(ActionDirectiveAuthorityError, match="runtime identity"):
        invoke("issue", review)
    with pytest.raises(ActionDirectiveAuthorityError, match="runtime identity"):
        invoke(
            "consume",
            pending_terms,
            directiveId=pending["directiveId"],
            receipt=approved["receipt"],
        )
    with db.engine.begin() as conn:
        assert conn.execute(text("SELECT count(*) FROM one_action_directive_ledger")).scalar() == 2
        assert (
            conn.execute(
                text("SELECT consumed_at FROM one_action_directive_ledger WHERE directive_id=:id"),
                {"id": pending["directiveId"]},
            ).scalar()
            is None
        )
        conn.execute(
            text(
                "UPDATE personal_agent_registry SET backend_metadata=jsonb_set(backend_metadata,'{runtime_service_account}','\"pod@synthetic.iam.gserviceaccount.com\"')"
            )
        )
    # Replacement of the owner service disarms an otherwise exact pending approval.
    second = invoke("issue", review)
    with db.engine.begin() as conn:
        conn.execute(
            text(
                "UPDATE personal_agent_registry SET backend_metadata=jsonb_set(backend_metadata,'{serviceUid}','\"replacement\"')"
            )
        )
    with pytest.raises(ActionDirectiveAuthorityError):
        invoke(
            "confirm",
            pod_mcp_approval.PodMcpTerms.model_validate(second["podReview"]),
            directiveId=second["directiveId"],
        )


@pytest.fixture
def private_review(db, monkeypatch):
    from hushh_mcp.services import pod_binding_service, pod_mcp_approval
    from hushh_mcp.services.action_directive_ledger import ActionDirectiveStore

    monkeypatch.setattr(pod_binding_service, "hub_environment", lambda: "dev")
    monkeypatch.setattr(
        ActionDirectiveStore, "hmac_key", property(lambda _: b"synthetic-ledger-key")
    )
    principal = pod_mcp_approval.VerifiedOwnerPod(
        "ha1_test", "pod@synthetic.iam.gserviceaccount.com"
    )
    terms = pod_mcp_approval.PodMcpTerms(
        ownerId="u",
        hushhId="ha1_test",
        podKeyId="podk_test",
        environment="dev",
        epoch=1,
        conversationId="private-thread",
        connectorId="custom_test",
        toolName="mcp_" + "a" * 40,
        callId="call",
        catalogRevision="rev1",
        commitment="b" * 64,
    )

    def invoke(operation, terms, **kwargs):
        return asyncio.run(
            pod_mcp_approval.mutate_review(
                operation,
                pod_mcp_approval.PodMcpMutation(review=terms, **kwargs),
                principal=principal,
                db=db,
            )
        )

    issued = invoke("issue", terms)
    terms = pod_mcp_approval.PodMcpTerms.model_validate(issued["podReview"])
    return invoke, terms, issued


def test_private_review_restart_is_atomic_idempotent_and_requires_new_confirmation(
    db, private_review
):
    from hushh_mcp.services.action_directive_ledger import ActionDirectiveAuthorityError

    invoke, old, issued = private_review
    confirmation = invoke("confirm", old, directiveId=issued["directiveId"])
    current = old.model_copy(update={"epoch": 2})

    def recover():
        return invoke("rebind", current, previousReview=old, directiveId=issued["directiveId"])

    with ThreadPoolExecutor(max_workers=2) as pool:
        first, repeated = list(pool.map(lambda _: recover(), range(2)))
    assert first == repeated and first["expiresAt"] == issued["expiresAt"]
    with pytest.raises(ActionDirectiveAuthorityError):
        invoke("consume", old, directiveId=issued["directiveId"], receipt=confirmation["receipt"])
    with pytest.raises(ActionDirectiveAuthorityError):
        invoke(
            "consume", current, directiveId=first["directiveId"], receipt=confirmation["receipt"]
        )
    fresh = invoke("confirm", current, directiveId=first["directiveId"])
    # A lost recovery acknowledgement cannot reset a confirmed successor.
    with pytest.raises(ActionDirectiveAuthorityError):
        recover()
    assert invoke(
        "consume", current, directiveId=first["directiveId"], receipt=fresh["receipt"]
    ) == {"status": "consumed"}
    with pytest.raises(ActionDirectiveAuthorityError):
        invoke(
            "rebind",
            current.model_copy(update={"epoch": 3}),
            previousReview=current,
            directiveId=first["directiveId"],
        )
    with db.engine.begin() as conn:
        assert conn.execute(text("SELECT count(*) FROM one_action_directive_ledger")).scalar() == 2
        assert conn.execute(text("SELECT count(*) FROM one_adk_sessions")).scalar() == 0


@pytest.mark.parametrize(
    "change", ["commitment", "conversationId", "epoch", "expired", "cancelled", "consumed"]
)
def test_private_review_recovery_cannot_broaden_or_replay(db, private_review, change):
    from hushh_mcp.services.action_directive_ledger import ActionDirectiveAuthorityError

    invoke, old, issued = private_review
    current = old.model_copy(update={"epoch": 2})
    if change in {"commitment", "conversationId", "epoch"}:
        current = current.model_copy(
            update={
                change: {"commitment": "c" * 64, "conversationId": "other-thread", "epoch": 1}[
                    change
                ]
            }
        )
    else:
        assignments = {
            "expired": "expires_at=clock_timestamp() - interval '1s'",
            "cancelled": "state='cancelled',settlement_reason_code='owner_cancelled'",
            "consumed": "state='confirmed',consumed_at=clock_timestamp()",
        }
        with db.engine.begin() as conn:
            conn.execute(
                text(
                    "UPDATE one_action_directive_ledger SET "
                    + assignments[change]
                    + " WHERE directive_id=:id"
                ),
                {"id": issued["directiveId"]},
            )
    with pytest.raises(ActionDirectiveAuthorityError):
        invoke("rebind", current, previousReview=old, directiveId=issued["directiveId"])
    with db.engine.begin() as conn:
        assert conn.execute(text("SELECT count(*) FROM one_action_directive_ledger")).scalar() == 1


@pytest.mark.parametrize("damage", ["missing", "changed_expiry", "changed_binding"])
def test_lost_review_acknowledgement_requires_exact_existing_successor(db, private_review, damage):
    from hushh_mcp.services.action_directive_ledger import ActionDirectiveAuthorityError

    invoke, old, issued = private_review
    current = old.model_copy(update={"epoch": 2})
    recovered = invoke("rebind", current, previousReview=old, directiveId=issued["directiveId"])
    with db.engine.begin() as conn:
        statement = {
            "missing": "DELETE FROM one_action_directive_ledger WHERE directive_id=:id",
            "changed_expiry": "UPDATE one_action_directive_ledger SET expires_at=expires_at + interval '1s' WHERE directive_id=:id",
            "changed_binding": "UPDATE one_action_directive_ledger SET slots_hmac='changed' WHERE directive_id=:id",
        }[damage]
        conn.execute(text(statement), {"id": recovered["directiveId"]})
    with pytest.raises(ActionDirectiveAuthorityError):
        invoke("rebind", current, previousReview=old, directiveId=issued["directiveId"])


def test_rebind_insert_failure_rolls_back_original_cancellation(db, private_review):
    invoke, old, issued = private_review

    def fail_insert(_conn, _cursor, statement, _parameters, _context, _many):
        if "INSERT INTO one_action_directive_ledger" in statement:
            raise RuntimeError("Synthetic unavailable ledger")

    event.listen(db.engine, "before_cursor_execute", fail_insert)
    try:
        with pytest.raises(RuntimeError, match="Synthetic"):
            invoke(
                "rebind",
                old.model_copy(update={"epoch": 2}),
                previousReview=old,
                directiveId=issued["directiveId"],
            )
    finally:
        event.remove(db.engine, "before_cursor_execute", fail_insert)
    with db.engine.begin() as conn:
        row = conn.execute(
            text("SELECT state,settlement_reason_code FROM one_action_directive_ledger")
        ).one()
        assert tuple(row) == ("issued", None)


def test_rebind_checks_expiry_after_waiting_for_the_ledger_lock(db, private_review):
    import time

    from hushh_mcp.services.action_directive_ledger import ActionDirectiveAuthorityError

    invoke, old, issued = private_review
    waiting = threading.Event()

    def observe(_conn, _cursor, statement, _parameters, _context, _many):
        if "SELECT * FROM one_action_directive_ledger" in statement and "FOR UPDATE" in statement:
            waiting.set()

    event.listen(db.engine, "before_cursor_execute", observe)
    try:
        with db.engine.begin() as lock:
            lock.execute(text("SELECT directive_id FROM one_action_directive_ledger FOR UPDATE"))
            lock.execute(
                text(
                    "UPDATE one_action_directive_ledger SET expires_at=clock_timestamp() + interval '150 milliseconds'"
                )
            )
            with ThreadPoolExecutor(max_workers=1) as pool:
                future = pool.submit(
                    invoke,
                    "rebind",
                    old.model_copy(update={"epoch": 2}),
                    previousReview=old,
                    directiveId=issued["directiveId"],
                )
                assert waiting.wait(1)
                time.sleep(0.2)
                lock.commit()
                with pytest.raises(ActionDirectiveAuthorityError, match="expired"):
                    future.result(timeout=3)
    finally:
        event.remove(db.engine, "before_cursor_execute", observe)


@pytest.mark.parametrize("use_native_runner", [False, True])
async def test_private_native_mcp_suspend_preview_confirm_resume(
    db, monkeypatch, tmp_path, request, use_native_runner
):
    """Real ADK pause/preview/browser approval/resume; fake only model/provider transport."""
    from copy import deepcopy
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from ag_ui.core import EventType, ResumeEntry, RunAgentInput, UserMessage
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from google.adk.agents import LlmAgent
    from google.adk.models.llm_response import LlmResponse
    from google.adk.tools.mcp_tool.mcp_tool import McpTool
    from google.genai import types

    from api.middleware import require_vault_owner_token
    from api.routes import external_connectors
    from api.routes.one import pod_agent_chat
    from api.routes.one import pod_mcp_approval as broker_route
    from db import db_client
    from hushh_mcp import runtime_settings
    from hushh_mcp.one_adk import governed_mcp_toolset as governed
    from hushh_mcp.one_adk import pod_agui_lifetime as lifetime
    from hushh_mcp.one_adk.agui_factory import build_authenticated_agui
    from hushh_mcp.one_adk.chat_adk_app import build_chat_adk_app
    from hushh_mcp.one_adk.encrypted_session_service import EncryptedAdkSessionService
    from hushh_mcp.one_adk.mcp_call_approval import review_private_call
    from hushh_mcp.one_adk.native_pod_chat import (
        AdmittedNativePodTurn,
        NativeMcpDecision,
        run_native_pod_chat,
    )
    from hushh_mcp.one_adk.pod_adk_session_repository import (
        PodAdkSessionProjection,
        PodAdkSessionRepository,
    )
    from hushh_mcp.one_adk.pod_agui_context import PodChatContext
    from hushh_mcp.one_adk.pod_mcp_restore import (
        pending_reviews,
        resolve_pending_mcp_reviews,
        restore_resume,
    )
    from hushh_mcp.one_adk.pod_mcp_review import prepare_private_review
    from hushh_mcp.one_adk.registered_mcp_toolset import RegisteredMcpToolset
    from hushh_mcp.services import pod_binding_service
    from hushh_mcp.services.action_directive_ledger import ActionDirectiveStore
    from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog
    from hushh_mcp.services.pod_mcp_approval import PodMcpApprovalPort
    from hushh_mcp.services.pod_request_signing import VerifiedPod
    from hushh_mcp.services.pod_upgrade_admission import PodUpgradeAdmission
    from tests.helpers.chat_keys import bound_request_chat_key
    from tests.test_adk_specialist_chat_services import _ScriptedModel

    owner_id, hushh_id, thread = "u", "ha1_test", "private-mcp-native"
    connector = "custom_" + "a" * 32
    tool_name = governed.mcp_tool_name(connector, "search")
    private_argument = "SYNTHETIC_PRIVATE_MCP_ARGUMENT"
    configuration = {
        "version": 1,
        "connectorId": connector,
        "revision": "00000000-0000-0000-0000-000000000001",
        "displayName": "Synthetic connector",
        "endpoint": "https://example.com/mcp",
        "enabled": True,
        "authentication": {
            "kind": "api_key",
            "header": "Authorization",
            "value": "synthetic-connector-secret",
        },
        # Changed formerly blocked tools require review under the existing policy.
        "blockedTools": [{"id": tool_name, "fingerprint": "0" * 64}],
    }
    monkeypatch.setenv("APP_SIGNING_KEY", "synthetic-pod-signing-key-32-bytes")
    runtime_settings.clear_runtime_settings_caches()
    request.addfinalizer(runtime_settings.clear_runtime_settings_caches)
    monkeypatch.setattr(
        ActionDirectiveStore, "hmac_key", property(lambda _: b"separate-synthetic-hub-ledger-key")
    )
    monkeypatch.setattr(db_client, "get_db", lambda: db)
    monkeypatch.setattr(pod_binding_service, "hub_environment", lambda: "dev")
    monkeypatch.setattr(broker_route, "personal_agent_enabled", lambda: True)
    monkeypatch.setattr(
        broker_route,
        "verify_pod_request",
        AsyncMock(
            return_value=VerifiedPod(
                hushh_id, service_account="pod@synthetic.iam.gserviceaccount.com"
            )
        ),
    )
    native = AsyncMock(return_value={"content": [], "structuredContent": {"count": 1}})
    monkeypatch.setattr(McpTool, "_run_async_impl", native)
    provider_session = SimpleNamespace(
        list_tools=AsyncMock(
            return_value=SimpleNamespace(
                tools=[
                    SimpleNamespace(
                        name="search",
                        inputSchema={
                            "type": "object",
                            "properties": {"q": {"type": "string"}},
                            "required": ["q"],
                        },
                    )
                ],
                nextCursor=None,
            )
        )
    )
    monkeypatch.setattr(
        governed._GovernedMcpSessionManager,
        "create_session",
        AsyncMock(return_value=provider_session),
    )

    log = PodCommitLog(LocalObjectStore(str(tmp_path)), b"k" * 32, owner_id=hushh_id)
    admission = PodUpgradeAdmission(log_resolver=lambda: log)
    monkeypatch.setattr(lifetime, "ADMISSION", admission)
    monkeypatch.setattr(lifetime, "pod_incarnation", lambda: "synthetic-incarnation")
    owner = PodChatContext.__new__(PodChatContext)
    owner.owner, owner.hushh_id, owner.log = owner_id, hushh_id, log
    owner.claims = {"user_id": owner_id, "hushh_id": hushh_id}
    owner.require_access = AsyncMock()
    from hushh_mcp.services.pod_action_checkpoints import MCP_OBJECT, PodActionCheckpointStorage
    from hushh_mcp.services.pod_mcp_pending import PodMcpPendingStore

    def recovery_store():
        return PodMcpPendingStore(
            PodActionCheckpointStorage(
                owner=owner_id,
                hushh_id=hushh_id,
                store=log._store,
                require_access=owner.require_access,
                slot=MCP_OBJECT,
            )
        )

    owner.mcp_pending = recovery_store()
    owner.runtime = SimpleNamespace(owner_user_id=owner_id)
    owner.authority = SimpleNamespace(
        pod_key_id="podk_test",
        environment="dev",
        epoch=1,
        lease=SimpleNamespace(state=AsyncMock(return_value="held")),
        local_token=lambda _: "synthetic-local-session-authority",
    )
    owner.sessions = EncryptedAdkSessionService(
        repository=PodAdkSessionRepository(
            projection=PodAdkSessionProjection(owner_id=owner_id, hushh_id=hushh_id, log=log),
            require_access=owner.require_access,
        )
    )
    model = _ScriptedModel(
        [
            LlmResponse(
                content=types.Content(
                    role="model",
                    parts=[
                        types.Part(
                            function_call=types.FunctionCall(
                                name=tool_name, args={"q": private_argument}
                            )
                        )
                    ],
                )
            ),
            LlmResponse(
                content=types.Content(role="model", parts=[types.Part.from_text(text="Completed.")])
            ),
        ]
    )

    def make_head():
        return LlmAgent(
            name="one",
            model=model,
            instruction="Use the requested connector tool.",
            tools=[RegisteredMcpToolset(authorize_call=review_private_call)],
        )

    def make_agent():
        agent = build_authenticated_agui(
            make_head(),
            owner.sessions,
            app_name="hussh_one",
            user_id_extractor=lambda _: owner_id,
            agent_class=lifetime.PodTimedADKAgent,
            max_concurrent_executions=1,
        )
        agent.configure_pod_turn(
            require_access=owner.require_access,
            runtime_scope=owner.runtime_scope,
            mcp_owner_admission=owner._mcp_owner_admission,
        )
        return agent

    def make_input(run_id, messages, *, approval=None, resume=None):
        forwarded = {"mcpConfigurations": [deepcopy(configuration)]}
        if approval is not None:
            forwarded["mcpApproval"] = approval
        value = RunAgentInput(
            thread_id=thread,
            run_id=run_id,
            state={},
            messages=messages,
            tools=[],
            context=[],
            forwarded_props=forwarded,
            resume=resume,
        )
        state, _ = pod_agent_chat.trusted_state(value, owner)
        return value.model_copy(update={"state": state, "forwarded_props": {}})

    async def run_direct(value, *, text=None, decision=None):
        async def prepare():
            return build_chat_adk_app(make_head(), app_name="hussh_one"), None, AsyncMock()

        checkpoint = AsyncMock()
        frames = [
            frame
            async for frame in run_native_pod_chat(
                owner,
                AdmittedNativePodTurn(value.thread_id, value.run_id, value.state, text, decision),
                prepare=prepare,
                settle=checkpoint,
                admission=admission,
                incarnation="synthetic-incarnation",
            )
        ]
        return frames, checkpoint

    app = FastAPI()
    app.include_router(broker_route.router)
    app.include_router(external_connectors.router)
    app.dependency_overrides[require_vault_owner_token] = lambda: {
        "user_id": owner_id,
        "token": "synthetic-browser-authority",
    }
    machine_requests = []
    lose_rebind_response = True
    with bound_request_chat_key(owner_id), TestClient(app) as hub:

        def pod_post(path, *, json):
            nonlocal lose_rebind_response
            machine_requests.append((path, deepcopy(json)))
            response = hub.post(path, json=json)
            if path.endswith("/rebind") and response.status_code == 200 and lose_rebind_response:
                from hushh_mcp.services.pod_hub_client import PodHubUnavailable

                lose_rebind_response = False
                raise PodHubUnavailable("Synthetic lost acknowledgement")
            return response

        owner.mcp_approval = PodMcpApprovalPort(owner, client=SimpleNamespace(post=pod_post))
        prompt = "Search synthetic records."
        first_input = make_input("first", [UserMessage(id="user-1", role="user", content=prompt)])
        if use_native_runner:
            frames, checkpoint = await run_direct(first_input, text=prompt)
            checkpoint.assert_awaited_once()
            assert frames[-1] == b"event: review\ndata: {}\n\n"
            assert private_argument.encode() not in b"".join(frames)
            sealed = await owner.sessions.get_session(
                app_name="hussh_one", user_id=owner_id, session_id=thread
            )
            (review,) = await pending_reviews(owner, sealed, use_native_ids=True)
            interrupt_id, reference = review["interruptId"], review["reference"]
        else:
            first = [event async for event in make_agent().run(first_input)]
            assert not any(event.type == EventType.RUN_ERROR for event in first)
            finished = next(
                event for event in reversed(first) if event.type == EventType.RUN_FINISHED
            )
            assert finished.outcome.type == "interrupt"
            interrupt = finished.outcome.interrupts[0]
            encoded = "".join(
                event.delta
                for event in first
                if event.type == EventType.TOOL_CALL_ARGS
                and event.tool_call_id == interrupt.tool_call_id
            )
            interrupt_id = interrupt.id
            reference = json.loads(encoded)["toolConfirmation"]["payload"]
            assert private_argument not in encoded
        native.assert_not_awaited()
        assert (await admission.status(incarnation="synthetic-incarnation"))["activeWork"] == 0
        # Drop every request-local secret and reconstruct the keyed recovery
        # adapter, native session repository and process epoch before review.
        from hushh_mcp.one_adk import request_secrets

        request_secrets._values.clear()
        owner.mcp_pending = recovery_store()
        owner.sessions = EncryptedAdkSessionService(
            repository=PodAdkSessionRepository(
                projection=PodAdkSessionProjection(owner_id=owner_id, hushh_id=hushh_id, log=log),
                require_access=owner.require_access,
            )
        )
        owner.authority.epoch = 2
        restored_session = await owner.sessions.get_session(
            app_name="hussh_one", user_id=owner_id, session_id=thread
        )
        recovered_review = await pending_reviews(
            owner, restored_session, use_native_ids=use_native_runner
        )
        assert len(recovered_review) == 1 and recovered_review[0]["interruptId"] == interrupt_id
        assert private_argument not in json.dumps(recovered_review)
        (native_target,) = await resolve_pending_mcp_reviews(
            owner, thread, [interrupt_id], use_native_ids=use_native_runner
        )
        assert any(
            event.invocation_id == native_target.invocation_id
            and any(
                call.id == native_target.confirmation_id and call.name == "adk_request_confirmation"
                for call in event.get_function_calls()
            )
            for event in restored_session.events
        )
        assert native_target.reference == recovered_review[0]["reference"]
        assert private_argument not in json.dumps(native_target.native)
        review_body = external_connectors.McpReviewRequest(
            conversationId=thread,
            toolName=tool_name,
            arguments={},
            pendingHandle=reference["pendingHandle"],
            connectorConfiguration=configuration,
            directiveId=reference["directiveId"],
        )
        from hushh_mcp.services.action_directive_ledger import ActionDirectiveAuthorityError

        with pytest.raises(ActionDirectiveAuthorityError):
            await prepare_private_review(owner, connector, review_body)
        owner.mcp_pending = recovery_store()
        owner.authority.epoch = 3
        preview = await prepare_private_review(
            owner,
            connector,
            review_body,
        )
        assert preview["arguments"] == {"q": private_argument}
        assert preview["directiveId"] != reference["directiveId"]
        assert preview["expiresAt"] == reference["expiresAt"]
        assert preview["replacesDirectiveId"] == reference["directiveId"]
        native.assert_not_awaited()
        confirmed = hub.post(
            f"/api/connectors/{connector}/mcp/confirm",
            json={
                "podReview": preview["podReview"],
                "directiveId": preview["directiveId"],
                "confirmed": True,
            },
        )
        assert confirmed.status_code == 200
        receipt = confirmed.json()["receipt"]
        with db.engine.connect() as conn:
            assert (
                conn.execute(
                    text("SELECT state FROM one_action_directive_ledger WHERE directive_id=:id"),
                    {"id": preview["directiveId"]},
                ).scalar_one()
                == "confirmed"
            )
        native.assert_not_awaited()
        approval = {
            key: reference[key]
            for key in ("directiveId", "connectorId", "toolName", "pendingHandle")
        }
        approval["directiveId"] = preview["directiveId"]
        resume_input = make_input(
            "resume",
            [],
            approval={**approval, "receipt": receipt},
            resume=[
                ResumeEntry(
                    interrupt_id=interrupt_id,
                    status="resolved",
                    payload={"confirmed": True},
                )
            ],
        )
        if use_native_runner:
            invalid_input = make_input(
                "invalid-resume", [], approval={**approval, "receipt": receipt}
            )
            invalid_frames, invalid_checkpoint = await run_direct(
                invalid_input,
                decision=NativeMcpDecision(interrupt_id="another-confirmation", confirmed=True),
            )
            assert invalid_frames[-1] == b'event: error\ndata: {"code":"AGENT_ERROR"}\n\n'
            invalid_checkpoint.assert_not_awaited()
            native.assert_not_awaited()
            frames, checkpoint = await run_direct(
                resume_input,
                decision=NativeMcpDecision(interrupt_id=interrupt_id, confirmed=True),
            )
            checkpoint.assert_awaited_once()
            assert frames[-1] == b"event: done\ndata: {}\n\n"
            assert b"Completed." in b"".join(frames)
        else:
            second = [
                event async for event in make_agent().run(await restore_resume(owner, resume_input))
            ]
            assert not any(event.type == EventType.RUN_ERROR for event in second)
            assert any(event.type == EventType.RUN_FINISHED for event in second)
        native.assert_awaited_once()
        assert native.await_args.kwargs["args"] == {"q": private_argument}
        recovered = await owner.sessions.get_session(
            app_name="hussh_one", user_id=owner_id, session_id=thread
        )
        assert recovered is not None and private_argument not in recovered.model_dump_json()
        assert private_argument not in json.dumps(machine_requests)
        assert "synthetic-connector-secret" not in json.dumps(machine_requests)
        assert [path.rsplit("/", 1)[-1] for path, _ in machine_requests] == [
            "issue",
            "rebind",
            "rebind",
            "rebind",
            "consume",
        ]
        with db.engine.connect() as conn:
            assert (
                conn.execute(
                    text("SELECT state FROM one_action_directive_ledger WHERE directive_id=:id"),
                    {"id": preview["directiveId"]},
                ).scalar_one()
                == "consumed"
            )
            assert conn.execute(text("SELECT count(*) FROM one_adk_sessions")).scalar_one() == 0
        assert (await admission.status(incarnation="synthetic-incarnation"))["activeWork"] == 0


def test_browser_review_requires_owner_receipt_and_keeps_private_terms_off_hub(
    db, pg, monkeypatch, tmp_path
):
    """Real registry/ledger CAS with only the HTTP hop replaced by an in-memory client."""
    import time
    from types import SimpleNamespace

    from hushh_mcp.services import pod_binding_service
    from hushh_mcp.services.action_directive_ledger import (
        ActionDirectiveAuthorityError,
        ActionDirectiveStore,
    )
    from hushh_mcp.services.pod_browser.contracts import BrowserBinding, BrowserRefused
    from hushh_mcp.services.pod_browser.review_client import PodBrowserReviews
    from hushh_mcp.services.pod_browser.review_contracts import BrowserHubMutation
    from hushh_mcp.services.pod_browser.review_ledger import mutate_browser_review
    from hushh_mcp.services.pod_request_signing import VerifiedPod

    # Dev schema replay preserves existing receipts and the explicit action wall.
    pg.apply_file(
        Path(__file__).resolve().parents[1]
        / "db/migrations/parked/966_pod_browser_action_authority.sql"
    )
    monkeypatch.setattr(pod_binding_service, "hub_environment", lambda: "dev")
    monkeypatch.setattr(
        ActionDirectiveStore, "hmac_key", property(lambda _: b"synthetic-ledger-key")
    )
    with db.engine.begin() as conn:
        conn.execute(
            text(
                "ALTER TABLE personal_agent_registry ADD COLUMN IF NOT EXISTS pod_signing_key_id TEXT"
            )
        )
        conn.execute(
            text(
                "UPDATE personal_agent_registry SET pod_signing_key_id='signed-test' WHERE user_id='u'"
            )
        )
    principal = VerifiedPod("ha1_test", key_id="signed-test")
    bound = BrowserBinding(
        owner_id="u",
        pod_id="ha1_test",
        incarnation="revision-a",
        task_id="browser-task",
        environment="development",
        expires_at=int(time.time()) + 600,
    )
    calls = []
    lose_consume = False
    fail_issue = False
    revoked = False
    fail_before_consume = [False]

    async def admission(binding):
        if revoked or binding != bound:
            raise BrowserRefused("BROWSER_BINDING_REFUSED")

    def post(path, json):
        nonlocal lose_consume, fail_issue
        operation = path.rsplit("/", 1)[-1]
        calls.append((operation, json))
        if operation == "issue" and fail_issue:
            fail_issue = False
            raise OSError("synthetic transient issuance failure")
        if operation == "consume" and fail_before_consume[0]:
            fail_before_consume[0] = False
            raise OSError("synthetic failure before ledger admission")
        result = asyncio.run(
            mutate_browser_review(
                operation, BrowserHubMutation.model_validate(json), principal=principal, db=db
            )
        )
        if operation == "consume" and lose_consume:
            lose_consume = False
            raise OSError("synthetic response lost after durable commit")
        raw = __import__("json").dumps(result).encode()
        return SimpleNamespace(
            status_code=200, content=raw, json=lambda: result, close=lambda: None
        )

    reviews = PodBrowserReviews(
        key=b"r" * 32,
        pod_key_id="podk_test",
        environment="dev",
        epoch=1,
        check_binding=admission,
        client=SimpleNamespace(post=post),
    )

    async def scenario():
        nonlocal lose_consume, fail_issue, revoked
        terms = {"task_goal": "private synthetic goal", "model": "synthetic-model"}
        # Live dev had 945/966 receipts, then canonical 248 replay replaced the
        # channel checks. Reproduce the actual first-review refusal before repair.
        base = Path(__file__).resolve().parents[1] / "db/migrations"
        pg.apply_file(base / "248_adk_chat_action_authority.sql")
        with pytest.raises(BrowserRefused, match="REVIEW_UNAVAILABLE"):
            await reviews.offer_review(bound, "model_process", terms)
        with db.engine.connect() as conn:
            assert (
                conn.execute(text("SELECT count(*) FROM one_action_directive_ledger")).scalar() == 0
            )
        pg.apply_file(base / "parked/971_private_action_channel_continuity.sql")
        offer = await reviews.offer_review(bound, "model_process", terms)
        assert offer.coordination.service_uid == "uid-1"
        # Real base replay runs on every dev deployment. Preserve the exact
        # successor and its existing review rows while retaining unrelated DDL.
        from db.migration_authority import _replay_sql, build_manifest_entries

        pg.execute(
            "ALTER TABLE one_adk_sessions ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT now()"
        )
        entries = build_manifest_entries(
            base,
            (
                "212_location_command_runtime.sql",
                "231_document_review_authority.sql",
                "248_adk_chat_action_authority.sql",
            ),
        )
        for _ in range(2):
            for entry in entries:
                pg.execute(_replay_sql(entry))
        with db.engine.connect() as conn:
            assert (
                conn.execute(text("SELECT count(*) FROM one_action_directive_ledger")).scalar() == 1
            )
            assert (
                conn.execute(
                    text(
                        "SELECT count(*) FROM pg_constraint WHERE conrelid='one_action_directive_ledger'::regclass AND conname IN ('document_review_identity_required','adk_chat_action_identity','adk_chat_action_session_fk')"
                    )
                ).scalar()
                == 3
            )
        # Ledger approval expiry is shorter than the task lifetime. A refresh
        # presents a new directive; it does not silently approve the new terms.
        with db.engine.begin() as conn:
            conn.execute(
                text(
                    "UPDATE one_action_directive_ledger SET expires_at=clock_timestamp()-interval '1 second'"
                )
            )
        reviews._pending[offer.review_id].approval_expires_at = time.time() - 1
        fail_issue = True
        with pytest.raises(BrowserRefused, match="REVIEW_UNAVAILABLE"):
            await reviews.refresh_review(bound, offer.review_id)
        assert offer.review_id in reviews._pending
        refreshed = await reviews.refresh_review(bound, offer.review_id)
        assert refreshed.review_id != offer.review_id and refreshed.terms == terms
        offer = refreshed
        with pytest.raises(BrowserRefused, match="OWNER_APPROVAL_REQUIRED"):
            await reviews.require(bound, "model_process", terms)
        with pytest.raises(ActionDirectiveAuthorityError, match="Owner confirmation"):
            await mutate_browser_review(
                "confirm",
                BrowserHubMutation(review=offer.coordination, directive_id=offer.review_id),
                principal=principal,
                db=db,
            )
        for changed in (
            offer.coordination.model_copy(update={"commitment": "c" * 64}),
            offer.coordination.model_copy(update={"epoch": 2}),
            offer.coordination.model_copy(update={"service_uid": "replaced"}),
            offer.coordination.model_copy(
                update={"binding": bound.model_copy(update={"incarnation": "replaced"})}
            ),
            offer.coordination.model_copy(
                update={"binding": bound.model_copy(update={"expires_at": 1})}
            ),
        ):
            with pytest.raises(ActionDirectiveAuthorityError):
                await mutate_browser_review(
                    "confirm",
                    BrowserHubMutation(review=changed, directive_id=offer.review_id),
                    db=db,
                )
        confirmed = await mutate_browser_review(
            "confirm",
            BrowserHubMutation(review=offer.coordination, directive_id=offer.review_id),
            db=db,
        )
        # A lost hub response or client remount can recover only the same
        # authenticated exact confirmation, without replacing its receipt.
        assert confirmed == await mutate_browser_review(
            "confirm",
            BrowserHubMutation(review=offer.coordination, directive_id=offer.review_id),
            db=db,
        )
        lose_consume = True
        with pytest.raises(BrowserRefused, match="REVIEW_UNAVAILABLE"):
            await reviews.confirm_review(bound, offer.review_id, confirmed["receipt"])
        with db.engine.connect() as conn:
            consumed_receipt = conn.execute(
                text(
                    "SELECT consumed_at,expires_at FROM one_action_directive_ledger WHERE directive_id=:id"
                ),
                {"id": offer.review_id},
            ).one()
        await reviews.confirm_review(bound, offer.review_id, confirmed["receipt"])
        assert sum(op == "consume" for op, _ in calls) == 2
        with db.engine.connect() as conn:
            assert (
                consumed_receipt
                == conn.execute(
                    text(
                        "SELECT consumed_at,expires_at FROM one_action_directive_ledger WHERE directive_id=:id"
                    ),
                    {"id": offer.review_id},
                ).one()
            )
        assert confirmed == await mutate_browser_review(
            "confirm",
            BrowserHubMutation(review=offer.coordination, directive_id=offer.review_id),
            db=db,
        )
        await reviews.require(bound, "model_process", terms)
        await reviews.require(bound, "model_process", terms)
        with pytest.raises(BrowserRefused, match="OWNER_APPROVAL_REQUIRED"):
            await reviews.require(bound, "model_process", {**terms, "model": "changed"})
        disclosure = await reviews.offer_review(
            bound, "disclose", {"destination": "private synthetic destination"}
        )
        confirmed = await mutate_browser_review(
            "confirm",
            BrowserHubMutation(review=disclosure.coordination, directive_id=disclosure.review_id),
            db=db,
        )
        await reviews.confirm_review(bound, disclosure.review_id, confirmed["receipt"])
        await reviews.require(bound, "disclose", {"destination": "private synthetic destination"})
        with pytest.raises(BrowserRefused, match="OWNER_APPROVAL_REQUIRED"):
            await reviews.require(
                bound, "disclose", {"destination": "private synthetic destination"}
            )
        fresh = await reviews.offer_review(
            bound, "disclose", {"destination": "private synthetic destination"}
        )
        assert fresh.review_id != disclosure.review_id
        fresh_mutation = BrowserHubMutation(review=fresh.coordination, directive_id=fresh.review_id)
        fresh_confirmation = await mutate_browser_review("confirm", fresh_mutation, db=db)
        with db.engine.begin() as conn:
            conn.execute(
                text(
                    "UPDATE one_action_directive_ledger SET expires_at=clock_timestamp()-interval '1 second' WHERE directive_id=:id"
                ),
                {"id": fresh.review_id},
            )
        with pytest.raises(ActionDirectiveAuthorityError):
            await mutate_browser_review(
                "consume",
                fresh_mutation.model_copy(update={"receipt": fresh_confirmation["receipt"]}),
                principal=principal,
                db=db,
            )
        revoked = True
        with pytest.raises(BrowserRefused, match="BINDING_REFUSED"):
            await reviews.require(bound, "model_process", terms)
        await reviews.release(bound)
        assert not reviews._pending

    asyncio.run(scenario())
    asyncio.run(
        _composed_browser_owner_journey(db, monkeypatch, tmp_path, post, fail_before_consume)
    )
    from sqlalchemy.exc import DBAPIError

    from db.migration_authority import _replay_sql, build_manifest_entries

    base = Path(__file__).resolve().parents[1] / "db/migrations"
    forward = base / "468_browser_credential_fill_authority.sql"
    rollback = base / "rollback/468_browser_credential_fill_authority.rollback.sql"
    pg.apply_file(forward)
    try:
        for fault in (
            None,
            "terms",
            "before_unwrap",
            "before_network",
            "lease_expired_before_network",
        ):
            asyncio.run(_single_use_credential_owner_journey(db, post, fault))
        with db.engine.connect() as conn:
            before = conn.execute(
                text("SELECT * FROM one_action_directive_ledger ORDER BY directive_id")
            ).all()
        entries = build_manifest_entries(
            base,
            (
                "212_location_command_runtime.sql",
                "231_document_review_authority.sql",
                "248_adk_chat_action_authority.sql",
            ),
        ) + build_manifest_entries(
            base / "parked",
            (
                "945_pod_mcp_action_authority.sql",
                "966_pod_browser_action_authority.sql",
                "971_private_action_channel_continuity.sql",
            ),
        )
        for _ in range(2):
            for entry in entries:
                pg.execute(_replay_sql(entry))
            pg.apply_file(forward)
        with db.engine.connect() as conn:
            assert (
                conn.execute(
                    text("SELECT * FROM one_action_directive_ledger ORDER BY directive_id")
                ).all()
                == before
            )
            conn.rollback()
            for drift in (
                "COMMENT ON CONSTRAINT pod_chat_action_identity ON one_action_directive_ledger IS NULL",
                "ALTER TABLE one_action_directive_ledger DROP CONSTRAINT pod_chat_action_identity",
            ):
                transaction = conn.begin()
                try:
                    conn.execute(text(drift))
                    for sql in (forward.read_text(), *(_replay_sql(entry) for entry in entries)):
                        savepoint = conn.begin_nested()
                        try:
                            with pytest.raises(DBAPIError):
                                conn.execute(text(sql))
                        finally:
                            savepoint.rollback()
                finally:
                    transaction.rollback()
            transaction = conn.begin()
            try:
                with pytest.raises(DBAPIError, match="history prevents schema rollback"):
                    conn.execute(text(rollback.read_text()))
            finally:
                transaction.rollback()
    finally:
        # Disposable fixture cleanup only. Production rollback retains history
        # and refuses the schema down-migration while these receipts exist.
        pg.execute(
            "DELETE FROM one_action_directive_ledger WHERE channel='pod_chat' AND action_id='browser.credential_fill'"
        )
        pg.apply_file(rollback)
    assert "private synthetic" not in json.dumps(calls)
    with db.engine.begin() as conn:
        rows = conn.execute(text("SELECT * FROM one_action_directive_ledger")).mappings().all()
        assert "private synthetic" not in str(rows)
        assert all(row["channel"] == "pod_chat" for row in rows)
        assert conn.execute(text("SELECT count(*) FROM one_adk_sessions")).scalar() == 0
    from sqlalchemy.exc import IntegrityError

    for mutation in (
        "action_id='browser.arbitrary'",
        "requires_confirmation=FALSE",
        "trusted_activation_required=FALSE",
    ):
        with pytest.raises(IntegrityError, match="pod_chat_action_identity"):
            with db.engine.begin() as conn:
                conn.execute(text("UPDATE one_action_directive_ledger SET " + mutation))


@pytest.mark.parametrize(
    "drift", ["missing_marker", "unvalidated", "changed_identity", "missing_prerequisite"]
)
def test_private_channel_replay_refuses_unqualified_successor(db, pg, drift):
    from sqlalchemy.exc import DBAPIError

    from db.migration_authority import _replay_sql, build_manifest_entries

    base = Path(__file__).resolve().parents[1] / "db/migrations"
    forward = base / "parked/971_private_action_channel_continuity.sql"
    pg.apply_file(forward)
    entry = build_manifest_entries(base, ("248_adk_chat_action_authority.sql",))[0]
    with db.engine.connect() as conn:
        transaction = conn.begin()
        try:
            if drift == "missing_marker":
                conn.execute(
                    text(
                        "CREATE TABLE IF NOT EXISTS schema_migrations(migration_id TEXT, status TEXT)"
                    )
                )
                conn.execute(text("INSERT INTO schema_migrations VALUES ('971','applied')"))
                for name in (
                    "one_action_directive_ledger_channel_check",
                    "one_action_directive_ledger_check",
                ):
                    conn.execute(
                        text(f"COMMENT ON CONSTRAINT {name} ON one_action_directive_ledger IS NULL")
                    )
            elif drift == "unvalidated":
                definition = conn.execute(
                    text(
                        "SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid='one_action_directive_ledger'::regclass AND conname='one_action_directive_ledger_check'"
                    )
                ).scalar()
                conn.execute(
                    text(
                        "ALTER TABLE one_action_directive_ledger DROP CONSTRAINT one_action_directive_ledger_check"
                    )
                )
                conn.exec_driver_sql(
                    "ALTER TABLE one_action_directive_ledger ADD CONSTRAINT one_action_directive_ledger_check "
                    + definition
                    + " NOT VALID"
                )
                conn.execute(
                    text(
                        "COMMENT ON CONSTRAINT one_action_directive_ledger_check ON one_action_directive_ledger IS 'private-action-channel.v1/971'"
                    )
                )
            else:
                conn.execute(
                    text(
                        "ALTER TABLE one_action_directive_ledger DROP CONSTRAINT pod_chat_action_identity"
                    )
                )
                conn.execute(
                    text(
                        "ALTER TABLE one_action_directive_ledger ADD CONSTRAINT pod_chat_action_identity CHECK (TRUE)"
                    )
                )
            with pytest.raises(
                DBAPIError,
                match="authority is required|successor constraints changed|successor marker missing",
            ):
                conn.exec_driver_sql(
                    forward.read_text() if drift == "missing_prerequisite" else _replay_sql(entry)
                )
        finally:
            transaction.rollback()


def test_private_channel_rollback_preserves_review_history(db, pg):
    from sqlalchemy.exc import DBAPIError

    base = Path(__file__).resolve().parents[1] / "db/migrations"
    forward = base / "parked/971_private_action_channel_continuity.sql"
    down = base / "rollback/971_private_action_channel_continuity.rollback.sql"
    pg.apply_file(forward)
    pg.apply_file(down)
    pg.apply_file(forward)
    with db.engine.begin() as conn:
        conn.execute(
            text(
                "INSERT INTO one_action_directive_ledger(directive_id,user_id,channel,session_id,action_id,context_revision,action_contract_digest,slots_hmac,resource_binding_hmac,trusted_activation_required,expires_at) VALUES ('dir_retained','u','pod_chat','retained-task','browser.model_process','revision',:digest,:digest,:digest,TRUE,now()+interval '5 minutes')"
            ),
            {"digest": "a" * 64},
        )
    with pytest.raises(DBAPIError, match="Private review history must be retained"):
        with db.engine.begin() as conn:
            conn.exec_driver_sql(down.read_text())
    with db.engine.connect() as conn:
        assert (
            conn.execute(
                text(
                    "SELECT count(*) FROM one_action_directive_ledger WHERE directive_id='dir_retained'"
                )
            ).scalar()
            == 1
        )


async def _composed_browser_owner_journey(db, monkeypatch, tmp_path, post, fail_before_consume):
    """Real composition, ledger and sealed log; no cloud/model acceptance claim."""
    from hushh_mcp.one_adk.computer_use_agent import browser_task_invocation, start_browser_task
    from hushh_mcp.services.action_directive_ledger import ActionDirectiveAuthorityError
    from hushh_mcp.services.pod_browser.contracts import BrowserRefused
    from hushh_mcp.services.pod_browser.review_contracts import BrowserHubMutation
    from hushh_mcp.services.pod_browser.review_ledger import mutate_browser_review
    from tests.helpers.pod_browser_composition import composed_browser_fixture, wait_phase

    fixture = composed_browser_fixture(monkeypatch, tmp_path, post)
    owner = fixture.owner
    try:
        runtime = await fixture.composed.bind(owner)
        with browser_task_invocation(runtime, owner):
            created = await start_browser_task(
                "composed-request", "private synthetic research", ["https://example.com"]
            )
        assert created["status"] == "accepted" and "summary" not in created, created
        task_id = created["binding"]["task_id"]

        waiting = await wait_phase(runtime, owner, task_id, "needs_owner")
        assert waiting.review.purpose == "model_process"
        assert fixture.launcher.launch.await_count == 0 and not fixture.model_calls
        mutation = BrowserHubMutation(
            review=waiting.review.coordination, directive_id=waiting.review.review_id
        )
        with db.engine.begin() as conn:
            conn.execute(text("UPDATE personal_agent_registry SET pod_key_id='replacement'"))
        with pytest.raises(ActionDirectiveAuthorityError):
            await mutate_browser_review("confirm", mutation, db=db)
        assert fixture.launcher.launch.await_count == 0 and not fixture.model_calls
        with db.engine.begin() as conn:
            conn.execute(text("UPDATE personal_agent_registry SET pod_key_id='podk_test'"))
        confirmed = await mutate_browser_review("confirm", mutation, db=db)
        fail_before_consume[0] = True
        with pytest.raises(BrowserRefused, match="REVIEW_UNAVAILABLE"):
            await runtime.confirm_review(
                owner, task_id, waiting.review.review_id, confirmed["receipt"]
            )
        assert fixture.launcher.launch.await_count == 0 and not fixture.model_calls
        await runtime.confirm_review(owner, task_id, waiting.review.review_id, confirmed["receipt"])
        completed = await wait_phase(runtime, owner, task_id, "completed")
        assert fixture.launcher.launch.await_count == 1 and len(fixture.model_calls) == 1
        assert (await runtime.list_tasks(owner))[0].binding == completed.binding
        with browser_task_invocation(runtime, owner):
            duplicate = await start_browser_task(
                "composed-request", "private synthetic research", ["https://example.com"]
            )
        assert duplicate["binding"] == created["binding"]
        assert fixture.launcher.launch.await_count == 1 and len(fixture.model_calls) == 1
        # Completed means the owner can start another task immediately, while
        # retrying the original request still returns its single terminal receipt.
        assert fixture.admission._states["revision-a"].active == 0
        assert (await runtime.read(owner, task_id)).control_owner == "stopped"
        with pytest.raises(BrowserRefused, match="CONTROL_UNAVAILABLE"):
            await runtime.control(owner, task_id, "takeover", completed.control_epoch)
        with browser_task_invocation(runtime, owner):
            next_task = await start_browser_task(
                "composed-next-request", "another synthetic research", ["https://example.com"]
            )
        assert next_task["binding"]["task_id"] != task_id
        await wait_phase(runtime, owner, next_task["binding"]["task_id"], "needs_owner")
        assert fixture.launcher.launch.await_count == 1 and len(fixture.model_calls) == 1
        # The real update admission owns joined Browser teardown and sealed idle.
        await fixture.admission.prepare(operation_id="synthetic-update", incarnation="revision-a")
        idle = await fixture.admission.wait_idle(
            operation_id="synthetic-update", incarnation="revision-a", timeout=1
        )
        assert idle["state"] == "idle" and idle["activeWork"] == 0 and idle["idleReceipt"]
        assert fixture.executor.calls.count("close") == 1
        assert "private synthetic research" not in str(await fixture.log.replay())
    finally:
        await fixture.composed.close()
    fixture.launcher.close.assert_awaited_once()


async def _single_use_credential_owner_journey(db, post, fault):
    """Real PostgreSQL review authority, TaskConsent and ciphertext-only socket bridge."""
    import hashlib
    import socket
    import time
    from tempfile import TemporaryDirectory
    from types import SimpleNamespace
    from uuid import uuid4

    import httpcore

    from hushh_mcp.services import pod_sealed_envelope as sealed
    from hushh_mcp.services.pod_browser.connected_executor import (
        ConnectedBrowserExecutor,
        ConnectedBrowserWorker,
    )
    from hushh_mcp.services.pod_browser.contracts import (
        BrowserBinding,
        BrowserRefused,
        BrowserRequest,
    )
    from hushh_mcp.services.pod_browser.control import BrowserControl
    from hushh_mcp.services.pod_browser.credential_contracts import CredentialUseRequest
    from hushh_mcp.services.pod_browser.credential_transient import PURPOSE, HumanCredentialSource
    from hushh_mcp.services.pod_browser.credential_use import BrowserCredentialUse
    from hushh_mcp.services.pod_browser.dispatch_journal import BrowserDispatchJournal
    from hushh_mcp.services.pod_browser.execution_authority import (
        BrowserExecutionAuthority,
        PublicResearchNetworkAuthority,
        PublicResearchPolicy,
    )
    from hushh_mcp.services.pod_browser.network import BrowserNetworkBroker
    from hushh_mcp.services.pod_browser.review_client import PodBrowserReviews
    from hushh_mcp.services.pod_browser.review_contracts import BrowserHubMutation
    from hushh_mcp.services.pod_browser.review_ledger import mutate_browser_review
    from hushh_mcp.services.pod_browser.task_authority import TaskAuthority, TaskConsent
    from hushh_mcp.services.pod_browser.task_contracts import BrowserOwnerAccess
    from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog
    from tests.helpers.pod_browser import Executor, shared_readiness

    bound = BrowserBinding(
        owner_id="u",
        pod_id="ha1_test",
        incarnation="revision-a",
        task_id="browser_" + uuid4().hex,
        environment="development",
        expires_at=int(time.time()) + 600,
    )

    async def held(binding=None):
        if binding is not None and binding != bound:
            raise BrowserRefused("BROWSER_BINDING_REFUSED")

    reviews = PodBrowserReviews(
        key=b"r" * 32,
        pod_key_id="podk_test",
        environment="dev",
        epoch=1,
        check_binding=held,
        client=SimpleNamespace(post=post),
    )
    pending = []
    consent = TaskConsent(
        bound,
        BrowserOwnerAccess("u", "ha1_test", "revision-a", bound.expires_at, held),
        reviews,
        pending.append,
    )

    directory = TemporaryDirectory(prefix="browser-receipt-integration-")
    log = PodCommitLog(LocalObjectStore(directory.name), b"j" * 32, owner_id=bound.owner_id)
    journal = BrowserDispatchJournal(
        log, key=b"j" * 32, owner_id=bound.owner_id, pod_id=bound.pod_id
    )
    policy = PublicResearchPolicy(
        page_urls=("https://example.com/login",), interactive_origins=("https://example.com",)
    )
    execution = BrowserExecutionAuthority(bound, consent, journal, policy)
    broker = BrowserNetworkBroker(
        binding=bound,
        allowed_origins=frozenset({"https://example.com"}),
        authority=PublicResearchNetworkAuthority(bound, consent, journal, policy),
    )

    class Pool:
        calls = 0

        async def handle_async_request(self, request):
            self.calls += 1
            return httpcore.Response(200, content=b"ok")

        async def aclose(self):
            pass

    await broker._pool.aclose()
    pool = broker._pool = Pool()
    worker = ConnectedBrowserWorker(bound)
    opened = []
    directive = [None]
    revoke_on_verify = [False]

    def revoke_receipt():
        with db.engine.begin() as conn:
            conn.execute(
                text(
                    "UPDATE one_action_directive_ledger SET state='cancelled' WHERE directive_id=:id"
                ),
                {"id": directive[0]},
            )

    class Driver(Executor):
        async def verify_credential_targets(self, request):
            if revoke_on_verify[0]:
                revoke_on_verify[0] = False
                revoke_receipt()
            return {
                "action_url": "https://example.com/session",
                "encoding": "application/x-www-form-urlencoded",
            }

        async def require_clear_secret_inputs(self):
            pass

        async def fill_credentials(self, request, lease, *, scope, check):
            opened.append(lease)
            assert lease.password == b"synthetic-private-password"
            await check()
            if fault == "before_network":
                revoke_receipt()
            if fault == "lease_expired_before_network":
                control._wall_clock = lambda: time.time() + 120
            body = b"synthetic-form"
            await worker.fetch(
                BrowserRequest(
                    url="https://example.com/session",
                    method="POST",
                    body=body,
                    headers=(("Content-Type", "application/x-www-form-urlencoded"),),
                    scope=scope,
                ),
                credential_proof={
                    "kind": "submit",
                    "operation_id": request.operation_id,
                    "request_id": "auth-root",
                    "action_url": "https://example.com/session",
                    "body_sha256": hashlib.sha256(body).hexdigest(),
                },
            )
            return {"submitted": True, "cleared": True}

    driver = Driver()
    left, right = socket.socketpair()
    serving = asyncio.create_task(worker.serve(right, driver))
    host = await ConnectedBrowserExecutor.connect(
        left, binding=bound, broker=broker, terminate=held
    )
    control = BrowserControl(
        binding=bound,
        readiness=shared_readiness(
            credential_entry_verified=True,
            credential_cleanup_verified=True,
            credential_isolation_verified=True,
        ),
        executor=host,
        authority=TaskAuthority(bound, consent, execution),
    )

    async def current_source(binding, aad):
        await held(binding)
        assert aad["sourceContentRevision"] == aad["sourceManifestRevision"] == 1

    source = HumanCredentialSource(current_source)
    port = BrowserCredentialUse(control, source, consent, allowed_origins=["https://example.com"])
    control.credentials = port
    request = CredentialUseRequest(
        operation_id="credential_" + uuid4().hex,
        handle="sec_" + "a" * 16,
        origin="https://example.com",
        control_epoch=1,
        targets={
            "username": {"x": 10, "y": 10},
            "password": {"x": 10, "y": 40},
            "submit": {"x": 10, "y": 70},
        },
    )
    try:
        await control.initialize()
        with pytest.raises(BrowserRefused, match="OWNER_REQUIRED"):
            await port.use(request)
        terms = await port.prepare_owner(
            handle=request.handle,
            operation_id=request.operation_id,
            control_epoch=1,
            record_revision=1,
            source_content_revision=1,
            source_manifest_revision=1,
        )
        offered = await reviews.offer_review(bound, "credential_fill", terms)
        directive[0] = offered.review_id
        confirmed = await mutate_browser_review(
            "confirm",
            BrowserHubMutation(review=offered.coordination, directive_id=offered.review_id),
            db=db,
        )
        await reviews.confirm_review(bound, offered.review_id, confirmed["receipt"])
        public = port.lease_key
        envelope = sealed.seal(
            {"username": "synthetic-user", "password": "synthetic-private-password"},
            purpose=PURPOSE,
            pod_public_key_raw=sealed.b64url_decode(public["public_key"], length=32),
            aad={
                "purpose": PURPOSE.name,
                "ownerId": bound.owner_id,
                "credentialId": request.handle,
                "recordRevision": 1,
                "sourceContentRevision": 1,
                "sourceManifestRevision": 1,
                "podId": bound.pod_id,
                "leaseKeyId": public["id"],
                "taskId": bound.task_id,
                "incarnation": bound.incarnation,
                "controlEpoch": 1,
                "origin": request.origin,
                "operationId": request.operation_id,
                "expiresAt": int(time.time()) + 45,
                "nonce": str(uuid4()),
            },
        )
        if fault == "terms":
            port.prepared["terms"] = {**terms, "remember_session": True}
        revoke_on_verify[0] = fault == "before_unwrap"
        if fault is None:
            assert await port.use(request, transient=(envelope, {})) == {
                "state": "submitted",
                "origin": request.origin,
            }
            assert pool.calls == len(opened) == 1 and not pending
            # The same exact operation/envelope cannot execute twice.
            with pytest.raises(BrowserRefused):
                await port.use(request, transient=(envelope, {}))
            assert pool.calls == len(opened) == 1
            with pytest.raises(BrowserRefused, match="APPROVAL_REQUIRED"):
                await consent.require(bound, "credential_fill", terms)
        else:
            with pytest.raises(BrowserRefused):
                await port.use(request, transient=(envelope, {}))
            assert pool.calls == 0
            assert len(opened) == (
                1 if fault in {"before_network", "lease_expired_before_network"} else 0
            )
        assert all(not any(lease.password) and not any(lease.username) for lease in opened)
        with db.engine.connect() as conn:
            row = conn.execute(
                text(
                    "SELECT state,consumed_at FROM one_action_directive_ledger WHERE directive_id=:id"
                ),
                {"id": directive[0]},
            ).one()
            assert row.consumed_at is not None
            assert row.state == (
                "cancelled" if fault in {"before_unwrap", "before_network"} else "consumed"
            )
    finally:
        await control.stop()
        await asyncio.wait_for(serving, 2)
        await reviews.release(bound)
        directory.cleanup()


def test_ace_sandbox_credential_fill_review_accepts_development_lane_against_dev_hub(
    pg, db, monkeypatch
):
    import hashlib
    import time
    from pathlib import Path
    from types import SimpleNamespace

    from hushh_mcp.services import hosted_ace_placement, pod_binding_service
    from hushh_mcp.services.action_directive_ledger import ActionDirectiveStore
    from hushh_mcp.services.pod_browser.contracts import BrowserBinding
    from hushh_mcp.services.pod_browser.review_client import PodBrowserReviews
    from hushh_mcp.services.pod_browser.review_contracts import BrowserHubMutation
    from hushh_mcp.services.pod_browser.review_ledger import mutate_browser_review
    from hushh_mcp.services.pod_request_signing import VerifiedPod

    base = Path(__file__).resolve().parents[1] / "db/migrations"
    # Install the required predecessor here. A fresh clone has no receipt
    # left over from the preceding channel-repair test.
    pg.apply_file(base / "parked/971_private_action_channel_continuity.sql")
    pg.apply_file(base / "468_browser_credential_fill_authority.sql")
    monkeypatch.setattr(pod_binding_service, "hub_environment", lambda: "dev")
    monkeypatch.setattr(hosted_ace_placement, "deploy_lane", lambda: "dev")
    monkeypatch.setattr(
        ActionDirectiveStore, "hmac_key", property(lambda _: b"synthetic-ledger-key")
    )

    owner_id = "u_ace"
    hushh_id = "ha1_acesandboxtest"
    pod_url = f"https://sandbox-edge-gateway.example/u/{hushh_id}"
    service_uid = f"ace-pool-{hushh_id}"
    owner_hash = "sha256:" + hashlib.sha256(owner_id.encode("utf-8")).hexdigest()

    with db.engine.begin() as conn:
        conn.execute(
            text(
                "ALTER TABLE personal_agent_registry "
                "DROP CONSTRAINT IF EXISTS personal_agent_registry_deployment_target_check"
            )
        )
        conn.execute(
            text(
                "ALTER TABLE personal_agent_registry "
                "ADD COLUMN IF NOT EXISTS pod_signing_key_id TEXT, "
                "ADD COLUMN IF NOT EXISTS user_cloud_tenant_id TEXT, "
                "ADD COLUMN IF NOT EXISTS user_cloud_subscription_id TEXT, "
                "ADD COLUMN IF NOT EXISTS user_cloud_resource_group TEXT"
            )
        )
        conn.execute(
            text(
                "INSERT INTO personal_agent_registry "
                "(user_id,hushh_id,backend,a2a_route,status,deployment_target,"
                "pod_key_id,pod_pubkey,pod_signing_key_id,backend_metadata) "
                "VALUES (:uid,:hid,'ace',:url,'provisioned','ace','podk_ace','pub_ace',"
                "'sign_ace',CAST(:meta AS jsonb))"
            ),
            {
                "uid": owner_id,
                "hid": hushh_id,
                "url": pod_url,
                "meta": json.dumps(
                    {
                        "tenancy": "hussh-hosted",
                        "pool": "agent_sandbox_warm_pool",
                        "service": "sandbox-edge-gateway",
                        "serviceUid": service_uid,
                        "url": pod_url,
                        "ingress": "direct",
                        "endpointVersion": 1,
                        "directReadiness": {
                            "verified": True,
                            "serviceUid": service_uid,
                            "podKeyId": "podk_ace",
                            "url": pod_url,
                        },
                        "hostedAceAdmission": {
                            "version": 1,
                            "environment": "dev",
                            "ownerId": owner_id,
                            "ownerHash": owner_hash,
                            "hushhId": hushh_id,
                            "url": pod_url,
                        },
                    }
                ),
            },
        )

    principal = VerifiedPod(hushh_id, key_id="sign_ace")
    bound = BrowserBinding(
        owner_id=owner_id,
        pod_id=hushh_id,
        incarnation="ace-incarnation-1",
        task_id="browser_" + "b" * 32,
        environment="development",
        expires_at=int(time.time()) + 600,
    )

    async def admission(_binding):
        return None

    def post(path, json):
        operation = path.rsplit("/", 1)[-1]
        result = asyncio.run(
            mutate_browser_review(
                operation, BrowserHubMutation.model_validate(json), principal=principal, db=db
            )
        )
        raw = __import__("json").dumps(result).encode()
        return SimpleNamespace(
            status_code=200, content=raw, json=lambda: result, close=lambda: None
        )

    reviews = PodBrowserReviews(
        key=b"c" * 32,
        pod_key_id="podk_ace",
        environment="development",
        epoch=1,
        check_binding=admission,
        client=SimpleNamespace(post=post),
    )

    async def scenario():
        terms = {"origin": "https://the-internet.herokuapp.com", "credential_id": "sec_" + "1" * 16}
        offer = await reviews.offer_review(bound, "credential_fill", terms)
        assert offer.coordination.service_uid == service_uid
        assert offer.coordination.environment == "development"
        confirmed = await mutate_browser_review(
            "confirm",
            BrowserHubMutation(review=offer.coordination, directive_id=offer.review_id),
            db=db,
        )
        assert confirmed["status"] == "confirmed"
        await reviews.confirm_review(bound, offer.review_id, confirmed["receipt"])
        recheck = await reviews.require(bound, "credential_fill", terms)
        assert callable(recheck)
        await recheck()

    asyncio.run(scenario())
