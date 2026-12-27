"""Owner HTTP -> real local Google ports -> bounded/redacted To-do metadata."""

from dataclasses import replace
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from api.routes.one import pod_session, pod_todo_sources, pod_turn
from hushh_mcp.services.pod_consent_client import ConsentVerdict
from hushh_mcp.services.pod_session_authority import LOCAL_TOKEN_PREFIX, SCOPE_PKM_READ
from tests import pod_connector_harness as h

CALENDAR = "/api/one/pod/calendar/events"
MAIL = "/api/one/pod/gmail/todos"
WINDOW = {"start_at": "2026-11-03T00:00:00Z", "end_at": "2026-11-10T00:00:00Z"}


@pytest.fixture
def owner_app(monkeypatch, tmp_path):
    log, tokens, google = h.install(
        monkeypatch,
        tmp_path,
        connectors={
            "gmail": h.credential("gmail", h.SCOPES["gmail"]),
            "calendar": h.credential("calendar", h.SCOPES["calendar"]),
        },
    )
    state = {"revoked": False, "held": True, "owner": h.OWNER_UID}
    claims = {"role": "app", "scopes": [SCOPE_PKM_READ]}

    async def verify(_token, **_kwargs):
        return ConsentVerdict(
            not state["revoked"], True, state["owner"], h.OWNER_HUSHH, SCOPE_PKM_READ
        )

    async def held():
        if not state["held"]:
            raise HTTPException(409, "fenced")

    authority = SimpleNamespace(
        require_held=held,
        local_token=lambda _c: LOCAL_TOKEN_PREFIX + "fixture",
        local_verifier=lambda _c: verify,
    )

    def verified(authorization, *, role, scope):
        assert role == "app" and scope == SCOPE_PKM_READ
        if authorization != "Bearer owner-fixture":
            raise HTTPException(401, "owner session required")
        return authority, claims

    monkeypatch.setattr(pod_turn, "pod_turn_enabled", lambda: True)
    monkeypatch.setattr(pod_session, "verified_session", verified)
    monkeypatch.setattr(
        "hushh_mcp.services.pod_session_authority.active_session_authority", lambda: authority
    )
    app = FastAPI()
    app.include_router(pod_todo_sources.router)
    try:
        with TestClient(app) as client:
            yield SimpleNamespace(
                client=client, google=google, tokens=tokens, state=state, claims=claims, log=log
            )
    finally:
        h.uninstall()


def request(app, path, **kwargs):
    method = "POST" if path == CALENDAR else "GET"
    return app.client.request(
        method, path, headers={"Authorization": "Bearer owner-fixture"}, **kwargs
    )


@pytest.fixture
def task_owner(owner_app, monkeypatch):
    from api.routes.one import pod_commands
    from hushh_mcp.services import one_todo_suggestions

    monkeypatch.setattr(pod_commands, "verified_session", pod_session.verified_session)
    monkeypatch.setattr(one_todo_suggestions, "one_todo_suggestions_enabled", lambda: True)
    runner = AsyncMock(
        return_value={
            "items": [{"source_ref": "s1", "title": "Plan the demo", "reason": "Friday meeting"}]
        }
    )
    monkeypatch.setattr(pod_todo_sources, "_private_todo_gene", runner)
    return owner_app, runner


TASK_BODY = {
    "allow_model_processing": True,
    "selected_capabilities": ["calendar"],
    "sources": [
        {"ref": "s1", "capability": "calendar", "summary": "Demo on Friday"},
        {"ref": "s2", "capability": "gmail", "summary": "Disabled source"},
        {
            "ref": "s3",
            "capability": "calendar",
            "summary": "Existing task",
            "already_pending": True,
        },
    ],
}
TASK_URL = "/api/one/pod/todos/suggestions"


def test_private_suggestions_owner_http_filters_before_inference(task_owner):
    app, runner = task_owner
    response = app.client.post(
        TASK_URL, json=TASK_BODY, headers={"Authorization": "Bearer owner-fixture"}
    )
    assert response.status_code == 200, response.text
    assert response.headers["cache-control"] == "private, no-store"
    assert response.json()["items"][0]["source_ref"] == "s1"
    prompt = runner.call_args.kwargs["prompt"]
    assert "Demo on Friday" in prompt
    assert "Disabled source" not in prompt and "Existing task" not in prompt


def test_private_suggestions_match_saved_tasks_on_dev(task_owner, monkeypatch):
    app, runner = task_owner
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "dev")
    response = app.client.post(
        TASK_URL,
        json={
            "allow_model_processing": True,
            "goal": {"title": "Rehearse the demo", "outcome": "Give a five-minute demo"},
            "candidates": [{"ref": "s1", "title": "Plan the demo"}],
        },
        headers={"Authorization": "Bearer owner-fixture"},
    )
    assert response.status_code == 200, response.text
    assert response.headers["cache-control"] == "private, no-store"
    assert response.json()["items"][0]["source_ref"] == "s1"
    assert '"saved_task_candidates"' in runner.call_args.kwargs["prompt"]


@pytest.mark.parametrize(
    "headers", [{}, {"X-Consent-Token": "hub-token"}, {"Authorization": "Bearer foreign"}]
)
def test_private_suggestions_refuse_nonowner_before_body_and_model(task_owner, headers):
    app, runner = task_owner
    response = app.client.post(TASK_URL, content="{", headers=headers)
    assert response.status_code in {401, 403}
    runner.assert_not_called()


@pytest.mark.parametrize("kind", ["device", "status", "foreign", "fenced"])
def test_private_suggestions_refuse_wrong_role_scope_owner_or_incarnation(task_owner, kind):
    app, runner = task_owner
    if kind == "device":
        app.claims["role"] = "device"
    elif kind == "status":
        app.claims["scopes"] = ["pod.status"]
    elif kind == "foreign":
        app.state["owner"] = "different-owner"
    else:
        app.state["held"] = False
    response = app.client.post(
        TASK_URL, json=TASK_BODY, headers={"Authorization": "Bearer owner-fixture"}
    )
    assert response.status_code in {401, 403, 409}
    assert response.headers["cache-control"] == "private, no-store"
    runner.assert_not_called()


def test_private_suggestions_require_explicit_processing_and_sanitize_validation(task_owner):
    app, runner = task_owner
    headers = {"Authorization": "Bearer owner-fixture"}
    response = app.client.post(
        TASK_URL, json={**TASK_BODY, "allow_model_processing": False}, headers=headers
    )
    assert response.status_code == 403
    response = app.client.post(
        TASK_URL, json={**TASK_BODY, "private_secret": "never echo this"}, headers=headers
    )
    assert response.status_code == 422
    assert "never echo this" not in response.text
    assert response.headers["cache-control"] == "private, no-store"
    runner.assert_not_called()


def test_private_suggestions_revalidate_after_inference_and_reject_unoffered_refs(task_owner):
    app, runner = task_owner
    headers = {"Authorization": "Bearer owner-fixture"}
    runner.return_value = {
        "items": [{"source_ref": "s2", "title": "Unselected", "reason": "No authority"}]
    }
    assert app.client.post(TASK_URL, json=TASK_BODY, headers=headers).status_code == 503

    async def revoke(**kwargs):
        app.state["revoked"] = True
        return {"items": []}

    runner.side_effect = revoke
    assert app.client.post(TASK_URL, json=TASK_BODY, headers=headers).status_code == 403


@pytest.mark.asyncio
async def test_private_suggestion_model_uses_owner_target_and_refuses_shared(monkeypatch):
    from hushh_mcp.one_adk import text_runtime
    from hushh_mcp.services import one_todo_suggestions

    payload = pod_turn.PodTurnRequest(message="fixture")
    monkeypatch.setattr(pod_turn, "_resolve_model", lambda: ("gemini", "owner-model"))
    mode = {"value": "user_adc"}
    monkeypatch.setattr(
        pod_turn,
        "_resolve_owner_target",
        lambda *_: (payload, ("gemini", "owner-model", mode["value"])),
    )
    model = Mock()
    builder = Mock(return_value=model)
    runner = AsyncMock(return_value={"items": []})
    monkeypatch.setattr(text_runtime, "_runtime_model", builder)
    monkeypatch.setattr(one_todo_suggestions, "run_todo_gene", runner)
    await pod_todo_sources._private_todo_gene(
        prompt="fixture", user_id="owner", consent_token=LOCAL_TOKEN_PREFIX + "fixture"
    )
    assert builder.call_args.kwargs["runtime_mode"] == "user_adc"
    assert runner.call_args.kwargs["model"] is model
    mode["value"] = "hushh_managed_vertex"
    with pytest.raises(HTTPException):
        await pod_todo_sources._private_todo_gene(
            prompt="fixture", user_id="owner", consent_token=LOCAL_TOKEN_PREFIX + "fixture"
        )
    assert builder.call_count == 1 and runner.call_count == 1


def calendar_event(identity="event-1"):
    return {
        "id": identity,
        "summary": "Planning meeting",
        "status": "confirmed",
        "start": {"dateTime": "2026-11-04T12:00:00+05:30"},
        "end": {"dateTime": "2026-11-04T12:30:00+05:30"},
        "description": "private meeting body",
        "location": "private address",
        "attendees": [{"email": "private@example.com"}],
        "hangoutLink": "https://meet.google.com/abc-defg-hij",
    }


def test_calendar_reads_multiple_pages_redacts_and_uses_only_owner_google(owner_app):
    def page(req):
        token = h.query(req).get("pageToken", [None])[0]
        return {
            "items": [calendar_event("event-2" if token else "event-1")],
            "timeZone": "Asia/Kolkata",
            **({} if token else {"nextPageToken": "page-two"}),
        }

    owner_app.google.on("GET", f"{h.CALENDAR}/calendars/primary/events", page)
    response = request(owner_app, CALENDAR, json=WINDOW)
    assert response.status_code == 200, response.text
    assert response.headers["cache-control"] == "private, no-store"
    body = response.json()
    assert len(body["events"]) == 2 and body["truncated"] is False
    assert body["events"][0]["start"]["dateTime"].endswith("+05:30")
    assert body["events"][0]["conference_url"].startswith("https://meet.google.com/")
    assert len({row["id"] for row in body["events"]}) == 2
    assert all(len(row["id"]) == 64 for row in body["events"])
    for private in ["private meeting body", "private address", "private@example.com", "event-1"]:
        assert private not in response.text
    assert owner_app.tokens.asks == [("calendar", "read"), ("calendar", "read")]


def test_calendar_paging_is_bounded_and_reports_a_partial_collection(owner_app):
    count = 0

    def page(_req):
        nonlocal count
        count += 1
        return {"items": [calendar_event(str(count))], "nextPageToken": str(count)}

    owner_app.google.on("GET", f"{h.CALENDAR}/calendars/primary/events", page)
    response = request(owner_app, CALENDAR, json=WINDOW)
    assert response.status_code == 200, response.text
    assert response.json()["truncated"] is True
    assert count == 5


def test_mail_projects_metadata_to_stable_opaque_tasks_without_body_or_hub_reads(owner_app):
    h.route_inbox(owner_app.google, ("m1",))
    message = h.gmail_message("m1", subject="Meeting details", sender="Saru <saru@example.com>")
    message["internalDate"] = str(int(datetime.now(UTC).timestamp() * 1000))
    owner_app.google.on("GET", f"{h.GMAIL}/threads/t-m1", {"id": "t-m1", "messages": [message]})
    first = request(owner_app, MAIL)
    assert first.status_code == 200, first.text
    task = first.json()["items"][0]
    assert task["title"] == "Reply to Saru: Meeting details"
    assert len(task["key"]) == 64
    assert request(owner_app, MAIL).json()["items"][0]["key"] == task["key"]
    assert first.json()["scope"] == "recent_threads"
    assert first.headers["cache-control"] == "private, no-store"
    assert all(req.url.host == "gmail.googleapis.com" for req in owner_app.google.requests)
    assert not any(h.query(req).get("format") == ["full"] for req in owner_app.google.requests)
    for private in ["saru@example.com", "snippet", "m1", h.SUBJECT, "ya29."]:
        assert private not in first.text


@pytest.mark.parametrize("path", [CALENDAR, MAIL])
@pytest.mark.parametrize("kind", ["anonymous", "hub", "device", "status", "foreign", "fenced"])
def test_source_doors_refuse_unadmitted_callers_before_provider_reads(owner_app, path, kind):
    kwargs = {"json": WINDOW} if path == CALENDAR else {}
    if kind in {"anonymous", "hub"}:
        response = owner_app.client.request(
            "POST" if path == CALENDAR else "GET",
            path,
            headers={"X-Consent-Token": "hub-fixture"} if kind == "hub" else {},
            **kwargs,
        )
    else:
        if kind == "device":
            owner_app.claims["role"] = "device"
        elif kind == "status":
            owner_app.claims["scopes"] = ["pod.status"]
        elif kind == "foreign":
            owner_app.state["owner"] = "different-owner"
        else:
            owner_app.state["held"] = False
        response = request(owner_app, path, **kwargs)
    assert response.status_code in {401, 403, 409}
    assert owner_app.tokens.asks == []
    assert owner_app.google.requests == []


def test_owner_revocation_during_calendar_read_withholds_the_response(owner_app):
    def page(_req):
        owner_app.state["revoked"] = True
        return {"items": [calendar_event()]}

    owner_app.google.on("GET", f"{h.CALENDAR}/calendars/primary/events", page)
    response = request(owner_app, CALENDAR, json=WINDOW)
    assert response.status_code in {401, 403}
    assert "Planning meeting" not in response.text


def test_calendar_account_change_during_provider_read_withholds_old_events(owner_app):
    from hushh_mcp.services import pod_connector_credentials as store

    def page(_req):
        store.set_active_connector_credentials(
            {
                "calendar": h.credential(
                    "calendar",
                    h.SCOPES["calendar"],
                    credential_id="33333333-2222-4333-8444-555555555555",
                )
            }
        )
        return {"items": [calendar_event()]}

    owner_app.google.on("GET", f"{h.CALENDAR}/calendars/primary/events", page)
    response = request(owner_app, CALENDAR, json=WINDOW)
    assert response.status_code == 409
    assert "Planning meeting" not in response.text


@pytest.mark.parametrize("path", [CALENDAR, MAIL])
def test_existing_managed_hosting_restriction_stays_closed(owner_app, monkeypatch, path):
    monkeypatch.setattr("hushh_mcp.services.pod_owner_cloud.owner_cloud_agent", lambda: False)
    response = request(owner_app, path, **({"json": WINDOW} if path == CALENDAR else {}))
    assert response.status_code == 503
    assert owner_app.google.requests == []


def test_calendar_grant_recovery_is_not_an_owner_authentication_failure(owner_app):
    from hushh_mcp.services import pod_connector_credentials as store

    store.set_active_connector_credentials(
        {
            "calendar": h.credential(
                "calendar", h.SCOPES["calendar"], status=store.STATUS_NEEDS_REAUTH
            )
        }
    )
    response = request(owner_app, CALENDAR, json=WINDOW)
    assert response.status_code == 409
    assert response.json()["detail"]["reason_code"] == "calendar_reauthorization_required"
    assert owner_app.google.requests == []


def test_unavailable_mail_store_is_a_safe_retryable_failure(owner_app, monkeypatch):
    from hushh_mcp.services import pod_connector_credentials as store

    def unavailable(connector_id, *, account_id):
        assert (connector_id, account_id) == ("gmail", "")
        raise store.ConnectorCredentialsUnavailable("fixture unavailable")

    monkeypatch.setattr(store, "active_connector_credential", unavailable)
    response = request(owner_app, MAIL)
    assert response.status_code == 503
    assert response.json()["detail"]["code"] == "MAIL_READ_UNAVAILABLE"
    assert owner_app.google.requests == []


@pytest.mark.parametrize("credential_state", ["absent", "needs_reauth"])
def test_mail_unlinked_or_reauth_returns_mail_connection_required(owner_app, credential_state):
    from hushh_mcp.services import pod_connector_credentials as store

    if credential_state == "absent":
        store.set_active_connector_credentials({})
    else:
        store.set_active_connector_credentials(
            {"gmail": h.credential("gmail", h.SCOPES["gmail"], status=store.STATUS_NEEDS_REAUTH)}
        )
    response = request(owner_app, MAIL)
    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "MAIL_CONNECTION_REQUIRED"
    assert response.json()["detail"]["reason_code"] == "mail_connection_required"
    assert owner_app.google.requests == []


def test_pod_google_broker_default_gmail_falls_back_to_unified_google_account(monkeypatch):
    from api.routes.one import google as one_google
    from api.routes.one import pod_identity_auth
    from hushh_mcp.services import (
        personal_agent_hosting,
        personal_agent_registry_repo,
        pod_access_audit,
    )

    async def _verified(_req, _auth, *, owner_bound: bool = False):
        assert owner_bound is True
        return SimpleNamespace(signed=True, standby=False, hushh_id="pod-1")

    class _Registry:
        async def get_by_hushh_id(self, hushh_id: str):
            assert hushh_id == "pod-1"
            return {"user_id": "owner-1", "hushh_id": "pod-1"}

    async def _serving(owner_id: str, **_kwargs):
        assert owner_id == "owner-1"
        return "pod-1"

    async def _mode(owner_id: str):
        assert owner_id == "owner-1"
        return "hussh_pods"

    monkeypatch.setattr(pod_identity_auth, "verify_pod_request", _verified)
    monkeypatch.setattr(personal_agent_registry_repo, "PersonalAgentRegistryRepo", _Registry)
    monkeypatch.setattr(pod_access_audit, "resolve_serving_owner_hushh_id", _serving)
    monkeypatch.setattr(personal_agent_hosting, "get_owner_hosting_mode", _mode)

    class _LegacyGmailService:
        def _fetch_connection_row(self, *, user_id: str):
            assert user_id == "owner-1"
            return None

    class _UnifiedGoogleService:
        async def calendar_accounts_status(self, *, user_id: str, include_pictures: bool = False):
            assert user_id == "owner-1" and include_pictures is False
            return {
                "accounts": [
                    {
                        "account_id": "acct_unified_1",
                        "google_email": "owner@hussh.si",
                        "status": "connected",
                        "connected": True,
                        "gmail_read_enabled": True,
                    }
                ],
                "account_limit": 5,
            }

        async def status(self, *, user_id: str, service: str, account_id: str):
            assert (user_id, service, account_id) == ("owner-1", "gmail", "acct_unified_1")
            return {
                "connected": True,
                "status": "connected",
                "google_email": "owner@hussh.si",
                "scope_csv": "https://www.googleapis.com/auth/gmail.readonly",
            }

        async def access_token(
            self,
            *,
            user_id: str,
            service: str,
            access_level: str,
            account_id: str,
            force_refresh: bool,
        ):
            assert (user_id, service, access_level, account_id, force_refresh) == (
                "owner-1",
                "gmail",
                "read",
                "acct_unified_1",
                False,
            )
            return "ya29.unified-gmail-token"

    monkeypatch.setattr(
        "hushh_mcp.services.gmail_receipts_service.get_gmail_receipts_service",
        lambda: _LegacyGmailService(),
    )
    monkeypatch.setattr(
        one_google,
        "get_google_connection_service",
        lambda: _UnifiedGoogleService(),
    )

    broker_app = FastAPI()
    broker_app.include_router(one_google.router)
    with TestClient(broker_app) as client:
        grant_resp = client.post(
            "/api/one/google/pod-access-token",
            headers={"Authorization": "Bearer pod-signed"},
            json={"service": "gmail", "action": "grant", "account_id": "default"},
        )
        assert grant_resp.status_code == 200, grant_resp.text
        grant_body = grant_resp.json()
        assert grant_body["status"] == "connected"
        assert grant_body["connected"] is True
        assert grant_body["accountEmail"] == "owner@hussh.si"

        token_resp = client.post(
            "/api/one/google/pod-access-token",
            headers={"Authorization": "Bearer pod-signed"},
            json={
                "service": "gmail",
                "action": "access_token",
                "level": "read",
                "account_id": "default",
            },
        )
        assert token_resp.status_code == 200, token_resp.text
        token_body = token_resp.json()
        assert token_body["accessToken"] == "ya29.unified-gmail-token"
        assert token_body["connected"] is True


def test_selected_followup_mailbox_store_failure_is_retryable(owner_app, monkeypatch):
    from api.routes.one import pod_mail_followups
    from hushh_mcp.services import pod_connector_credentials as store

    owner_app.client.app.include_router(pod_mail_followups.router)
    primary = store.active_connector_credential("gmail")
    slot = "selected-mailbox"
    selected = replace(primary, account_id=slot)
    # Admit the selection and access check, then fail the reader's local grant lookup.
    lookup = Mock(
        side_effect=[
            selected,
            selected,
            store.ConnectorCredentialsUnavailable("fixture unavailable"),
        ]
    )
    monkeypatch.setattr(store, "active_mail_account", lookup)
    response = owner_app.client.post(
        "/api/one/pod/gmail/followups/account",
        headers={"Authorization": "Bearer owner-fixture"},
        json={"account": slot, "connection": primary.credential_id},
    )
    assert [args for args, _kwargs in lookup.call_args_list] == [(slot,)] * 3
    assert response.status_code == 503
    assert response.json()["detail"]["code"] == "MAIL_FOLLOWUP_UNAVAILABLE"
    assert owner_app.google.requests == []


@pytest.mark.parametrize(
    "window",
    [
        {**WINDOW, "user_id": "foreign"},
        {**WINDOW, "start_at": "2026-11-03"},
        {**WINDOW, "end_at": "2027-01-01T00:00:00Z"},
        {**WINDOW, "end_at": WINDOW["start_at"]},
    ],
)
def test_calendar_rejects_owner_selection_and_unbounded_or_naive_windows(owner_app, window):
    response = request(owner_app, CALENDAR, json=window)
    assert response.status_code == 422
    assert owner_app.google.requests == []


def test_read_only_events_require_owner_and_warm_local_grant(owner_app, monkeypatch):
    from hushh_mcp.services import pod_connector_credentials as store
    from hushh_mcp.services import pod_connector_tokens as tokens

    path = "/api/one/pod/read-only/calendar/events"
    headers = {"Authorization": "Bearer owner-fixture"}
    source = tokens.PodGoogleTokenSource(clock=lambda: 100)
    refresh = AsyncMock(side_effect=AssertionError("must not renew"))
    monkeypatch.setattr(source, "_refresh", refresh)
    monkeypatch.setattr(tokens, "_SOURCE", source)
    broker = Mock(side_effect=AssertionError("must not broker"))
    monkeypatch.setattr(store, "_hub_bridged_credential", broker)
    assert owner_app.client.post(path, json=WINDOW).status_code in {401, 403}
    assert owner_app.client.post(path, headers=headers, json=WINDOW).status_code == 503
    assert owner_app.google.requests == []
    held = store.active_connector_account("calendar", "")
    scopes = tokens.required_scopes("calendar", "read", held.granted_scopes)
    source._cache["calendar", scopes] = (held.credential_id, held.generation, "warm", 500)
    owner_app.google.on(
        "GET", f"{h.CALENDAR}/calendars/primary/events", {"items": [calendar_event()]}
    )
    response = owner_app.client.post(path, headers=headers, json=WINDOW)
    assert response.status_code == 200, response.text
    assert len(response.json()["events"]) == 1
    events_url = f"{h.CALENDAR}/calendars/primary/events"
    owner_app.google.on("GET", events_url, {"error": {}}, status=401)
    assert owner_app.client.post(path, headers=headers, json=WINDOW).status_code == 409
    assert source.cached_read(held, "read") == "warm"
    assert store.active_connector_account("calendar", "") == held
    owner_app.state["owner"] = "different"
    assert owner_app.client.post(path, headers=headers, json=WINDOW).status_code == 403
    owner_app.state["owner"] = h.OWNER_UID
    store.set_active_connector_credentials({})
    assert owner_app.client.post(path, headers=headers, json=WINDOW).status_code == 409
    broker.assert_not_called()
    refresh.assert_not_called()
