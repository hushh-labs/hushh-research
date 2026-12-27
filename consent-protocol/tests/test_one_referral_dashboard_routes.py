"""Referral dashboard wire and owner-admission contracts; no live database."""

# Load this route module directly: the One package initializer also imports
# unrelated model runtimes, which this owner-admission test does not exercise.
import importlib.util
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

spec = importlib.util.spec_from_file_location(
    "referral_routes_test", Path(__file__).resolve().parents[1] / "api/routes/one/referrals.py"
)
routes = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = routes
spec.loader.exec_module(routes)


@pytest.fixture
def app(monkeypatch):
    monkeypatch.setattr(routes, "get_scoring_period_policy", lambda: None)
    application = FastAPI()
    application.include_router(routes.router)
    return application


@pytest.mark.parametrize("path", ["points", "challenge", "milestones", "policy"])
def test_dashboard_reads_require_auth_before_storage(app, monkeypatch, path):
    read = Mock(side_effect=AssertionError("unauthenticated storage access"))
    monkeypatch.setattr(routes, "get_balances", read)
    monkeypatch.setattr(routes, "get_active_program_settings", read)
    response = TestClient(app).get(f"/api/one/referrals/{path}")
    assert response.status_code == 401
    read.assert_not_called()


def test_referral_stream_refuses_unhealthy_listener_before_opening(app, monkeypatch):
    app.dependency_overrides[routes.require_firebase_auth] = lambda: "verified-owner"
    monkeypatch.setattr(routes, "get_referral_listener_state", lambda: (False, 0))
    response = TestClient(app).get("/api/one/referrals/events")
    assert response.status_code == 503


@pytest.mark.asyncio
async def test_referral_stream_resyncs_after_subscribe_and_closes_on_listener_loss(monkeypatch):
    import asyncio

    from api import referral_listener as listener

    monkeypatch.setattr(listener, "_queues", {})
    monkeypatch.setattr(listener, "_queues_lock", asyncio.Lock())
    monkeypatch.setattr(listener, "_serving_loop", asyncio.get_running_loop())
    monkeypatch.setattr(listener, "_listener_active", True)
    monkeypatch.setattr(listener, "_listener_generation", 0)
    stream = routes._referral_event_stream(
        "verified-owner", SimpleNamespace(is_disconnected=AsyncMock(return_value=False))
    )
    assert (await anext(stream))["event"] == "ready"
    assert "verified-owner" in listener._queues
    # This second authenticated reread covers an update during connection setup.
    assert (await anext(stream))["event"] == "referral_changed"
    listener._set_listener_active(False)
    listener._set_listener_active(True)
    # The queued loss signal must not close a new subscriber after recovery.
    recovered = routes._referral_event_stream(
        "verified-owner", SimpleNamespace(is_disconnected=AsyncMock(return_value=False))
    )
    assert (await anext(recovered))["event"] == "ready"
    assert (await anext(recovered))["event"] == "referral_changed"
    await asyncio.sleep(0)
    queues = list(listener._queues["verified-owner"])
    old_queue = next(queue for queue in queues if not queue.empty())
    # Even if the bounded queue evicts its loss signal, generation detects it.
    for _ in range(listener._QUEUE_MAXSIZE):
        listener._push("verified-owner", {"reason": "changed"})
    assert all(item.get("listener_unavailable") is not True for item in old_queue._queue)
    with pytest.raises(StopAsyncIteration):
        await anext(stream)
    assert (await anext(recovered))["event"] == "referral_changed"
    await recovered.aclose()
    assert not listener._queues


def test_referral_rotation_requires_auth_and_uses_only_the_verified_owner(app, monkeypatch):
    rotate = Mock(return_value={})
    summary = Mock(return_value={"slug": "new-link", "link_open_count": 0, "qualified_count": 3})
    monkeypatch.setattr(routes, "rotate_referral_code", rotate)
    monkeypatch.setattr(routes, "get_referral_summary", summary)
    client = TestClient(app)
    assert client.post("/api/one/referrals/rotate", json={"slug": "old-link"}).status_code == 401
    rotate.assert_not_called()
    app.dependency_overrides[routes.require_firebase_auth] = lambda: "verified-owner"
    result = client.post(
        "/api/one/referrals/rotate?user_id=other-owner",
        json={"slug": "old-link", "user_id": "other-owner"},
    )
    assert result.status_code == 200
    assert result.json()["link_open_count"] == 0
    rotate.assert_called_once_with("verified-owner", expected_slug="old-link")
    summary.assert_called_once_with("verified-owner")


def test_referral_rotation_failure_does_not_claim_success(app, monkeypatch):
    app.dependency_overrides[routes.require_firebase_auth] = lambda: "verified-owner"
    monkeypatch.setattr(
        routes, "rotate_referral_code", Mock(side_effect=RuntimeError("storage failure"))
    )
    read = Mock()
    monkeypatch.setattr(routes, "get_referral_summary", read)
    response = TestClient(app).post("/api/one/referrals/rotate", json={"slug": "old-link"})
    assert response.status_code == 500
    assert response.json() == {"detail": {"code": "REFERRAL_ROTATE_FAILED"}}
    read.assert_not_called()


def test_points_use_verified_owner_not_query_parameter(app, monkeypatch):
    app.dependency_overrides[routes.require_firebase_auth] = lambda: "verified-owner"
    read = Mock(return_value={"points": 37, "coins": 20})
    monkeypatch.setattr(routes, "get_balances", read)
    response = TestClient(app).get("/api/one/referrals/points?user_id=other-owner")
    assert response.json() == {"points": 37, "coins": 20}
    read.assert_called_once_with("verified-owner")


def test_milestones_publish_active_catalogue_with_owner_progress(app, monkeypatch):
    app.dependency_overrides[routes.require_firebase_auth] = lambda: "verified-owner"
    catalogue = [{"milestone_key": "current", "threshold": 42, "reward": "Current reward"}]
    monkeypatch.setattr(
        routes, "get_active_program_settings", lambda: SimpleNamespace(milestones=catalogue)
    )
    read = Mock(return_value={"lifetime_qualified_count": 2, "earned": [], "next_milestone": None})
    monkeypatch.setattr(routes, "get_milestone_progress", read)
    response = TestClient(app).get("/api/one/referrals/milestones")
    assert response.json()["available_milestones"] == catalogue
    assert response.json()["lifetime_qualified_count"] == 2
    read.assert_called_once_with("verified-owner", settings_milestones=catalogue)


def test_challenge_without_schedule_never_invents_a_deadline(app, monkeypatch):
    app.dependency_overrides[routes.require_firebase_auth] = lambda: "verified-owner"
    monkeypatch.setattr(
        "hushh_mcp.services.one_referral_challenge_service.get_active_program_settings",
        lambda: SimpleNamespace(weekly_schedule={}),
    )
    response = TestClient(app).get("/api/one/referrals/challenge")
    assert response.json()["status"] == "not_configured"
    assert {
        k: response.json()[k] for k in ("active", "week_started_at", "cutoff_at", "timezone")
    } == {
        "active": False,
        "week_started_at": None,
        "cutoff_at": None,
        "timezone": None,
    }


def test_policy_reads_active_amounts_without_changing_settings(app, monkeypatch):
    app.dependency_overrides[routes.require_firebase_auth] = lambda: "verified-owner"
    settings = SimpleNamespace(
        version=2,
        points={"qualified_referral_points": 123},
        streak_rules={"run_length_days": 3, "bonus_points": 17},
        weekly_schedule={
            "timezone": "Asia/Kolkata",
            "cutoff_day_of_week": 1,
            "cutoff_time": "00:00:00",
        },
        feature_active=False,
        flash_windows=[],
    )
    read = Mock(return_value=settings)
    monkeypatch.setattr(routes, "get_active_program_settings", read)
    response = TestClient(app).get("/api/one/referrals/policy")
    assert response.status_code == 200
    assert response.json()["points"] == settings.points
    assert response.json()["streak_rules"] == settings.streak_rules
    assert response.json()["challenge_duration_days"] == 7
    assert response.json()["weekly_prizes_enabled"] is False
    read.assert_called_once_with()


def test_slow_referral_storage_runs_off_the_async_event_loop(app, monkeypatch):
    import asyncio
    from threading import get_ident

    event_loop_thread = None

    async def owner():
        nonlocal event_loop_thread
        event_loop_thread = get_ident()
        return "verified-owner"

    def storage_read(_owner):
        # A synchronous database wait must execute in FastAPI's worker pool.
        assert get_ident() != event_loop_thread
        with pytest.raises(RuntimeError, match="no running event loop"):
            asyncio.get_running_loop()
        return {"points": 37, "coins": 20}

    app.dependency_overrides[routes.require_firebase_auth] = owner
    monkeypatch.setattr(routes, "get_balances", storage_read)
    response = TestClient(app).get("/api/one/referrals/points")
    assert response.json() == {"points": 37, "coins": 20}


@pytest.mark.parametrize(
    "path,payload",
    [
        ("app-open", {}),
        ("activity", {"message_id": "11111111-1111-1111-1111-111111111111"}),
        ("rewards/claim", {"milestone_key": "voucher_10"}),
    ],
)
def test_mutations_require_auth_before_activity_or_claim_writes(app, monkeypatch, path, payload):
    write = Mock(side_effect=AssertionError("unauthenticated write"))
    for name in ("record_app_open", "reconcile_product_activity", "claim_milestone"):
        monkeypatch.setattr(routes, name, write)
    assert TestClient(app).post(f"/api/one/referrals/{path}", json=payload).status_code == 401
    write.assert_not_called()


def test_activity_rejects_client_awards_and_derives_its_owner(app, monkeypatch):
    app.dependency_overrides[routes.require_firebase_auth] = lambda: "verified-owner"
    write = Mock(return_value={"verified_events": 0, "qualification": {"status": "not_referred"}})
    monkeypatch.setattr(routes, "reconcile_product_activity", write)
    client = TestClient(app)
    message = "11111111-1111-1111-1111-111111111111"
    assert (
        client.post(
            "/api/one/referrals/activity",
            json={"message_id": message, "points": 100, "user_id": "other"},
        ).status_code
        == 422
    )
    write.assert_not_called()
    assert (
        client.post(
            "/api/one/referrals/activity?user_id=other", json={"message_id": message}
        ).status_code
        == 200
    )
    write.assert_called_once_with("verified-owner", message)


def test_presence_requires_auth_and_rejects_client_owners_durations_and_awards(app, monkeypatch):
    from hushh_mcp.services import one_referral_presence_service as presence

    write = Mock(return_value={"status": "not_referred", "credited_seconds": 0})
    monkeypatch.setattr(presence, "record_presence", write)
    client = TestClient(app)
    payload = {
        "client_session_id": "11111111-1111-1111-1111-111111111111",
        "sequence": 0,
        "foreground": True,
        "recent_interaction": False,
    }
    assert client.post("/api/one/referrals/presence", json=payload).status_code == 401
    app.dependency_overrides[routes.require_firebase_auth] = lambda: "verified-owner"
    for extra in (
        {"user_id": "other"},
        {"duration": 900},
        {"points": 10},
        {"sequence": True},
        {"sequence": -1},
        {"foreground": "true"},
        {"recent_interaction": 1},
    ):
        assert (
            client.post("/api/one/referrals/presence", json={**payload, **extra}).status_code == 422
        )
    write.assert_not_called()
    response = client.post("/api/one/referrals/presence?user_id=other", json=payload)
    assert response.status_code == 200
    assert response.headers["cache-control"] == "private, no-store"
    assert write.call_args.args == ("verified-owner",)
    assert write.call_args.kwargs["sequence"] == 0


@pytest.mark.parametrize("evidence", ["qualified_by_presence", "verified_completed_actions"])
def test_presence_reconciles_qualified_evidence_after_recording(app, monkeypatch, evidence):
    from hushh_mcp.services import one_referral_presence_service as presence
    from hushh_mcp.services import one_referral_service as service

    calls = []

    def record(uid, **_):
        calls.append(("record", uid))
        return {"status": "ready", evidence: True}

    def qualify(uid):
        calls.append(("qualify", uid))
        return {"status": "updated", "relationship_status": "qualified"}

    monkeypatch.setattr(presence, "record_presence", record)
    monkeypatch.setattr(service, "sync_referral_qualification_from_onboarding", qualify)
    app.dependency_overrides[routes.require_firebase_auth] = lambda: "verified-owner"
    response = TestClient(app).post(
        "/api/one/referrals/presence",
        json={
            "client_session_id": "11111111-1111-1111-1111-111111111111",
            "sequence": 1,
            "foreground": True,
            "recent_interaction": True,
        },
    )
    assert response.status_code == 200
    assert calls == [("record", "verified-owner"), ("qualify", "verified-owner")]


def test_active_period_rules_replace_legacy_amounts_without_rewriting_settings(app, monkeypatch):
    settings = SimpleNamespace(
        version=5,
        points={"agent_usage_points": 10, "pkm_daily_points": 15},
        streak_rules={"run_length_days": 3, "bonus_points": 15},
        weekly_schedule={},
        feature_active=False,
        flash_windows=[{"total_points": 200}],
    )
    period = {
        "period_id": "fresh",
        "starts_at": "2026-12-08T00:00:00+00:00",
        "points_per_completion": 10,
        "required_active_seconds": 900,
        "qualification_rule": "completed_activity_or_active_time",
    }
    monkeypatch.setattr(routes, "get_active_program_settings", lambda: settings)
    monkeypatch.setattr(routes, "get_scoring_period_policy", lambda: period)
    app.dependency_overrides[routes.require_firebase_auth] = lambda: "verified-owner"
    result = TestClient(app).get("/api/one/referrals/policy").json()
    assert result["scoring_period"] == period
    assert set(result["points"].values()) == {0}
    assert result["streak_rules"]["bonus_points"] == 0
    assert result["flash_bonus_enabled"] is False
    assert settings.points["pkm_daily_points"] == 15


def test_campaign_attribution_route_requires_auth_rejects_extra_fields_and_forwards_owner(
    app, monkeypatch
):
    write = Mock(return_value={"status": "bound"})
    monkeypatch.setattr(routes, "bind_campaign_attribution", write)
    client = TestClient(app)
    payload = {
        "utm_source": "instagram",
        "utm_medium": "bio",
        "utm_campaign": "launch",
        "referrer_host": "www.hussh.si",
        "landing_route": "/",
    }
    assert client.post("/api/one/referrals/attribution", json=payload).status_code == 401
    app.dependency_overrides[routes.require_firebase_auth] = lambda: "verified-owner"
    assert (
        client.post(
            "/api/one/referrals/attribution", json={**payload, "user_id": "other"}
        ).status_code
        == 422
    )
    write.assert_not_called()
    response = client.post("/api/one/referrals/attribution", json=payload)
    assert response.status_code == 200
    assert response.headers["cache-control"] == "private, no-store"
    assert response.json() == {"status": "bound"}
    assert write.call_args.args == ("verified-owner",)
    assert write.call_args.kwargs["utm_source"] == "instagram"
    assert write.call_args.kwargs["utm_campaign"] == "launch"
    assert write.call_args.kwargs["referrer_host"] == "www.hussh.si"
