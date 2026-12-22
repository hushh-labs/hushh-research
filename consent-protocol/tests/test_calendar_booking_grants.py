"""A Pod login is evidence for guidance, never authority for hosted booking."""

from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from api.routes.one.calendar_booking_links import safe
from hushh_mcp.agents.calendar import booking_tools
from hushh_mcp.one_adk import pod_connector_tools as pod
from hushh_mcp.services import calendar_link_provider as provider
from hushh_mcp.services import pod_connector_credentials as credentials
from hushh_mcp.services.calendar_availability_rules import EventType
from hushh_mcp.services.google_connection_contract import GoogleConnectionError
from hushh_mcp.services.pod_google_connections import PodGoogleConnections
from hushh_mcp.services.pod_hub_client import PodHubClient, PodHubUnavailable


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "row, reason",
    [
        (None, "calendar_no_eligible_account"),
        ({"grant_generation": ""}, "coverage_incomplete"),
        ({"access_level": None}, "coverage_incomplete"),
        ({"access_level": "read"}, "calendar_permission_required"),
        ({"calendar_list_access": False}, "calendar_booking_coverage_required"),
    ],
)
async def test_booking_inventory_preserves_grant_diagnosis(monkeypatch, row, reason):
    account = {
        "account_id": "default",
        "connected": True,
        "status": "connected",
        "grant_generation": "generation",
        "calendar_list_access": True,
        "access_level": "manage",
    }
    service = SimpleNamespace(
        calendar_accounts_status=AsyncMock(
            return_value={"accounts": [account | row] if row is not None else []}
        )
    )
    monkeypatch.setattr(provider, "get_google_connection_service", lambda: service)
    adapter = provider.GoogleLinkProvider()
    monkeypatch.setattr(adapter, "admit", AsyncMock())
    with pytest.raises(GoogleConnectionError) as denied:
        provider.resolve(EventType(max_uses=1), await adapter.inventory("owner"))
    assert denied.value.reason_code == reason


@pytest.fixture
def booking(monkeypatch):
    ctx = SimpleNamespace(
        state={"hussh:user_id": "owner", "temp:one_execution_surface": "typed_chat"},
        invocation_id="turn",
    )
    monkeypatch.setattr(booking_tools, "calendar_turn_refusal", AsyncMock(return_value=None))
    monkeypatch.setattr(booking_tools, "require_action", AsyncMock(return_value=None))
    monkeypatch.setattr(pod, "private_pod_runtime", lambda: True)
    monkeypatch.setattr(pod, "pod_owner_user_id", lambda: "owner")
    monkeypatch.setattr(PodGoogleConnections, "_hosted_ace_brokered", staticmethod(lambda: True))
    post = Mock()
    monkeypatch.setattr(PodHubClient, "post", post)
    monkeypatch.setattr(credentials, "ensure_loaded", AsyncMock(return_value=True))
    local = Mock(return_value=())
    monkeypatch.setattr(credentials, "connector_account_credentials", local)
    return ctx, post, local


def grant(level):
    scope = "https://www.googleapis.com/auth/calendar."
    return SimpleNamespace(
        connector_id="calendar",
        status="connected",
        refresh_token=object(),
        granted_scopes=(scope + level, scope + "freebusy"),
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "status, code, local_grants, expected",
    [
        (403, "calendar_permission_required", (), "calendar_permission_required"),
        (403, "calendar_permission_required", ("events.readonly",), "calendar_permission_required"),
        (
            403,
            "calendar_permission_required",
            ("events.readonly", "events"),
            "calendar_booking_custody_unavailable",
        ),
        (409, "calendar_no_eligible_account", (), "calendar_no_eligible_account"),
        (409, "calendar_no_eligible_account", ("events",), "calendar_booking_custody_unavailable"),
        (503, "calendar_permission_required", (), "calendar_booking_unavailable"),
        (503, "coverage_incomplete", ("events",), "calendar_booking_unavailable"),
        (403, "GOOGLE_POD_TOKEN_REFUSED", (), "calendar_booking_unavailable"),
    ],
)
async def test_booking_guidance(booking, status, code, local_grants, expected):
    ctx, post, local = booking
    local.return_value = tuple(map(grant, local_grants))
    post.return_value = SimpleNamespace(status_code=status, json=lambda: {"detail": {"code": code}})
    result = await booking_tools.propose_calendar_booking_link(ctx, settings=EventType(max_uses=1))
    assert result["status"] == "failed" and result["reason"] == expected
    assert "directive" not in result
    if expected != "calendar_permission_required":
        assert "Do not retry" in result["next_step"]
        assert "disconnect" not in result["message"].lower()
        assert "permission" not in result["message"].lower()
    if local.called:
        local.assert_called_once_with("calendar", include_hub_bridge=False)
    post.assert_called_once()


@pytest.mark.asyncio
async def test_booking_unknown_local_inventory_is_not_missing_permission(booking):
    ctx, post, local = booking
    local.side_effect = credentials.ConnectorCredentialsUnavailable()
    post.return_value = SimpleNamespace(
        status_code=403, json=lambda: {"detail": {"code": "calendar_permission_required"}}
    )
    result = await booking_tools.propose_calendar_booking_link(ctx)
    assert result["reason"] == "calendar_booking_unavailable"
    post.assert_called_once()


@pytest.mark.asyncio
async def test_booking_outage_never_replays_or_falls_back(booking):
    ctx, post, local = booking
    post.side_effect = PodHubUnavailable("synthetic outage")
    result = await booking_tools.propose_calendar_booking_link(ctx)
    assert result["reason"] == "calendar_booking_unavailable"
    post.assert_called_once()
    local.assert_not_called()


@pytest.mark.asyncio
async def test_brokered_single_use_review(booking):
    ctx, post, local = booking
    data = {"id": "review", "event": {"max_uses": 1}}
    post.return_value = SimpleNamespace(
        status_code=200, json=lambda: {"status": "ok", "data": data}
    )
    result = await booking_tools.propose_calendar_booking_link(ctx, settings=EventType(max_uses=1))
    post.assert_called_once()
    request = post.call_args.kwargs["json"]["calendar_review"]
    assert request["action"] == "review" and request["event"] == {"max_uses": 1}
    assert result["directive"]["payload"] == {
        "type": "calendar.review_booking",
        "reviewId": "review",
    }
    assert result["link"]["Uses"] == "Works for one booking"
    assert "max_uses" not in str(result) and "event" not in result
    assert "in this chat" in result["message"] and "in Calendar" not in result["message"]
    local.assert_not_called()


@pytest.mark.asyncio
async def test_review_and_links_speak_plain_words(booking):
    ctx, post, _ = booking
    event = {
        "title": "30 Min Meeting",
        "duration_minutes": 30,
        "location_config": {"kind": "google_meet", "value": ""},
        "max_uses": None,
        "requires_owner_confirmation": True,
        "slug": "meeting",
    }
    post.return_value = SimpleNamespace(
        status_code=200, json=lambda: {"data": {"id": "review", "event": event}}
    )
    result = await booking_tools.propose_calendar_booking_link(ctx)
    assert result["link"] == {
        "Title": "30 Min Meeting",
        "Length": "30 minutes",
        "Meeting": "Google Meet",
        "Uses": "Can be booked more than once",
        "Approval": "You approve each booking",
    }
    links = {
        "links": [{"id": "l1", "event": event | {"max_uses": 1}, "url": "https://x"}],
        "bookings": [],
    }
    post.return_value = SimpleNamespace(status_code=200, json=lambda: {"data": links})
    listed = await booking_tools.calendar_booking_links(ctx)
    assert listed["links"][0]["link"]["Uses"] == "Works for one booking"
    assert listed["links"][0]["id"] == "l1" and listed["links"][0]["url"] == "https://x"
    assert "max_uses" not in str(listed) and "slug" not in str(listed)


@pytest.mark.asyncio
async def test_private_only_booking_does_not_cross_custody(booking, monkeypatch):
    ctx, post, local = booking
    monkeypatch.setattr(PodGoogleConnections, "_hosted_ace_brokered", staticmethod(lambda: False))
    result = await booking_tools.propose_calendar_booking_link(ctx)
    assert result["reason"] == "calendar_booking_unavailable"
    assert "directive" not in result
    post.assert_not_called()
    local.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize("max_uses", [None, 2])
async def test_chat_refuses_a_review_that_loses_the_one_use_limit(booking, max_uses):
    ctx, post, _ = booking
    data = {"id": "review", "event": {"max_uses": max_uses}}
    post.return_value = SimpleNamespace(status_code=200, json=lambda: {"data": data})
    result = await booking_tools.propose_calendar_booking_link(ctx, settings=EventType(max_uses=1))
    assert result["reason"] == "calendar_booking_limit_unverified"
    assert "directive" not in result


@pytest.mark.asyncio
async def test_owner_409_keeps_its_reason_and_guest_409_stays_generic():
    async def unavailable():
        raise provider.no_eligible_account()

    owner_response = await safe(unavailable(), owner_action="review")
    assert owner_response.status_code == 409
    assert b"calendar_no_eligible_account" in owner_response.body
    assert b"This time or link is no longer available" not in owner_response.body
    guest_response = await safe(unavailable())
    assert guest_response.status_code == 409
    assert b"calendar_no_eligible_account" not in guest_response.body
    assert b"This time or link is no longer available" in guest_response.body


@pytest.mark.asyncio
async def test_signed_chat_stages_private_review_only_after_custody_handshake(booking, monkeypatch):
    from hushh_mcp.services.calendar_pod_booking import PrivateCalendarProvider

    ctx, post, _ = booking
    accounts = {
        "default": {
            "google_email": "private@example.com",
            "access_level": "manage",
            "calendar_list_access": True,
            "grant_generation": "a" * 64,
        }
    }
    inventory = AsyncMock(return_value=accounts)
    monkeypatch.setattr(PrivateCalendarProvider, "inventory", inventory)
    post.side_effect = [
        SimpleNamespace(
            status_code=200,
            json=lambda: {"data": {"private_review_required": {"pod_id": "serving-pod"}}},
        ),
        SimpleNamespace(
            status_code=200,
            json=lambda: {"data": {"id": "pod-review", "event": {"max_uses": 1}}},
        ),
    ]

    result = await booking_tools.propose_calendar_booking_link(ctx, settings=EventType(max_uses=1))

    assert result["directive"]["payload"]["reviewId"] == "pod-review"
    assert result["link"] == {"Uses": "Works for one booking"}
    inventory.assert_awaited_once_with("owner")
    first, second = (call.kwargs["json"] for call in post.call_args_list)
    assert first["calendar_review"] == second["calendar_review"]
    assert "private_inventory" not in first
    assert second["private_inventory"] == accounts
