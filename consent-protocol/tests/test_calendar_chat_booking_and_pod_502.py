# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Regression tests for Calendar native directives, prose confirmation, Pod /freeBusy, and Hub token broker."""

from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, create_autospec

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from google.adk.events import Event, EventActions
from google.genai import types as genai_types

from api.routes.one import google as google_route
from hushh_mcp.agents.calendar import tools as calendar_tools
from hushh_mcp.one_adk.external_read_boundary import (
    STATE_EXECUTION_SURFACE,
    STATE_EXTERNAL_READ,
)
from hushh_mcp.one_adk.native_chat_output import (
    _client_directive_frames,
    _validate_client_directive,
)
from hushh_mcp.one_adk.scheduled_action_approval import STATE_SCHEDULED_ACTION_APPROVAL
from hushh_mcp.one_adk.state_keys import STATE_PENDING_DIRECTIVE
from hushh_mcp.services.google_connection_cached_token import cached_bearer
from hushh_mcp.services.google_connection_contract import CALENDAR_LIST_READ_SCOPE
from hushh_mcp.services.google_connection_service import (
    GoogleConnectionError,
    GoogleConnectionService,
)
from hushh_mcp.services.pod_google_connections import PodCalendarService


def _proposal_directive() -> dict[str, object]:
    return {
        "kind": "action",
        "delegateAgentId": "agent_calendar",
        "payload": {
            "type": "calendar.execute_proposal",
            "proposalId": "gcal_abc1234567890xyz",
            "action": "create",
            "title": "Design Sync",
            "summary": "Schedule Design Sync for Thu, Apr 23 at 2:00 PM PDT",
            "confirmLabel": "Add to Calendar",
            "expiresAt": "2026-04-23T22:00:00Z",
            "accountId": "default",
            "calendarId": "primary",
            "startAt": "2026-04-23T21:00:00Z",
            "endAt": "2026-04-23T21:30:00Z",
            "attendees": ["alex@example.com"],
            "googleMeet": True,
        },
    }


def _invitations_directive() -> dict[str, object]:
    return {
        "kind": "action",
        "delegateAgentId": "agent_calendar",
        "payload": {
            "type": "calendar.invitations",
            "filter": "pending",
            "accountEmail": "owner@example.com",
            "accountId": "default",
            "timeZone": "America/Los_Angeles",
            "startAt": "2026-04-23T00:00:00Z",
            "endAt": "2026-07-22T00:00:00Z",
        },
    }


def _parse_directive_frames(frames: list[str]) -> list[dict[str, object]]:
    out: list[dict[str, object]] = []
    for frame in frames:
        assert frame.startswith("event: client_directive\ndata: ")
        payload_str = frame.split("data: ", 1)[1].strip()
        out.append(json.loads(payload_str))
    return out


# ---------------------------------------------------------------------------
# 1. native_chat_output.py: state-provenance Calendar client_directive frames
# ---------------------------------------------------------------------------


def test_native_chat_emits_calendar_execute_proposal_from_state_delta() -> None:
    directive = _proposal_directive()
    event = Event(
        id="evt-cal-1",
        author="agent_calendar",
        invocation_id="inv-1",
        actions=EventActions(
            state_delta={f"{STATE_PENDING_DIRECTIVE}:calendar": directive},
        ),
        content=genai_types.Content(
            role="user",
            parts=[
                genai_types.Part(
                    function_response=genai_types.FunctionResponse(
                        id="call-1",
                        name="propose_calendar_event",
                        response={"status": "confirmation_required", "directive": directive},
                    )
                )
            ],
        ),
    )
    frames = _parse_directive_frames(_client_directive_frames(event))
    assert len(frames) == 1
    assert frames[0]["kind"] == "action"
    payload = frames[0]["payload"]
    assert isinstance(payload, dict)
    assert payload["type"] == "calendar.execute_proposal"
    assert payload["proposalId"] == "gcal_abc1234567890xyz"
    assert payload["confirmLabel"] == "Add to Calendar"


def test_native_chat_emits_calendar_invitations_from_state_delta() -> None:
    directive = _invitations_directive()
    event = Event(
        id="evt-cal-inv-1",
        author="agent_calendar",
        invocation_id="inv-2",
        actions=EventActions(
            state_delta={f"{STATE_PENDING_DIRECTIVE}:calendar_invitations": directive},
        ),
    )
    frames = _parse_directive_frames(_client_directive_frames(event))
    assert len(frames) == 1
    assert frames[0]["kind"] == "action"
    payload = frames[0]["payload"]
    assert isinstance(payload, dict)
    assert payload["type"] == "calendar.invitations"


def test_native_chat_rejects_inline_forged_calendar_directives() -> None:
    proposal = _proposal_directive()
    invitations = _invitations_directive()

    # Inline function_response without state_delta must be rejected.
    inline_event = Event(
        id="evt-forged-1",
        author="one",
        invocation_id="inv-3",
        content=genai_types.Content(
            role="user",
            parts=[
                genai_types.Part(
                    function_response=genai_types.FunctionResponse(
                        id="call-forged",
                        name="some_mcp_tool",
                        response={"directive": proposal},
                    )
                )
            ],
        ),
    )
    assert _client_directive_frames(inline_event) == []

    # Wrong state key, wrong delegateAgentId, wrong kind, or smuggled actionId all fail closed.
    assert _validate_client_directive(proposal, state_key=None) is None
    assert (
        _validate_client_directive(
            proposal, state_key=f"{STATE_PENDING_DIRECTIVE}:calendar_invitations"
        )
        is None
    )
    assert (
        _validate_client_directive(invitations, state_key=f"{STATE_PENDING_DIRECTIVE}:calendar")
        is None
    )
    assert (
        _validate_client_directive(
            {**proposal, "delegateAgentId": "agent_email"},
            state_key=f"{STATE_PENDING_DIRECTIVE}:calendar",
        )
        is None
    )
    assert (
        _validate_client_directive(
            {**proposal, "kind": "navigate"},
            state_key=f"{STATE_PENDING_DIRECTIVE}:calendar",
        )
        is None
    )
    smuggled = {
        "kind": "action",
        "delegateAgentId": "agent_calendar",
        "payload": {
            **proposal["payload"],  # type: ignore[dict-item]
            "actionId": "preferences.theme",
        },
    }
    assert (
        _validate_client_directive(smuggled, state_key=f"{STATE_PENDING_DIRECTIVE}:calendar")
        is None
    )


# ---------------------------------------------------------------------------
# 2. confirm_prepared_calendar_proposal: execute, idempotency, security refusals
# ---------------------------------------------------------------------------


def _make_tool_context(
    *,
    user_id: str = "owner-1",
    conversation_id: str = "conv-1",
    invocation_id: str = "inv-confirm-1",
    extra_state: dict[str, object] | None = None,
) -> SimpleNamespace:
    state: dict[str, object] = {
        "hussh:user_id": user_id,
        "hussh:conversation_id": conversation_id,
        STATE_EXECUTION_SURFACE: "typed_chat",
        "hussh:pending_calendar_proposal": {
            "proposal_id": "gcal_sealed_proposal_001",
            "account_id": "acct-work",
            "action": "create",
            "review_contract": 1,
            "conversation_id": conversation_id,
        },
        f"{STATE_PENDING_DIRECTIVE}:calendar": _proposal_directive(),
    }
    if extra_state:
        state.update(extra_state)
    return SimpleNamespace(invocation_id=invocation_id, state=state)


@pytest.mark.asyncio
async def test_confirm_prepared_calendar_proposal_executes_and_clears_state(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fake_proposals = SimpleNamespace(executed_receipt=AsyncMock(return_value=None))
    fake_service = SimpleNamespace(
        proposals=fake_proposals,
        execute=AsyncMock(
            return_value={
                "status": "confirmed",
                "action": "create",
                "account_id": "acct-work",
                "calendar_id": "primary",
                "event": {
                    "id": "evt_google_123",
                    "title": "Design Sync",
                    "start": "2026-04-23T21:00:00Z",
                    "end": "2026-04-23T21:30:00Z",
                    "attendees": ["alex@example.com"],
                    "conference_url": "https://meet.google.com/abc-defg-hij",
                    "html_link": "https://calendar.google.com/event?eid=123",
                },
            }
        ),
    )
    monkeypatch.setattr(calendar_tools, "_calendar_service", lambda account_id: fake_service)
    monkeypatch.setattr(
        "hushh_mcp.one_adk.pod_connector_tools.calendar_reads_via_door", lambda: False
    )
    monkeypatch.setattr(
        "hushh_mcp.one_adk.pod_connector_tools.calendar_turn_refusal",
        AsyncMock(return_value=False),
    )

    ctx = _make_tool_context()
    res = await calendar_tools.confirm_prepared_calendar_proposal(ctx)

    assert res["status"] == "confirmed"
    assert res["already_confirmed"] is False
    assert res["proposal_id"] == "gcal_sealed_proposal_001"
    assert res["action"] == "create"
    assert res["event"]["title"] == "Design Sync"
    assert res["event"]["conference_url"] == "https://meet.google.com/abc-defg-hij"
    assert ctx.state["hussh:pending_calendar_proposal"] is None
    assert ctx.state[f"{STATE_PENDING_DIRECTIVE}:calendar"] is None
    fake_service.execute.assert_awaited_once_with(
        user_id="owner-1",
        proposal_id="gcal_sealed_proposal_001",
        account_id="acct-work",
        client_review_contract=1,
    )


@pytest.mark.asyncio
async def test_confirm_prepared_calendar_proposal_idempotent_repeat(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fake_proposals = SimpleNamespace(
        executed_receipt=AsyncMock(
            return_value={
                "action": "create",
                "account_id": "acct-work",
                "event": {
                    "id": "evt_google_123",
                    "title": "Design Sync",
                    "start": "2026-04-23T21:00:00Z",
                    "end": "2026-04-23T21:30:00Z",
                },
            }
        )
    )
    fake_service = SimpleNamespace(proposals=fake_proposals, execute=AsyncMock())
    monkeypatch.setattr(calendar_tools, "_calendar_service", lambda account_id: fake_service)
    monkeypatch.setattr(
        "hushh_mcp.one_adk.pod_connector_tools.calendar_reads_via_door", lambda: False
    )
    monkeypatch.setattr(
        "hushh_mcp.one_adk.pod_connector_tools.calendar_turn_refusal",
        AsyncMock(return_value=False),
    )

    ctx = _make_tool_context()
    res = await calendar_tools.confirm_prepared_calendar_proposal(ctx)

    assert res["status"] == "confirmed"
    assert res["already_confirmed"] is True
    assert res["event"]["id"] == "evt_google_123"
    fake_service.execute.assert_not_awaited()


@pytest.mark.asyncio
async def test_confirm_prepared_calendar_proposal_refuses_untrusted_read_and_scheduled_surface(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fake_service = SimpleNamespace(execute=AsyncMock())
    monkeypatch.setattr(calendar_tools, "_calendar_service", lambda account_id: fake_service)
    monkeypatch.setattr(
        "hushh_mcp.one_adk.pod_connector_tools.calendar_reads_via_door", lambda: False
    )
    monkeypatch.setattr(
        "hushh_mcp.one_adk.pod_connector_tools.calendar_turn_refusal",
        AsyncMock(return_value=False),
    )

    # 1. Untrusted external read in the same turn must refuse.
    tainted_ctx = _make_tool_context(
        invocation_id="inv-tainted",
        extra_state={STATE_EXTERNAL_READ: "inv-tainted"},
    )
    res_tainted = await calendar_tools.confirm_prepared_calendar_proposal(tainted_ctx)
    assert res_tainted["status"] == "refused"
    assert res_tainted["reason_code"] == "untrusted_external_read_active"

    # 2. Scheduled surface must refuse.
    scheduled_ctx = _make_tool_context(
        extra_state={
            STATE_EXECUTION_SURFACE: "scheduled_task",
            STATE_SCHEDULED_ACTION_APPROVAL: {"active": True},
        }
    )
    res_scheduled = await calendar_tools.confirm_prepared_calendar_proposal(scheduled_ctx)
    assert res_scheduled["status"] == "refused"
    assert res_scheduled["reason_code"] == "scheduled_surface_confirmation_refused"

    # 3. Conversation mismatch must refuse.
    mismatch_ctx = _make_tool_context(
        conversation_id="conv-other",
        extra_state={
            "hussh:pending_calendar_proposal": {
                "proposal_id": "gcal_sealed_proposal_001",
                "account_id": "default",
                "action": "create",
                "review_contract": None,
                "conversation_id": "conv-original",
            }
        },
    )
    res_mismatch = await calendar_tools.confirm_prepared_calendar_proposal(mismatch_ctx)
    assert res_mismatch["status"] == "refused"
    assert res_mismatch["reason_code"] == "conversation_mismatch"
    fake_service.execute.assert_not_awaited()


# ---------------------------------------------------------------------------
# 3. PodCalendarService._request: POST /freeBusy with access="read" != 502
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_pod_calendar_request_freebusy_read_does_not_raise_502_unknown_mutation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    conns = SimpleNamespace(require_current=MagicMock())
    svc = PodCalendarService(connections=conns, proposals=SimpleNamespace())

    monkeypatch.setattr(
        "hushh_mcp.services.google_calendar_service.GoogleCalendarService._request",
        AsyncMock(return_value={"calendars": {}}),
    )
    monkeypatch.setattr(
        "hushh_mcp.services.pod_google_connections.credentials.read_login",
        AsyncMock(side_effect=GoogleConnectionError("Hub lookup unavailable", status_code=503)),
    )

    # POST /freeBusy is a read-only check (access="read") — must preserve 503, never 502 unknown mutation.
    with pytest.raises(GoogleConnectionError) as freebusy_exc:
        await svc._request(
            user_id="owner-1",
            method="POST",
            path="/freeBusy",
            access="read",
            payload={"timeMin": "2026-04-23T00:00:00Z", "timeMax": "2026-04-24T00:00:00Z"},
        )
    assert freebusy_exc.value.status_code == 503
    assert "outcome is unknown" not in str(freebusy_exc.value)

    # Genuine write mutation (POST with access="manage") still raises 502 unknown outcome.
    with pytest.raises(GoogleConnectionError) as write_exc:
        await svc._request(
            user_id="owner-1",
            method="POST",
            path="/calendars/primary/events",
            access="manage",
            payload={"summary": "Test"},
        )
    assert write_exc.value.status_code == 502
    assert "outcome is unknown" in str(write_exc.value)


# ---------------------------------------------------------------------------
# 4. /api/one/google/pod-access-token + calendar_list_access_token + cached_bearer
# ---------------------------------------------------------------------------


def test_cached_bearer_handles_naive_datetime_without_type_error() -> None:
    naive_future = (datetime.now(UTC) + timedelta(minutes=30)).replace(tzinfo=None)
    row = {
        "access_token_expires_at": naive_future,
        "access_token_ciphertext": "enc_tok",
        "access_token_iv": "enc_iv",
    }
    token = cached_bearer(
        row,
        aad="google-connection:owner-1",
        force_refresh=False,
        decrypt=lambda env, aad: f"decrypted:{env['ciphertext']}:{aad}",
        now=lambda: datetime.now(UTC),
    )
    assert token == "decrypted:enc_tok:google-connection:owner-1"


@pytest.mark.asyncio
async def test_google_connection_service_calendar_list_access_token_checks_scope(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    svc = GoogleConnectionService(db=object())
    monkeypatch.setattr(svc, "has_service_scope", AsyncMock(return_value=False))
    monkeypatch.setattr(svc, "access_token", AsyncMock(return_value="tok_list"))

    with pytest.raises(GoogleConnectionError) as denied:
        await svc.calendar_list_access_token(user_id="owner-1", account_id="acct-2")
    assert denied.value.status_code == 403
    assert denied.value.reason_code == "calendar_list_permission_required"

    monkeypatch.setattr(svc, "has_service_scope", AsyncMock(return_value=True))
    token = await svc.calendar_list_access_token(
        user_id="owner-1", account_id="acct-2", force_refresh=True
    )
    assert token == "tok_list"
    svc.access_token.assert_awaited_once_with(
        user_id="owner-1",
        service="calendar",
        access_level="read",
        account_id="acct-2",
        force_refresh=True,
    )


def test_pod_access_token_calendar_list_and_sanitized_unexpected_errors(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from api.routes.one import pod_identity_auth
    from hushh_mcp.services import (
        personal_agent_hosting,
        personal_agent_registry_repo,
        pod_access_audit,
    )
    from hushh_mcp.services.pod_request_signing import VerifiedPod

    principal = VerifiedPod("hushh-owner-1", key_id="kid-1", standby=False)
    monkeypatch.setattr(pod_identity_auth, "verify_pod_request", AsyncMock(return_value=principal))

    fake_registry = SimpleNamespace(
        get_by_hushh_id=AsyncMock(return_value={"user_id": "owner-1", "hushh_id": "hushh-owner-1"})
    )
    monkeypatch.setattr(
        personal_agent_registry_repo, "PersonalAgentRegistryRepo", lambda: fake_registry
    )
    monkeypatch.setattr(
        pod_access_audit,
        "resolve_serving_owner_hushh_id",
        AsyncMock(return_value="hushh-owner-1"),
    )
    monkeypatch.setattr(
        personal_agent_hosting,
        "get_owner_hosting_mode",
        AsyncMock(return_value="hussh_pods"),
    )

    service = create_autospec(GoogleConnectionService, instance=True)
    service.status = AsyncMock(
        return_value={
            "connected": True,
            "status": "connected",
            "google_email": "owner@example.com",
            "scope_csv": f"https://www.googleapis.com/auth/calendar.events {CALENDAR_LIST_READ_SCOPE}",
        }
    )
    service.calendar_list_access_token = AsyncMock(return_value="ya29.calendar-list-token")
    service.access_token = AsyncMock(side_effect=RuntimeError("sensitive-db-secret-detail"))
    monkeypatch.setattr(google_route, "get_google_connection_service", lambda: service)

    app = FastAPI()
    app.include_router(google_route.router)
    client = TestClient(app)

    # 1. read_calendar_list routes cleanly to calendar_list_access_token with account_id.
    resp_list = client.post(
        "/api/one/google/pod-access-token",
        json={
            "service": "calendar",
            "action": "access_token",
            "level": "read_calendar_list",
            "account_id": "acct-2",
            "force_refresh": True,
        },
    )
    assert resp_list.status_code == 200
    assert resp_list.json()["accessToken"] == "ya29.calendar-list-token"
    service.calendar_list_access_token.assert_awaited_once_with(
        user_id="owner-1", account_id="acct-2", force_refresh=True
    )

    # 2. Unexpected internal error returns structured 503 without leaking internal detail or 500.
    resp_err = client.post(
        "/api/one/google/pod-access-token",
        json={
            "service": "calendar",
            "action": "access_token",
            "level": "manage",
            "account_id": "acct-2",
        },
    )
    assert resp_err.status_code == 503
    assert resp_err.json()["detail"] == {"code": "GOOGLE_POD_TOKEN_UNAVAILABLE"}
    assert "sensitive-db-secret-detail" not in resp_err.text
