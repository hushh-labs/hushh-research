# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Regression tests for Calendar native directives, prose confirmation, Pod /freeBusy, and Hub token broker."""

from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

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
    client_directives,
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


@pytest.mark.parametrize(
    ("key", "changes", "frames"),
    [
        ("gmail_mailbox", {}, 1),
        ("calendar", {}, 0),
        ("gmail_mailbox", {"proposalId": ""}, 0),
        ("gmail_mailbox", {"extra": "x"}, 0),
    ],
)
def test_native_chat_shows_the_gmail_change_card(key, changes, frames) -> None:
    directive = {
        "kind": "action",
        "delegateAgentId": "agent_email",
        "message": "Archive 2 emails.",
        "stateChanged": False,
        "payload": {
            "type": "gmail.execute_mailbox_proposal",
            "proposalId": "gmod_abc1234567890xyz",
            "action": "archive",
            "label": None,
            "summary": "Archive 2 emails.",
            "confirmLabel": "Archive",
            "expiresAt": "2027-01-01T10:00:00+00:00",
            "messages": [{"subject": "Sale", "sender": "Shop", "receivedAt": None}],
            "truncated": False,
            **changes,
        },
    }
    event = Event(
        id="evt-mail-1",
        author="agent_email",
        invocation_id="inv-1",
        actions=EventActions(state_delta={f"{STATE_PENDING_DIRECTIVE}:{key}": directive}),
    )
    assert len(_parse_directive_frames(_client_directive_frames(event))) == frames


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


@pytest.mark.parametrize("large", [False, True])
def test_calendar_invitation_advice_survives_projection_without_selecting_a_reply(
    large: bool,
) -> None:
    directive = _invitations_directive()
    payload = directive["payload"]
    assert isinstance(payload, dict)
    count = 50 if large else 2
    reason = "בקשה לבדיקה נוספת " * 6 if large else "Conflicts with a meeting."
    review = calendar_tools._sealed_review(
        "owner",
        "chat",
        payload["accountId"],
        payload["timeZone"],
        dict(
            account_email=payload["accountEmail"],
            start_at=payload["startAt"],
            end_at=payload["endAt"],
        ),
        [dict(review_ref=f"{n:064x}", review_revision="a" * 64) for n in range(count)],
        ("grant",),
        advice=[
            dict(decision="declined", scope="instance", reason=reason),
            dict(decision="tentative", scope="series", reason=reason),
        ]
        * (count // 2),
    )
    # Legacy selection fields and notes must never cross the advisory boundary.
    payload["review"] = {
        **review,
        "rows": [
            dict(row, decision="accepted", scope="series", note="private") for row in review["rows"]
        ],
    }
    event = Event(
        author="agent_calendar",
        invocation_id="inv-advice",
        actions=EventActions(
            state_delta={f"{STATE_PENDING_DIRECTIVE}:calendar_invitations": directive}
        ),
    )
    [card] = client_directives(event)
    rows = card["payload"]["review"]["rows"]
    for shown, signed in zip(rows, review["rows"], strict=True):
        assert signed["reason"] == reason
        # If all the explanations would overflow the wire, retain every
        # signed target and both suggestions but omit the optional reasons.
        assert shown == {k: v for k, v in signed.items() if not large or k != "reason"}
    assert rows[0]["suggested_decision"] == "declined"
    assert rows[0]["suggested_scope"] == "instance"
    assert _parse_directive_frames(_client_directive_frames(event)) == [card]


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
# 2. confirm_prepared_calendar_proposal: owner approval, idempotency, security refusals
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
@pytest.mark.parametrize(
    "requested_id", ["", "gcal_sealed_proposal_001", "gcal_unrelated_proposal_002"]
)
async def test_model_cannot_approve_calendar_proposal(
    monkeypatch: pytest.MonkeyPatch,
    requested_id: str,
) -> None:
    fake_proposals = SimpleNamespace(executed_receipt=AsyncMock(return_value=None))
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
    res = await calendar_tools.confirm_prepared_calendar_proposal(ctx, requested_id)
    if requested_id == "gcal_unrelated_proposal_002":
        assert res["reason_code"] == "no_pending_proposal"
        fake_proposals.executed_receipt.assert_not_awaited()
    else:
        assert res["status"] == "confirmation_required"
        assert res["proposal_id"] == "gcal_sealed_proposal_001"
    assert ctx.state["hussh:pending_calendar_proposal"] is not None
    assert ctx.state[f"{STATE_PENDING_DIRECTIVE}:calendar"] is not None
    fake_service.execute.assert_not_awaited()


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
                    "conference_url": "https://meet.google.com/guessed",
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
    assert "conference_url" not in res["event"]
    assert ctx.state["hussh:pending_calendar_proposal"] is None
    assert ctx.state[f"{STATE_PENDING_DIRECTIVE}:calendar"] is None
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
        lifetime=None,
    )


@pytest.fixture
def calendar_broker(monkeypatch: pytest.MonkeyPatch):
    from api.routes.one import pod_identity_auth
    from hushh_mcp.services import (
        owner_placement_guard,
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

    monkeypatch.setattr(owner_placement_guard, "admit_hub_content", AsyncMock())
    service = GoogleConnectionService(db=object())
    scopes = (*service.scopes("calendar", "manage"), CALENDAR_LIST_READ_SCOPE)
    row = {
        "status": "connected",
        "provider_email": "owner@example.com",
        "provider_subject": "subject-1",
        "access_level": "manage",
        "scope_csv": " ".join(scopes),
        "connected_at": "2026-12-01",
        "refresh_token_ciphertext": "approved-1",
        "access_token_ciphertext": "token-1",
        "access_token_expires_at": datetime.now(UTC) + timedelta(seconds=120),
    }
    monkeypatch.setattr(service, "_calendar_account", AsyncMock(side_effect=lambda *_: dict(row)))
    monkeypatch.setattr(service, "_decrypt", lambda envelope, **kw: envelope["ciphertext"])
    monkeypatch.setattr(service, "is_configured", lambda: True)
    monkeypatch.setattr(google_route, "get_google_connection_service", lambda: service)
    app = FastAPI()
    app.include_router(google_route.router)
    with TestClient(app) as client:

        def issue(**kwargs):
            return client.post(
                "/api/one/google/pod-access-token",
                json={"service": "calendar", "account_id": "acct-2", **kwargs},
            )

        yield service, row, issue


def test_pod_broker_bounds_lifetime_and_binds_same_account_reconnection(calendar_broker) -> None:
    _, row, issue = calendar_broker
    first = issue(action="access_token", level="read_calendar_list").json()
    assert first["accessToken"] == "token-1"
    assert 0 < first["expiresInS"] <= 120
    row["access_token_ciphertext"] = "token-2"
    row["access_token_expires_at"] = datetime.now(UTC) + timedelta(hours=1)
    refreshed = issue(action="access_token").json()
    assert refreshed["accessToken"] == "token-2"
    assert refreshed["expiresInS"] == 900
    assert refreshed["credentialId"] == first["credentialId"]
    row["refresh_token_ciphertext"] = "approved-2"
    reconnected = issue(action="grant").json()
    assert reconnected["credentialId"] != first["credentialId"]
    assert reconnected["accountSubject"] == first["accountSubject"]
    assert "accessToken" not in reconnected


@pytest.mark.parametrize("lifetime", [45, None])
def test_pod_broker_primary_refresh_never_extends_provider_lifetime(
    calendar_broker, monkeypatch, lifetime
) -> None:
    service, row, issue = calendar_broker
    snapshot = {
        **row,
        "connection_status": "connected",
        "grant_status": "connected",
        "grant_revision": "1",
        "service_status": "connected",
        "service_scope_csv": row["scope_csv"],
    }
    written = []

    async def execute(sql, params):
        if sql.startswith("UPDATE"):
            written.append(params["expires_at"])
            return SimpleNamespace(data=[{"user_id": "owner-1"}])
        return SimpleNamespace(data=[dict(snapshot)])

    monkeypatch.setattr(service, "_execute_raw_async", execute)
    monkeypatch.setattr(service, "_client_id", lambda: "client")
    monkeypatch.setattr(service, "_client_secret", lambda: "synthetic")
    monkeypatch.setattr(service, "_encrypt", lambda *a, **kw: {"ciphertext": "new"})
    provider = AsyncMock(return_value={"access_token": "fresh", "expires_in": lifetime})
    monkeypatch.setattr(service, "_post_form", provider)
    result = issue(action="access_token", account_id="default", force_refresh=True).json()
    provider.assert_awaited_once()
    assert result["accessToken"] == "fresh"
    assert 0 < result["expiresInS"] <= (lifetime or 1)
    if lifetime is None:
        assert written == [None]
    else:
        assert written[0] <= datetime.now(UTC) + timedelta(seconds=lifetime)
    snapshot["grant_revision"] = "2"
    changed = issue(action="grant", account_id="default").json()
    assert changed["credentialId"] != result["credentialId"]


def test_pod_broker_rejects_replacement_during_mint(calendar_broker, monkeypatch) -> None:
    service, row, issue = calendar_broker

    def reconnect(envelope, **kw):
        row["refresh_token_ciphertext"] = "approved-2"
        return "wrong-generation"

    monkeypatch.setattr(service, "_decrypt", reconnect)
    response = issue(action="access_token")
    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "calendar_connection_changed"
    assert "wrong-generation" not in response.text


@pytest.mark.parametrize("account_id", ["default", "acct-2"])
def test_calendar_refresh_write_conflict_never_returns_a_superseded_token(
    calendar_broker, monkeypatch, account_id
) -> None:
    service, row, issue = calendar_broker
    row["refresh_token_iv"] = "iv"
    snapshot = {
        **row,
        "connection_status": "connected",
        "grant_status": "connected",
        "grant_revision": "1",
        "service_status": "connected",
        "service_scope_csv": row["scope_csv"],
    }

    async def execute(sql, params):
        return SimpleNamespace(data=[] if sql.startswith("UPDATE") else [dict(snapshot)])

    monkeypatch.setattr(service, "_execute_raw_async", execute)
    monkeypatch.setattr(service, "_client_id", lambda: "client")
    monkeypatch.setattr(service, "_client_secret", lambda: "synthetic")
    monkeypatch.setattr(service, "_encrypt", lambda *a, **kw: {"ciphertext": "new"})
    provider = AsyncMock(return_value={"access_token": "superseded", "expires_in": 300})
    monkeypatch.setattr(service, "_post_form", provider)
    response = issue(action="access_token", account_id=account_id, force_refresh=True)
    provider.assert_awaited_once()
    assert response.status_code == 409
    assert response.json()["detail"] == {"code": "calendar_connection_changed"}
    assert "superseded" not in response.text


@pytest.mark.parametrize(
    ("provider_error", "status", "code"),
    [
        ("invalid_grant", 401, "google_reauthorization_required"),
        ("unauthorized_client", 401, "google_reauthorization_required"),
        ("invalid_client", 502, "GOOGLE_CONNECTION_ERROR"),
    ],
)
def test_calendar_refresh_only_requests_reconnection_for_provider_rejected_grants(
    calendar_broker, monkeypatch, provider_error, status, code
) -> None:
    service, row, issue = calendar_broker
    row["refresh_token_iv"] = "iv"
    monkeypatch.setattr(service, "_client_id", lambda: "client")
    monkeypatch.setattr(service, "_client_secret", lambda: "synthetic")
    mark = AsyncMock()
    monkeypatch.setattr(service, "_mark_additional_needs_reauth", mark)
    provider = SimpleNamespace(status_code=400, json=lambda: {"error": provider_error})
    monkeypatch.setattr("httpx.AsyncClient.post", AsyncMock(return_value=provider))
    response = issue(action="access_token", force_refresh=True)
    assert response.status_code == status
    assert response.json()["detail"] == {"code": code}
    assert mark.await_count == (1 if status == 401 else 0)


def test_pod_calendar_inventory_can_explain_an_incomplete_grant_without_a_token(
    calendar_broker,
) -> None:
    _, row, issue = calendar_broker
    row["scope_csv"] = "https://www.googleapis.com/auth/calendar.calendarlist.readonly"
    inventory = issue(action="grant")
    assert inventory.status_code == 200
    assert inventory.json()["status"] == "needs_reauth"
    assert not inventory.json()["connected"]
    assert "accessToken" not in inventory.json()
    denied = issue(action="access_token")
    assert denied.status_code == 403
    assert denied.json()["detail"]["code"] == "SCOPE_NOT_GRANTED"


def test_pod_access_token_calendar_list_and_sanitized_unexpected_errors(
    calendar_broker,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    service, row, issue = calendar_broker
    row["scope_csv"] = " ".join(service.scopes("calendar", "manage"))
    denied = issue(action="access_token", level="read_calendar_list")
    assert denied.status_code == 403
    assert denied.json()["detail"]["code"] == "calendar_list_permission_required"

    def unavailable(*args, **kwargs):
        raise RuntimeError("sensitive-db-secret-detail")

    monkeypatch.setattr(service, "_decrypt", unavailable)
    resp_err = issue(action="access_token", level="manage")
    assert resp_err.status_code == 503
    assert resp_err.json()["detail"] == {"code": "GOOGLE_POD_TOKEN_UNAVAILABLE"}
    assert "sensitive-db-secret-detail" not in resp_err.text
