"""Pin pod routes and authority; forbid control-plane and unrelated surfaces."""

from __future__ import annotations

import os
from typing import Any

import pytest

# The pod entrypoint validates HCT tokens on import paths that read the signing key.
os.environ.setdefault("APP_SIGNING_KEY", "test_secret_key_for_ci_only_32chars_min")
os.environ.setdefault("VAULT_DATA_KEY", "0" * 64)

pod_server: Any


@pytest.fixture(autouse=True)
def pod_runtime(monkeypatch):
    # Import in test scope: pod_server must not change shared collection mode.
    global pod_server
    monkeypatch.setenv("HUSSH_POD_MODE", "1")
    pod_server = pytest.importorskip("pod_server")


def _paths() -> set[str]:
    return {r.path for r in pod_server.app.routes if getattr(r, "path", None)}


def test_pod_mounts_the_agent_and_health_surface():
    paths = _paths()
    for expected in (
        "/health",
        "/health/ready",
        "/pod/info",
        "/api/one/a2a/card",
        "/api/one/a2a/message",
        "/api/one/agent-prompt",
    ):
        assert expected in paths, f"pod is missing its own surface: {expected}"


def test_pod_readiness_does_not_require_the_hub_database(monkeypatch):
    from fastapi.testclient import TestClient

    from api.routes import health as health_routes

    async def unavailable_pool():
        raise AssertionError("a private pod must not query the hub database")

    monkeypatch.setattr(health_routes, "get_pool", unavailable_pool)
    response = TestClient(pod_server.app).get("/health/ready")
    assert response.status_code == 200
    assert response.json() == {"status": "ready", "checks": {"pod_process": "ok"}}


@pytest.mark.parametrize(
    "forbidden_prefix",
    [
        "/api/consent",  # consent ISSUANCE — central control plane, never on a pod
        "/api/developer",
        "/api/account",
        "/api/iam",
        "/api/ria",
        "/api/one/email",
        "/api/one/marketplace",
        "/api/one/webauthn",  # login lives centrally
        "/api/one/connections",
        "/api/one/location",
        # The data-door broker READS a DB-backed specialist for a pod. A pod
        # holds no DB credential and must never proxy this to other pods.
        "/api/one/pod/specialist",
        # The Hub custody/capability broker holds regional KEK & STS minting authority.
        "/api/one/pod/custody",
    ],
)
def test_pod_does_not_mount_central_or_unrelated_surface(forbidden_prefix):
    leaked = [p for p in _paths() if p == forbidden_prefix or p.startswith(forbidden_prefix)]
    assert not leaked, f"pod leaked central/unrelated surface: {leaked}"


def test_pod_surface_stays_within_reviewed_routes():
    # Review authority-bearing additions explicitly. A route count can both
    # reject legitimate lifecycle endpoints and miss a forbidden replacement.
    allowed = (
        OWNER_REACHABLE_PATHS
        | QUEUE_REACHABLE_PATHS
        | {
            "/",
            "/.well-known/agent-card.json",
            "/api/app-config/review-mode",
            "/api/app-config/review-mode/session",
            "/api/one/a2a/card",
            "/api/one/a2a/message",
            "/api/one/agent-prompt",
            "/api/one/pod/calendar/booking/{operation}",
            "/api/one/pod/files/worker",
            "/api/one/pod/gmail/push",
            "/api/one/pod/live",
            "/api/one/pod/maintenance/tick",
            "/api/one/pod/upgrade/prepare",
            "/api/one/pod/upgrade/release",
            "/api/one/pod/upgrade/status",
            "/docs",
            "/docs/oauth2-redirect",
            "/health/capabilities",
            "/openapi.json",
            "/pod/diagnostics/model",
            "/pod/info",
            "/pod/migration/erasure/crypto-erase",
            "/pod/migration/erasure/crypto-erase/preflight",
            "/pod/migration/erasure/fence",
            "/pod/migration/erasure/memory/binding",
            "/pod/migration/erasure/memory/reconcile",
            "/pod/migration/export",
            "/pod/migration/import",
            "/pod/public-key",
            "/pod/tick",
            "/redoc",
        }
        | {f"/pod/sync/{verb}" for verb in ("head", "export", "import", "set-role")}
    )
    assert not (_paths() - allowed), "pod exposes an unreviewed route"


def test_pod_info_reports_pod_role():
    info = pod_server.pod_info()
    assert info["role"] == "sovereign-pod"
    assert "central" in info["controlPlane"]


def test_a_hub_outage_is_a_clean_503_not_a_raw_500():
    """A hub-backed dependency outage stays 503 without upstream error details.

    Owner-local reads do not use this dependency or its exception path.
    """
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from hushh_mcp.services.pod_hub_client import PodHubUnavailable

    handler = pod_server.app.exception_handlers.get(PodHubUnavailable)
    assert handler is not None, "pod_server must map a hub outage to a handled response"

    app = FastAPI()
    app.add_exception_handler(PodHubUnavailable, handler)

    @app.get("/boom")
    async def _boom():
        raise PodHubUnavailable("hub returned HTTP 401 for the prompt read")

    resp = TestClient(app, raise_server_exceptions=False).get("/boom")
    assert resp.status_code == 503
    assert resp.json() == {"detail": "hub unavailable"}
    # The failure reason must not leak upstream internals to the caller.
    assert "401" not in resp.text


# /pod/info must report mounted capabilities, not a hardcoded roster.


def test_the_mount_list_is_derived_from_the_app():
    import pod_server

    reported = pod_server.pod_info()["mounts"]
    actual = {str(getattr(r, "path", "")) for r in pod_server.app.routes}

    assert reported, "a pod that reports no surface is reporting a bug"
    assert set(reported) <= actual


def test_a_router_that_fails_to_mount_disappears_from_the_answer(monkeypatch):
    """Reported capabilities must track the mounted routes."""
    import pod_server

    # app.routes is a read-only property over app.router.routes: swap one level down.
    kept = [r for r in pod_server.app.routes if "/turn" not in str(getattr(r, "path", ""))]
    monkeypatch.setattr(pod_server.app.router, "routes", kept)

    assert not any(path.endswith("/turn") for path in pod_server.pod_info()["mounts"])


def test_the_health_route_is_always_reported():
    """Cloud Run's startup probe is pinned to /health. A pod that does not serve it
    cannot pass a deploy at all, so its absence here would mean the derivation is
    broken rather than that the pod is minimal."""
    import pod_server

    assert "/health" in pod_server.pod_info()["mounts"]


# Public ingress must preserve authenticated machine routes.


def _hub_identity(email="hub@example.iam.gserviceaccount.com", aud=None):
    def _verify(token: str, audience: str) -> dict:
        if aud is not None and audience != aud:
            raise ValueError("audience mismatch")
        return {"email": email, "email_verified": True, "aud": audience, "sub": "1"}

    return _verify


@pytest.fixture
def walled(monkeypatch):
    from api.middlewares import pod_ingress

    # Explicit topology avoids depending on pod_server import order.
    monkeypatch.setenv("HUSSH_POD_MODE", "1")
    monkeypatch.setenv("HUSSH_POD_HUB_CALLER_EMAILS", "hub@example.iam.gserviceaccount.com")
    monkeypatch.delenv("HUSSH_POD_TICK_ALLOWED_EMAILS", raising=False)
    monkeypatch.delenv("HUSSH_POD_TICK_AUDIENCE", raising=False)
    monkeypatch.setattr(pod_ingress, "identity_verifier", None)
    return pod_ingress


def test_machine_routes_answer_404_without_a_hub_identity(walled):
    from fastapi.testclient import TestClient

    client = TestClient(pod_server.app, raise_server_exceptions=False)
    for path in (
        "/pod/info",
        "/pod/public-key",
        "/docs",
        "/openapi.json",
        "/pod/tick",
        "/api/one/pod/maintenance/tick",
    ):
        response = client.get(path)
        assert response.status_code == 404, path
        assert response.json() == {"detail": "not found"}
    # ...and a wrong identity is the same 404, never an oracle.
    walled.identity_verifier = _hub_identity(email="stranger@example.invalid")
    assert client.get("/pod/info", headers={"Authorization": "Bearer t"}).status_code == 404


def test_upgrade_handoff_routes_stay_behind_the_machine_wall(walled):
    from fastapi.testclient import TestClient

    client = TestClient(pod_server.app, raise_server_exceptions=False)
    for method, path in (
        ("POST", "/api/one/pod/upgrade/prepare"),
        ("POST", "/api/one/pod/upgrade/release"),
        ("GET", "/api/one/pod/upgrade/status"),
    ):
        response = client.request(method, path, json={} if method == "POST" else None)
        assert response.status_code == 404, path
        assert response.json() == {"detail": "not found"}


def test_the_hub_identity_opens_the_wall_by_url_or_host_audience(walled, monkeypatch):
    from fastapi.testclient import TestClient

    client = TestClient(pod_server.app, raise_server_exceptions=False)
    for aud in ("http://testserver", "http://testserver/", "testserver", "https://testserver"):
        monkeypatch.setattr(walled, "identity_verifier", _hub_identity(aud=aud))
        response = client.get("/pod/info", headers={"Authorization": "Bearer hub-token"})
        assert response.status_code == 200, aud
        assert response.json()["role"] == "sovereign-pod"
    monkeypatch.setattr(
        walled, "identity_verifier", _hub_identity(aud="https://other-pod.a.run.app")
    )
    assert client.get("/pod/info", headers={"Authorization": "Bearer hub-token"}).status_code == 404


def test_the_tick_audience_is_accepted_when_configured(walled, monkeypatch):
    from fastapi.testclient import TestClient

    from api.routes.one import pod_maintenance
    from hushh_mcp.services import scheduler_identity

    monkeypatch.setenv("HUSSH_POD_TICK_AUDIENCE", "hussh-pod-tick:HA1")
    monkeypatch.setenv("HUSSH_POD_TICK_ALLOWED_EMAILS", "tick@example.iam.gserviceaccount.com")
    monkeypatch.setattr(
        walled,
        "identity_verifier",
        _hub_identity(email="tick@example.iam.gserviceaccount.com", aud="hussh-pod-tick:HA1"),
    )
    client = TestClient(pod_server.app, raise_server_exceptions=False)
    assert client.get("/pod/info", headers={"Authorization": "Bearer t"}).status_code == 200
    tick_identity = type("TickIdentity", (), {"email": "tick@example.iam.gserviceaccount.com"})()
    monkeypatch.setattr(scheduler_identity, "verify_scheduler_request", lambda **_: tick_identity)

    async def no_work():
        return {"outcome": "not_needed"}

    monkeypatch.setattr(pod_maintenance, "memory_bank_rebuild_job", no_work)
    monkeypatch.setattr(pod_maintenance, "gmail_notification_job", no_work)
    for path in ("/pod/tick", "/api/one/pod/maintenance/tick"):
        assert client.post(path).status_code == 404
        response = client.post(path, headers={"Authorization": "Bearer t"})
        assert response.status_code == 200
        assert response.json()["gmailNotifications"] == {"outcome": "not_needed"}
    monkeypatch.setattr(walled, "identity_verifier", _hub_identity(email="other@example.invalid"))
    assert (
        client.post(
            "/api/one/pod/maintenance/tick", headers={"Authorization": "Bearer t"}
        ).status_code
        == 404
    )


def test_the_app_surface_is_reachable_without_a_hub_identity(walled):
    from fastapi.testclient import TestClient

    client = TestClient(pod_server.app, raise_server_exceptions=False)
    assert client.get("/health").status_code == 200
    # No session -> the route's own refusal, not the wall's 404.
    assert client.get("/api/one/pod/status").status_code in {401, 403, 503}
    assert client.post("/api/one/pod/session/challenge", json={"subjectId": "x"}).status_code != 404


def test_exchange_prepare_requires_a_local_session_at_the_owner_ingress(walled, monkeypatch):
    from unittest.mock import Mock

    from fastapi.testclient import TestClient

    from api.routes.one import pod_information_exchange, pod_session
    from hushh_mcp.services.pod_session_authority import PodSessionAuthority

    monkeypatch.setenv("HUSSH_POD_TURN_ENABLED", "1")
    authority = PodSessionAuthority(
        store=Mock(), lease=Mock(), dek=b"A" * 32, pod_key_id="test", pod_public_key="test"
    )
    monkeypatch.setattr(pod_session, "authority_or_503", lambda: authority)
    dispatcher = Mock()
    monkeypatch.setattr(pod_information_exchange, "_dispatcher", dispatcher)
    client = TestClient(pod_server.app)
    path = "/api/one/pod/information-exchange/prepare"
    body = {"request_id": "test_request", "query": "files"}
    for headers in ({}, {"Authorization": "Bearer foreign"}):
        assert client.post(path, json=body, headers=headers).status_code == 401
    assert client.post(path + "/other", json=body).status_code == 404
    assert (
        client.post("/api/one/pod/information-exchange/envelopes/allow", json=body).status_code
        == 404
    )
    dispatcher.assert_not_called()


def test_pod_info_is_no_longer_unauthenticated(walled):
    """The one that mattered: the build tag `dev-195de95d2` served this to the world."""
    from fastapi.testclient import TestClient

    from api.middlewares.pod_ingress import is_app_surface

    assert is_app_surface("/pod/info") is False
    assert is_app_surface("/pod/public-key") is False
    client = TestClient(pod_server.app, raise_server_exceptions=False)
    assert client.get("/pod/info").status_code == 404
    assert client.get("/pod/public-key").status_code == 404


def test_a_walled_websocket_is_closed_before_accept(walled):
    from fastapi.testclient import TestClient
    from starlette.websockets import WebSocketDisconnect

    client = TestClient(pod_server.app, raise_server_exceptions=False)
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect("/api/one/pod/live"):
            pass


def test_cors_allows_only_rendered_origins_without_credentials(monkeypatch):
    from starlette.middleware.cors import CORSMiddleware

    monkeypatch.setenv("CORS_ALLOWED_ORIGINS", "https://one.hushh.ai, *,https://dev.one.hushh.ai")
    assert pod_server._pod_cors_origins() == ["https://one.hushh.ai", "https://dev.one.hushh.ai"]
    cors = [m for m in pod_server.app.user_middleware if m.cls is CORSMiddleware]
    assert len(cors) == 1
    assert cors[0].kwargs["allow_credentials"] is False
    assert "*" not in cors[0].kwargs["allow_origins"]


def test_the_wall_sits_inside_observability_and_outside_the_routes():
    """Order is load-bearing: observability outermost so walled requests still log."""
    from starlette.middleware.base import BaseHTTPMiddleware
    from starlette.middleware.cors import CORSMiddleware

    from api.middlewares.pod_ingress import PodIngressPolicy

    order = [m.cls for m in pod_server.app.user_middleware]
    assert (
        order.index(BaseHTTPMiddleware)
        < order.index(CORSMiddleware)
        < order.index(PodIngressPolicy)
    )


# Exact external reachability, independently pinned against ingress policy.
OWNER_REACHABLE_PATHS = frozenset(
    {
        "/api/one/pod/answers/compose",
        "/api/one/pod/information-exchange/prepare",
        "/api/one/pod/actions/gmail/proposals",
        "/api/one/pod/actions/gmail/mailbox",
        "/api/one/pod/actions/gmail/draft",
        "/api/one/pod/actions/gmail/attachments",
        "/api/one/pod/actions/gmail/attachments/discard",
        "/api/one/pod/actions/calendar/proposals",
        "/api/one/pod/actions/calendar/invitation-response",
        "/api/one/pod/actions/calendar/invitation-batch",
        "/api/one/pod/actions/calendar/meeting-response",
        "/api/one/pod/actions/calendar/invitation-offer",
        "/api/one/pod/actions/calendar/holds",
        "/api/one/pod/actions/calendar/holds/release",
        "/api/one/pod/actions/{proposal_id}/cancel",
        "/api/one/pod/actions/{proposal_id}/confirm",
        "/api/one/pod/actions/{proposal_id}/status",
        "/api/one/pod/agent-chat/connectors/{connector_id}/mcp/catalog",
        "/api/one/pod/agent-chat/connectors/{connector_id}/mcp/verify",
        "/api/one/pod/agent-chat/connectors/{connector_id}/mcp/oauth/begin",
        "/api/one/pod/agent-chat/connectors/{connector_id}/mcp/oauth/cancel",
        "/api/one/pod/agent-chat/connectors/{connector_id}/mcp/oauth/complete",
        "/api/one/pod/agent-chat/events",
        "/api/one/pod/agent-chat/approvals",
        "/api/one/pod/agent-chat/feedback",
        "/api/one/pod/agent-chat/browser-activity",
        "/api/one/pod/agent-chat/proposals",
        "/api/one/pod/agent-chat/proposals/typed",
        "/api/one/pod/agent-chat/proposals/{command_id}",
        "/api/one/pod/agent-chat/proposals/{command_id}/settle",
        "/api/one/pod/agent-chat/proposals/{command_id}/dispatch",
        "/api/one/pod/agent-chat/runs/{conversation_id}/queue",
        "/api/one/pod/agent-chat/runs/{conversation_id}/queue/{client_message_id}",
        "/api/one/pod/agent-chat/runs/{conversation_id}/stop",
        "/api/one/pod/agent-chat/runs/{conversation_id}/stream",
        "/api/one/pod/browser/capability",
        "/api/one/pod/browser/sessions/forget",
        "/api/one/pod/browser/tasks",
        "/api/one/pod/browser/tasks/{task_id}",
        "/api/one/pod/browser/tasks/{task_id}/control",
        "/api/one/pod/browser/tasks/{task_id}/events",
        "/api/one/pod/browser/tasks/{task_id}/frame",
        "/api/one/pod/browser/tasks/{task_id}/input",
        "/api/one/pod/browser/tasks/{task_id}/release-control",
        "/api/one/pod/browser/tasks/{task_id}/review",
        "/api/one/pod/browser/tasks/{task_id}/session",
        "/api/one/pod/browser/tasks/{task_id}/session/export",
        "/api/one/pod/browser/tasks/{task_id}/stream",
        "/api/one/pod/browser/tasks/{task_id}/tabs",
        "/api/one/pod/browser/tasks/{task_id}/downloads/{download_id}",
        "/api/one/pod/browser/tasks/{task_id}/credentials",
        "/api/one/pod/browser/tasks/{task_id}/credentials/use",
        "/api/one/pod/browser/tasks/{task_id}/credentials/transient",
        "/api/one/pod/browser/tasks/{task_id}/captured-login/claim",
        "/api/one/pod/browser/tasks/{task_id}/captured-login/dismiss",
        "/api/one/pod/connectors/{connector_id}",
        "/api/one/pod/connectors/{connector_id}/accounts",
        "/api/one/pod/connectors/{connector_id}/accounts/{account_id}",
        "/api/one/pod/connectors/gmail/accounts/{account_id}/receipts/{operation}",
        "/api/one/pod/connectors/gmail/accounts/{account_id}/receipts/resolve",
        "/api/one/pod/connectors/gmail/accounts/{account_id}/receipts/sync-hint",
        "/api/one/pod/connectors/gmail/accounts/{account_id}/state/{state}/{operation}",
        "/api/one/pod/shopping/search",
        "/api/one/pod/shopping/catalogs",
        "/api/one/pod/calendar/booking/owner-grant",
        "/api/one/pod/calendar/booking/owner-review",
        # Bounded To-do metadata; the routes still require an owner app session,
        # pkm.read and the current local Google grant (test_pod_todo_sources.py).
        "/api/one/pod/calendar/events",
        "/api/one/pod/read-only/calendar/events",
        "/api/one/pod/read-only/calendar/schedule/today",
        "/api/one/pod/read-only/calendar/schedule/availability",
        "/api/one/pod/read-only/gmail/followups/account",
        "/api/one/pod/read-only/gmail/followups/inbox",
        "/api/one/pod/calendar/schedule/today",
        "/api/one/pod/calendar/schedule/availability",
        "/api/one/pod/calendar/schedule/event",
        "/api/one/pod/calendar/schedule/brief",
        "/api/one/pod/calendar/invitations",
        "/api/one/pod/calendar/invitations/decision",
        "/api/one/pod/calendar/invitations/day-view",
        "/api/one/pod/calendar/invitations/draft",
        "/api/one/pod/calendar/insights",
        "/api/one/pod/calendar/meetings/library",
        "/api/one/pod/calendar/meetings/files",
        "/api/one/pod/calendar/meetings/file-link",
        "/api/one/pod/calendar/meetings/workspace",
        "/api/one/pod/calendar/sync",
        "/api/one/pod/gmail/draft",
        "/api/one/pod/gmail/reveal-ephemeral",
        "/api/one/pod/gmail/todos",
        "/api/one/pod/gmail/followups/brief",
        "/api/one/pod/gmail/followups/recent",
        "/api/one/pod/gmail/followups/people",
        "/api/one/pod/gmail/followups/inbox",
        "/api/one/pod/gmail/followups/overview-search",
        "/api/one/pod/gmail/followups/thread",
        "/api/one/pod/gmail/followups/account",
        "/api/one/pod/gmail/followups/search",
        "/api/one/pod/gmail/followups/open",
        "/api/one/pod/gmail/followups/track",
        "/api/one/pod/gmail/followups/check",
        "/api/one/pod/gmail/followups/draft",
        "/api/one/pod/gmail/followups/document",
        "/api/one/pod/gmail/followups/reconcile",
        "/api/one/pod/gmail/followups/images",
        "/api/one/pod/todos/suggestions",
        "/api/one/pod/todos/suggestions/status",
        "/health",
        "/health/ready",
        # Capabilities remain private; only liveness is public. Each command/Files route
        # enforces its scoped session; worker verifies its exact queue identity instead.
        # Reachability grants no authority. Direct chat/history requires a current owner
        # app session, pkm.read, owner-bound chat key and encrypted recovery fence.
        "/api/one/pod/agent-chat",
        "/api/one/pod/agent-chat/capabilities",
        "/api/one/pod/agent-chat/portfolio-context",
        "/api/one/pod/agent-chat/plaid-context",
        "/api/one/pod/agent-chat/receipt-context",
        "/api/one/pod/agent-chat/migration/import",
        "/api/one/pod/agent-chat/history/{conversation_id}/information-requests",
        "/api/one/pod/agent-chat/information-requests/{bundle_id}/conversation",
        "/api/one/pod/agent-chat/connectors/{connector_id}/mcp/review",
        "/api/one/pod/agent-chat/conversations/{conversation_id}",
        "/api/one/pod/agent-chat/conversations/{conversation_id}/review-address",
        "/api/one/pod/agent-chat/conversations/{conversation_id}/answered-cards/{card_id}",
        "/api/one/pod/agent-chat/conversations/{conversation_id}/clear",
        "/api/one/pod/agent-chat/conversations/{conversation_id}/messages/{message_id}",
        "/api/one/pod/agent-chat/conversations/{user_id}",
        "/api/one/pod/agent-chat/history/{conversation_id}",
        "/api/one/pod/agent-chat/search",
        "/api/one/pod/chat-tasks",
        "/api/one/pod/first-tool-replay",
        "/api/one/pod/commands/transcriptions",
        "/api/one/pod/commands/assess",
        "/api/one/pod/live/readiness",
        "/api/one/pod/live/session",
        "/api/one/pod/live/ws",
        "/api/one/pod/memory/proposals",
        "/api/one/pod/files/jobs",
        "/api/one/pod/files/repair-index",
        "/api/one/pod/files/usage",
        "/api/one/pod/files/settings",
        "/api/one/pod/files/list",
        "/api/one/pod/files/entry",
        "/api/one/pod/files/create",
        "/api/one/pod/files/chunk",
        "/api/one/pod/files/complete",
        "/api/one/pod/files/mutate",
        "/api/one/pod/files/recent",
        "/api/one/pod/files/search",
        "/api/one/pod/files/replace",
        "/api/one/pod/files/purge",
        "/api/one/pod/files/chat-staging/create",
        "/api/one/pod/files/chat-staging/chunk",
        "/api/one/pod/files/chat-staging/complete",
        "/api/one/pod/files/chat-staging/content",
        "/api/one/pod/files/chat-staging/promote",
        "/api/one/pod/files/chat-staging/unpromote",
        "/api/one/pod/files/wiki/overview",
        "/api/one/pod/files/wiki/page",
        "/api/one/pod/files/wiki/opt-in",
        "/api/one/pod/files/wiki/confirm",
        "/api/one/pod/files/wiki/projection/derive",
        "/api/one/pod/files/wiki/forget",
        "/api/one/pod/files/wiki/migrate",
        "/api/one/pod/files/wiki/rollback",
        "/api/one/pod/files/wiki/import",
        "/api/one/pod/files/wiki/optimize",
        "/api/one/pod/files/workspaces/status",
        "/api/one/pod/files/workspaces/execute",
        "/api/one/pod/files/workspaces/control",
        "/api/one/pod/files/workspaces/forget",
        "/api/one/pod/tasks",
        "/api/one/pod/tasks/control",
        "/api/one/pod/tasks/review",
        "/api/one/pod/tasks/continue",
        "/api/one/pod/status",
        "/api/one/pod/config",
        "/api/one/pod/turn",
        "/api/one/pod/turn/stream",
        "/api/one/pod/turn/cancel",
        "/api/one/pod/puppy/conversations",
        "/api/one/pod/puppy/conversations/{thread}",
        "/api/one/pod/puppy/models",
        "/api/one/pod/puppy/probe",
        # NOT /api/one/pod/live: the Live websocket is walled on purpose, and
        # test_a_walled_websocket_is_closed_before_accept pins the 1008 close.
        "/api/one/puppy/relay",
        "/api/one/pod/session/challenge",
        "/api/one/pod/session/admit",
        "/api/one/pod/session/renew",
        "/api/one/pod/session/revoke",
        # Memory and the AI selection: two-door admission; APP_SURFACE_EXACT owns reach.
        "/api/one/pod/ai-selection",
        "/api/one/pod/ai-selection/activate",
        "/api/one/pod/ai-selection/deactivate",
        "/api/one/pod/circle-rules",
        "/api/one/pod/circle-rules/preview",
        "/api/one/pod/circle-rules/{rule_id}",
        "/api/one/pod/circle-rules/{rule_id}/toggle",
        "/api/one/pod/goals-plan",
        "/api/one/pod/memory/document",
        "/api/one/pod/feed/for-you",
        "/api/one/pod/feed/for-you/refresh",
        "/api/one/pod/feed/for-you/wake",
        "/api/one/pod/conversation/{conversation_id}/close",
        "/api/one/pod/memory/status",
        "/api/one/pod/memory/rewrite",
        "/api/one/pod/memory/revoke",
        "/api/one/pod/memory/provider-consent",
        "/api/one/pod/plaid/vault/link-token",
        "/api/one/pod/plaid/vault/exchange",
        "/api/one/pod/plaid/vault/snapshot",
        "/api/one/pod/plaid/vault/remove",
    }
)


# Queue identity is checked at this exact route, never by an owner session.
QUEUE_REACHABLE_PATHS = frozenset(
    {"/api/one/pod/files/worker", "/api/one/pod/tasks/worker", "/api/one/pod/browser/worker"}
)
# Exact Pub/Sub OIDC identity is enforced at the route; it gets no owner session.
PROVIDER_REACHABLE_PATHS = frozenset({"/api/one/pod/gmail/push"})


def _concrete(path: str) -> str:
    """Use valid scoped identifiers so strict ingress patterns are actually exercised."""
    import re

    values = {
        "thread": "00000000-0000-4000-8000-000000000001",
        "task_id": "browser_" + "0" * 32,
        "account_id": "0" * 32,
        "state": "tracking",
        "operation": "scan" if "/receipts/" in path else "read",
        "download_id": "0" * 32,
        "bundle_id": "00000000-0000-4000-8000-000000000001",
        "command_id": "00000000-0000-4000-8000-000000000001",
        "connector_id": "gmail"
        if path.startswith("/api/one/pod/connectors/")
        else "custom_" + "0" * 32,
        "proposal_id": "gcal_" + "a" * 16,
        "rule_id": "rule_" + "a" * 16,
        "client_message_id": "message_123",
    }
    return re.sub(r"\{([^}]+)\}", lambda match: values.get(match[1], "sample"), path)


def test_the_owner_reachable_surface_is_exactly_these_paths():
    from api.middlewares.pod_ingress import is_app_surface

    # Path reachability does not authorize new verbs. Pin the ephemeral entry
    # and static history seams independently of their ingress regex/shared prefix.
    owner_methods = {
        "/api/one/pod/information-exchange/prepare": {"POST"},
        "/api/one/pod/shopping/search": {"POST"},
        "/api/one/pod/shopping/catalogs": {"GET"},
        "/api/one/pod/calendar/booking/owner-grant": {"POST"},
        "/api/one/pod/calendar/insights": {"POST"},
        "/api/one/pod/calendar/booking/owner-review": {"POST"},
        "/api/one/pod/browser/sessions/forget": {"POST"},
        "/api/one/pod/browser/tasks/{task_id}/events": {"GET"},
        "/api/one/pod/browser/tasks/{task_id}/credentials": {"GET"},
        "/api/one/pod/browser/tasks/{task_id}/credentials/use": {"POST"},
        "/api/one/pod/browser/tasks/{task_id}/credentials/transient": {"POST"},
        "/api/one/pod/browser/tasks/{task_id}/captured-login/claim": {"POST"},
        "/api/one/pod/browser/tasks/{task_id}/captured-login/dismiss": {"POST"},
        "/api/one/pod/agent-chat/browser-activity": {"POST"},
    }
    methods = {
        path: {
            method
            for route in pod_server.app.routes
            if getattr(route, "path", None) == path
            for method in getattr(route, "methods", ())
        }
        for path in owner_methods
    }
    assert methods == owner_methods
    mounted = _paths()
    assert not any(path.startswith("/api/one/pod/credentials") for path in mounted)
    expected = OWNER_REACHABLE_PATHS | QUEUE_REACHABLE_PATHS | PROVIDER_REACHABLE_PATHS
    assert expected <= mounted, (
        f"pinned as owner-reachable but not mounted: {sorted(expected - mounted)}"
    )
    reachable = {path for path in mounted if is_app_surface(_concrete(path))}
    assert reachable == expected, (
        f"newly reachable: {sorted(reachable - expected)}; "
        f"newly walled: {sorted(expected - reachable)}"
    )


def test_file_actions_reach_the_route_and_still_need_the_owner(walled):
    """Recent, search, save and delete forever pass the machine wall, so the app can
    use them. A caller without the owner's session is refused exactly like a listing."""
    from fastapi.testclient import TestClient

    client = TestClient(pod_server.app, raise_server_exceptions=False)
    entry = {"file_id": "0" * 32, "revision": 1}
    listing = client.get("/api/one/pod/files/list")
    assert listing.status_code in {401, 403, 503}
    assert listing.json() != {"detail": "not found"}
    for response in (
        client.get("/api/one/pod/files/recent"),
        client.get("/api/one/pod/files/search", params={"q": "plan"}),
        client.post("/api/one/pod/files/replace", json={**entry, "text": "x"}),
        client.post("/api/one/pod/files/purge", json={**entry, "confirmed": True}),
    ):
        assert (response.status_code, response.json()) == (
            listing.status_code,
            listing.json(),
        ), response.request.url.path


def test_every_memory_door_is_owner_reachable_over_http(walled):
    """The property the header parameters alone could not give: the machine wall
    lets an owner-direct request through to the route, which then answers with its
    own admission refusal rather than the wall's 404."""
    from fastapi.testclient import TestClient

    client = TestClient(pod_server.app, raise_server_exceptions=False)
    calls = (
        client.get("/api/one/pod/memory/status"),
        client.post("/api/one/pod/memory/revoke", json={"memoryIds": ["m1"]}),
        client.post("/api/one/pod/memory/provider-consent", json={"granted": False}),
        client.post("/api/one/pod/conversation/c1/close", json={}),
    )
    for response in calls:
        assert response.json() != {"detail": "not found"}, (
            f"{response.request.url.path} was refused by the machine wall, "
            "so an owner on a laptop can never reach it"
        )


def test_the_memory_doors_still_carry_their_own_refusal(walled, monkeypatch):
    """Reachable is not open. With the feature ON and no credential of either kind,
    every door answers its own 401, so putting them on the app surface moved the
    check to the route rather than removing it."""
    from fastapi.testclient import TestClient

    from api.routes.one import pod_turn

    monkeypatch.setattr(pod_turn, "pod_mode", lambda: True)
    monkeypatch.setattr(pod_turn, "pod_turn_enabled", lambda: True)
    client = TestClient(pod_server.app, raise_server_exceptions=False)
    for response in (
        client.get("/api/one/pod/memory/status"),
        client.post("/api/one/pod/memory/revoke", json={"memoryIds": ["m1"]}),
        client.post("/api/one/pod/memory/provider-consent", json={"granted": False}),
        client.post("/api/one/pod/conversation/c1/close", json={}),
    ):
        assert response.status_code == 401, response.request.url.path
        assert response.json() == {"detail": "consent token required"}


def test_a_disabled_pod_answers_404_to_every_memory_door_bearer_or_not(walled, monkeypatch):
    """Availability is settled before any door opens. With the feature off, a
    request carrying a bearer must look exactly like one that carries nothing:
    otherwise the refusal is an oracle for a disabled pod's memory surface and for
    whether its local authority is running."""
    from fastapi.testclient import TestClient

    from api.routes.one import pod_turn

    monkeypatch.setattr(pod_turn, "pod_mode", lambda: True)
    monkeypatch.setattr(pod_turn, "pod_turn_enabled", lambda: False)
    client = TestClient(pod_server.app, raise_server_exceptions=False)
    for headers in ({}, {"Authorization": "Bearer pst1.whatever.mac"}):
        for response in (
            client.get("/api/one/pod/memory/status", headers=headers),
            client.post("/api/one/pod/memory/revoke", json={"memoryIds": ["m1"]}, headers=headers),
            client.post(
                "/api/one/pod/memory/provider-consent", json={"granted": False}, headers=headers
            ),
            client.post("/api/one/pod/conversation/c1/close", json={}, headers=headers),
        ):
            assert response.status_code == 404, (response.request.url.path, headers)
            assert response.json() == {"detail": "pod turn is not available"}


def test_a_memory_path_that_is_not_named_stays_walled(walled):
    """The memory doors are allowlisted one at a time, never by prefix: a future
    /memory/export must be reviewed here before it is public."""
    from fastapi.testclient import TestClient

    from api.middlewares.pod_ingress import is_app_surface

    assert is_app_surface("/api/one/pod/memory/export") is False
    assert is_app_surface("/api/one/pod/memory") is False
    client = TestClient(pod_server.app, raise_server_exceptions=False)
    assert client.get("/api/one/pod/memory/export").json() == {"detail": "not found"}


def test_browser_download_admission_remains_exact_and_authenticated(walled):
    from fastapi.testclient import TestClient

    from api.middlewares.pod_ingress import is_app_surface

    path = "/api/one/pod/browser/tasks/browser_" + "0" * 32 + "/downloads/" + "1" * 32
    assert is_app_surface(path)
    client = TestClient(pod_server.app, raise_server_exceptions=False)
    response = client.post(path, json={"name": "synthetic.txt", "parent": "root"})
    assert response.status_code == 503
    assert response.json()["detail"]["code"] == "LOCAL_AUTHORITY_UNAVAILABLE"
    for refused in (path + "/export", path[:-1] + "z", path.replace("/downloads/", "/export/")):
        assert not is_app_surface(refused)
        assert client.post(refused, json={}).json() == {"detail": "not found"}


@pytest.mark.asyncio
async def test_pod_information_request_conversation_lookup_is_admitted_and_owner_scoped(walled):
    import uuid
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from fastapi import HTTPException

    from api.middlewares.pod_ingress import is_app_surface
    from api.routes.one.pod_consent_chat import find_request_conversation

    bundle_id = uuid.uuid4()
    valid_path = f"/api/one/pod/agent-chat/information-requests/{bundle_id}/conversation"
    assert is_app_surface(valid_path) is True
    assert is_app_surface(valid_path + "/extra") is False
    assert (
        is_app_surface("/api/one/pod/agent-chat/information-requests/not-a-uuid/conversation")
        is False
    )

    older_session = SimpleNamespace(
        id="conv-older",
        last_update_time=100.0,
        events=[
            SimpleNamespace(
                custom_metadata={
                    "kind": "information_request_submission_v1",
                    "card": {"bundleId": str(bundle_id)},
                }
            )
        ],
    )
    newer_session = SimpleNamespace(
        id="conv-newer",
        last_update_time=200.0,
        events=[
            SimpleNamespace(
                custom_metadata={
                    "kind": "information_request_submission_v1",
                    "card": {"bundleId": str(bundle_id)},
                }
            )
        ],
    )
    owner = SimpleNamespace(
        owner="owner-1",
        require_access=AsyncMock(),
        sessions=SimpleNamespace(
            list_sessions=AsyncMock(
                return_value=SimpleNamespace(sessions=[older_session, newer_session])
            )
        ),
    )

    found = await find_request_conversation(bundle_id, owner, "one")
    assert found == {"conversationId": "conv-newer"}
    owner.require_access.assert_awaited_once()

    with pytest.raises(HTTPException) as missing:
        await find_request_conversation(uuid.uuid4(), owner, "one")
    assert missing.value.status_code == 404
