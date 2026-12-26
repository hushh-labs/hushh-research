"""Unit tests for zero-friction 1-minute Subagent Discovery Email service and routes."""

from __future__ import annotations

import asyncio
import base64
from datetime import datetime, timedelta, timezone
from email import message_from_bytes
from email.policy import default as email_default_policy
from types import SimpleNamespace
from uuid import uuid4

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from api.middleware import require_firebase_auth_read_only
from api.routes import account
from hushh_mcp.services import marketing_preferences
from hushh_mcp.services import subagent_discovery_email_service as subagent_service
from hushh_mcp.services.signup_welcome_email_service import (
    WELCOME_SECRET_ENV,
    SignupWelcomeEmailService,
)

VALID_SECRET = "s" * 48


def _configure_lane(monkeypatch: pytest.MonkeyPatch, lane: str = "uat") -> None:
    project = "hushh-pda" if lane == "production" else f"hushh-pda-{lane}"
    monkeypatch.setattr("api.utils.firebase_auth.current_auth_lane", lambda: lane)
    monkeypatch.setenv("ENVIRONMENT", lane)
    monkeypatch.setenv("GOOGLE_CLOUD_PROJECT", project)
    monkeypatch.setenv(WELCOME_SECRET_ENV, VALID_SECRET)
    monkeypatch.setenv("SUPPORT_EMAIL_MODE", "live")
    monkeypatch.delenv("SUPPORT_EMAIL_TEST_TO", raising=False)


@pytest.mark.parametrize(
    ("raw_input", "expected"),
    [
        ("finance", "feature_finance"),
        ("/one/finance", "feature_finance"),
        ("/one/kai", "feature_finance"),
        ("chat:agent_kai", "feature_finance"),
        ("portfolio_import", "feature_finance"),
        ("mail", "feature_mail"),
        ("/one/email", "feature_mail"),
        ("observation:hushh_mail_send:completed", "feature_mail"),
        ("location", "feature_location"),
        ("/one/location?view=people", "feature_location"),
        ("calendar", "feature_calendar"),
        ("/one/calendar", "feature_calendar"),
        ("memory", "feature_memory"),
        ("/one/pkm", "feature_memory"),
        ("wallet", "feature_wallet"),
        ("/one/wallet-card", "feature_wallet"),
        ("advisor", "feature_advisor"),
        ("/one/connect", "feature_advisor"),
        ("agent:agent_connections", "feature_advisor"),
        ("consent", "feature_consent"),
        ("/one/consent", "feature_consent"),
        ("agent:agent_nav", "feature_consent"),
        ("career", "feature_career"),
        ("/one/career", "feature_career"),
        ("files", "feature_files"),
        ("/one/documents", "feature_files"),
        ("chat:agent_one", "product_highlights"),
    ],
)
def test_resolve_subagent_template_key_covers_routes_actions_and_agents(
    raw_input: str,
    expected: str,
) -> None:
    assert subagent_service.resolve_subagent_template_key(raw_input) == expected


def test_build_subagent_email_message_renders_real_pdf_template_for_uat_and_prod(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    for lane, expected_origin in (
        ("uat", "https://uat.one.hussh.ai"),
        ("production", "https://one.hussh.ai"),
    ):
        _configure_lane(monkeypatch, lane=lane)
        msg = subagent_service.build_subagent_email_message(
            template_key="feature_finance",
            to_email="member@hushh.ai",
            owner_id="acct_0123456789abcdef0123456789abcdef",
            issued_at=1_700_000_000,
        )
        assert msg["From"] == "Hussh One <one@hushh.ai>"
        assert msg["To"] == "member@hushh.ai"
        assert msg["Subject"] == "Your money, a little clearer."
        assert "[TEST]" not in msg["Subject"]

        parsed = message_from_bytes(msg.as_bytes(), policy=email_default_policy)
        parts = {
            part.get_content_type(): part.get_content()
            for part in parsed.walk()
            if not part.is_multipart()
        }
        assert "Make sense of<br>your money." in parts["text/html"]
        assert "Help me understand my portfolio." in parts["text/plain"]
        assert f"{expected_origin}/one/profile/account#email-updates" in parts["text/html"]
        assert "kai" not in parts["text/html"].lower()
        assert "nav" not in parts["text/html"].lower()


def test_subagent_touch_and_settle_routes_enqueue_once_and_deliver_real_email(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _configure_lane(monkeypatch, lane="uat")
    owner = "acct_99999999999999999999999999999999"
    delivery_id = uuid4()
    fake_epoch = uuid4()
    fake_perm_gen = uuid4()
    fake_mkt_gen = uuid4()
    consent_at = datetime.now(timezone.utc) - timedelta(minutes=2)
    email_hash = subagent_service._email_hash("member@hushh.ai")

    monkeypatch.setattr(
        account, "get_firebase_auth_app", lambda: SimpleNamespace(project_id="hushh-pda-uat")
    )
    monkeypatch.setattr(
        subagent_service,
        "_resolve_owner_verified_email",
        lambda _uid, **_kw: asyncio.sleep(0, result=("member@hushh.ai", "Member")),
    )
    monkeypatch.setattr(
        subagent_service,
        "ensure_default_subagent_email_enrollment",
        lambda _uid, **_kw: asyncio.sleep(
            0,
            result={
                "enrolled": True,
                "marketing_generation": fake_mkt_gen,
                "permission_generation": fake_perm_gen,
                "permission_revision": 1,
                "activity_generation": fake_epoch,
                "email_hash": email_hash,
                "consent_at": consent_at,
            },
        ),
    )

    outbox_state: dict[str, object] = {"inserted": False, "status": "pending"}

    class FakeTx:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args):
            return False

    class FakeConn:
        def transaction(self) -> FakeTx:
            return FakeTx()

        async def execute(self, sql: str, *args, **_kwargs):
            if "SET status='accepted'" in sql:
                outbox_state["status"] = "accepted"
                outbox_state["provider_id"] = args[2]
            return "UPDATE 1"

        async def fetch(self, sql: str, *_args, **_kwargs):
            if "action_id NOT LIKE" in sql:
                return []
            if (
                "action_id LIKE 'subagent.first_touch:%'" in sql
                and outbox_state["inserted"]
                and outbox_state["status"] == "pending"
            ):
                return [
                    {
                        "id": delivery_id,
                        "user_id": owner,
                        "action_id": "subagent.first_touch:feature_advisor",
                    }
                ]
            return []

        async def fetchrow(self, sql: str, *_args, **_kwargs):
            if "INSERT INTO one_attempt_email_outbox" in sql:
                if outbox_state["inserted"]:
                    return None
                outbox_state["inserted"] = True
                return {
                    "id": delivery_id,
                    "activity_generation": fake_epoch,
                    "permission_generation": fake_perm_gen,
                }
            if "WHERE o.user_id=$1 AND o.attempt_key=$2" in sql and outbox_state["inserted"]:
                return {
                    "id": delivery_id,
                    "activity_generation": fake_epoch,
                    "permission_generation": fake_perm_gen,
                }
            if "FROM one_marketing_preferences WHERE user_id=$1" in sql:
                return {
                    "enabled": True,
                    "generation": fake_mkt_gen,
                    "consent_at": consent_at,
                }
            if "FROM public.one_lifecycle_email_preferences WHERE user_id=$1" in sql:
                return {
                    "nudges_and_guides_enabled": True,
                    "delivery_blocked": False,
                    "quiet_hours_enabled": False,
                    "time_zone": None,
                }
            if "FROM public.one_lifecycle_email_outbox" in sql:
                return {"total_cnt": 0, "non_urgent_cnt": 0}
            if "FROM one_attempt_email_outbox o" in sql:
                return {
                    "status": outbox_state["status"],
                    "activity_generation": fake_epoch,
                    "permission_generation": fake_perm_gen,
                    "permission_revision": 1,
                    "recipient_hash": email_hash,
                    "enabled": True,
                    "delivery_blocked": False,
                    "current_permission": fake_perm_gen,
                    "current_revision": 1,
                    "pref_epoch": fake_epoch,
                    "pref_email_hash": email_hash,
                    "pref_consent_at": consent_at,
                    "current_epoch": fake_epoch,
                }
            return None

        async def fetchval(self, sql: str, *_args, **_kwargs):
            if "SELECT COUNT(*)" in sql and "one_attempt_email_outbox" in sql:
                return 0
            if "to_regclass" in sql:
                return True
            if "SELECT enabled FROM one_marketing_preferences" in sql:
                return True
            if "SET status='sending'" in sql and outbox_state["status"] == "pending":
                outbox_state["status"] = "sending"
                return delivery_id
            return None

    class FakeAcquire:
        async def __aenter__(self):
            return FakeConn()

        async def __aexit__(self, *_args):
            return False

    class FakePool:
        def acquire(self, **_kwargs):
            return FakeAcquire()

    async def fake_get_pool():
        return FakePool()

    monkeypatch.setattr("db.connection.get_pool", fake_get_pool)
    monkeypatch.setattr(
        subagent_service.AccountDeletionLifecycleService,
        "active_projection_user_ids",
        lambda _conn, *, user_ids: asyncio.sleep(0, result=set(user_ids)),
    )
    monkeypatch.setattr(subagent_service, "_schedule_in_process_wakeup", lambda *_a, **_kw: None)

    sent_raws: list[bytes] = []

    class FakeSender(SignupWelcomeEmailService):
        def __init__(self) -> None:
            super().__init__(token_provider=SimpleNamespace(_get=lambda: "fake-token"))

        def send_prepared_raw(self, *, encoded_raw: str, access_token: str) -> str:
            assert access_token == "fake-token"
            sent_raws.append(base64.urlsafe_b64decode(encoded_raw + "==="))
            return "gmail-subagent-msg-1"

    monkeypatch.setattr(subagent_service, "get_signup_welcome_email_service", FakeSender)

    app = FastAPI()
    app.include_router(account.router)
    app.dependency_overrides[require_firebase_auth_read_only] = lambda: owner
    client = TestClient(app)

    first_touch = client.post("/api/account/subagent-touch", json={"subagent": "advisor"})
    assert first_touch.status_code == 200
    assert first_touch.json()["queued"] is True
    assert first_touch.json()["templateKey"] == "feature_advisor"
    assert first_touch.json()["deliverAfterSeconds"] == 60
    assert first_touch.json()["activityGeneration"] == str(fake_epoch)
    assert first_touch.json()["permissionGeneration"] == str(fake_perm_gen)

    duplicate_touch = client.post("/api/account/subagent-touch", json={"subagent": "/one/connect"})
    assert duplicate_touch.status_code == 200
    assert duplicate_touch.json() == {
        "queued": False,
        "reason": "already_recorded_for_subagent",
        "templateKey": "feature_advisor",
        "activityGeneration": str(fake_epoch),
        "permissionGeneration": str(fake_perm_gen),
    }

    settled = client.post("/api/account/subagent-email/settle", json={})
    assert settled.status_code == 200
    assert settled.json() == {"sent": 1, "suppressed": 0, "uncertain": 0, "skipped": 0}
    assert outbox_state["status"] == "accepted"
    assert len(sent_raws) == 1

    mime = message_from_bytes(sent_raws[0], policy=email_default_policy)
    assert mime["Subject"] == "Connect with people and advisors you trust."
    assert mime["To"] == "member@hushh.ai"


def test_existing_marketing_opt_out_blocks_default_enrollment_and_frequency_change_keeps_attempt_opt_out(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Regression for Finding 1: honor prior Email updates opt-outs and independent attempt opt-outs."""
    _configure_lane(monkeypatch, lane="uat")
    owner = "acct_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    email = "optedout@hushh.ai"
    addr_hash = subagent_service._email_hash(email)
    epoch = uuid4()

    # Synthetic database state: marketing preference is disabled, attempt preference is absent.
    db_state: dict[str, dict[str, object] | None] = {
        "mkt": {
            "user_id": owner,
            "enabled": False,
            "frequency": "weekly",
            "revision": 2,
            "generation": uuid4(),
            "disclosure_version": "one-email-updates-v1",
            "email_hash": addr_hash,
            "consent_at": datetime.now(timezone.utc) - timedelta(days=3),
            "chosen_at": datetime.now(timezone.utc) - timedelta(days=1),
        },
        "attempt": None,
    }

    class FakeTx:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args):
            return False

    class FakeConn:
        def transaction(self) -> FakeTx:
            return FakeTx()

        async def execute(self, sql: str, *args, **_kwargs):
            if "INSERT INTO one_attempt_email_preferences" in sql:
                raise AssertionError(
                    "Must NOT insert or overwrite attempt preference when opted out or on frequency change"
                )
            return "OK"

        async def fetchval(self, sql: str, *_args, **_kwargs):
            if "to_regclass" in sql:
                return True
            if "INSERT INTO one_product_activity_epochs" in sql:
                return epoch
            return None

        async def fetchrow(self, sql: str, *args, **_kwargs):
            if "FROM one_marketing_preferences WHERE user_id=$1" in sql:
                return db_state["mkt"]
            if "FROM one_attempt_email_preferences WHERE user_id=$1" in sql:
                return db_state["attempt"]
            if "INSERT INTO one_marketing_preferences" in sql:
                row = {
                    "user_id": args[0],
                    "enabled": args[2],
                    "frequency": args[3],
                    "revision": args[4],
                    "generation": args[5],
                    "disclosure_version": args[6],
                    "email_hash": args[7],
                    "consent_at": args[9] if not args[8] else datetime.now(timezone.utc),
                    "chosen_at": datetime.now(timezone.utc),
                }
                db_state["mkt"] = row
                return row
            return None

    class FakeAcquire:
        async def __aenter__(self):
            return FakeConn()

        async def __aexit__(self, *_args):
            return False

    class FakePool:
        def acquire(self, **_kwargs):
            return FakeAcquire()

    async def fake_get_pool():
        return FakePool()

    monkeypatch.setattr("db.connection.get_pool", fake_get_pool)
    monkeypatch.setattr(marketing_preferences, "get_pool", fake_get_pool)
    monkeypatch.setattr(
        subagent_service.AccountDeletionLifecycleService,
        "active_projection_user_ids",
        lambda _conn, *, user_ids: asyncio.sleep(0, result=set(user_ids)),
    )
    monkeypatch.setattr(
        marketing_preferences,
        "verified_recipient",
        lambda _uid: asyncio.sleep(
            0,
            result={
                "email": email,
                "email_hash": addr_hash,
                "name": "Opted Out Owner",
                "created_at": datetime.now(timezone.utc),
            },
        ),
    )

    # 1. Missing Tier 4 opt-in blocks discovery guide enrollment (strict zero-trust opt-in)
    enrolled = asyncio.run(
        subagent_service.ensure_default_subagent_email_enrollment(owner, verified_email=email)
    )
    assert enrolled == {"enrolled": False, "reason": "not_opted_in"}
    assert db_state["attempt"] is None

    # 2. Independent attempt opt-out (`enabled=False`) is preserved across a marketing frequency change
    mkt_gen = uuid4()
    db_state["mkt"] = {
        "user_id": owner,
        "enabled": True,
        "frequency": "weekly",
        "revision": 3,
        "generation": mkt_gen,
        "disclosure_version": "one-email-updates-v1",
        "email_hash": addr_hash,
        "consent_at": datetime.now(timezone.utc) - timedelta(days=1),
        "chosen_at": datetime.now(timezone.utc) - timedelta(days=1),
    }
    db_state["attempt"] = {
        "user_id": owner,
        "enabled": False,
        "delivery_blocked": False,
        "revision": 2,
        "generation": uuid4(),
        "activity_generation": epoch,
        "email_hash": addr_hash,
        "consent_at": None,
        "chosen_at": datetime.now(timezone.utc) - timedelta(hours=2),
    }
    updated = asyncio.run(
        marketing_preferences.choose_preference(
            owner,
            enabled=True,
            frequency="daily",
            expected_revision=3,
            disclosure_version=marketing_preferences.DISCLOSURE_VERSION,
            surface="account",
        )
    )
    assert updated["enabled"] is True
    assert updated["frequency"] == "daily"
    assert updated["generation"] == str(mkt_gen)
    assert db_state["attempt"]["enabled"] is False


def test_temporary_identity_outage_remains_retryable_and_recovers_with_single_submission(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Regression for Finding 5: transient lookup failure skips without suppressing; recovery sends once."""
    from firebase_admin import auth as firebase_auth

    _configure_lane(monkeypatch, lane="uat")
    owner = "acct_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    firebase_uid = "fb-uid-bbbb"
    delivery_id = uuid4()
    epoch = uuid4()
    perm_gen = uuid4()
    mkt_gen = uuid4()
    consent_at = datetime.now(timezone.utc) - timedelta(minutes=5)
    email = "resilient@hushh.ai"
    email_hash = subagent_service._email_hash(email)

    lookup_mode = {"state": "transient_error"}

    monkeypatch.setattr(
        "hushh_mcp.services.one_owner_admission.firebase_uid_for_owner_read",
        lambda uid: firebase_uid if uid == owner else uid,
    )

    def fake_get_user(uid: str, **_kwargs):
        assert uid == firebase_uid
        if lookup_mode["state"] == "transient_error":
            raise RuntimeError("Firebase 503 service temporarily unavailable")
        if lookup_mode["state"] == "not_found":
            raise firebase_auth.UserNotFoundError("No user record")
        return SimpleNamespace(
            uid=firebase_uid,
            disabled=False,
            email=email,
            email_verified=True,
            display_name="Resilient Member",
            provider_data=[],
        )

    monkeypatch.setattr(firebase_auth, "get_user", fake_get_user)

    row_state: dict[str, object] = {
        "status": "pending",
        "attempts": 0,
        "provider_id": None,
    }

    class FakeTx:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args):
            return False

    class FakeConn:
        def transaction(self) -> FakeTx:
            return FakeTx()

        async def execute(self, sql: str, *args, **_kwargs):
            if "SET status='suppressed' WHERE id=$1" in sql:
                if row_state["status"] == "pending":
                    row_state["status"] = "suppressed"
            elif "SET status='accepted'" in sql:
                row_state["status"] = "accepted"
                row_state["provider_id"] = args[2]
            return "OK"

        async def fetch(self, sql: str, *_args, **_kwargs):
            if "action_id NOT LIKE" in sql:
                return []
            if (
                "action_id LIKE 'subagent.first_touch:%'" in sql
                and row_state["status"] == "pending"
            ):
                return [
                    {
                        "id": delivery_id,
                        "user_id": owner,
                        "action_id": "subagent.first_touch:feature_finance",
                    }
                ]
            return []

        async def fetchrow(self, sql: str, *_args, **_kwargs):
            if "FROM one_marketing_preferences WHERE user_id=$1" in sql:
                return {"enabled": True, "generation": mkt_gen, "consent_at": consent_at}
            if "FROM public.one_lifecycle_email_preferences WHERE user_id=$1" in sql:
                return {
                    "nudges_and_guides_enabled": True,
                    "delivery_blocked": False,
                    "quiet_hours_enabled": False,
                    "time_zone": None,
                }
            if "FROM public.one_lifecycle_email_outbox" in sql:
                return {"total_cnt": 0, "non_urgent_cnt": 0}
            if "FROM one_attempt_email_outbox o" in sql:
                return {
                    "status": row_state["status"],
                    "activity_generation": epoch,
                    "permission_generation": perm_gen,
                    "permission_revision": 1,
                    "recipient_hash": email_hash,
                    "enabled": True,
                    "delivery_blocked": False,
                    "current_permission": perm_gen,
                    "current_revision": 1,
                    "pref_epoch": epoch,
                    "pref_email_hash": email_hash,
                    "pref_consent_at": consent_at,
                    "current_epoch": epoch,
                }
            return None

        async def fetchval(self, sql: str, *_args, **_kwargs):
            if "SELECT COUNT(*)" in sql and "one_attempt_email_outbox" in sql:
                return 0
            if "to_regclass" in sql:
                return True
            if "SET status='sending'" in sql and row_state["status"] == "pending":
                row_state["status"] = "sending"
                row_state["attempts"] = int(row_state["attempts"]) + 1
                return delivery_id
            return None

    class FakeAcquire:
        async def __aenter__(self):
            return FakeConn()

        async def __aexit__(self, *_args):
            return False

    class FakePool:
        def acquire(self, **_kwargs):
            return FakeAcquire()

    async def fake_get_pool():
        return FakePool()

    monkeypatch.setattr("db.connection.get_pool", fake_get_pool)
    monkeypatch.setattr(
        subagent_service.AccountDeletionLifecycleService,
        "active_projection_user_ids",
        lambda _conn, *, user_ids: asyncio.sleep(0, result=set(user_ids)),
    )

    submissions: list[str] = []

    class FakeSender(SignupWelcomeEmailService):
        def __init__(self) -> None:
            super().__init__(token_provider=SimpleNamespace(_get=lambda: "fake-token"))

        def send_prepared_raw(self, *, encoded_raw: str, access_token: str) -> str:
            assert access_token == "fake-token"
            submissions.append(encoded_raw)
            return f"gmail-msg-{len(submissions)}"

    monkeypatch.setattr(subagent_service, "get_signup_welcome_email_service", FakeSender)
    fake_app = SimpleNamespace(project_id="hushh-pda-uat")

    # 1. Transient Firebase 503 leaves row pending and sends 0 emails
    first_drain = asyncio.run(
        subagent_service.drain_due_subagent_emails(owner_id=owner, app=fake_app)
    )
    assert first_drain == {"sent": 0, "suppressed": 0, "uncertain": 0, "skipped": 1}
    assert row_state["status"] == "pending"
    assert row_state["attempts"] == 0
    assert len(submissions) == 0

    # 2. Lookup recovers -> row drains cleanly with exactly 1 submission
    lookup_mode["state"] = "healthy"
    second_drain = asyncio.run(
        subagent_service.drain_due_subagent_emails(owner_id=owner, app=fake_app)
    )
    assert second_drain == {"sent": 1, "suppressed": 0, "uncertain": 0, "skipped": 0}
    assert row_state["status"] == "accepted"
    assert len(submissions) == 1

    # 3. Subsequent drain does not re-send
    third_drain = asyncio.run(
        subagent_service.drain_due_subagent_emails(owner_id=owner, app=fake_app)
    )
    assert third_drain == {"sent": 0, "suppressed": 0, "uncertain": 0, "skipped": 0}
    assert len(submissions) == 1

    # 4. Explicit UserNotFoundError suppresses a pending row immediately
    row_state["status"] = "pending"
    row_state["attempts"] = 0
    lookup_mode["state"] = "not_found"
    ineligible_drain = asyncio.run(
        subagent_service.drain_due_subagent_emails(owner_id=owner, app=fake_app)
    )
    assert ineligible_drain == {"sent": 0, "suppressed": 1, "uncertain": 0, "skipped": 0}
    assert row_state["status"] == "suppressed"
    assert len(submissions) == 1
