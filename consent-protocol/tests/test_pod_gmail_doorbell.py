"""Direct push identity and durable bounded Gmail history regression contracts."""

from __future__ import annotations

import base64
import json

import pytest

from api.routes.one import pod_gmail_push
from hushh_mcp.services import pod_gmail_doorbell as bell
from hushh_mcp.services.pod_wall import POD_WALL_NOT_FOUND_BODY
from hushh_mcp.services.user_gcp_backend import pod_service_account_id
from tests import pod_connector_harness as h

HOST = "one-pod-ha1-l6owner-123.us-central1.run.app"
PUSH_EMAIL = f"{pod_service_account_id(h.OWNER_HUSHH)}@owner-project.iam.gserviceaccount.com"


@pytest.fixture
def agent(monkeypatch, tmp_path):
    log, tokens, google = h.install(
        monkeypatch, tmp_path, connectors={"gmail": h.credential("gmail", h.SCOPES["gmail"])}
    )
    google.on("GET", f"{h.GMAIL}/profile", {"emailAddress": h.EMAIL, "historyId": "100"})
    monkeypatch.setenv("POD_GMAIL_TOPIC", "projects/oauth-project/topics/one-mail-ha1-l6owner")
    monkeypatch.setenv("POD_GMAIL_PUSH_SERVICE_ACCOUNT", PUSH_EMAIL)
    monkeypatch.setenv("POD_GMAIL_PUSH_AUDIENCE", f"https://{HOST}")
    monkeypatch.setenv(
        "POD_GMAIL_PUSH_SUBSCRIPTION",
        "projects/owner-project/subscriptions/one-mail-ha1-l6owner-sub",
    )
    import os

    from hushh_mcp.services.pod_gmail_push_config import notification_config_generation

    monkeypatch.setenv(
        "POD_GMAIL_CONFIG_GENERATION", notification_config_generation(dict(os.environ))
    )
    seen: list[list[str]] = []

    async def listener(ids: list[str]) -> None:
        seen.append(ids)

    monkeypatch.setattr(bell, "_LISTENERS", [listener])
    yield log, tokens, google, seen
    h.uninstall()


async def _baseline(doorbell):
    await doorbell.stored_point()
    await doorbell._store(100, h.EMAIL)


def _push(data: str) -> dict:
    return {
        "subscription": "projects/owner-project/subscriptions/one-mail-ha1-l6owner-sub",
        "message": {"data": base64.b64encode(data.encode()).decode(), "messageId": "1"},
    }


def _verifier(email: str = PUSH_EMAIL, audience: str = f"https://{HOST}"):
    def verify(token: str, candidate: str) -> dict:
        if token != "oidc" or candidate != audience:
            raise ValueError("bad token")
        return {"email": email, "email_verified": True}

    return verify


async def test_a_ring_lists_history_from_the_stored_point_and_dedupes(agent):
    _log, tokens, google, seen = agent
    google.on(
        "GET",
        f"{h.GMAIL}/history",
        {
            "historyId": "130",
            "history": [{"messagesAdded": [{"message": {"id": "n1"}}, {"message": {"id": "n2"}}]}],
        },
    )
    doorbell = bell.PodGmailDoorbell()
    await _baseline(doorbell)

    armed = await doorbell.ring({"emailAddress": h.EMAIL, "historyId": "100"})
    processed = await doorbell.ring({"emailAddress": h.EMAIL, "historyId": "120"})
    duplicate = await doorbell.ring({"emailAddress": h.EMAIL, "historyId": "110"})

    assert [armed["status"], processed["status"], duplicate["status"]] == [
        "duplicate",
        "queued_for_owner_read",
        "duplicate",
    ]
    assert seen == [["n1", "n2"]]
    (history,) = google.calls("GET", f"{h.GMAIL}/history")
    assert h.query(history)["startHistoryId"] == ["100"]
    assert (await doorbell.stored_point())["historyId"] == "130"
    assert set(tokens.asks) == {("gmail", "read")}


async def test_a_ring_for_another_mailbox_is_ignored(agent):
    _log, _tokens, google, seen = agent
    result = await bell.PodGmailDoorbell().ring(
        {"emailAddress": "someone@else.com", "historyId": "500"}
    )
    assert result["status"] == "ignored" and seen == []
    assert google.calls("GET", f"{h.GMAIL}/history") == []


async def test_expired_history_requires_recovery_without_silent_cursor_advance(agent):
    _log, _tokens, google, _seen = agent
    google.on("GET", f"{h.GMAIL}/history", {"error": "gone"}, status=404)
    doorbell = bell.PodGmailDoorbell()
    await _baseline(doorbell)
    await doorbell.ring({"emailAddress": h.EMAIL, "historyId": "100"})
    with pytest.raises(bell.GmailDoorbellUnavailable, match="HISTORY_GAP_REQUIRES_RECOVERY"):
        await doorbell.ring({"emailAddress": h.EMAIL, "historyId": "900"})
    point = await doorbell.stored_point()
    assert point["historyId"] == "100" and point["pending"]["target"] == "900"


async def test_renew_watch_arms_the_owners_own_topic(agent):
    _log, _tokens, google, _seen = agent
    google.on("POST", f"{h.GMAIL}/watch", {"historyId": "77", "expiration": "1760000000000"})
    result = await bell.PodGmailDoorbell().renew_watch()
    assert result["status"] == "watching"
    (watch,) = google.calls("POST", f"{h.GMAIL}/watch")
    assert h.body(watch)["topicName"] == "projects/oauth-project/topics/one-mail-ha1-l6owner"


async def test_first_watch_cannot_bind_an_old_profile_to_a_reconnected_account(agent):
    from dataclasses import replace

    from hushh_mcp.services import pod_connector_credentials as credentials

    _log, _tokens, google, _seen = agent
    original = credentials.active_connector_credential("gmail")
    google.on("POST", f"{h.GMAIL}/watch", {"historyId": "77", "expiration": "1760000000000"})

    def rotated_profile(_request):
        credentials.set_active_connector_credentials(
            {"gmail": replace(original, account_subject="different-google-account")}
        )
        return {"emailAddress": h.EMAIL, "historyId": "100"}

    google.on("GET", f"{h.GMAIL}/profile", rotated_profile)
    doorbell = bell.PodGmailDoorbell()
    with pytest.raises(ValueError, match="MAILBOX_CHANGED_REQUIRES_RECOVERY"):
        await doorbell.renew_watch()
    assert await doorbell.stored_point() is None


async def test_empty_mailbox_checkpoint_refuses_a_new_subject_even_with_lower_cursor(agent):
    from dataclasses import replace

    from hushh_mcp.services import pod_connector_credentials as credentials

    _log, _tokens, google, _seen = agent
    doorbell = bell.PodGmailDoorbell()
    await _baseline(doorbell)
    original = credentials.active_connector_credential("gmail")
    credentials.set_active_connector_credentials(
        {"gmail": replace(original, account_subject="different-google-account")}
    )
    with pytest.raises(bell.GmailDoorbellUnavailable, match="MAILBOX_CHANGED_REQUIRES_RECOVERY"):
        await doorbell.ring({"emailAddress": h.EMAIL, "historyId": "90"})
    assert not google.calls("GET", f"{h.GMAIL}/history")
    credentials.set_active_connector_credentials({"gmail": original})
    assert (await doorbell.ring({"emailAddress": h.EMAIL, "historyId": "90"}))[
        "status"
    ] == "duplicate"


async def test_the_push_door_admits_only_this_agents_own_identity_and_url(agent, monkeypatch):
    calls: list[str] = []

    class _Bell:
        async def renew_watch(self) -> dict:
            calls.append("renew")
            return {"status": "watching"}

        async def ring(self, message: dict) -> dict:
            calls.append(message["historyId"])
            return {"status": "processed"}

    async def push(verifier, body=None, host=HOST):
        return await pod_gmail_push.run_gmail_push(
            authorization="Bearer oidc",
            host=host,
            body=body or _push(json.dumps({"emailAddress": h.EMAIL, "historyId": "5"})),
            doorbell=_Bell(),
            verifier=verifier,
        )

    ok = await push(_verifier())
    renew = await push(_verifier(), body=_push("renew-watch"))
    wrong_email = await push(_verifier(email="attacker@evil.iam.gserviceaccount.com"))
    wrong_audience = await push(_verifier(audience="https://hub.example"), host=HOST)
    tick_audience = await push(_verifier(audience="https://tick.example"), host="tick.example")

    assert (ok.status_code, renew.status_code) == (204, 204)
    for refused in (wrong_email, wrong_audience, tick_audience):
        assert refused.status_code == 404 and refused.body == POD_WALL_NOT_FOUND_BODY
    assert calls == ["5", "renew"], "only verified deliveries reach the doorbell"


async def test_azure_owner_uses_the_same_direct_verified_push(agent, monkeypatch):
    monkeypatch.delenv("HUSSH_POD_KMS_KEY")
    monkeypatch.setenv("HUSSH_POD_KEY_VAULT_KEY", "https://vault/keys/k/1")

    class _Bell:
        async def ring(self, message):
            return {"status": "processed"}

    response = await pod_gmail_push.run_gmail_push(
        authorization="Bearer oidc",
        host=HOST,
        body=_push('{"emailAddress":"owner@example.com","historyId":"100"}'),
        verifier=_verifier(),
        doorbell=_Bell(),
    )
    assert response.status_code == 204


async def test_provider_failure_requests_redelivery(agent):
    class _Down:
        async def ring(self, message: dict) -> dict:
            raise bell.GmailDoorbellUnavailable("PROVIDER_UNREACHABLE")

    response = await pod_gmail_push.run_gmail_push(
        authorization="Bearer oidc",
        host=HOST,
        body=_push(json.dumps({"emailAddress": h.EMAIL, "historyId": "9"})),
        doorbell=_Down(),
        verifier=_verifier(),
    )
    assert response.status_code == 503


def test_push_bodies_decode_to_a_notification_renew_or_nothing():
    assert bell.decode_push(_push("renew-watch")) == bell.RENEW_WATCH
    assert bell.decode_push(_push('{"historyId": "1"}')) == {"historyId": "1"}
    assert bell.decode_push({"message": {"data": "%%%"}}) is None
    assert bell.decode_push(None) is None


async def test_neither_owner_cloud_starts_a_polling_fallback(agent, monkeypatch):
    assert bell.start_mail_poller() is None, "a Google agent is pushed, never polled"
    monkeypatch.delenv("HUSSH_POD_KMS_KEY")
    monkeypatch.setenv("HUSSH_POD_KEY_VAULT_KEY", "https://vault/keys/k/1")

    assert bell.start_mail_poller() is None


async def test_failed_listener_replays_durable_batch_after_restart(agent, monkeypatch):
    log, _tokens, google, seen = agent
    google.on(
        "GET",
        f"{h.GMAIL}/history",
        {"historyId": "130", "history": [{"messagesAdded": [{"message": {"id": "n1"}}]}]},
    )
    doorbell = bell.PodGmailDoorbell()
    await _baseline(doorbell)
    await doorbell.ring({"emailAddress": h.EMAIL, "historyId": "100"})

    async def down(ids):
        assert (await bell.PodGmailDoorbell().stored_point())["pending"]["batch"]["ids"] == ids
        raise RuntimeError("sink unavailable")

    monkeypatch.setattr(bell, "_LISTENERS", [down])
    with pytest.raises(RuntimeError):
        await doorbell.ring({"emailAddress": h.EMAIL, "historyId": "120"})
    assert (await doorbell.stored_point())["historyId"] == "100"

    async def recovered(ids):
        seen.append(ids)

    monkeypatch.setattr(bell, "_LISTENERS", [recovered])
    restarted = bell.PodGmailDoorbell()
    assert (await restarted.ring({"emailAddress": h.EMAIL, "historyId": "120"}))[
        "status"
    ] == "queued_for_owner_read"
    assert seen == [["n1"]] and len(google.calls("GET", f"{h.GMAIL}/history")) == 1
    assert (await restarted.stored_point())["historyId"] == "130"


async def test_default_consumer_retains_identifiers_across_restart_and_renewal(agent, monkeypatch):
    _log, _tokens, google, _seen = agent
    google.on(
        "GET",
        f"{h.GMAIL}/history",
        {"historyId": "130", "history": [{"messagesAdded": [{"message": {"id": "n1"}}]}]},
    )
    monkeypatch.setattr(bell, "_LISTENERS", [])
    doorbell = bell.PodGmailDoorbell()
    await _baseline(doorbell)
    result = await doorbell.ring({"emailAddress": h.EMAIL, "historyId": "120"})
    assert result["status"] == "queued_for_owner_read"
    restarted = bell.PodGmailDoorbell()
    point = await restarted.stored_point()
    assert point["historyId"] == "130"
    assert point["work"]["messageIds"] == ["n1"]
    google.on("POST", f"{h.GMAIL}/watch", {"historyId": "130", "expiration": "1760000000000"})
    await restarted.renew_watch()
    assert (await restarted.queued_work())["messageIds"] == ["n1"]
    assert (await restarted.notification_status())["queuedCount"] == 1


async def test_full_owner_backlog_or_changed_grant_never_skips_notifications(agent, monkeypatch):
    from hushh_mcp.services import pod_connector_credentials as credentials
    from hushh_mcp.services import pod_gmail_work

    _log, _tokens, google, _seen = agent
    monkeypatch.setattr(bell, "_LISTENERS", [])
    monkeypatch.setattr(pod_gmail_work, "MAX_PENDING_MESSAGES", 1)
    google.on(
        "GET",
        f"{h.GMAIL}/history",
        {
            "historyId": "130",
            "history": [
                {
                    "messagesAdded": [
                        {"message": {"id": "n1"}},
                        {"message": {"id": "n2"}},
                    ]
                }
            ],
        },
    )
    doorbell = bell.PodGmailDoorbell()
    await _baseline(doorbell)
    with pytest.raises(ValueError, match="OWNER_READ_BACKLOG_FULL"):
        await doorbell.ring({"emailAddress": h.EMAIL, "historyId": "120"})
    point = await doorbell.stored_point()
    assert point["historyId"] == "100" and point["pending"]["batch"]["ids"] == ["n1", "n2"]
    from dataclasses import replace

    original = credentials.active_connector_credential("gmail")
    credentials.set_active_connector_credentials(
        {"gmail": replace(original, account_subject="new-account-same-email")}
    )
    with pytest.raises(
        (ValueError, bell.GmailDoorbellUnavailable), match="MAILBOX_CHANGED_REQUIRES_RECOVERY"
    ):
        await doorbell.ring({"emailAddress": h.EMAIL, "historyId": "120"})
    assert (await doorbell.stored_point())["historyId"] == "100"
    credentials.set_active_connector_credentials({"gmail": original})
    monkeypatch.setattr(pod_gmail_work, "MAX_PENDING_MESSAGES", 1000)
    await doorbell.ring({"emailAddress": h.EMAIL, "historyId": "120"})
    delivery = await doorbell.queued_work()
    credentials.set_active_connector_credentials(
        {
            "gmail": h.credential(
                "gmail",
                h.SCOPES["gmail"],
                credential_id="99999999-2222-4333-8444-555555555555",
            )
        }
    )
    with pytest.raises(ValueError, match="MAILBOX_CHANGED_REQUIRES_RECOVERY"):
        await doorbell.acknowledge_read(delivery, ("n1",))
    assert (await doorbell.stored_point())["work"]["messageIds"] == ["n1", "n2"]


async def test_standby_and_lost_incarnation_refuse_before_watch_or_notification_io(
    agent, monkeypatch
):
    from hushh_mcp.services import pod_role

    _log, _tokens, google, _seen = agent

    async def standby():
        raise pod_role.PodRoleRefused(pod_role.CODE_STANDBY, "standby")

    with monkeypatch.context() as local:
        local.setattr(pod_role, "require_serving_role", standby)
        with pytest.raises(pod_role.PodRoleRefused):
            await bell.PodGmailDoorbell().renew_watch()
    with monkeypatch.context() as local:
        local.setattr(
            "hushh_mcp.services.pod_session_authority.active_session_authority", lambda: None
        )
        with pytest.raises(bell.GmailDoorbellUnavailable, match="POD_AUTHORITY_UNAVAILABLE"):
            await bell.PodGmailDoorbell().ring({"emailAddress": h.EMAIL, "historyId": "120"})
    assert not google.requests


async def test_pagination_checkpoints_without_advancing_global_cursor(agent, monkeypatch):
    _log, _tokens, google, seen = agent

    def page(request):
        index = int(h.query(request).get("pageToken", ["0"])[0])
        body = {
            "historyId": "900",
            "history": [{"messagesAdded": [{"message": {"id": f"n{index}"}}]}],
        }
        if index < 6:
            body["nextPageToken"] = str(index + 1)
        return body

    google.on("GET", f"{h.GMAIL}/history", page)
    doorbell = bell.PodGmailDoorbell()
    await _baseline(doorbell)
    await doorbell.ring({"emailAddress": h.EMAIL, "historyId": "100"})
    first = await doorbell.ring({"emailAddress": h.EMAIL, "historyId": "800"})
    point = await doorbell.stored_point()
    assert first["status"] == "pending" and point["historyId"] == "100"
    assert point["pending"]["page"] == "5"
    restarted = bell.PodGmailDoorbell()
    assert (await restarted.ring({"emailAddress": h.EMAIL, "historyId": "850"}))[
        "status"
    ] == "queued_for_owner_read"
    assert (await restarted.stored_point())["historyId"] == "900"
    assert seen == [[f"n{i}"] for i in range(7)]


async def test_push_pending_or_unbound_subscription_never_false_acks(agent):
    class _Bell:
        async def ring(self, message):
            return {"status": "pending"}

    body = _push('{"emailAddress":"owner@example.com","historyId":"100"}')
    pending = await pod_gmail_push.run_gmail_push(
        authorization="Bearer oidc",
        host="attacker.example",
        body=body,
        verifier=_verifier(),
        doorbell=_Bell(),
    )
    assert pending.status_code == 503
    body["subscription"] = "projects/other/subscriptions/other"
    refused = await pod_gmail_push.run_gmail_push(
        authorization="Bearer oidc", host=HOST, body=body, verifier=_verifier(), doorbell=_Bell()
    )
    assert refused.status_code == 404


async def test_missing_baseline_never_silently_skips_a_notification(agent):
    doorbell = bell.PodGmailDoorbell()
    with pytest.raises(bell.GmailDoorbellUnavailable, match="WATCH_BASELINE_REQUIRED"):
        await doorbell.ring({"emailAddress": h.EMAIL, "historyId": "120"})
    assert await doorbell.stored_point() is None


async def test_concurrent_commit_cannot_advance_a_listener_snapshot(agent, monkeypatch):
    from hushh_mcp.services.pod_commit_log import PodLogConflict

    log, _tokens, google, _seen = agent
    google.on(
        "GET",
        f"{h.GMAIL}/history",
        {"historyId": "130", "history": [{"messagesAdded": [{"message": {"id": "n1"}}]}]},
    )
    doorbell = bell.PodGmailDoorbell()
    await _baseline(doorbell)

    async def concurrent(ids):
        await log.append("other_owner_job", {"status": "queued"})
        await doorbell.notification_status()  # a concurrent reader refreshes the projection

    monkeypatch.setattr(bell, "_LISTENERS", [concurrent])
    with pytest.raises(PodLogConflict):
        await doorbell.ring({"emailAddress": h.EMAIL, "historyId": "120"})
    point = await doorbell.stored_point()
    assert point["historyId"] == "100" and point["pending"]["batch"]["ids"] == ["n1"]


async def test_watch_renewal_is_daily_durable_and_config_revision_bound(agent, monkeypatch):
    _log, _tokens, google, _seen = agent
    google.on("POST", f"{h.GMAIL}/watch", {"historyId": "100", "expiration": "1760000000000"})
    now = [100000.0]
    doorbell = bell.PodGmailDoorbell(clock=lambda: now[0])
    assert (await doorbell.renew_if_due())["status"] == "watching"
    restarted = bell.PodGmailDoorbell(clock=lambda: now[0])
    assert (await restarted.renew_if_due())["status"] == "watch_current"
    monkeypatch.setenv("POD_GMAIL_CONFIG_GENERATION", "next-config")
    assert (await restarted.renew_if_due())["status"] == "watching"
    now[0] += 86400
    assert (await restarted.renew_if_due())["status"] == "watching"
    assert len(google.calls("POST", f"{h.GMAIL}/watch")) == 3
    assert (await restarted.stored_point())["historyId"] == "100"


async def test_unconfigured_watch_does_not_replay_private_history(agent, monkeypatch):
    monkeypatch.delenv("POD_GMAIL_TOPIC")

    def unavailable_store():
        raise AssertionError("An unconfigured watch must not open private history")

    doorbell = bell.PodGmailDoorbell(log_resolver=unavailable_store)
    assert await doorbell.renew_if_due() == {"status": "not_configured"}
    monkeypatch.setenv("POD_GMAIL_TOPIC", "projects/oauth-project/topics/one-mail-owner")
    with pytest.raises(AssertionError, match="must not open private history"):
        await doorbell.renew_if_due()


async def test_incomplete_authority_generation_refuses_before_dispatch(agent, monkeypatch):
    monkeypatch.setenv("POD_GMAIL_PUSH_AUDIENCE", "https://different.example")
    response = await pod_gmail_push.run_gmail_push(
        authorization="Bearer oidc", host=HOST, body=_push("renew-watch"), verifier=_verifier()
    )
    assert response.status_code == 404


async def test_all_mail_watch_excludes_spam_trash_draft_and_rolls_back_via_kill_switch(
    agent, monkeypatch
):
    _log, _tokens, google, seen = agent
    google.on("POST", f"{h.GMAIL}/watch", {"historyId": "200", "expiration": "1890000000000"})
    google.on(
        "GET",
        f"{h.GMAIL}/history",
        {
            "historyId": "215",
            "history": [
                {
                    "messagesAdded": [
                        {"message": {"id": "archived-receipt", "labelIds": ["CATEGORY_PURCHASES"]}},
                        {"message": {"id": "spam-msg", "labelIds": ["SPAM"]}},
                        {"message": {"id": "trash-msg", "labelIds": ["TRASH"]}},
                        {"message": {"id": "draft-msg", "labelIds": ["DRAFT"]}},
                    ]
                }
            ],
        },
    )

    # Default enabled: watch excludes SPAM/TRASH/DRAFT and history omits INBOX filter.
    monkeypatch.delenv("POD_GMAIL_WATCH_ALL_MAIL_ENABLED", raising=False)
    doorbell = bell.PodGmailDoorbell(clock=lambda: 1700000000.0)
    res = await doorbell.renew_watch()
    assert res["status"] == "watching" and res["watch_scope"] == "all_mail"
    watch_body = h.body(google.calls("POST", f"{h.GMAIL}/watch")[-1])
    assert watch_body["labelFilterAction"] == "exclude"
    assert watch_body["labelIds"] == ["SPAM", "TRASH", "DRAFT"]

    await doorbell.ring({"emailAddress": h.EMAIL, "historyId": "215"})
    hist_query = h.query(google.calls("GET", f"{h.GMAIL}/history")[-1])
    assert "labelId" not in hist_query
    assert seen == [["archived-receipt"]]

    # Instant rollback via POD_GMAIL_WATCH_ALL_MAIL_ENABLED=false -> INBOX INCLUDE.
    monkeypatch.setenv("POD_GMAIL_WATCH_ALL_MAIL_ENABLED", "false")
    res_inbox = await doorbell.renew_if_due()
    assert res_inbox["status"] == "watching" and res_inbox["watch_scope"] == "inbox"
    rollback_body = h.body(google.calls("POST", f"{h.GMAIL}/watch")[-1])
    assert rollback_body["labelIds"] == ["INBOX"]
    assert rollback_body["labelFilterBehavior"] == "INCLUDE"


async def test_multi_account_doorbell_isolation_and_content_free_sync_hint(agent):
    from dataclasses import replace

    from hushh_mcp.services import pod_connector_credentials as credentials
    from hushh_mcp.services.pod_mail_accounts import public_account_id

    _log, _tokens, google, _seen = agent
    first = credentials.active_connector_credential("gmail")
    second_acct = "b" * 32
    second = replace(
        first,
        account_id=second_acct,
        account_subject="second-google-sub",
        credential_id="22222222-2222-4333-8444-555555555555",
        account_email="second@example.com",
    )
    credentials.set_active_connector_credentials({"gmail": first, f"gmail:{second_acct}": second})
    google.on("POST", f"{h.GMAIL}/watch", {"historyId": "300", "expiration": "1890000000000"})

    doorbell = bell.PodGmailDoorbell(clock=lambda: 1700000000.0)
    await doorbell.renew_watch()
    google.on(
        "GET", f"{h.GMAIL}/profile", {"emailAddress": "second@example.com", "historyId": "500"}
    )
    google.on("POST", f"{h.GMAIL}/watch", {"historyId": "500", "expiration": "1890000000000"})
    await doorbell.renew_watch(account_id=second_acct)
    google.on(
        "GET",
        f"{h.GMAIL}/history",
        {"historyId": "520", "history": [{"messagesAdded": [{"message": {"id": "sec-m1"}}]}]},
    )
    await doorbell.ring({"emailAddress": "second@example.com", "historyId": "520"})

    first_hint = await doorbell.get_receipt_sync_hint(public_account_id(first), first.credential_id)
    second_hint = await doorbell.get_receipt_sync_hint(second_acct, second.credential_id)
    assert first_hint == {
        "pending_count": 0,
        "latest_history_id": "300",
        "watch_active": True,
        "watch_expires_ms": 1890000000000,
        "recovery_required": False,
        "watch_scope": "all_mail",
    }
    assert second_hint == {
        "pending_count": 1,
        "latest_history_id": "520",
        "watch_active": True,
        "watch_expires_ms": 1890000000000,
        "recovery_required": False,
        "watch_scope": "all_mail",
    }
    serialized = json.dumps({"first": first_hint, "second": second_hint})
    assert "second@example.com" not in serialized and "sec-m1" not in serialized

    google.on("GET", f"{h.GMAIL}/profile", {"emailAddress": h.EMAIL, "historyId": "330"})
    google.on(
        "GET",
        f"{h.GMAIL}/history",
        {"historyId": "330", "history": [{"messagesAdded": [{"message": {"id": "first-m1"}}]}]},
    )
    await doorbell.ring({"emailAddress": h.EMAIL, "historyId": "330"})
    a = await doorbell.queued_work()
    b = await doorbell.queued_work(account_id=second_acct)
    assert a["messageIds"] == ["first-m1"] and b["messageIds"] == ["sec-m1"]
    with pytest.raises(ValueError, match="MAILBOX_CHANGED"):
        await doorbell.acknowledge_read(b, ("sec-m1",))
    await doorbell.acknowledge_read(b, ("sec-m1",), account_id=second_acct)
    assert await doorbell.queued_work(account_id=second_acct) is None
    assert await doorbell.queued_work() == a
    await doorbell.acknowledge_read(a, ("first-m1",))
    assert await doorbell.queued_work() is None


async def test_expired_watch_404_recovery_pending_binding_disconnected_ring_and_multi_renew(
    agent, monkeypatch
):
    from dataclasses import replace

    from hushh_mcp.services import pod_connector_credentials as credentials
    from hushh_mcp.services.pod_mail_accounts import public_account_id

    _log, _tokens, google, _seen = agent
    first = credentials.active_connector_credential("gmail")
    second_acct = "b" * 32
    second = replace(
        first,
        account_id=second_acct,
        account_subject="second-google-sub",
        credential_id="22222222-2222-4333-8444-555555555555",
        account_email="second@example.com",
    )
    # Disconnected stale credential sharing second's email must be skipped in ring().
    stale_acct = "c" * 32
    stale_disconnected = replace(
        second,
        account_id=stale_acct,
        credential_id="33333333-2222-4333-8444-555555555555",
        status=credentials.STATUS_NEEDS_REAUTH,
    )
    credentials.set_active_connector_credentials(
        {
            "gmail": first,
            f"gmail:{stale_acct}": stale_disconnected,
            f"gmail:{second_acct}": second,
        }
    )

    profile_seq = iter(
        [
            {"emailAddress": h.EMAIL, "historyId": "100"},
            {"emailAddress": "second@example.com", "historyId": "500"},
            {"emailAddress": "second@example.com", "historyId": "500"},
            {"emailAddress": h.EMAIL, "historyId": "100"},
            {"emailAddress": h.EMAIL, "historyId": "100"},
        ]
    )
    google.on("GET", f"{h.GMAIL}/profile", lambda _req: next(profile_seq))
    google.on("POST", f"{h.GMAIL}/watch", {"historyId": "100", "expiration": "1700000050000"})

    # Multi-account renew_if_due renews BOTH connected accounts (skips disconnected stale_acct).
    now = [1700000000.0]
    doorbell = bell.PodGmailDoorbell(clock=lambda: now[0])
    renewed = await doorbell.renew_if_due()
    assert renewed["status"] == "watching" and renewed["accounts"] == 2
    assert len(google.calls("POST", f"{h.GMAIL}/watch")) == 2

    # Expired watch (now_ms >= watchExpiresMs) -> watch_active is False.
    now[0] = 1700000100.0
    expired_hint = await doorbell.get_receipt_sync_hint(
        public_account_id(first), first.credential_id
    )
    assert expired_hint["watch_active"] is False

    # ring() skips stale_disconnected and routes to connected second_acct, preserving pending["binding"]
    # when target > newest!
    google.on(
        "GET",
        f"{h.GMAIL}/history",
        {"historyId": "510", "history": [{"messagesAdded": [{"message": {"id": "m-sec"}}]}]},
    )
    ring_res = await doorbell.ring({"emailAddress": "second@example.com", "historyId": "550"})
    assert ring_res["status"] == "pending"
    sec_point = await doorbell.stored_point(account_id=second_acct)
    assert sec_point is not None
    assert sec_point["pending"]["target"] == "550"
    assert sec_point["pending"]["binding"]["credentialId"] == second.credential_id

    # 404 history gap marks recovery_required=True in get_receipt_sync_hint.
    google.on("GET", f"{h.GMAIL}/history", {"error": "gone"}, status=404)
    with pytest.raises(bell.GmailDoorbellUnavailable, match="HISTORY_GAP_REQUIRES_RECOVERY"):
        await doorbell.ring({"emailAddress": h.EMAIL, "historyId": "900"})
    gap_hint = await doorbell.get_receipt_sync_hint(public_account_id(first), first.credential_id)
    assert gap_hint["recovery_required"] is True

    # RENEW_WATCH push uses renew_all_watches to cover all connected accounts.
    before_watches = len(google.calls("POST", f"{h.GMAIL}/watch"))
    push_resp = await pod_gmail_push.run_gmail_push(
        authorization="Bearer oidc",
        host=HOST,
        body=_push("renew-watch"),
        doorbell=doorbell,
        verifier=_verifier(),
    )
    assert push_resp.status_code == 204
    assert len(google.calls("POST", f"{h.GMAIL}/watch")) == before_watches + 2


async def test_reconnect_forgets_old_grant_work_and_replays_only_unfinished_history(agent):
    from dataclasses import replace

    from hushh_mcp.services import pod_connector_credentials as credentials

    _log, _tokens, google, _seen = agent
    doorbell = bell.PodGmailDoorbell(clock=lambda: 1700000000.0)
    google.on("POST", f"{h.GMAIL}/watch", {"historyId": "100", "expiration": "1890000000000"})
    await doorbell.renew_watch()
    google.on(
        "GET",
        f"{h.GMAIL}/history",
        {"historyId": "120", "history": [{"messagesAdded": [{"message": {"id": "stale"}}]}]},
    )
    await doorbell.ring({"emailAddress": h.EMAIL, "historyId": "150"})
    old = await doorbell.queued_work()
    assert old["messageIds"] == ["stale"] and (await doorbell.stored_point())["pending"]
    original = credentials.active_connector_credential("gmail")
    rotated = replace(
        original,
        credential_id="99999999-2222-4333-8444-555555555555",
        gmail_mailbox_lineage=original.gmail_mailbox_id,
    )
    credentials.set_active_connector_credentials({"gmail": rotated})
    assert (await doorbell.renew_if_due())["status"] == "watching"
    point = await doorbell.stored_point()
    assert point["historyId"] == "120" and not point["pending"] and not point["work"]
    assert point["credentialId"] == rotated.credential_id
    google.on(
        "GET",
        f"{h.GMAIL}/history",
        {"historyId": "160", "history": [{"messagesAdded": [{"message": {"id": "new"}}]}]},
    )
    await doorbell.ring({"emailAddress": h.EMAIL, "historyId": "160"})
    with pytest.raises(ValueError, match="MAILBOX_CHANGED"):
        await doorbell.acknowledge_read(old, ("new",))
    current = await doorbell.queued_work()
    assert current["messageIds"] == ["new"]
    await doorbell.acknowledge_read(current, ("new",))
    assert await doorbell.queued_work() is None


async def test_one_failing_watch_does_not_block_another_mailbox_catching_up(agent, monkeypatch):
    from unittest.mock import AsyncMock

    from api.routes.one import pod_maintenance

    doorbell = bell.PodGmailDoorbell()
    monkeypatch.setattr(
        "hushh_mcp.services.pod_owner_cloud.personal_sandbox_workspace_runtime", lambda: True
    )
    monkeypatch.setattr(bell, "_connected_gmail_slots", lambda: ["broken", "working"])
    monkeypatch.setattr(
        doorbell,
        "_renew_one_if_due",
        AsyncMock(
            side_effect=[
                bell.GmailDoorbellUnavailable("WATCH_REFUSED"),
                {"status": "watch_current"},
            ]
        ),
    )
    catch_up = AsyncMock(
        side_effect=[
            bell.GmailDoorbellUnavailable("PROFILE_UNAVAILABLE"),
            {"status": "queued_for_owner_read", "new": 1},
        ]
    )
    monkeypatch.setattr(doorbell, "catch_up", catch_up)
    assert (await pod_maintenance.gmail_notification_job(doorbell=doorbell))["status"] == "deferred"
    assert [call.kwargs["account_id"] for call in catch_up.await_args_list] == ["broken", "working"]


async def test_reused_watch_slot_starts_at_new_mailboxes_own_cursor(agent):
    from dataclasses import replace

    from hushh_mcp.services import pod_connector_credentials as credentials

    _log, _tokens, google, _seen = agent
    doorbell = bell.PodGmailDoorbell()
    await _baseline(doorbell)
    google.on(
        "GET",
        f"{h.GMAIL}/history",
        {"historyId": "120", "history": [{"messagesAdded": [{"message": {"id": "stale"}}]}]},
    )
    await doorbell.ring({"emailAddress": h.EMAIL, "historyId": "150"})
    original = credentials.active_connector_credential("gmail")
    replacement = replace(
        original,
        credential_id="99999999-2222-4333-8444-555555555555",
        account_subject="new-account",
    )
    credentials.set_active_connector_credentials({"gmail": replacement})
    google.on("GET", f"{h.GMAIL}/profile", {"emailAddress": "new@example.com", "historyId": "52"})
    google.on("POST", f"{h.GMAIL}/watch", {"historyId": "50", "expiration": "1890000000000"})
    await doorbell.renew_watch()
    point = await doorbell.stored_point()
    assert point["historyId"] == "50" and point["emailAddress"] == "new@example.com"
    assert point["credentialId"] == replacement.credential_id
    assert not point["pending"] and not point["work"]
