"""Unit tests for zero-friction 1-minute Subagent Discovery Email service and routes."""

from __future__ import annotations

import asyncio
import base64
from email import message_from_bytes
from email.policy import default as email_default_policy
from types import SimpleNamespace
from uuid import uuid4

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from api.middleware import require_firebase_auth_read_only
from api.routes import account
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
                "permission_generation": fake_perm_gen,
                "permission_revision": 1,
                "activity_generation": fake_epoch,
                "email_hash": subagent_service._email_hash("member@hushh.ai"),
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
            if "FROM one_attempt_email_outbox o" in sql:
                return {
                    "status": outbox_state["status"],
                    "activity_generation": fake_epoch,
                    "enabled": True,
                    "delivery_blocked": False,
                    "pref_epoch": fake_epoch,
                    "pref_email_hash": subagent_service._email_hash("member@hushh.ai"),
                    "current_epoch": fake_epoch,
                }
            return None

        async def fetchval(self, sql: str, *_args, **_kwargs):
            if "to_regclass" in sql:
                return True
            if "INSERT INTO one_attempt_email_outbox" in sql:
                if outbox_state["inserted"]:
                    return None
                outbox_state["inserted"] = True
                return delivery_id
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

    duplicate_touch = client.post("/api/account/subagent-touch", json={"subagent": "/one/connect"})
    assert duplicate_touch.status_code == 200
    assert duplicate_touch.json() == {
        "queued": False,
        "reason": "already_recorded_for_subagent",
        "templateKey": "feature_advisor",
    }

    settled = client.post("/api/account/subagent-email/settle", json={})
    assert settled.status_code == 200
    assert settled.json() == {"sent": 1, "suppressed": 0, "uncertain": 0, "skipped": 0}
    assert outbox_state["status"] == "accepted"
    assert len(sent_raws) == 1

    mime = message_from_bytes(sent_raws[0], policy=email_default_policy)
    assert mime["Subject"] == "Connect with people and advisors you trust."
    assert mime["To"] == "member@hushh.ai"
