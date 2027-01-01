"""Desktop inbox: real PostgreSQL, synthetic people, no provider traffic."""

from __future__ import annotations

import uuid
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import text

from api.routes import notifications
from api.utils.fcm_messages import build_push_message
from hushh_mcp.services import chat_push_delivery, desktop_push
from hushh_mcp.services import push_tokens_service as registry
from tests.test_circle_chat import ROOT, _seed
from tests.test_circle_chat import chat_db as chat_db
from tests.test_direct_calls_postgres import calls as calls
from tests.test_direct_calls_postgres import ring

MIGRATION = (ROOT / "db/migrations/509_desktop_push.sql").read_text()
CREDENTIAL = "a" * 43
TOKEN = desktop_push.token_for_credential(CREDENTIAL)


def run_sql(engine, sql):
    raw = engine.raw_connection()
    with raw.cursor() as cursor:
        cursor.execute(sql)
    raw.commit()
    raw.close()


@pytest.fixture
def signals(monkeypatch):
    sent = []
    monkeypatch.setattr(desktop_push, "_signal", sent.append)
    return sent


@pytest.fixture
def desktop(chat_db, monkeypatch, signals):
    _seed(chat_db)
    for _ in range(2):
        run_sql(chat_db.engine, MIGRATION)
    for target in ("db.db_client.get_db", "hushh_mcp.services.push_tokens_service.get_db"):
        monkeypatch.setattr(target, lambda: chat_db)
    device = str(uuid.uuid4())
    registry.PushTokensService().upsert_user_push_token("bob", TOKEN, "desktop", device_id=device)
    return SimpleNamespace(db=chat_db, device=device, signals=signals)


def push(tag="tag", ttl=60, **data):
    return desktop_push.DesktopPush(TOKEN, tag, "Title", "Body", data, ttl)


def items(received=()):
    return desktop_push.read_inbox(CREDENTIAL, list(received))["items"]


def test_message_waits_until_received_and_newer_one_takes_its_slot(desktop):
    desktop_push.deliver(push("a", type="one"))
    desktop_push.deliver(push("b", type="two"))
    desktop_push.deliver(push("a", type="three"))
    assert [item["data"]["type"] for item in items()] == ["two", "three"]
    first, second = items()
    assert [item["id"] for item in items([first["id"]])] == [second["id"]]
    assert items([second["id"]]) == []
    assert desktop.signals == [TOKEN] * 3


def test_expired_and_excess_messages_are_dropped(desktop, monkeypatch):
    monkeypatch.setattr(desktop_push, "MAX_PENDING", 2)
    desktop_push.deliver(push("late", ttl=0))
    assert desktop.signals == []
    for tag in "abc":
        desktop_push.deliver(push(tag, type=tag))
    assert [item["data"]["type"] for item in items()] == ["b", "c"]
    with desktop.db.engine.begin() as conn:
        conn.execute(text("UPDATE desktop_push_inbox SET expires_at=now()-interval '1 second'"))
    assert items() == []


def test_leaving_the_device_removes_its_messages(desktop):
    desktop_push.deliver(push())
    assert registry.PushTokensService().delete_user_push_tokens("bob", device_id=desktop.device)
    assert desktop_push.read_inbox(CREDENTIAL, []) is None
    with desktop.db.engine.connect() as conn:
        assert conn.execute(text("SELECT count(*) FROM desktop_push_inbox")).scalar() == 0


def test_desktop_is_never_offered_to_older_senders(desktop):
    with desktop.db.engine.connect() as conn:
        assert conn.execute(text("SELECT count(*) FROM user_push_tokens")).scalar() == 0
    assert desktop.db.execute_raw(registry.PUSH_TOKENS_FOR_USER_SQL, {"user_id": "bob"}).data == [
        {"token": TOKEN, "platform": "desktop"}
    ]


def test_rollback_removes_desktop_and_keeps_other_devices(desktop):
    registry.PushTokensService().upsert_user_push_token(
        "bob", "web-token", "web", device_id=str(uuid.uuid4())
    )
    run_sql(
        desktop.db.engine,
        (ROOT / "db/migrations/rollback/509_desktop_push.rollback.sql").read_text(),
    )
    with desktop.db.engine.connect() as conn:
        platforms = conn.execute(text("SELECT platform FROM user_push_installations")).scalars()
        assert list(platforms) == ["web"]


def test_chat_worker_delivers_while_it_holds_the_installation(desktop, monkeypatch):
    message = str(uuid.uuid4())
    conversation = str(uuid.uuid4())
    with desktop.db.engine.begin() as conn:
        conn.execute(
            text("INSERT INTO conversations VALUES(CAST(:id AS uuid),'alice','bob')"),
            {"id": conversation},
        )
        conn.execute(
            text("""INSERT INTO messages(id,conversation_id,sender_user_id)
            VALUES(CAST(:id AS uuid),CAST(:conversation AS uuid),'alice')"""),
            {"id": message, "conversation": conversation},
        )
        # A lock wait here would mean the inbox depends on the locked row.
        conn.execute(
            text(f'ALTER DATABASE "{desktop.db.engine.url.database}" SET lock_timeout=2000')
        )
    desktop.db.engine.dispose()
    monkeypatch.setattr("api.utils.firebase_admin.ensure_firebase_admin", lambda: (True, "demo"))
    monkeypatch.setattr(
        "hushh_mcp.services.omnichannel_notification_engine.check_transactional_push_allowed_conn",
        lambda *_args, **_kwargs: True,
    )
    assert chat_push_delivery.deliver_chat_push(
        desktop.db,
        "bob",
        kind="direct_message",
        event_id=message,
        tag=f"direct-chat:{conversation}",
        link="/one/messages",
        context=message,
        data={"direct_message_id": message, "conversation_id": conversation},
        preview_for=lambda _row: None,
    )
    (item,) = items()
    assert item["title"] == "New message"
    assert item["data"]["conversation_id"] == conversation
    assert item["data"]["notification_presentation"] == "alert"


def test_builder_keeps_type_and_tag_apart_from_the_replacement_slot():
    message = build_push_message(
        None,
        token=TOKEN,
        platform="desktop",
        data={"type": "consent_resolved", "request_id": "one"},
        title="Title",
        body="Body",
        request_url="/one/consent",
        notification_tag="consent:one",
        show_alert=False,
    )
    assert message.slot == "consent_resolved:consent:one"
    assert message.data["notification_presentation"] == "silent"
    assert message.data["notification_tag"] == "consent:one"


def test_inbox_route_needs_the_registered_credential(desktop):
    app = FastAPI()
    app.include_router(notifications.router)
    client = TestClient(app)
    desktop_push.deliver(push(type="one"))
    url = "/api/notifications/desktop/inbox"
    for header in ("", "Bearer " + CREDENTIAL, "Desktop short", "Desktop " + "b" * 43):
        assert client.post(url, json={}, headers={"Authorization": header}).status_code == 401
    # The stored value is not the credential, so reading the table opens nothing.
    stolen = "Desktop " + TOKEN.removeprefix("desktop:")
    assert client.post(url, json={}, headers={"Authorization": stolen}).status_code == 401
    ok = client.post(url, json={}, headers={"Authorization": "Desktop " + CREDENTIAL})
    assert ok.status_code == 200 and len(ok.json()["items"]) == 1


@pytest.mark.parametrize("token", ["desktop:short", "fcm-token"])
def test_desktop_registration_rejects_foreign_tokens(monkeypatch, token):
    monkeypatch.setattr(notifications, "verify_firebase_bearer", lambda _header: "bob")
    app = FastAPI()
    app.include_router(notifications.router)
    body = {"user_id": "bob", "token": token, "platform": "desktop", "device_id": str(uuid.uuid4())}
    assert TestClient(app).post("/api/notifications/register", json=body).status_code == 400


def test_signal_address_reveals_nothing_about_the_device(monkeypatch):
    monkeypatch.delenv(desktop_push.SIGNAL_DATABASE_URL_ENV, raising=False)
    assert desktop_push.signal_address(TOKEN) is None
    monkeypatch.setenv(desktop_push.SIGNAL_DATABASE_URL_ENV, "https://demo.example.test")
    address = desktop_push.signal_address(TOKEN)
    assert address.startswith("https://demo.example.test/desktop_signals/")
    assert TOKEN.removeprefix("desktop:") not in address


@pytest.fixture
def ringing(calls, monkeypatch, signals):
    service, engine, invoke = calls
    run_sql(
        engine,
        f"""CREATE TABLE user_push_installations(id BIGSERIAL PRIMARY KEY,user_id TEXT,
          token TEXT UNIQUE,platform TEXT);
        {MIGRATION}
        INSERT INTO user_push_installations(user_id,token,platform)
          VALUES('bob','{TOKEN}','desktop'),('alice','desktop:caller','desktop')""",
    )
    monkeypatch.setattr("db.db_client.get_db", lambda: service.db)
    return SimpleNamespace(invoke=invoke, signals=signals)


def test_call_rings_only_the_callee_and_its_end_replaces_the_ring(ringing):
    call = ring(ringing.invoke)
    desktop_push.notify_call(call["id"], ringing=True)
    (item,) = items()
    assert item["title"] == "Synthetic Alice"
    assert item["data"] == {"type": "incoming_call", "call_id": call["id"], "user_id": "bob"}
    assert 0 < item["seconds_left"] <= 45
    assert ringing.signals == [TOKEN]
    # A late "stop" for a call that still rings is ignored.
    desktop_push.notify_call(call["id"], ringing=False)
    assert items()[0]["data"]["type"] == "incoming_call"
    ringing.invoke(
        "tdv_alice",
        "action",
        {"callId": call["id"], "action": "cancel", "revision": call["revision"]},
    )
    desktop_push.notify_call(call["id"], ringing=False)
    (item,) = items()
    assert item["data"]["type"] == "call_ended"
    # And a late "ring" cannot start it again.
    desktop_push.notify_call(call["id"], ringing=True)
    assert items()[0]["data"]["type"] == "call_ended"
