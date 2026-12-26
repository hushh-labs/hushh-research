"""Canonical Location transactions used by ONE main chat reviews."""

import asyncio
import hashlib
import json
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from pathlib import Path
from threading import Barrier
from uuid import uuid4

import pytest
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError, ProgrammingError

from hushh_mcp.services import one_location_agent_service as location
from hushh_mcp.services.account_service import AccountService
from hushh_mcp.services.location_chat_plans import LocationChatPlanService
from tests.helpers.location_command_postgres import (
    active_location_provider_accounts as active_location_provider_accounts,
)
from tests.helpers.location_command_postgres import audience_writer_schema
from tests.helpers.location_command_postgres import db as db


@pytest.fixture
def location_plans(db, monkeypatch):
    monkeypatch.setenv("ONE_MAIN_CHAT_LOCATION_ENABLED", "true")
    service = audience_writer_schema(db, monkeypatch)
    migrations = Path(__file__).resolve().parents[2] / "db/migrations"
    for prefix in (153, 155, 156, 464):
        with db.engine.begin() as connection:
            connection.exec_driver_sql(
                next(migrations.glob(f"{prefix:03d}_*.sql")).read_text(),
                execution_options={"no_parameters": True},
            )
    monkeypatch.setattr(service, "_assert_grant_capability_token", lambda *_: None)
    return service, db


@pytest.mark.parametrize("operation_id", ["request-from-contact", None])
def test_direct_request_auto_approves_with_owner_offline(location_plans, monkeypatch, operation_id):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from api.routes.one import location as routes

    service_type, db = location_plans
    service = service_type()
    rule = service.update_auto_approve_preference(
        user_id="owner", enabled=True, scope_kind="all_contacts", circle_id=None
    )
    monkeypatch.setattr(routes, "_service", lambda: service)
    delivered = []

    def capture_notification(*, notification_type, user_id, data, show_alert=True, **_):
        # A separate connection sees the final decision before transport runs.
        status = db.execute_raw(
            "SELECT status FROM one_location_access_requests WHERE id=:id",
            {"id": data["request_id"]},
        ).data
        delivered.append((notification_type, user_id, status, show_alert, data))
        return True

    monkeypatch.setattr(service, "_send_metadata_notification", capture_notification)
    app = FastAPI()
    app.include_router(routes.router)
    app.dependency_overrides[routes.require_vault_owner_token] = lambda: {"user_id": "other"}
    payload = {
        "ownerUserId": "owner",
        "requestedDurationHours": 1,
        "requestedDurationMode": "timed",
        "clientOperationId": operation_id,
    }
    # Only the requester's route runs. No owner token, browser callback or location sample.
    start = Barrier(2)

    def submit():
        with TestClient(app) as client:
            start.wait(timeout=15)
            response = client.post("/api/one/location/requests", json=payload)
            assert response.status_code == 200, response.text
            return response.json()["request"]

    with ThreadPoolExecutor(max_workers=2) as pool:
        submissions = [pool.submit(submit) for _ in range(2)]
        first, replay = [submission.result(timeout=30) for submission in submissions]
    assert first["status"] == "approved"
    assert datetime.fromisoformat(first["resolvedAt"]) >= datetime.fromisoformat(
        first["requestedAt"]
    )
    waiting = service.view_latest_envelope(
        grant_id=first["approvedGrantId"], recipient_user_id="other", allow_empty=True
    )
    assert (waiting["status"], waiting["envelope"]) == ("awaiting_first_publish", None)
    assert replay["id"] == first["id"]
    assert replay["approvedGrantId"] == first["approvedGrantId"]
    grants = db.execute_raw(
        "SELECT id, recipient_user_id, latest_envelope_id FROM one_location_share_grants"
    ).data
    assert [(str(g["id"]), g["recipient_user_id"], g["latest_envelope_id"]) for g in grants] == [
        (first["approvedGrantId"], "other", None)
    ]
    audit = db.execute_raw(
        """SELECT metadata FROM one_location_events
           WHERE request_id=:id AND event_type='location_access_approved'""",
        {"id": first["id"]},
    ).data
    assert [row["metadata"]["auto_approve_rule_version"] for row in audit] == [rule["ruleVersion"]]
    assert [(kind, user, status, alert) for kind, user, status, alert, _ in delivered] == [
        ("location_access_approved", "other", [{"status": "approved"}], True),
        ("location_publish_requested", "owner", [{"status": "approved"}], False),
    ]
    wake = delivered[1][-1]
    assert wake["sync_only"] == "true"
    assert wake["request_id"] == first["id"]
    assert wake["grant_id"] == first["approvedGrantId"]
    assert wake["recipient_user_id"] == "other"
    assert set(wake) == {
        "sync_only",
        "grant_id",
        "request_id",
        "recipient_user_id",
        "recipient_key_id",
        "expires_at",
    }


@pytest.mark.parametrize(
    "restriction", ["off", "paused", "expired", "outside_circle", "missing_key", "ongoing"]
)
def test_direct_request_stays_actionable_when_auto_approval_is_unavailable(
    location_plans, monkeypatch, restriction
):
    service_type, db = location_plans
    service = service_type()
    circle_id = None
    if restriction == "outside_circle":
        circle_id = str(uuid4())
        db.execute_raw(
            "INSERT INTO one_location_circles(id,owner_user_id,name) VALUES (:id,'owner','Family')",
            {"id": circle_id},
        )
    service.update_auto_approve_preference(
        user_id="owner",
        enabled=True,
        scope_kind="circle" if circle_id else "all_contacts",
        circle_id=circle_id,
        duration_hours=1 if restriction == "expired" else None,
    )
    if restriction == "off":
        db.execute_raw(
            "INSERT INTO one_location_account_settings(user_id,sharing_state) VALUES ('owner','off')"
        )
    elif restriction == "paused":
        db.execute_raw(
            "INSERT INTO one_location_account_settings(user_id,paused_until) VALUES ('owner',now()+interval '1 hour')"
        )
    elif restriction == "expired":
        db.execute_raw("""UPDATE one_location_auto_approve_preferences
                          SET enabled_at=now()-interval '2 hours', expires_at=now()-interval '1 hour'""")
    elif restriction == "missing_key":
        db.execute_raw("DELETE FROM one_location_recipient_keys WHERE user_id='other'")
    alerts = []
    monkeypatch.setattr(
        service,
        "_send_metadata_notification",
        lambda **item: alerts.append(item["notification_type"]),
    )
    result = service.request_access(
        owner_user_id="owner",
        requester_user_id="other",
        enforce_peer_eligibility=True,
        requested_duration_mode="until_stopped" if restriction == "ongoing" else "timed",
        client_operation_id="ask",
    )
    assert result["status"] == "pending"
    assert db.execute_raw("SELECT id FROM one_location_share_grants").data == []
    assert alerts == ["location_access_request"]


@pytest.mark.parametrize("source", ["location", "chat"])
def test_auto_extension_keeps_published_envelope_and_block_revokes_it(location_plans, source):
    service_type, db = location_plans
    service = service_type()
    existing = offer(service_type)["receipt"]
    service.update_auto_approve_preference(
        user_id="owner", enabled=True, scope_kind="all_contacts", circle_id=None
    )
    if source == "chat":
        plans = LocationChatPlanService(service)
        plan = plans.prepare(
            user_id="other",
            action="ask_extension",
            grant_id=existing["grantId"],
            duration_hours=0.5,
        )
        request_id = plans.execute(user_id="other", plan_id=plan["planId"])["receipt"]["requestId"]
    else:
        request_id = service.request_access(
            owner_user_id="owner",
            requester_user_id="other",
            requested_duration_hours=0.5,
            extends_grant_id=existing["grantId"],
            client_operation_id="ask-for-more",
            enforce_peer_eligibility=True,
        )["id"]
    request = db.execute_raw(
        "SELECT status, approved_grant_id FROM one_location_access_requests WHERE id=:id",
        {"id": request_id},
    ).data[0]
    assert (request["status"], str(request["approved_grant_id"])) == (
        "approved",
        existing["grantId"],
    )
    current = service.view_latest_envelope(recipient_user_id="other", grant_id=existing["grantId"])
    assert (current["status"], current["envelope"]["id"]) == ("published", existing["envelopeId"])
    blocked = service.block_location_peer(owner_user_id="owner", blocked_user_id="other")
    assert blocked["revokedGrantCount"] == 1
    with pytest.raises(location.OneLocationAgentError) as denied:
        service.request_access(
            owner_user_id="owner", requester_user_id="other", enforce_peer_eligibility=True
        )
    assert denied.value.code == "LOCATION_REQUEST_BLOCKED"
    assert db.execute_raw("SELECT status FROM one_location_share_grants").data == [
        {"status": "revoked"}
    ]


def test_late_approval_refusal_rolls_back_only_the_tentative_grant(location_plans, monkeypatch):
    service_type, db = location_plans
    service = service_type()
    service.update_auto_approve_preference(
        user_id="owner", enabled=True, scope_kind="all_contacts", circle_id=None
    )
    insert_event = service._insert_event

    def refuse_approval(**event):
        if event["event_type"] == "location_access_approved":
            raise location.OneLocationAgentError(
                "LOCATION_REQUEST_CHANGED", "Request changed.", status_code=409
            )
        insert_event(**event)

    monkeypatch.setattr(service, "_insert_event", refuse_approval)
    request = service.request_access(
        owner_user_id="owner",
        requester_user_id="other",
        enforce_peer_eligibility=True,
        requested_duration_hours=1,
        client_operation_id="ask",
    )
    assert request["status"] == "pending"
    assert db.execute_raw("SELECT status FROM one_location_access_requests").data == [
        {"status": "pending"}
    ]
    assert db.execute_raw("SELECT id FROM one_location_share_grants").data == []


def test_automatic_share_cannot_outlive_owners_rule(location_plans, monkeypatch):
    service_type, db = location_plans
    service = service_type()
    migrations = Path(__file__).resolve().parents[2] / "db/migrations"
    rule = service.update_auto_approve_preference(
        user_id="owner",
        enabled=True,
        scope_kind="all_contacts",
        circle_id=None,
        duration_hours=3,
    )
    start = datetime.fromisoformat(rule["enabledAt"])
    assert datetime.fromisoformat(rule["expiresAt"]) == start + timedelta(hours=3)
    # Advance the stored window to 2h55 after activation without sleeping.
    cutoff = db.execute_raw(
        """UPDATE one_location_auto_approve_preferences
           SET enabled_at = statement_timestamp() - INTERVAL '2 hours 55 minutes',
               expires_at = statement_timestamp() + INTERVAL '5 minutes'
           WHERE user_id = 'owner' RETURNING expires_at"""
    ).data[0]["expires_at"]
    minted = []

    def mint(self, **fields):
        minted.append(fields)
        return {"token": "fixture-capability"}

    monkeypatch.setattr(service_type, "_mint_grant_capability_token", mint)

    def ask(requester):
        return service.request_access(
            requester_user_id=requester, owner_user_id="owner", requested_duration_hours=1
        )["id"]

    def approve(request_id):
        return service.approve_request(
            owner_user_id="owner",
            request_id=request_id,
            approval_mode="automatic",
            duration_hours=None,
            expected_request_revision=1,
            auto_approve_rule_version=rule["ruleVersion"],
        )

    grant = approve(ask("other"))["grant"]
    assert datetime.fromisoformat(grant["expiresAt"]) == cutoff
    assert minted[-1]["expires_at"] == cutoff
    other = ask("third")
    existing = service.create_grant(
        owner_user_id="owner",
        recipient_user_id="third",
        recipient_key_id="key-3",
        duration_hours=2,
        enforce_connection=True,
    )
    with pytest.raises(location.OneLocationAgentError) as longer:
        approve(other)
    assert longer.value.code == "LOCATION_AUTO_APPROVE_EXISTING_SHARE"
    preserved = db.execute_raw(
        "SELECT status, expires_at FROM one_location_share_grants WHERE id=:id",
        {"id": existing["id"]},
    ).data[0]
    assert preserved == {
        "status": "active",
        "expires_at": datetime.fromisoformat(existing["expiresAt"]),
    }
    mint_count = len(minted)
    db.execute_raw(
        "UPDATE one_location_auto_approve_preferences SET expires_at = clock_timestamp() WHERE user_id='owner'"
    )
    assert service.get_auto_approve_preference(user_id="owner")["enabled"] is False
    with pytest.raises(location.OneLocationAgentError) as denied:
        approve(other)
    assert denied.value.code == "LOCATION_AUTO_APPROVE_RULE_STALE"
    assert (
        db.execute_raw(
            "SELECT status FROM one_location_access_requests WHERE id=:id", {"id": other}
        ).data[0]["status"]
        == "pending"
    )
    assert len(minted) == mint_count
    with db.engine.begin() as conn:
        conn.exec_driver_sql(
            next((migrations / "rollback").glob("466_*.sql")).read_text(),
            execution_options={"no_parameters": True},
        )
    restored = db.execute_raw(
        "SELECT enabled, scope_kind, rule_version FROM one_location_auto_approve_preferences WHERE user_id='owner'"
    ).data[0]
    assert restored == {
        "enabled": False,
        "scope_kind": None,
        "rule_version": rule["ruleVersion"] + 1,
    }


def envelope(key="key"):
    return {
        "algorithm": "ECDH-P256-AES256-GCM",
        "recipientKeyId": key,
        "ciphertext": "fixture-ciphertext",
        "iv": "fixture-iv",
        "senderEphemeralPublicKeyJwk": {"kty": "EC"},
        "capturedAt": datetime.now(UTC).isoformat(),
        "sourcePlatform": "web",
        "publicationContext": "foreground_map_visible",
    }


def offer(service, *, origin_id=None):
    plan = LocationChatPlanService(service()).prepare(
        user_id="owner",
        action="share_live",
        person_user_id="other",
        duration_hours=2,
        origin_id=origin_id,
    )
    result = LocationChatPlanService(service()).execute(
        user_id="owner", plan_id=plan["planId"], envelope=envelope()
    )
    assert result["status"] == "executed"
    assert "recipientKey" not in result
    return result


def test_chat_refuses_new_and_pending_pins_and_preserves_historical_receipts(location_plans):
    service, db = location_plans
    origin_id = str(uuid4())
    live = offer(service, origin_id=origin_id)
    plans = LocationChatPlanService(service())
    with pytest.raises(location.OneLocationAgentError, match="one-time pin cannot be sent"):
        plans.prepare(user_id="owner", action="share_pin", person_user_id="other")
    # Seed a genuine historical grant and the receipt saved by the previous
    # Chat plan format. The general Location API remains compatible.
    historic = service().create_grant_with_initial_envelope(
        owner_user_id="owner",
        recipient_user_id="other",
        recipient_key_id="key",
        duration_hours=1,
        client_operation_id=str(uuid4()),
        confirmed_at=datetime.now(UTC),
        envelope=envelope(),
        share_kind="pin",
        enforce_connection=True,
    )
    historic_receipt = {
        "grantId": historic["grant"]["id"],
        "envelopeId": historic["envelope"]["id"],
        "expiresAt": historic["grant"]["expiresAt"],
    }
    legacy_hash = hashlib.sha256(b'["share_pin","other",null,null,null,null,null]').hexdigest()
    historical_plan_id = str(uuid4())
    pending_id = str(uuid4())
    db.execute_raw(
        """INSERT INTO one_location_chat_plans (
            id, user_id, person_user_id, origin_id, intent_hash, action, terms,
            expires_at, executed_at, receipt
        ) SELECT CAST(:plan_id AS UUID), user_id, person_user_id, origin_id, :hash, 'share_pin',
            terms || jsonb_build_object('durationHours', 1), expires_at, executed_at, CAST(:receipt AS JSONB)
          FROM one_location_chat_plans WHERE id=CAST(:live AS UUID)""",
        {
            "plan_id": historical_plan_id,
            "hash": legacy_hash,
            "live": live["planId"],
            "receipt": json.dumps(historic_receipt),
        },
    )
    db.execute_raw(
        """INSERT INTO one_location_chat_plans (
            id, user_id, person_user_id, origin_id, intent_hash, action, terms, expires_at
        ) SELECT CAST(:pending AS UUID), user_id, person_user_id, origin_id, repeat('a',64),
            action, terms, expires_at FROM one_location_chat_plans WHERE id=CAST(:pin AS UUID)""",
        {"pending": pending_id, "pin": historical_plan_id},
    )
    pin = plans.inspect(user_id="owner", plan_id=historical_plan_id)
    assert plans.execute(user_id="owner", plan_id=historical_plan_id) == pin
    assert (
        plans.prepare(
            user_id="owner", action="share_pin", person_user_id="other", origin_id=origin_id
        )
        == pin
    )
    with pytest.raises(location.OneLocationAgentError, match="one-time pin cannot be sent"):
        plans.execute(user_id="owner", plan_id=pending_id, envelope=envelope())
    with pytest.raises(location.OneLocationAgentError, match="one-time pin cannot be sent"):
        plans.inspect(user_id="owner", plan_id=pending_id)
    assert pin["durationHours"] == 1
    live_id, pin_id = live["receipt"]["grantId"], pin["receipt"]["grantId"]
    assert live_id != pin_id
    rows = db.execute_raw(
        "SELECT id,status,metadata->>'share_kind' AS kind FROM one_location_share_grants"
    ).data
    assert {(str(row["id"]), row["status"], row["kind"]) for row in rows} == {
        (live_id, "active", "share"),
        (pin_id, "active", "pin"),
    }

    with pytest.raises(location.OneLocationAgentError, match="cannot be updated"):
        service().store_encrypted_envelope(
            owner_user_id="owner", grant_id=pin_id, envelope=envelope()
        )
    assert len(db.execute_raw("SELECT id FROM one_location_envelopes").data) == 2

    view = LocationChatPlanService(service()).prepare(
        user_id="other", action="view", grant_id=pin_id
    )
    with pytest.raises(location.OneLocationAgentError, match="was not found"):
        LocationChatPlanService(service()).execute(user_id="third", plan_id=view["planId"])
    outcome = LocationChatPlanService(service()).execute(user_id="other", plan_id=view["planId"])
    assert outcome["receipt"]["grantId"] == pin_id
    assert (
        service().view_latest_envelope(recipient_user_id="other", grant_id=pin_id)["envelope"]["id"]
        == pin["receipt"]["envelopeId"]
    )

    # The retired pending review and rotated key cannot hide actual receipts.
    db.execute_raw("UPDATE one_location_recipient_keys SET status='rotated' WHERE user_id='other'")
    restored = LocationChatPlanService(service()).for_origin(user_id="owner", origin_id=origin_id)
    assert {row["planId"] for row in restored} == {live["planId"], pin["planId"]}
    assert LocationChatPlanService(service()).for_origin(user_id="third", origin_id=origin_id) == []
    with db.engine.begin() as connection:
        connection.execute(text("CREATE ROLE one_chat_plan_unprivileged NOLOGIN"))
        connection.execute(text("SET LOCAL ROLE one_chat_plan_unprivileged"))
        with pytest.raises(ProgrammingError, match="permission denied"):
            connection.execute(text("SELECT * FROM public.one_location_chat_plans"))


def test_origin_pagination_restores_large_audiences_without_cross_owner_cursors(location_plans):
    service, db = location_plans
    origin_id = str(uuid4())
    first = offer(service, origin_id=origin_id)
    db.execute_raw(
        """INSERT INTO one_location_chat_plans
          (user_id, person_user_id, origin_id, intent_hash, action, terms,
           created_at, expires_at, executed_at, receipt)
        SELECT user_id, person_user_id, origin_id, repeat(md5(n::text), 2), action, terms,
               created_at, expires_at, executed_at, receipt
        FROM one_location_chat_plans CROSS JOIN generate_series(1, 204) n
        WHERE id = CAST(:id AS UUID)""",
        {"id": first["planId"]},
    )
    plans = LocationChatPlanService(service())
    page = plans.for_origin_page(user_id="owner", origin_id=origin_id)
    assert len(page["plans"]) == 100
    assert page["nextCursor"]
    cursor = page["nextCursor"]
    restored = list(page["plans"])
    while page["nextCursor"]:
        page = plans.for_origin_page(
            user_id="owner", origin_id=origin_id, cursor=page["nextCursor"]
        )
        restored.extend(page["plans"])
    assert len(restored) == len({row["planId"] for row in restored}) == 205
    assert plans.for_origin_page(user_id="other", origin_id=origin_id, cursor=cursor) == {
        "plans": [],
        "nextCursor": None,
    }
    foreign = offer(service, origin_id=str(uuid4()))
    assert plans.for_origin_page(
        user_id="owner", origin_id=origin_id, cursor=foreign["planId"]
    ) == {"plans": [], "nextCursor": None}
    db.execute_raw(
        "UPDATE one_location_chat_plans SET receipt=NULL, executed_at=NULL "
        "WHERE origin_id=CAST(:origin AS UUID)",
        {"origin": origin_id},
    )
    db.execute_raw("UPDATE one_location_recipient_keys SET status='rotated' WHERE user_id='other'")
    rotated = plans.for_origin_page(user_id="owner", origin_id=origin_id)
    assert rotated["plans"] == []
    assert rotated["nextCursor"]


def test_erasure_removes_reviews_for_either_party(location_plans):
    _, db = location_plans
    db.execute_raw("""
        INSERT INTO one_location_chat_plans (
            user_id, person_user_id, intent_hash, action, terms, expires_at
        )
        VALUES
            ('owner', 'other', repeat('a', 64), 'view', '{}', now() + INTERVAL '1 hour'),
            ('other', 'owner', repeat('b', 64), 'view', '{}', now() + INTERVAL '1 hour'),
            ('other', 'third', repeat('c', 64), 'view', '{}', now() + INTERVAL '1 hour')
    """)
    with db.engine.begin() as connection:
        connection.execute(
            text(
                """INSERT INTO public.account_deletion_tombstones (user_id_hash)
                VALUES ('sha256:' || encode(digest('owner', 'sha256'), 'hex'))"""
            )
        )
        AccountService()._delete_user_rows_if_table_exists(
            connection,
            table_name="one_location_chat_plans",
            params={"user_id": "owner"},
        )

    assert db.execute_raw("SELECT user_id, person_user_id FROM one_location_chat_plans").data == [
        {"user_id": "other", "person_user_id": "third"}
    ]
    for owner, peer in (("owner", "other"), ("other", "owner")):
        with pytest.raises(IntegrityError, match="account identity is deleted"):
            db.execute_raw(
                """INSERT INTO one_location_chat_plans (
                    user_id, person_user_id, intent_hash, action, terms, expires_at
                )
                VALUES (:owner, :peer, repeat('d', 64), 'view', '{}', now() + INTERVAL '1 hour')""",
                {"owner": owner, "peer": peer},
            )


@pytest.mark.asyncio
async def test_concurrent_replays_and_workspace_duration_changes_use_same_grant(location_plans):
    service, db = location_plans
    original = offer(service)
    grant_id = original["receipt"]["grantId"]
    origin_id, attempt_id = str(uuid4()), str(uuid4())
    first = LocationChatPlanService(service()).prepare(
        user_id="owner",
        action="extend",
        grant_id=grant_id,
        duration_hours=0.5,
        origin_id=origin_id,
        attempt_id=attempt_id,
    )
    sibling = LocationChatPlanService(service()).prepare(
        user_id="owner", action="extend", grant_id=grant_id, duration_hours=1
    )

    def run():
        return LocationChatPlanService(service()).execute(user_id="owner", plan_id=first["planId"])

    outcomes = await asyncio.gather(*[asyncio.to_thread(run) for _ in range(3)])
    assert all(outcome == outcomes[0] for outcome in outcomes)
    canonical = db.execute_raw(
        "SELECT expires_at,latest_envelope_id FROM one_location_share_grants"
    ).data[0]
    assert canonical["expires_at"] == datetime.fromisoformat(first["currentExpiresAt"]) + timedelta(
        minutes=30
    )
    assert str(canonical["latest_envelope_id"]) == original["receipt"]["envelopeId"]
    assert (
        len(
            db.execute_raw(
                "SELECT id FROM one_location_events WHERE event_type='location_share_duration_changed'"
            ).data
        )
        == 1
    )

    replay = LocationChatPlanService(service()).prepare(
        user_id="owner",
        action="extend",
        grant_id=grant_id,
        duration_hours=0.5,
        origin_id=origin_id,
        attempt_id=attempt_id,
    )
    assert replay["planId"] == first["planId"] and replay["status"] == "executed"
    later = LocationChatPlanService(service()).prepare(
        user_id="owner",
        action="extend",
        grant_id=grant_id,
        duration_hours=0.5,
        origin_id=origin_id,
        attempt_id=str(uuid4()),
    )
    assert later["planId"] != first["planId"] and later["status"] == "pending"
    assert {
        row["planId"]
        for row in LocationChatPlanService(service()).for_origin(
            user_id="owner", origin_id=origin_id
        )
    } == {first["planId"], later["planId"]}

    with pytest.raises(location.OneLocationAgentError, match="share changed"):
        LocationChatPlanService(service()).execute(user_id="owner", plan_id=sibling["planId"])
    changed = service().set_grant_duration(
        owner_user_id="owner", grant_id=grant_id, duration_hours=4
    )
    fresh = LocationChatPlanService(service()).prepare(
        user_id="owner",
        action="set_duration",
        grant_id=grant_id,
        duration_mode="until_stopped",
    )
    assert datetime.fromisoformat(fresh["currentExpiresAt"]) == datetime.fromisoformat(
        changed["expiresAt"]
    )
    outcome = LocationChatPlanService(service()).execute(user_id="owner", plan_id=fresh["planId"])
    assert outcome["nextExpiresAt"] is None
    stop = LocationChatPlanService(service()).prepare(
        user_id="owner", action="stop", grant_id=grant_id
    )
    assert LocationChatPlanService(service()).execute(user_id="owner", plan_id=stop["planId"])[
        "receipt"
    ] == {"grantId": grant_id}


@pytest.mark.parametrize("directory_offline", [False, True])
def test_owner_can_stop_the_selected_grant_when_peer_is_unavailable(
    location_plans, monkeypatch, directory_offline
):
    service, db = location_plans
    plans = LocationChatPlanService(service())
    grant_id = offer(service)["receipt"]["grantId"]
    circle_id = str(uuid4())
    db.execute_raw(
        """INSERT INTO one_location_circles(id, owner_user_id, name)
           VALUES (CAST(:circle AS UUID), 'owner', 'Family');
           UPDATE one_location_share_grants SET source_circle_id = CAST(:circle AS UUID)
           WHERE id = CAST(:grant AS UUID)""",
        {"circle": circle_id, "grant": grant_id},
    )

    def unavailable(user_ids, **_):
        if directory_offline:
            raise location.DirectoryIdentityUnavailableError()
        return set(user_ids) - {"other"}

    monkeypatch.setattr(location, "active_directory_user_ids", unavailable)
    with pytest.raises(location.OneLocationAgentError) as wrong_actor:
        plans.prepare(user_id="other", action="stop", grant_id=grant_id)
    assert wrong_actor.value.status_code == 404
    with pytest.raises(location.OneLocationAgentError) as wrong_circle:
        plans.prepare(user_id="owner", action="stop", grant_id=grant_id, circle_id=str(uuid4()))
    assert wrong_circle.value.status_code == 409
    with pytest.raises(location.OneLocationAgentError) as extension:
        plans.prepare(user_id="owner", action="extend", grant_id=grant_id, duration_hours=0.5)
    assert extension.value.code == (
        "DIRECTORY_IDENTITY_UNAVAILABLE" if directory_offline else "LOCATION_PEER_UNAVAILABLE"
    )

    review = plans.prepare(user_id="owner", action="stop", grant_id=grant_id, circle_id=circle_id)
    receipt = plans.execute(user_id="owner", plan_id=review["planId"])
    assert receipt["receipt"] == {"grantId": grant_id}
    assert plans.execute(user_id="owner", plan_id=review["planId"]) == receipt
    assert db.execute_raw("SELECT status FROM one_location_share_grants").data == [
        {"status": "revoked"}
    ]


@pytest.fixture
def two_sos_shares(location_plans, monkeypatch):
    service_type, db = location_plans
    service = service_type()
    grants = db.execute_raw(
        """INSERT INTO one_location_share_grants(
               owner_user_id, recipient_user_id, recipient_key_id, status,
               duration_hours, expires_at, metadata)
           VALUES ('owner', 'other', 'key', 'active', 8, NOW() + INTERVAL '8 hours',
                   '{"share_kind": "sos"}'),
                  ('owner', 'third', 'key-3', 'active', 8, NOW() + INTERVAL '8 hours',
                   '{"share_kind": "sos"}')
           RETURNING id"""
    ).data
    notified = []
    monkeypatch.setattr(
        service, "_send_metadata_notification", lambda **sent: notified.append(sent) or True
    )

    def saved():
        statuses = db.execute_raw("SELECT status FROM one_location_share_grants").data
        events = db.execute_raw(
            """SELECT recipient_user_id FROM one_location_events
               WHERE event_type = 'location_share_revoked' ORDER BY recipient_user_id"""
        ).data
        return [row["status"] for row in statuses], [row["recipient_user_id"] for row in events]

    return service, db, {str(grant["id"]) for grant in grants}, notified, saved


@pytest.mark.parametrize("scoped", [False, True])
def test_sos_stop_revokes_every_share_when_one_recipient_is_deleted(two_sos_shares, scoped):
    service, db, grant_ids, notified, saved = two_sos_shares
    for table, columns in (
        ("one_location_share_grants", "'owner_user_id', 'recipient_user_id'"),
        ("one_location_events", "'owner_user_id', 'actor_user_id', 'recipient_user_id'"),
    ):
        db.execute_raw(
            f"""CREATE TRIGGER account_deletion_guard BEFORE INSERT OR UPDATE ON {table}
                FOR EACH ROW EXECUTE FUNCTION
                public.reject_deleted_account_identity_write({columns})"""
        )
    db.execute_raw("INSERT INTO public.actor_profiles VALUES ('other')")
    db.execute_raw("DELETE FROM public.actor_profiles WHERE user_id = 'other'")

    scope = grant_ids if scoped else None
    stopped = service.stop_emergency_sos(owner_user_id="owner", grant_ids=scope)

    assert set(stopped["revokedGrantIds"]) == grant_ids
    assert saved() == (["revoked", "revoked"], ["third"])
    assert [(sent["user_id"], sent["notification_type"]) for sent in notified] == [
        ("third", "location_share_revoked"),
        ("third", "location_sos_safe_stopped"),
    ]

    retry = service.stop_emergency_sos(owner_user_id="owner", grant_ids=scope)
    assert retry["revokedGrantIds"] == []
    assert saved() == (["revoked", "revoked"], ["third"])
    assert len(notified) == 2


def test_sos_stop_still_alerts_a_recipient_whose_event_fails(two_sos_shares, monkeypatch):
    service, _db, grant_ids, notified, saved = two_sos_shares
    insert_event = service._insert_event

    def fail_other(**event):
        if event.get("recipient_user_id") == "other":
            service._execute_one("SELECT 1 / 0")
        insert_event(**event)

    monkeypatch.setattr(service, "_insert_event", fail_other)

    stopped = service.stop_emergency_sos(owner_user_id="owner")

    assert set(stopped["revokedGrantIds"]) == grant_ids
    assert saved() == (["revoked", "revoked"], ["third"])
    assert {sent["user_id"] for sent in notified} == {"other", "third"}


def test_chat_extension_requests_settle_in_place_in_either_surface(location_plans):
    service, db = location_plans
    initial = offer(service)
    grant_id = initial["receipt"]["grantId"]

    def ask():
        review = LocationChatPlanService(service()).prepare(
            user_id="other", action="ask_extension", grant_id=grant_id, duration_hours=0.5
        )
        return LocationChatPlanService(service()).execute(
            user_id="other", plan_id=review["planId"]
        )["receipt"]["requestId"]

    request_id = ask()
    plan = LocationChatPlanService(service()).prepare(
        user_id="owner", action="approve", request_id=request_id
    )
    reply = service().approve_request(
        owner_user_id="owner",
        request_id=request_id,
        approval_mode="manual",
        duration_hours=None,
        expected_request_revision=1,
    )
    assert reply["grant"]["id"] == grant_id
    assert reply["grant"]["latestEnvelopeId"] == initial["receipt"]["envelopeId"]
    assert datetime.fromisoformat(reply["grant"]["expiresAt"]) == datetime.fromisoformat(
        plan["nextExpiresAt"]
    )
    with pytest.raises(location.OneLocationAgentError, match="share changed"):
        LocationChatPlanService(service()).execute(user_id="owner", plan_id=plan["planId"])

    next_request = service().request_access(
        requester_user_id="other",
        owner_user_id="owner",
        requested_duration_hours=0.5,
        extends_grant_id=grant_id,
    )["id"]
    approve = LocationChatPlanService(service()).prepare(
        user_id="owner", action="approve", request_id=next_request
    )
    assert (
        LocationChatPlanService(service()).execute(
            user_id="owner",
            plan_id=approve["planId"],
        )["receipt"]["grantId"]
        == grant_id
    )

    final_request = ask()
    decline = LocationChatPlanService(service()).prepare(
        user_id="owner", action="decline", request_id=final_request
    )
    LocationChatPlanService(service()).execute(user_id="owner", plan_id=decline["planId"])
    assert [
        row["status"]
        for row in db.execute_raw(
            "SELECT status FROM one_location_access_requests ORDER BY requested_at"
        ).data
    ] == ["approved", "approved", "denied"]
    assert len(db.execute_raw("SELECT id FROM one_location_share_grants").data) == 1


def test_circle_review_rechecks_each_member_at_confirmation(location_plans):
    service, db = location_plans
    circle_id, origin_id = str(uuid4()), str(uuid4())
    db.execute_raw(
        """INSERT INTO actor_profiles(user_id) VALUES ('third') ON CONFLICT DO NOTHING;
           INSERT INTO one_location_circles(id, owner_user_id, name)
           VALUES (CAST(:circle AS UUID), 'owner', 'Family');
           INSERT INTO one_location_circle_memberships(circle_id, user_id, role)
           VALUES (CAST(:circle AS UUID), 'owner', 'owner'),
                  (CAST(:circle AS UUID), 'other', 'member'),
                  (CAST(:circle AS UUID), 'third', 'member');""",
        {"circle": circle_id},
    )
    plans = LocationChatPlanService(service())
    reviews = {
        person: plans.prepare(
            user_id="owner",
            action="share_live",
            person_user_id=person,
            origin_id=origin_id,
            circle_id=circle_id,
            duration_hours=1,
        )
        for person in ("other", "third")
    }
    assert db.execute_raw("SELECT id FROM one_location_share_grants").data == []
    db.execute_raw(
        """UPDATE one_location_circle_memberships SET status='removed'
           WHERE circle_id=CAST(:circle AS UUID) AND user_id='other'""",
        {"circle": circle_id},
    )
    with pytest.raises(location.OneLocationAgentError):
        plans.execute(user_id="owner", plan_id=reviews["other"]["planId"], envelope=envelope())
    outcome = plans.execute(
        user_id="owner",
        plan_id=reviews["third"]["planId"],
        envelope=envelope("key-3"),
    )
    assert outcome["circleId"] == circle_id
    # A lost confirmation response can be retried against the same reviewed
    # recipient without publishing a second envelope or extending the grant.
    retry = plans.execute(
        user_id="owner",
        plan_id=reviews["third"]["planId"],
        envelope=envelope("key-3"),
    )
    assert retry == outcome
    assert len(db.execute_raw("SELECT id FROM one_location_envelopes").data) == 1
    assert db.execute_raw(
        "SELECT recipient_user_id, source_circle_id::text FROM one_location_share_grants"
    ).data == [{"recipient_user_id": "third", "source_circle_id": circle_id}]


def test_same_lane_replacement_emits_revoked_event_allows_new_recipient_read_and_preserves_sos(
    location_plans,
):
    service, db = location_plans
    origin_id = str(uuid4())
    db.execute_raw(
        "INSERT INTO one_location_sms_contacts(owner_user_id, contact_user_id) VALUES('owner', 'other')"
    )
    first_live = offer(service, origin_id=origin_id)
    first_live_id = first_live["receipt"]["grantId"]

    sos_created = service().create_grant_with_initial_envelope(
        owner_user_id="owner",
        recipient_user_id="other",
        recipient_key_id="key",
        duration_hours=8,
        client_operation_id=str(uuid4()),
        confirmed_at=datetime.now(UTC),
        envelope=envelope(),
        share_kind="sos",
        reason="sos_panic",
        enforce_connection=False,
    )
    sos_id = sos_created["grant"]["id"]

    replacement = service().create_grant_with_initial_envelope(
        owner_user_id="owner",
        recipient_user_id="other",
        recipient_key_id="key",
        duration_hours=2,
        client_operation_id=str(uuid4()),
        confirmed_at=datetime.now(UTC),
        envelope=envelope(),
        share_kind="share",
        enforce_connection=True,
    )
    new_live_id = replacement["grant"]["id"]
    assert new_live_id != first_live_id

    # Recipient can read the replacement envelope via view_latest_envelope without SQL errors.
    latest = service().view_latest_envelope(recipient_user_id="other", grant_id=new_live_id)
    assert latest["grant"]["id"] == new_live_id
    assert latest["envelope"]["id"] == replacement["envelope"]["id"]

    # Replaced grant returns 410 inactive; revoke event references it; SOS stays active.
    with pytest.raises(location.OneLocationAgentError) as inactive:
        service().view_latest_envelope(recipient_user_id="other", grant_id=first_live_id)
    assert inactive.value.status_code == 410

    revoked_events = db.execute_raw(
        """SELECT grant_id::text, event_type, metadata
           FROM one_location_events
           WHERE grant_id = CAST(:gid AS UUID) AND event_type = 'location_share_revoked'""",
        {"gid": first_live_id},
    ).data
    assert len(revoked_events) == 1
    assert revoked_events[0]["metadata"]["reason"] == "replaced"
    assert revoked_events[0]["metadata"]["replaced_by_grant_id"] == new_live_id
    assert revoked_events[0]["metadata"]["share_kind"] == "standard"
    assert revoked_events[0]["metadata"]["counterpart_label"]

    sos_row = db.execute_raw(
        "SELECT status FROM one_location_share_grants WHERE id = CAST(:gid AS UUID)",
        {"gid": sos_id},
    ).data[0]
    assert sos_row["status"] == "active"

    # An elapsed-but-unswept active row in the same lane is cleanly replaced
    # without uniqueness conflicts while leaving the independent SOS grant active.
    db.execute_raw(
        """UPDATE one_location_share_grants
           SET expires_at = NOW() - INTERVAL '5 minutes'
           WHERE id = CAST(:gid AS UUID)""",
        {"gid": new_live_id},
    )
    after_elapsed = service().create_grant_with_initial_envelope(
        owner_user_id="owner",
        recipient_user_id="other",
        recipient_key_id="key",
        duration_hours=1,
        client_operation_id=str(uuid4()),
        confirmed_at=datetime.now(UTC),
        envelope=envelope(),
        share_kind="share",
        enforce_connection=True,
    )
    after_elapsed_id = after_elapsed["grant"]["id"]
    assert after_elapsed_id != new_live_id
    assert (
        service().view_latest_envelope(recipient_user_id="other", grant_id=after_elapsed_id)[
            "grant"
        ]["id"]
        == after_elapsed_id
    )
    elapsed_status = db.execute_raw(
        "SELECT status FROM one_location_share_grants WHERE id = CAST(:gid AS UUID)",
        {"gid": new_live_id},
    ).data[0]["status"]
    assert elapsed_status == "revoked"
    sos_after = db.execute_raw(
        "SELECT status FROM one_location_share_grants WHERE id = CAST(:gid AS UUID)",
        {"gid": sos_id},
    ).data[0]["status"]
    assert sos_after == "active"


def test_same_lane_replacement_rollback_emits_no_push_and_preserves_existing_grant(
    location_plans, monkeypatch
):
    service, db = location_plans
    origin_id = str(uuid4())
    initial = offer(service, origin_id=origin_id)
    initial_grant_id = initial["receipt"]["grantId"]

    svc = service()
    pushes: list[dict] = []
    monkeypatch.setattr(
        svc,
        "_send_metadata_notification",
        lambda **kwargs: pushes.append(kwargs) or True,
    )

    # Auto-approve refusing to shorten an existing longer share rolls back the
    # lane revoke in the same transaction and must emit zero notifications.
    with pytest.raises(location.OneLocationAgentError) as exc:
        svc.create_grant(
            owner_user_id="owner",
            recipient_user_id="other",
            recipient_key_id="key",
            duration_hours=0.25,
            enforce_connection=True,
            _auto_approve_until=datetime.now(UTC) + timedelta(minutes=15),
        )
    assert exc.value.code == "LOCATION_AUTO_APPROVE_EXISTING_SHARE"
    assert pushes == []
    still_active = db.execute_raw(
        "SELECT status FROM one_location_share_grants WHERE id = CAST(:gid AS UUID)",
        {"gid": initial_grant_id},
    ).data[0]["status"]
    assert still_active == "active"


@pytest.fixture
def circle_trip(location_plans):
    service, db = location_plans
    circle = str(uuid4())
    db.execute_raw(
        """INSERT INTO one_location_circles(id, owner_user_id, name)
           VALUES (CAST(:circle AS UUID), 'owner', 'Family');
           INSERT INTO one_location_circle_memberships(circle_id, user_id, role)
           VALUES (CAST(:circle AS UUID), 'owner', 'owner'),
                  (CAST(:circle AS UUID), 'other', 'member');""",
        {"circle": circle},
    )
    return (
        LocationChatPlanService(service()),
        db,
        dict(
            user_id="owner",
            action="share_live",
            person_user_id="other",
            origin_id=str(uuid4()),
            circle_id=circle,
        ),
    )


def _install_trip_contract(db, *, rollback=False):
    migrations = Path(__file__).resolve().parents[2] / "db/migrations"
    path = "489_one_location_circle_trip_duration_720h.sql"
    if rollback:
        path = "rollback/" + path.replace(".sql", ".rollback.sql")
    db.execute_raw((migrations / path).read_text())


@pytest.mark.parametrize("timing", ["relative", "scheduled", "fixed", "fractional"])
def test_circle_trip_before_489_requires_new_shorter_review(circle_trip, timing):
    plans, db, terms = circle_trip
    start = datetime.now(UTC) + timedelta(hours=1)
    request = {"duration_hours": 72}
    if timing == "scheduled":
        request["starts_at"] = start.isoformat()
    if timing in {"fixed", "fractional"}:
        span = timedelta(hours=72) if timing == "fixed" else timedelta(hours=24, seconds=1)
        request = {"starts_at": start.isoformat(), "ends_at": (start + span).isoformat()}
    with pytest.raises(location.OneLocationAgentError, match="24 hours") as refused:
        plans.prepare(**terms, **request)
    assert refused.value.status_code == 409
    assert refused.value.code == "LOCATION_CIRCLE_TRIP_UNAVAILABLE"
    for table in ("one_location_chat_plans", "one_location_share_grants", "one_location_envelopes"):
        assert not db.execute_raw(f"SELECT id FROM {table}").data
    assert plans.prepare(**terms, duration_hours=24)["status"] == "pending"


@pytest.mark.parametrize("scheduled", [True, False])
def test_circle_trip_recheck_preserves_receipts_and_siblings(circle_trip, scheduled):
    plans, db, terms = circle_trip
    _install_trip_contract(db)
    start = datetime.now(UTC) + timedelta(hours=1)
    request = (
        {"starts_at": start.isoformat(), "ends_at": (start + timedelta(hours=720)).isoformat()}
        if scheduled
        else {"duration_hours": 72}
    )
    reviewed = plans.prepare(**terms, **request)
    delivered = plans.execute(
        user_id="owner", plan_id=reviewed["planId"], envelope=None if scheduled else envelope()
    )
    assert delivered["status"] == "executed"
    assert delivered["durationHours"] == (720 if scheduled else 72)
    pending = plans.prepare(**terms, duration_hours=48)
    short = plans.prepare(**terms, duration_hours=1)
    _install_trip_contract(db, rollback=True)
    assert plans.prepare(**terms, **request) == delivered
    assert plans.execute(user_id="owner", plan_id=reviewed["planId"]) == delivered
    assert plans.inspect(user_id="owner", plan_id=reviewed["planId"]) == delivered
    for operation in (
        lambda: plans.prepare(**terms, duration_hours=48),
        lambda: plans.inspect(user_id="owner", plan_id=pending["planId"]),
        lambda: plans.execute(user_id="owner", plan_id=pending["planId"], envelope=envelope()),
    ):
        with pytest.raises(location.OneLocationAgentError, match="24 hours"):
            operation()
    restored = plans.for_origin(user_id="owner", origin_id=terms["origin_id"])
    assert {p["planId"] for p in restored} == {delivered["planId"], short["planId"]}
    assert len(db.execute_raw("SELECT id FROM one_location_share_grants").data) == 1
    assert len(db.execute_raw("SELECT id FROM one_location_envelopes").data) == int(not scheduled)


@pytest.mark.parametrize("atomic", [True, False])
def test_circle_trip_direct_writers_refuse_before_489(circle_trip, atomic):
    plans, db, terms = circle_trip
    kwargs = dict(
        owner_user_id="owner",
        recipient_user_id="other",
        recipient_key_id="key",
        duration_hours=48,
        source_circle_id=terms["circle_id"],
        enforce_connection=True,
    )
    with pytest.raises(location.OneLocationAgentError, match="24 hours"):
        if atomic:
            plans.location.create_grant_with_initial_envelope(
                **kwargs,
                client_operation_id=str(uuid4()),
                confirmed_at=datetime.now(UTC),
                envelope=envelope(),
                share_kind="share",
            )
        else:
            plans.location.create_grant(**kwargs)
    assert not db.execute_raw("SELECT id FROM one_location_share_grants").data
    assert not db.execute_raw("SELECT id FROM one_location_envelopes").data


@pytest.mark.parametrize(
    "variant", ["missing", "similar", "unvalidated", "additional", "unreadable"]
)
def test_circle_trip_refuses_unknown_constraint(circle_trip, variant, monkeypatch):
    plans, db, terms = circle_trip
    _install_trip_contract(db)
    if variant == "additional":
        db.execute_raw("ALTER TABLE one_location_share_grants ADD CHECK (duration_hours <= 24)")
    elif variant == "unreadable":

        def denied():
            raise ProgrammingError("private database detail", None, Exception())

        original = plans.location._execute_one
        monkeypatch.setattr(
            plans.location,
            "_execute_one",
            lambda sql, *args, **kwargs: (
                denied() if "pg_catalog.pg_constraint" in sql else original(sql, *args, **kwargs)
            ),
        )
    else:
        name = "one_location_share_grants_duration_contract"
        statement = "ALTER TABLE one_location_share_grants"
        definition = db.execute_raw(
            """SELECT pg_get_constraintdef(oid) AS predicate FROM pg_constraint
            WHERE conrelid='one_location_share_grants'::regclass AND conname=:name""",
            {"name": name},
        ).data[0]["predicate"]
        db.execute_raw(f"{statement} DROP CONSTRAINT {name}")
        if variant == "similar":
            db.execute_raw(f"{statement} ADD CONSTRAINT {name} CHECK (duration_hours <= 720)")
        if variant == "unvalidated":
            db.execute_raw(f"{statement} ADD CONSTRAINT {name} {definition} NOT VALID")
    with pytest.raises(location.OneLocationAgentError, match="24 hours") as refused:
        plans.prepare(**terms, duration_hours=72)
    assert "private database detail" not in str(refused.value)
    assert db.execute_raw("SELECT id FROM one_location_chat_plans").data == []


def test_circle_trip_no_probe_for_ordinary_or_open_ended_shares(circle_trip, monkeypatch):
    plans, db, terms = circle_trip

    def unexpected():
        pytest.fail("No catalog reads for ordinary durations")

    monkeypatch.setattr(plans.location, "_extended_trips_supported", unexpected)
    start = datetime.now(UTC) + timedelta(days=4)
    live = plans.prepare(
        **terms, starts_at=start.isoformat(), ends_at=(start + timedelta(hours=24)).isoformat()
    )
    assert plans.execute(user_id="owner", plan_id=live["planId"])["status"] == "executed"
    ongoing = plans.prepare(**terms, duration_mode="until_stopped")
    assert (
        plans.execute(user_id="owner", plan_id=ongoing["planId"], envelope=envelope())["status"]
        == "executed"
    )
    assert len(plans.for_origin(user_id="owner", origin_id=terms["origin_id"])) == 2


def test_circle_trip_route_returns_reviewable_conflict(circle_trip, monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from api.routes.one import location_chat_plans as routes

    plans, db, terms = circle_trip
    monkeypatch.setattr(routes, "_service", lambda: plans.location)
    app = FastAPI()
    app.include_router(routes.router)
    app.dependency_overrides[routes.require_vault_owner_token] = lambda: {"user_id": "owner"}
    with TestClient(app) as client:
        response = client.post(
            "/api/one/location/chat-plans/prepare",
            json={
                "action": "share_live",
                "personUserId": "other",
                "circleId": terms["circle_id"],
                "durationHours": 72,
            },
        )
    assert response.status_code == 409
    detail = response.json()["detail"]
    assert detail["code"] == "LOCATION_CIRCLE_TRIP_UNAVAILABLE"
    assert "24 hours" in detail["message"]


def test_circle_trip_catalog_reads_are_bounded_to_one_prepare_or_history_page(
    circle_trip, monkeypatch
):
    plans, db, terms = circle_trip
    _install_trip_contract(db)
    check = plans.location._extended_trips_supported
    probes = []

    def read():
        probes.append(True)
        return check()

    monkeypatch.setattr(plans.location, "_extended_trips_supported", read)
    for hours in (25, 72, 720):
        plans.prepare(**terms, duration_hours=hours)
    assert len(probes) == 3
    query = dict(user_id="owner", origin_id=terms["origin_id"])
    assert len(plans.for_origin(**query)) == 3
    assert len(probes) == 4
    _install_trip_contract(db, rollback=True)
    assert plans.for_origin(**query) == []
    assert len(probes) == 5


@pytest.mark.parametrize("installed", [False, True])
def test_circle_trip_does_not_extend_requests_or_non_circle_shares(circle_trip, installed):
    plans, db, terms = circle_trip
    if installed:
        _install_trip_contract(db)
    start = datetime.now(UTC) + timedelta(hours=2)
    with pytest.raises(location.OneLocationAgentError):
        plans.prepare(
            **{**terms, "action": "ask"},
            starts_at=start.isoformat(),
            ends_at=(start + timedelta(hours=48)).isoformat(),
        )
    with pytest.raises(location.OneLocationAgentError):
        plans.prepare(**{**terms, "circle_id": None}, duration_hours=48)
    assert db.execute_raw("SELECT id FROM one_location_chat_plans").data == []


def _grant_states(db):
    rows = db.execute_raw("SELECT id::text AS id, status FROM one_location_share_grants").data
    return {row["id"]: row["status"] for row in rows}


def _one_time(service, kind):
    """Send the current location once, by chat or by an arrival check-in."""
    if kind == "chat":
        plan = LocationChatPlanService(service()).prepare(
            user_id="owner", action="share_live", person_user_id="other", share_mode="static_pin"
        )
        done = LocationChatPlanService(service()).execute(
            user_id="owner", plan_id=plan["planId"], envelope=envelope()
        )
        return done["receipt"]["grantId"]
    return service().create_grant(
        owner_user_id="owner",
        recipient_user_id="other",
        recipient_key_id="key",
        duration_hours=1,
        reason="check_in",
        share_kind="check_in",
        share_mode="static_pin",
        enforce_connection=True,
    )["id"]


def _sos(service):
    return service().create_grant_with_initial_envelope(
        owner_user_id="owner",
        recipient_user_id="other",
        recipient_key_id="key",
        duration_hours=8,
        client_operation_id=str(uuid4()),
        confirmed_at=datetime.now(UTC),
        envelope=envelope(),
        share_kind="sos",
        reason="sos_panic",
        enforce_connection=False,
    )["grant"]["id"]


@pytest.mark.parametrize("kind", ["chat", "check_in"])
def test_one_time_location_never_ends_a_live_share(location_plans, kind):
    service, db = location_plans
    db.execute_raw(
        "INSERT INTO one_location_sms_contacts(owner_user_id, contact_user_id) VALUES('owner', 'other')"
    )
    sos_id = _sos(service)
    live_id = offer(service)["receipt"]["grantId"]
    live_expiry = db.execute_raw(
        "SELECT expires_at FROM one_location_share_grants WHERE id = CAST(:id AS UUID)",
        {"id": live_id},
    ).data[0]["expires_at"]

    # Live, then one-time: the live share keeps running, unchanged.
    once_id = _one_time(service, kind)
    assert _grant_states(db) == {sos_id: "active", live_id: "active", once_id: "active"}
    assert (
        db.execute_raw(
            "SELECT expires_at FROM one_location_share_grants WHERE id = CAST(:id AS UUID)",
            {"id": live_id},
        ).data[0]["expires_at"]
        == live_expiry
    )
    assert service().view_latest_envelope(recipient_user_id="other", grant_id=live_id)

    # One-time, then a new live share: the new live share replaces only the old one.
    new_live_id = offer(service)["receipt"]["grantId"]
    assert _grant_states(db) == {
        sos_id: "active",
        live_id: "revoked",
        once_id: "active",
        new_live_id: "active",
    }

    # Stopping one ends exactly that one.
    service().revoke_grant(owner_user_id="owner", grant_id=new_live_id)
    assert _grant_states(db)[once_id] == "active"
    service().revoke_grant(owner_user_id="owner", grant_id=once_id)
    assert _grant_states(db) == {
        sos_id: "active",
        live_id: "revoked",
        once_id: "revoked",
        new_live_id: "revoked",
    }
