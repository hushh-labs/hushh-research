"""Tests for close-match people lookup and multi-attendee Calendar free/busy."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import httpx
import pytest
from pydantic import ValidationError

from hushh_mcp.agents.calendar import tools as calendar_tools
from hushh_mcp.one_adk import action_tools, contacts_tool
from hushh_mcp.one_adk import pod_data_door_specialist as pod_side
from hushh_mcp.services import google_calendar_service, pod_hub_client
from hushh_mcp.services import pod_data_door as door
from hushh_mcp.services.connections_chat_service import ConnectionsChatService
from hushh_mcp.services.google_calendar_service import GoogleCalendarService
from tests.services.test_google_calendar_service import (
    _Connections,
    _Db,
    _provider_response,
    _record_calendar_provider,
)


def _ctx(state: dict | None = None, *, invocation_id: str = "inv-1") -> SimpleNamespace:
    base = {
        "hussh:user_id": "owner-1",
        "hussh:conversation_id": "conv-1",
        "hussh:timezone": "America/Los_Angeles",
        "temp:one_execution_surface": "typed_chat",
    }
    if state:
        base.update(state)
    return SimpleNamespace(state=base, invocation_id=invocation_id)


# ---------------------------------------------------------------------------
# Requirement 1: Close-match people lookup (Chrish -> Chris)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_list_my_connections_surfaces_close_match_for_typo_without_guessing(
    monkeypatch,
) -> None:
    sample_connections = [
        {
            "connectionId": "conn-1",
            "userId": "u-manish",
            "displayName": "Manish Sainani",
            "email": "manish@hushh.ai",
        },
        {
            "connectionId": "conn-2",
            "userId": "u-chris",
            "displayName": "Chris Park",
            "email": "chris@hushh.ai",
        },
        {
            "connectionId": "conn-3",
            "userId": "u-priya",
            "displayName": "Priya Patel",
            "email": "priya@example.com",
        },
    ]
    fake_service = MagicMock()
    fake_service.list_connections.return_value = sample_connections
    monkeypatch.setattr(action_tools, "ConnectionsService", lambda: fake_service)
    monkeypatch.setattr(
        action_tools, "_information_read_user_id", AsyncMock(return_value=("owner-1", None))
    )
    monkeypatch.setattr(
        "hushh_mcp.services.pod_information_discovery.private_information_discovery",
        lambda _uid: None,
    )

    # Single typo query: does not pretend Chrish is an exact connection, surfaces Chris Park.
    res_single = await action_tools.list_my_connections(_ctx(), query="Chrish")
    assert res_single["status"] == "ok"
    assert res_single["connections"] == []
    assert res_single["count"] == 0
    assert res_single["total_connections"] == 3
    assert len(res_single["near_matches"]) == 1
    assert res_single["near_matches"][0]["query"] == "Chrish"
    assert res_single["near_matches"][0]["suggestions"][0]["displayName"] == "Chris Park"
    # Someone only similar is not confirmed, so One is given no address for them.
    assert "@" not in str(res_single["near_matches"])
    assert "Did you mean Chris Park instead of Chrish?" in res_single["suggestion_message"]

    # Compound query: resolves Manish Sainani directly and asks Did you mean Chris Park for Chrish.
    res_compound = await action_tools.list_my_connections(_ctx(), query="Manish and Chrish")
    assert res_compound["status"] == "ok"
    assert [c["displayName"] for c in res_compound["connections"]] == ["Manish Sainani"]
    assert res_compound["count"] == 1
    assert res_compound["near_matches"][0]["query"] == "Chrish"
    assert res_compound["near_matches"][0]["suggestions"][0]["displayName"] == "Chris Park"

    # Empty query retains exact existing full-list contract.
    res_all = await action_tools.list_my_connections(_ctx())
    assert res_all["status"] == "ok"
    assert res_all["count"] == 3
    assert "near_matches" not in res_all


@pytest.mark.asyncio
async def test_list_my_connections_routes_inner_substrings_to_near_matches_not_definite(
    monkeypatch,
) -> None:
    fake_service = MagicMock()
    monkeypatch.setattr(action_tools, "ConnectionsService", lambda: fake_service)
    monkeypatch.setattr(
        action_tools, "_information_read_user_id", AsyncMock(return_value=("owner-1", None))
    )
    monkeypatch.setattr(
        "hushh_mcp.services.pod_information_discovery.private_information_discovery",
        lambda _uid: None,
    )

    # "Ian" is an inner substring of "Brian Lee": NEVER a definite connection.
    fake_service.list_connections.return_value = [
        {
            "connectionId": "conn-brian",
            "userId": "u-brian",
            "displayName": "Brian Lee",
            "email": "brian@example.com",
        },
    ]
    res_ian = await action_tools.list_my_connections(_ctx(), query="Ian")
    assert res_ian["status"] == "ok"
    assert res_ian["connections"] == []
    assert res_ian["count"] == 0
    assert res_ian["near_matches"][0]["query"] == "Ian"
    assert [s["displayName"] for s in res_ian["near_matches"][0]["suggestions"]] == ["Brian Lee"]
    assert "Did you mean Brian Lee instead of Ian?" in res_ian["suggestion_message"]

    # "Ana" is an inner substring of "Diana Paul": NEVER a definite connection.
    fake_service.list_connections.return_value = [
        {
            "connectionId": "conn-diana",
            "userId": "u-diana",
            "displayName": "Diana Paul",
            "email": "diana@example.com",
        },
    ]
    res_ana = await action_tools.list_my_connections(_ctx(), query="Ana")
    assert res_ana["status"] == "ok"
    assert res_ana["connections"] == []
    assert res_ana["count"] == 0
    assert res_ana["near_matches"][0]["query"] == "Ana"
    assert [s["displayName"] for s in res_ana["near_matches"][0]["suggestions"]] == ["Diana Paul"]
    assert "Did you mean Diana Paul instead of Ana?" in res_ana["suggestion_message"]

    # "Sam": word-boundary prefix "Samantha Ray" is a definite match, so inner
    # substring "Osama Khan" is excluded cleanly without a needless follow-up question.
    fake_service.list_connections.return_value = [
        {
            "connectionId": "conn-sam",
            "userId": "u-sam",
            "displayName": "Samantha Ray",
            "email": "samantha@example.com",
        },
        {
            "connectionId": "conn-osama",
            "userId": "u-osama",
            "displayName": "Osama Khan",
            "email": "osama@example.com",
        },
    ]
    res_sam = await action_tools.list_my_connections(_ctx(), query="Sam")
    assert res_sam["status"] == "ok"
    assert [c["displayName"] for c in res_sam["connections"]] == ["Samantha Ray"]
    assert res_sam["count"] == 1
    assert "near_matches" not in res_sam
    assert "suggestion_message" not in res_sam

    # Correctly spelled names with definite matches must never trigger "Did you also mean" noise.
    fake_service.list_connections.return_value = [
        {
            "connectionId": "conn-john",
            "userId": "u-john",
            "displayName": "John Smith",
            "email": "john@example.com",
        },
        {
            "connectionId": "conn-jon",
            "userId": "u-jon",
            "displayName": "Jon Smyth",
            "email": "jon@example.com",
        },
        {
            "connectionId": "conn-ian",
            "userId": "u-ian",
            "displayName": "Ian Holt",
            "email": "ian@example.com",
        },
        {
            "connectionId": "conn-brian",
            "userId": "u-brian",
            "displayName": "Brian Lee",
            "email": "brian@example.com",
        },
        {
            "connectionId": "conn-priya",
            "userId": "u-priya",
            "displayName": "Priya Shah",
            "email": "priya@example.com",
        },
        {
            "connectionId": "conn-pria",
            "userId": "u-pria",
            "displayName": "Pria Nair",
            "email": "pria@example.com",
        },
    ]
    for q, expected_name in (
        ("John", "John Smith"),
        ("Ian", "Ian Holt"),
        ("Priya", "Priya Shah"),
    ):
        res_clean = await action_tools.list_my_connections(_ctx(), query=q)
        assert [c["displayName"] for c in res_clean["connections"]] == [expected_name]
        assert "near_matches" not in res_clean
        assert "suggestion_message" not in res_clean


def test_connections_chat_service_list_my_connections_suggests_close_matches() -> None:
    def _build_tool(pool: list[dict[str, str]]):
        svc = MagicMock()

        def _page(user_id, *, query="", page=1, limit=25):
            if not query:
                return {"items": pool, "page": page, "limit": limit, "total": len(pool)}
            # Mirror SQL POSITION(:query IN normalized_name) > 0 substring behavior.
            needle = query.strip().lower()
            hits = [row for row in pool if needle in row["displayName"].lower()]
            return {"items": hits, "page": page, "limit": limit, "total": len(hits)}

        svc.list_connections_page.side_effect = _page
        return ConnectionsChatService(service=svc)._build_tools("owner-1")["list_my_connections"]

    typo_tool = _build_tool(
        [
            {"connectionId": "c1", "userId": "u1", "displayName": "Manish Sainani"},
            {"connectionId": "c2", "userId": "u2", "displayName": "Chris Park"},
        ]
    )
    res_typo = typo_tool(query="Chrish")
    assert res_typo["items"] == []
    assert res_typo["near_matches"][0]["query"] == "Chrish"
    assert res_typo["near_matches"][0]["suggestions"][0]["displayName"] == "Chris Park"
    assert "Did you mean Chris Park instead of Chrish?" in res_typo["suggestion_message"]

    # Inner-substring SQL hits must be demoted out of items into near_matches.
    res_ian = _build_tool([{"connectionId": "c3", "userId": "u3", "displayName": "Brian Lee"}])(
        query="Ian"
    )
    assert res_ian["items"] == []
    assert [s["displayName"] for s in res_ian["near_matches"][0]["suggestions"]] == ["Brian Lee"]

    res_ana = _build_tool([{"connectionId": "c4", "userId": "u4", "displayName": "Diana Paul"}])(
        query="Ana"
    )
    assert res_ana["items"] == []
    assert [s["displayName"] for s in res_ana["near_matches"][0]["suggestions"]] == ["Diana Paul"]

    res_sam = _build_tool(
        [
            {"connectionId": "c5", "userId": "u5", "displayName": "Samantha Ray"},
            {"connectionId": "c6", "userId": "u6", "displayName": "Osama Khan"},
        ]
    )(query="Sam")
    assert [row["displayName"] for row in res_sam["items"]] == ["Samantha Ray"]
    assert "near_matches" not in res_sam
    assert "suggestion_message" not in res_sam

    res_ian_definite = _build_tool(
        [
            {"connectionId": "c7", "userId": "u7", "displayName": "Ian Holt"},
            {"connectionId": "c8", "userId": "u8", "displayName": "Brian Lee"},
        ]
    )(query="Ian")
    assert [row["displayName"] for row in res_ian_definite["items"]] == ["Ian Holt"]
    assert "near_matches" not in res_ian_definite
    assert "suggestion_message" not in res_ian_definite

    # Compound fallback ("Ian and Chrish"): definite Ian Holt has no near-match noise,
    # Chrish suggests Chris Evans, and total reflects the matched item count (1, not 0).
    res_compound_fallback = _build_tool(
        [
            {"connectionId": "c7", "userId": "u7", "displayName": "Ian Holt"},
            {"connectionId": "c8", "userId": "u8", "displayName": "Brian Lee"},
            {"connectionId": "c9", "userId": "u9", "displayName": "Diana Paul"},
            {"connectionId": "c10", "userId": "u10", "displayName": "Chris Evans"},
        ]
    )(query="Ian and Chrish")
    assert [row["displayName"] for row in res_compound_fallback["items"]] == ["Ian Holt"]
    assert res_compound_fallback["total"] == 1
    assert [nm["query"] for nm in res_compound_fallback["near_matches"]] == ["Chrish"]
    assert [s["displayName"] for s in res_compound_fallback["near_matches"][0]["suggestions"]] == [
        "Chris Evans"
    ]
    assert "Brian Lee" not in res_compound_fallback["suggestion_message"]
    assert (
        "Did you mean Chris Evans instead of Chrish?" in res_compound_fallback["suggestion_message"]
    )


@pytest.mark.asyncio
async def test_search_my_contacts_surfaces_typo_near_matches_without_auto_inviting(
    monkeypatch,
) -> None:
    async def _fake_owner(_ctx, _provider):
        return "owner-1"

    monkeypatch.setattr("hushh_mcp.one_adk.pod_connector_tools.pod_tool_owner", _fake_owner)

    fake_people = SimpleNamespace(
        contacts_grant_binding=lambda level="read": ("cred-1", "sub-1", "100", "contacts.readonly"),
        ContactsUnavailable=RuntimeError,
    )

    async def _search_contacts(query="", *, limit=10, emails_only=False, other=False):
        if query.casefold() == "manish":
            return [{"name": "Manish Sainani", "emails": ["manish@hushh.ai"]}]
        if query.casefold() == "chrish":
            return []
        if query.casefold() == "chri":
            return [{"name": "Chris Park", "emails": ["chris@hushh.ai"]}]
        return []

    fake_people.search_contacts = _search_contacts

    import hushh_mcp.pod_connectors as pod_connectors_pkg

    monkeypatch.setattr(pod_connectors_pkg, "google_people", fake_people, raising=False)
    with patch.dict("sys.modules", {"hushh_mcp.pod_connectors.google_people": fake_people}):
        # Direct non-calendar search for typo "Chrish"
        direct = await contacts_tool.search_my_contacts(_ctx(), query="Chrish")
        assert direct["status"] == "ok"
        assert direct["people"] == []
        assert [p["name"] for p in direct["near_matches"]] == ["Chris Park"]
        assert "Did you mean Chris Park?" in direct["message"]

        # Calendar multi-guest lookup: never auto-selects near match or leaks raw email
        cal = await contacts_tool.search_my_contacts(
            _ctx(), for_calendar=True, queries=["Manish", "Chrish"]
        )
        assert cal["status"] == "ok"
        assert cal["attendee_choices"] == []
        assert cal["unresolved_queries"] == ["Chrish"]
        assert cal["near_matches"] == [
            {
                "query": "Chrish",
                "suggestions": [{"name": "Chris Park", "mailbox_hint": "c… (hushh.ai)"}],
            }
        ]
        assert "chris@hushh.ai" not in str(cal)
        assert "Did you mean Chris Park instead of Chrish?" in cal["message"]


# ---------------------------------------------------------------------------
# Requirement 2: Multi-attendee Google Calendar Free/Busy & mutual openings
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_calendar_availability_checks_attendee_freebusy_and_isolates_private_calendars(
    monkeypatch,
) -> None:
    service = GoogleCalendarService(db=_Db(), connections=_Connections())
    start = "2030-12-11T17:00:00Z"  # 09:00 PST
    end = "2030-12-11T21:00:00Z"  # 13:00 PST

    responses = iter(
        [
            _provider_response(
                200,
                {
                    "timeZone": "America/Los_Angeles",
                    "calendars": {
                        "primary": {
                            "busy": [
                                {"start": "2030-12-11T17:00:00Z", "end": "2030-12-11T18:00:00Z"}
                            ]
                        }
                    },
                },
            ),
            _provider_response(
                200,
                {
                    "calendars": {
                        "manish@hushh.ai": {
                            "busy": [
                                {"start": "2030-12-11T18:00:00Z", "end": "2030-12-11T19:00:00Z"}
                            ]
                        },
                        "private@gmail.com": {
                            "errors": [{"domain": "global", "reason": "notFound"}],
                            "busy": [],
                        },
                    }
                },
            ),
        ]
    )
    requests: list[dict] = []
    real_async_client = httpx.AsyncClient

    def _handler(request: httpx.Request) -> httpx.Response:
        import json as _json

        requests.append(
            {
                "method": request.method,
                "url": str(request.url),
                "json": _json.loads(request.content.decode()) if request.content else None,
            }
        )
        return next(responses)

    transport = httpx.MockTransport(_handler)
    monkeypatch.setattr(
        "hushh_mcp.services.google_calendar_service.httpx.AsyncClient",
        lambda *a, **k: real_async_client(transport=transport),
    )
    monkeypatch.setattr(calendar_tools, "get_google_calendar_service", lambda: service)

    result = await calendar_tools.calendar_availability(
        _ctx(),
        start_at=start,
        end_at=end,
        attendee_emails=["manish@hushh.ai", "private@gmail.com", "MANISH@HUSHH.AI"],
    )

    assert result["status"] == "ok"
    assert result["readable_attendees"] == ["m… (hushh.ai)"]
    assert result["private_attendees"] == ["p… (gmail.com)"]
    assert "checked_attendees" not in result
    assert "unavailable_attendees" not in result
    assert "p… (gmail.com)" in result["attendee_visibility_note"]
    assert "@" not in str(result)
    by_name = {item["name"]: item for item in result["attendee_availability"]}
    assert by_name["m… (hushh.ai)"]["status"] == "calendar_visible"
    assert by_name["m… (hushh.ai)"]["busy"][0]["local_start"] == "2030-12-11T10:00:00-08:00"
    assert by_name["p… (gmail.com)"]["status"] == "calendar_private"
    assert by_name["p… (gmail.com)"]["reason"] == "not_shared"
    assert len(requests) == 2
    assert requests[1]["json"]["items"] == [
        {"id": "manish@hushh.ai"},
        {"id": "private@gmail.com"},
    ]


@pytest.mark.asyncio
async def test_calendar_free_slots_intersects_visible_attendees_and_discloses_private_ones(
    monkeypatch,
) -> None:
    conns = _Connections()
    conns.list_scope = True
    service = GoogleCalendarService(db=_Db(), connections=conns)
    start = "2030-12-11T17:00:00Z"  # 09:00 PST
    end = "2030-12-11T21:00:00Z"  # 13:00 PST

    def _handler(request: httpx.Request) -> httpx.Response:
        import json as _json

        url = str(request.url)
        if "/users/me/calendarList" in url:
            return _provider_response(
                200,
                {"items": [{"id": "primary", "primary": True, "accessRole": "owner"}]},
            )
        if "/freeBusy" in url:
            body = _json.loads(request.content.decode())
            item_ids = [item["id"] for item in body["items"]]
            if item_ids == ["primary"]:
                return _provider_response(
                    200,
                    {
                        "timeZone": "America/Los_Angeles",
                        "calendars": {
                            "primary": {
                                "busy": [
                                    {
                                        "start": "2030-12-11T17:00:00Z",
                                        "end": "2030-12-11T18:00:00Z",
                                    }
                                ]
                            }
                        },
                    },
                )
            return _provider_response(
                200,
                {
                    "calendars": {
                        "manish@hushh.ai": {
                            "busy": [
                                {"start": "2030-12-11T18:00:00Z", "end": "2030-12-11T19:00:00Z"}
                            ]
                        },
                        "chris@gmail.com": {
                            "errors": [{"domain": "global", "reason": "notFound"}],
                            "busy": [],
                        },
                    }
                },
            )
        return _provider_response(200, {"items": []})

    real_async_client = httpx.AsyncClient
    transport = httpx.MockTransport(_handler)
    monkeypatch.setattr(
        "hushh_mcp.services.google_calendar_service.httpx.AsyncClient",
        lambda *a, **k: real_async_client(transport=transport),
    )
    monkeypatch.setattr(calendar_tools, "get_google_calendar_service", lambda: service)

    result = await calendar_tools.calendar_free_slots(
        _ctx(),
        start_at=start,
        end_at=end,
        duration_minutes=30,
        limit=2,
        attendee_emails=["manish@hushh.ai", "chris@gmail.com"],
    )

    assert result["status"] == "ok"
    assert result["readable_attendees"] == ["m… (hushh.ai)"]
    assert result["private_attendees"] == ["c… (gmail.com)"]
    assert "checked_attendees" not in result
    assert "unavailable_attendees" not in result
    assert "c… (gmail.com)" in result["attendee_visibility_note"]
    assert "@" not in str(result)
    by_name = {item["name"]: item for item in result["attendee_availability"]}
    assert by_name["m… (hushh.ai)"]["status"] == "calendar_visible"
    assert by_name["c… (gmail.com)"]["status"] == "calendar_private"
    # Owner is busy 17:00-18:00Z and Manish is busy 18:00-19:00Z -> first mutual opening is 19:00Z (11:00 PST)!
    assert result["openings"][0]["start_at"] == "2030-12-11T19:00:00Z"
    assert result["openings"][0]["end_at"] == "2030-12-11T19:30:00Z"
    assert result["openings"][0]["local_start_at"] == "2030-12-11T11:00:00-08:00"


@pytest.mark.asyncio
async def test_calendar_free_slots_batches_over_20_owner_calendars_with_attendees(
    monkeypatch,
) -> None:
    """Blockers 3 & 4: owners with > 20 calendars + guest attendee must batch via _busy_intervals."""
    conns = _Connections()
    conns.list_scope = True
    service = GoogleCalendarService(db=_Db(), connections=conns)
    start = "2030-12-11T17:00:00Z"  # 09:00 PST
    end = "2030-12-11T21:00:00Z"  # 13:00 PST

    calendar_items = [{"id": "primary", "primary": True, "accessRole": "owner"}] + [
        {"id": f"cal-{i}@group.calendar.google.com", "accessRole": "reader"} for i in range(1, 25)
    ]
    owner_freebusy_batch_sizes: list[int] = []

    def _handler(request: httpx.Request) -> httpx.Response:
        import json as _json

        url = str(request.url)
        if "/users/me/calendarList" in url:
            return _provider_response(200, {"items": calendar_items})
        if "/freeBusy" in url:
            body = _json.loads(request.content.decode())
            item_ids = [item["id"] for item in body["items"]]
            assert len(item_ids) <= 20, f"Exceeded Google 20-calendar freeBusy cap: {len(item_ids)}"
            if item_ids == ["manish@hushh.ai"]:
                return _provider_response(
                    200,
                    {
                        "calendars": {
                            "manish@hushh.ai": {
                                "busy": [
                                    {
                                        "start": "2030-12-11T18:00:00Z",
                                        "end": "2030-12-11T19:00:00Z",
                                    }
                                ]
                            }
                        }
                    },
                )
            owner_freebusy_batch_sizes.append(len(item_ids))
            calendars_payload: dict[str, dict] = {cid: {"busy": []} for cid in item_ids}
            # Put an owner busy block on calendar #24 (second batch!) for 17:00-18:00Z.
            if "cal-24@group.calendar.google.com" in calendars_payload:
                calendars_payload["cal-24@group.calendar.google.com"] = {
                    "busy": [{"start": "2030-12-11T17:00:00Z", "end": "2030-12-11T18:00:00Z"}]
                }
            return _provider_response(
                200, {"timeZone": "America/Los_Angeles", "calendars": calendars_payload}
            )
        return _provider_response(200, {"items": []})

    real_async_client = httpx.AsyncClient
    transport = httpx.MockTransport(_handler)
    monkeypatch.setattr(
        "hushh_mcp.services.google_calendar_service.httpx.AsyncClient",
        lambda *a, **k: real_async_client(transport=transport),
    )
    monkeypatch.setattr(calendar_tools, "get_google_calendar_service", lambda: service)

    result = await calendar_tools.calendar_free_slots(
        _ctx(),
        start_at=start,
        end_at=end,
        duration_minutes=30,
        limit=2,
        attendee_emails=["manish@hushh.ai"],
    )

    assert result["status"] == "ok"
    assert sorted(owner_freebusy_batch_sizes) == [5, 20]
    assert result["readable_attendees"] == ["m… (hushh.ai)"]
    assert result["private_attendees"] == []
    # Calendar #24 (17:00-18:00Z) + Manish (18:00-19:00Z) -> first mutual opening is 19:00Z.
    assert result["openings"][0]["start_at"] == "2030-12-11T19:00:00Z"
    assert result["openings"][0]["end_at"] == "2030-12-11T19:30:00Z"


@pytest.mark.asyncio
async def test_calendar_free_slots_internal_schedule_failure_parity_with_and_without_attendees(
    monkeypatch,
) -> None:
    """Blocker 4: internal_schedule errors must behave identically with or without attendee_emails."""
    conns = _Connections()
    conns.list_scope = True
    service = GoogleCalendarService(db=_Db(), connections=conns)
    start = "2030-12-11T17:00:00Z"
    end = "2030-12-11T21:00:00Z"

    def _handler(request: httpx.Request) -> httpx.Response:
        import json as _json

        url = str(request.url)
        if "/users/me/calendarList" in url:
            return _provider_response(
                200, {"items": [{"id": "primary", "primary": True, "accessRole": "owner"}]}
            )
        if "/freeBusy" in url:
            body = _json.loads(request.content.decode())
            return _provider_response(
                200,
                {
                    "timeZone": "America/Los_Angeles",
                    "calendars": {item["id"]: {"busy": []} for item in body["items"]},
                },
            )
        return _provider_response(200, {"items": []})

    real_async_client = httpx.AsyncClient
    transport = httpx.MockTransport(_handler)
    monkeypatch.setattr(
        "hushh_mcp.services.google_calendar_service.httpx.AsyncClient",
        lambda *a, **k: real_async_client(transport=transport),
    )
    monkeypatch.setattr(calendar_tools, "get_google_calendar_service", lambda: service)
    monkeypatch.setattr(
        "hushh_mcp.services.calendar_booking_store.internal_schedule",
        AsyncMock(side_effect=RuntimeError("working hours store unavailable")),
    )

    without_attendees = await calendar_tools.calendar_free_slots(
        _ctx(),
        start_at=start,
        end_at=end,
        duration_minutes=30,
        limit=2,
    )
    with_attendees = await calendar_tools.calendar_free_slots(
        _ctx(),
        start_at=start,
        end_at=end,
        duration_minutes=30,
        limit=2,
        attendee_emails=["manish@hushh.ai"],
    )

    assert without_attendees["status"] == "failed"
    assert with_attendees["status"] == without_attendees["status"]
    assert with_attendees["reason_code"] == without_attendees["reason_code"]
    assert "coverage_complete" not in with_attendees


@pytest.mark.asyncio
async def test_calendar_tools_validate_attendee_emails_and_bound_limit(monkeypatch) -> None:
    service = GoogleCalendarService(db=_Db(), connections=_Connections())
    monkeypatch.setattr(calendar_tools, "get_google_calendar_service", lambda: service)

    bad = await calendar_tools.calendar_availability(
        _ctx(),
        start_at="2030-12-11T17:00:00Z",
        end_at="2030-12-11T21:00:00Z",
        attendee_emails=["not-an-email"],
    )
    assert bad["status"] == "input_required"
    assert bad["reason_code"] == "calendar_attendee_invalid"

    too_many = await calendar_tools.calendar_free_slots(
        _ctx(),
        start_at="2030-12-11T17:00:00Z",
        end_at="2030-12-11T21:00:00Z",
        attendee_emails=[f"u{i}@example.com" for i in range(11)],
    )
    assert too_many["status"] == "input_required"
    assert too_many["reason_code"] == "calendar_attendee_invalid"


@pytest.mark.asyncio
async def test_pod_data_door_passes_attendee_emails_and_computes_mutual_openings(
    monkeypatch,
) -> None:
    start = "2030-12-11T17:00:00Z"
    end = "2030-12-11T21:00:00Z"

    service = GoogleCalendarService(db=_Db(), connections=_Connections())

    def _handler(request: httpx.Request) -> httpx.Response:
        import json as _json

        body = _json.loads(request.content.decode())
        item_ids = [item["id"] for item in body["items"]]
        if item_ids == ["primary"]:
            return _provider_response(
                200,
                {
                    "timeZone": "UTC",
                    "calendars": {
                        "primary": {
                            "busy": [
                                {"start": "2030-12-11T17:00:00Z", "end": "2030-12-11T18:00:00Z"}
                            ]
                        }
                    },
                    "secret": "drop-me",
                },
            )
        return _provider_response(
            200,
            {
                "calendars": {
                    "manish@hushh.ai": {
                        "busy": [{"start": "2030-12-11T18:00:00Z", "end": "2030-12-11T19:00:00Z"}]
                    },
                    "private@gmail.com": {
                        "errors": [{"domain": "global", "reason": "notFound"}],
                        "busy": [],
                    },
                }
            },
        )

    real_async_client = httpx.AsyncClient
    transport = httpx.MockTransport(_handler)
    monkeypatch.setattr(
        "hushh_mcp.services.google_calendar_service.httpx.AsyncClient",
        lambda *a, **k: real_async_client(transport=transport),
    )
    monkeypatch.setattr(google_calendar_service, "get_google_calendar_service", lambda: service)

    class _DoorClient:
        def read_specialist(self, name, scope_token, *, calendar_read):
            return asyncio.run(
                door.run_pod_data_door_read(
                    name,
                    owner_id="owner-1",
                    calendar_read=door.CalendarReadOptions.model_validate(calendar_read),
                )
            )

    monkeypatch.setattr(pod_hub_client, "PodHubClient", _DoorClient)
    monkeypatch.setattr("hushh_mcp.runtime_settings.pod_mode", lambda: True)

    pod_ctx = _ctx({pod_side.STATE_DATA_DOOR_GRANTS: {"calendar": "synthetic-scope"}})
    result = await calendar_tools.calendar_free_slots(
        pod_ctx,
        start_at=start,
        end_at=end,
        duration_minutes=30,
        limit=2,
        attendee_emails=["manish@hushh.ai", "private@gmail.com"],
    )

    assert result["status"] == "ok"
    assert result["source"] == "data_door"
    assert "secret" not in result
    assert result["readable_attendees"] == ["m… (hushh.ai)"]
    assert result["private_attendees"] == ["p… (gmail.com)"]
    assert "checked_attendees" not in result
    assert "unavailable_attendees" not in result
    by_name = {item["name"]: item for item in result["attendee_availability"]}
    assert by_name["m… (hushh.ai)"]["status"] == "calendar_visible"
    assert by_name["p… (gmail.com)"]["status"] == "calendar_private"
    assert result["openings"][0]["start_at"] == "2030-12-11T19:00:00Z"
    assert result["openings"][0]["end_at"] == "2030-12-11T19:30:00Z"
    assert "p… (gmail.com)" in result["attendee_visibility_note"]
    assert "@" not in str(result)


@pytest.mark.parametrize(
    "bad_options",
    [
        {"operation": "events", "attendee_emails": ["a@example.com"]},
        {"operation": "availability", "attendee_emails": ["not-an-email"]},
        {
            "operation": "openings",
            "duration_minutes": 30,
            "attendee_emails": [f"p{i}@example.com" for i in range(11)],
        },
    ],
)
def test_calendar_read_options_rejects_invalid_attendee_emails(bad_options) -> None:
    with pytest.raises(ValidationError):
        door.CalendarReadOptions.model_validate(
            {
                "start_at": "2030-12-11T17:00:00Z",
                "end_at": "2030-12-11T21:00:00Z",
                **bad_options,
            }
        )


def test_attendee_freebusy_provider_failure_degrades_gracefully(monkeypatch) -> None:
    service = GoogleCalendarService(db=_Db(), connections=_Connections())
    _record_calendar_provider(monkeypatch, _provider_response(503, {"error": {"message": "down"}}))
    entries, extra_busy = asyncio.run(
        door.read_attendee_freebusy(
            service,
            user_id="owner-1",
            start_at="2030-12-11T17:00:00Z",
            end_at="2030-12-11T21:00:00Z",
            emails=["manish@hushh.ai"],
        )
    )
    assert extra_busy == []
    assert entries == [
        {
            "email": "manish@hushh.ai",
            "status": "calendar_private",
            "reason": "unavailable",
            "busy": [],
        }
    ]


@pytest.mark.asyncio
async def test_calendar_outage_is_not_reported_as_a_private_calendar(monkeypatch) -> None:
    start, end = "2030-12-11T09:00:00-08:00", "2030-12-11T17:00:00-08:00"
    monkeypatch.setattr("hushh_mcp.runtime_settings.pod_mode", lambda: False)
    service = GoogleCalendarService(db=_Db(), connections=_Connections())
    real_async_client = httpx.AsyncClient

    def _handler(request: httpx.Request) -> httpx.Response:
        if b"example.com" in request.content:
            return httpx.Response(503, json={})
        return httpx.Response(200, json={"calendars": {"primary": {"busy": []}}})

    monkeypatch.setattr(
        "hushh_mcp.services.google_calendar_service.httpx.AsyncClient",
        lambda *a, **k: real_async_client(transport=httpx.MockTransport(_handler)),
    )
    monkeypatch.setattr(calendar_tools, "get_google_calendar_service", lambda: service)

    result = await calendar_tools.calendar_availability(
        _ctx(), start_at=start, end_at=end, attendee_emails=["jane@example.com"]
    )

    assert result["status"] == "ok"
    assert result["attendee_availability"][0]["reason"] == "unavailable"
    assert result["attendee_visibility_note"] == (
        "Could not check busy times for j… (example.com) because their calendar couldn't be "
        "checked right now."
    )
