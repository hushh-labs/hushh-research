"""Board booking is still the one-time Calendar proposal, now account-bound."""

from __future__ import annotations

import asyncio
import copy
import re
from datetime import UTC, datetime
from types import SimpleNamespace

import pytest
from starlette.requests import Request

from hushh_mcp.services.calendar_schedule_service import CalendarScheduleService
from hushh_mcp.services.google_calendar_booking import booking_event_id
from hushh_mcp.services.google_calendar_service import GoogleCalendarService
from hushh_mcp.services.google_connection_service import GoogleConnectionError

_ACCOUNT_NAMES = ("default", "second", "third", "fourth", "fifth", "sixth")


class Owner:
    def __init__(self, count: int, limit: int | None = None) -> None:
        self.limit = limit
        self.accounts = [
            {
                "account_id": name,
                "google_email": f"{name}@example.com",
                "status": "connected",
                "connected": True,
            }
            for name in _ACCOUNT_NAMES[:count]
        ]
        self.bindings = {
            item["account_id"]: ("owner", item["account_id"], "grant-1") for item in self.accounts
        }
        self.busy: dict[str, list[tuple[datetime, datetime]]] = {}
        self.manage_denied: set[str] = set()
        self.roles: dict[str, str] = {}
        self.reads: list[tuple[str, list[str]]] = []
        self.picture_requests: list[bool] = []

    async def calendar_accounts_status(self, *, user_id: str, include_pictures: bool = True):
        assert user_id == "owner"
        self.picture_requests.append(include_pictures)
        status = {"accounts": copy.deepcopy(self.accounts)}
        if self.limit is not None:
            status["account_limit"] = self.limit
        return status


class BoundConnections:
    def __init__(self, owner: Owner, account_id: str) -> None:
        self.owner, self.account_id = owner, account_id

    async def read_grant_binding(self, **_):
        return self.owner.bindings.get(self.account_id)

    async def access_token(self, *, access_level: str, **_):
        if access_level == "manage" and self.account_id in self.owner.manage_denied:
            raise GoogleConnectionError("Allow Calendar scheduling", status_code=403)
        return f"token-{self.account_id}"

    async def has_service_scope(self, **_):
        return True


class Schedule:
    _availability_options = staticmethod(CalendarScheduleService._availability_options)

    def __init__(self, owner: Owner, account_id: str) -> None:
        self.owner, self.account_id = owner, account_id
        self.calendar = SimpleNamespace(
            connections=BoundConnections(owner, account_id), _check_read_binding=self._check
        )

    async def _check(self, user_id: str, binding):
        if self.owner.bindings.get(self.account_id) != binding:
            raise GoogleConnectionError("Calendar connection changed", status_code=409)

    async def _read_binding(self, user_id: str):
        assert user_id == "owner"
        return self.owner.bindings.get(self.account_id)

    async def _included_calendars(self, user_id: str, *, binding):
        await self._check(user_id, binding)
        return [
            {
                "id": "primary",
                "primary": True,
                "access_role": self.owner.roles.get(self.account_id, "owner"),
            },
            {"id": "work", "access_role": "reader"},
        ]

    def _availability_selection(self, calendars, overrides=None):
        return CalendarScheduleService._availability_selection(self, calendars, overrides)

    async def _busy_intervals(self, *, user_id, start, end, calendar_ids, binding):
        await self._check(user_id, binding)
        self.owner.reads.append((self.account_id, calendar_ids))
        return self.owner.busy.get(self.account_id, [])


class Store:
    def __init__(self) -> None:
        self.plan = None
        self.claimed = False
        self.finished: list[bool] = []

    async def purge(self, **_):
        return None

    async def issue(self, *, plan, action, **_):
        assert action == "create"
        self.plan = copy.deepcopy(plan)
        return "gcal_board_review", datetime(2031, 1, 1, tzinfo=UTC)

    async def claim(self, **_):
        if self.claimed:
            return None
        self.claimed = True
        return {"action": "create", "plan": copy.deepcopy(self.plan)}

    async def finish(self, *, executed, **_):
        self.finished.append(executed)

    async def forget_executed(self, **_):
        return None


def setup(monkeypatch, count: int, target: str, limit: int | None = None):
    owner, store = Owner(count, limit), Store()
    monkeypatch.setattr(
        "hushh_mcp.services.calendar_account_board_service.account_schedule",
        lambda account_id, _owner: Schedule(owner, account_id),
    )

    async def epoch(_):
        return 1

    async def effect(**_):
        return None

    monkeypatch.setattr("hushh_mcp.services.google_calendar_service.capture_value_epoch", epoch)
    monkeypatch.setattr("hushh_mcp.services.google_calendar_service.record_calendar_effect", effect)
    service = GoogleCalendarService(
        db=object(), connections=BoundConnections(owner, target), proposals=store
    )
    writes = []

    async def provider(**kwargs):
        writes.append(kwargs)
        return {**writes[0]["payload"], "status": "confirmed"}

    monkeypatch.setattr(service, "_request", provider)
    return owner, store, service, writes


def payload(
    owner: Owner, target: str, *, meeting_type="google_meet", meeting_link="", attendees=None
):
    return {
        "account_id": target,
        "booking_source": "board",
        "checked_account_ids": [item["account_id"] for item in owner.accounts],
        "selected_date": "2030-10-21",
        "title": "Bug Bash",
        "start_at": "2030-10-21T12:00:00Z",
        "end_at": "2030-10-21T13:00:00Z",
        "time_zone": "UTC",
        "attendees": attendees or [],
        "description": "",
        "location": "",
        "meeting_type": meeting_type,
        "meeting_link": meeting_link,
        "send_updates": bool(attendees),
    }


@pytest.mark.parametrize(
    "count,target",
    [(1, "default"), (2, "second"), (3, "third")],
)
@pytest.mark.asyncio
async def test_review_rechecks_every_account_and_writes_once_to_selected_account(
    monkeypatch, count, target
):
    owner, store, service, writes = setup(monkeypatch, count, target)
    review = await service.propose(user_id="owner", action="create", payload=payload(owner, target))
    assert review["plan"]["account_id"] == target
    assert {item["account_id"] for item in review["plan"]["board_accounts"]} == {
        item["account_id"] for item in owner.accounts
    }
    assert len(owner.reads) == count
    await service.execute(user_id="owner", proposal_id=review["proposal_id"], account_id=target)
    # The review's calendar read is seconds old, so confirming does not repeat it; only the local checks run.
    assert len(owner.reads) == count
    assert owner.picture_requests == [False, False, False]
    assert [call["method"] for call in writes] == ["POST", "GET"]
    assert writes[0]["method"] == "POST" and writes[0]["path"] == "/calendars/primary/events"
    assert service.connections.account_id == target
    assert store.finished == [True]
    with pytest.raises(GoogleConnectionError, match="already used"):
        await service.execute(user_id="owner", proposal_id=review["proposal_id"], account_id=target)
    assert [call["method"] for call in writes] == ["POST", "GET"]


@pytest.mark.parametrize("count,target", [(1, "default"), (3, "third")])
@pytest.mark.asyncio
async def test_confirm_reads_calendars_again_only_when_the_review_is_old(
    monkeypatch, count, target
):
    owner, store, service, writes = setup(monkeypatch, count, target)
    review = await service.propose(user_id="owner", action="create", payload=payload(owner, target))
    assert isinstance(store.plan["board_checked_at"], float)
    # Negative control: an old review is read in full again, so it sees what changed since.
    store.plan["board_checked_at"] -= 120
    await service.execute(user_id="owner", proposal_id=review["proposal_id"], account_id=target)
    assert len(owner.reads) == 2 * count
    assert owner.picture_requests == [False, False, False, False]
    assert store.finished == [True]
    # A review with no stamp (made before this field existed) is treated as old.
    owner, store, service, writes = setup(monkeypatch, count, target)
    review = await service.propose(user_id="owner", action="create", payload=payload(owner, target))
    del store.plan["board_checked_at"]
    await service.execute(user_id="owner", proposal_id=review["proposal_id"], account_id=target)
    assert len(owner.reads) == 2 * count


@pytest.mark.asyncio
async def test_fresh_review_that_listed_an_overlap_is_still_read_again(monkeypatch):
    owner, store, service, writes = setup(monkeypatch, 2, "second")
    review = await service.propose(
        user_id="owner", action="create", payload=payload(owner, "second")
    )
    store.plan["board_conflicts"] = [
        {
            "account_id": "default",
            "account_email": "default@example.com",
            "start_at": "2030-10-21T12:00:00Z",
            "end_at": "2030-10-21T13:00:00Z",
        }
    ]
    owner.busy["default"] = [
        (datetime(2030, 10, 21, 12, tzinfo=UTC), datetime(2030, 10, 21, 13, tzinfo=UTC))
    ]
    with pytest.raises(GoogleConnectionError):
        await service.execute(
            user_id="owner", proposal_id=review["proposal_id"], account_id="second"
        )
    assert not writes


@pytest.mark.asyncio
async def test_fresh_review_still_refuses_a_disconnected_or_added_account(monkeypatch):
    owner, store, service, writes = setup(monkeypatch, 2, "second")
    review = await service.propose(
        user_id="owner", action="create", payload=payload(owner, "second")
    )
    owner.accounts[0]["connected"] = False
    with pytest.raises(GoogleConnectionError, match="accounts changed"):
        await service.execute(
            user_id="owner", proposal_id=review["proposal_id"], account_id="second"
        )
    assert not writes

    owner, store, service, writes = setup(monkeypatch, 2, "second")
    review = await service.propose(
        user_id="owner", action="create", payload=payload(owner, "second")
    )
    owner.accounts.append(
        {
            "account_id": "third",
            "google_email": "third@example.com",
            "status": "connected",
            "connected": True,
        }
    )
    with pytest.raises(GoogleConnectionError, match="accounts changed"):
        await service.execute(
            user_id="owner", proposal_id=review["proposal_id"], account_id="second"
        )
    assert not writes


def test_board_review_freshness_window_is_short_and_strict():
    from hushh_mcp.services.google_calendar_booking import (
        BOARD_REVIEW_FRESH_SECONDS,
        board_review_is_fresh,
    )

    assert BOARD_REVIEW_FRESH_SECONDS <= 60
    now = 1_000_000.0
    assert board_review_is_fresh({"board_checked_at": now - 10}, now=now)
    assert board_review_is_fresh({"board_checked_at": now - BOARD_REVIEW_FRESH_SECONDS}, now=now)
    assert not board_review_is_fresh(
        {"board_checked_at": now - BOARD_REVIEW_FRESH_SECONDS - 1}, now=now
    )
    assert not board_review_is_fresh(
        {"board_checked_at": now + 5}, now=now
    )  # a clock in the future is not fresh
    assert not board_review_is_fresh({}, now=now)
    assert not board_review_is_fresh({"board_checked_at": True}, now=now)
    assert not board_review_is_fresh({"board_checked_at": "now"}, now=now)


@pytest.mark.parametrize(
    "count,limit",
    [(4, None), (6, 5), (3, 2), (2, 1)],
    ids=["fourth", "six-of-five", "private-2", "private-1"],
)
@pytest.mark.asyncio
async def test_accounts_beyond_the_runtime_limit_refuse_review_before_any_read(
    monkeypatch, count, limit
):
    owner, store, service, writes = setup(monkeypatch, count, _ACCOUNT_NAMES[count - 1], limit)
    with pytest.raises(
        GoogleConnectionError, match="Refresh Calendar accounts|Calendar accounts changed"
    ):
        await service.propose(
            user_id="owner",
            action="create",
            payload=payload(owner, _ACCOUNT_NAMES[count - 1]),
        )
    assert not owner.reads and not writes and store.plan is None


@pytest.mark.asyncio
async def test_booking_checks_connected_accounts_in_parallel(monkeypatch):
    owner, _store, service, writes = setup(monkeypatch, 3, "third")
    original = Schedule._busy_intervals
    all_started = asyncio.Event()
    active = set()

    async def wait_for_peer_reads(self, **params):
        active.add(self.account_id)
        if len(active) == 3:
            all_started.set()
        await asyncio.wait_for(all_started.wait(), timeout=2)
        try:
            return await original(self, **params)
        finally:
            active.remove(self.account_id)

    monkeypatch.setattr(Schedule, "_busy_intervals", wait_for_peer_reads)
    review = await service.propose(
        user_id="owner", action="create", payload=payload(owner, "third")
    )
    assert [item["account_id"] for item in review["plan"]["board_accounts"]] == [
        "default",
        "second",
        "third",
    ]
    assert not writes
    all_started.clear()
    await service.execute(user_id="owner", proposal_id=review["proposal_id"], account_id="third")
    assert [call["method"] for call in writes] == ["POST", "GET"]


@pytest.mark.asyncio
async def test_lone_additional_account_can_be_destination(monkeypatch):
    owner, _store, service, writes = setup(monkeypatch, 2, "second")
    owner.accounts = [item for item in owner.accounts if item["account_id"] == "second"]
    review = await service.propose(
        user_id="owner", action="create", payload=payload(owner, "second")
    )
    assert [item["account_id"] for item in review["plan"]["board_accounts"]] == ["second"]
    await service.execute(user_id="owner", proposal_id=review["proposal_id"], account_id="second")
    assert [call["method"] for call in writes] == ["POST", "GET"]


@pytest.mark.asyncio
async def test_other_account_conflict_or_changed_grant_refuses_confirmation(monkeypatch):
    owner, store, service, writes = setup(monkeypatch, 3, "third")
    review = await service.propose(
        user_id="owner", action="create", payload=payload(owner, "third")
    )
    owner.busy["second"] = [
        (datetime(2030, 10, 21, 12, tzinfo=UTC), datetime(2030, 10, 21, 13, tzinfo=UTC))
    ]
    store.plan["board_checked_at"] -= 120  # an older review is read again in full
    with pytest.raises(GoogleConnectionError, match="no longer free"):
        await service.execute(
            user_id="owner", proposal_id=review["proposal_id"], account_id="third"
        )
    assert not writes and store.finished == [False]

    owner, store, service, writes = setup(monkeypatch, 2, "second")
    review = await service.propose(
        user_id="owner", action="create", payload=payload(owner, "second")
    )
    owner.bindings["default"] = ("owner", "default", "revoked-grant")
    with pytest.raises(GoogleConnectionError, match="changed"):
        await service.execute(
            user_id="owner", proposal_id=review["proposal_id"], account_id="second"
        )
    assert not writes


@pytest.mark.asyncio
async def test_changed_account_set_and_read_only_destination_fail_closed(monkeypatch):
    owner, store, service, writes = setup(monkeypatch, 2, "second")
    review = await service.propose(
        user_id="owner", action="create", payload=payload(owner, "second")
    )
    owner.accounts.pop()
    with pytest.raises(GoogleConnectionError, match="accounts changed"):
        await service.execute(
            user_id="owner", proposal_id=review["proposal_id"], account_id="second"
        )
    assert not writes

    owner, _store, service, writes = setup(monkeypatch, 2, "second")
    owner.roles["second"] = "reader"
    with pytest.raises(GoogleConnectionError, match="writable"):
        await service.propose(user_id="owner", action="create", payload=payload(owner, "second"))
    assert not writes

    owner, _store, service, writes = setup(monkeypatch, 2, "second")
    owner.manage_denied.add("second")
    with pytest.raises(GoogleConnectionError, match="Allow Calendar scheduling"):
        await service.propose(user_id="owner", action="create", payload=payload(owner, "second"))
    assert not writes


@pytest.mark.asyncio
async def test_wrong_execute_account_cannot_use_review(monkeypatch):
    owner, store, service, writes = setup(monkeypatch, 2, "second")
    review = await service.propose(
        user_id="owner", action="create", payload=payload(owner, "second")
    )
    with pytest.raises(GoogleConnectionError, match="account changed"):
        await service.execute(
            user_id="owner", proposal_id=review["proposal_id"], account_id="default"
        )
    assert not writes and store.finished == [False]


@pytest.mark.parametrize("target", ["second", "third"])
@pytest.mark.asyncio
async def test_routes_dispatch_review_and_execute_to_selected_account(monkeypatch, target):
    from api.routes.one import calendar as route

    calls = []

    class Selected:
        async def propose(self, **kwargs):
            calls.append(("review", target, kwargs))
            return {"proposal_id": "gcal_selected_review"}

        async def execute(self, **kwargs):
            calls.append(("execute", target, kwargs))
            return {"action": "create", "event": {"id": "created"}}

    monkeypatch.setattr(route, "calendar_reads_via_door", lambda: False)
    monkeypatch.setattr(
        "hushh_mcp.services.calendar_account_board_service.account_schedule",
        lambda account_id: SimpleNamespace(calendar=Selected()) if account_id == target else None,
    )
    source = payload(Owner(3), target)
    # The limiter reads the request; it is switched off under TESTING.
    request = Request({"type": "http", "method": "POST", "path": "/", "headers": []})
    await route.proposal(
        request,
        route.CalendarProposal(user_id="owner", action="create", **source),
        token={"user_id": "owner"},
    )
    await route.execute(
        request,
        route.CalendarExecute(
            user_id="owner", proposal_id="gcal_selected_review", account_id=target
        ),
        token={"user_id": "owner"},
    )
    assert [item[:2] for item in calls] == [("review", target), ("execute", target)]
    assert calls[1][2]["account_id"] == target


def test_discord_and_personal_block_do_not_request_google_meet():
    service = GoogleCalendarService(
        db=object(), connections=BoundConnections(Owner(1), "default"), proposals=Store()
    )
    discord = service._validate_plan(
        action="create",
        payload=payload(
            Owner(1),
            "default",
            meeting_type="external_link",
            meeting_link="https://discord.com/channels/123456/987654",
        ),
    )
    event = service._event_payload(discord)
    assert event["location"] == "https://discord.com/channels/123456/987654"
    assert event["attendees"] == []
    assert "conferenceData" not in event
    in_person = payload(Owner(1), "default", meeting_type="in_person")
    in_person["location"] = "Office"
    assert "conferenceData" not in service._event_payload(
        service._validate_plan(action="create", payload=in_person)
    )


def test_board_review_uses_current_iana_zone_name():
    service = GoogleCalendarService(
        db=object(), connections=BoundConnections(Owner(1), "default"), proposals=Store()
    )
    source = payload(Owner(1), "default")
    source["time_zone"] = "Asia/Calcutta"
    plan = service._validate_plan(action="create", payload=source)
    assert plan["time_zone"] == "Asia/Kolkata"


@pytest.mark.asyncio
async def test_primary_conflicts_paginate_and_reject_incomplete_coverage(monkeypatch):
    service = GoogleCalendarService(
        db=object(), connections=BoundConnections(Owner(1), "default"), proposals=Store()
    )
    pages = []

    async def provider(**kwargs):
        pages.append(kwargs["params"].get("pageToken"))
        if len(pages) == 1:
            return {"items": [{"id": "first", "summary": "First"}], "nextPageToken": "next"}
        return {"items": [{"id": "second", "summary": "Second"}]}

    monkeypatch.setattr(service, "_request", provider)
    conflicts = await service._find_conflicts(
        user_id="owner", start_at="2030-10-21T12:00:00Z", end_at="2030-10-21T13:00:00Z"
    )
    assert [item["id"] for item in conflicts] == ["first", "second"]
    assert pages == [None, "next"]

    async def repeated(**_):
        return {"items": [], "nextPageToken": "same"}

    monkeypatch.setattr(service, "_request", repeated)
    with pytest.raises(GoogleConnectionError):
        await service._find_conflicts(
            user_id="owner", start_at="2030-10-21T12:00:00Z", end_at="2030-10-21T13:00:00Z"
        )

    async def empty(**_):
        return {}

    monkeypatch.setattr(service, "_request", empty)
    assert (
        await service._find_conflicts(
            user_id="owner", start_at="2030-10-21T12:00:00Z", end_at="2030-10-21T13:00:00Z"
        )
        == []
    )


def test_booking_event_id_follows_the_intent_not_the_review():
    plan = {
        "account_id": "second",
        "start_at": "2030-10-21T12:00:00Z",
        "end_at": "2030-10-21T13:00:00Z",
        "title": " Bug Bash ",
        "attendees": ["B@x.com", "a@x.com"],
        "meeting_type": "google_meet",
    }
    first = booking_event_id("owner", plan)
    # Another review of the same meeting carries different one-time identifiers.
    again = booking_event_id(
        "owner",
        {
            **plan,
            "title": "Bug Bash",
            "attendees": ["a@x.com", "b@x.com"],
            "conference_request_id": "meet_other",
        },
    )
    assert first == again and re.fullmatch(r"[a-v0-9]{5,1024}", first)
    assert booking_event_id("owner", {**plan, "start_at": "2030-10-21T13:00:00Z"}) != first
    assert booking_event_id("owner", {**plan, "account_id": "third"}) != first
    # All-day and recurring bookings carry no instants, so their dates and rule must count.
    all_day = {**plan, "start_at": None, "end_at": None, "start_date": "2030-10-21"}
    assert booking_event_id("owner", all_day) != booking_event_id(
        "owner", {**all_day, "start_date": "2030-10-22"}
    )
    assert booking_event_id("owner", {**plan, "recurrence": ["RRULE:FREQ=WEEKLY"]}) != first
    assert booking_event_id("another-owner", plan) != first


@pytest.mark.parametrize(
    "change",
    [
        {},
        {"status": "cancelled"},
        {"summary": "Moved"},
        {"location": "Other"},
        {"description": "Changed"},
        {"attendees": [{"email": "other@example.com"}]},
        {"attendeesOmitted": True},
        {"recurrence": ["RRULE:FREQ=WEEKLY"]},
        {"start": {"dateTime": "2030-10-21T11:00:00Z"}},
        {"id": "wrong"},
        {"reminders": {"useDefault": False}},
        {"conferenceData": None},
    ],
)
@pytest.mark.parametrize("duplicate", [False, True])
async def test_create_verifies_reviewed_event_without_reinserting(monkeypatch, change, duplicate):
    owner, store, service, writes = setup(monkeypatch, 2, "second")
    review = await service.propose(
        user_id="owner", action="create", payload=payload(owner, "second")
    )

    async def provider(**kwargs):
        writes.append(kwargs)
        if kwargs["method"] == "POST":
            if not duplicate:
                return {"id": kwargs["payload"]["id"]}
            raise GoogleConnectionError(
                "Duplicate", status_code=409, reason_code="calendar_event_exists"
            )
        return {**writes[0]["payload"], "status": "confirmed", **change}

    monkeypatch.setattr(service, "_request", provider)
    confirm = service.execute(
        user_id="owner", proposal_id=review["proposal_id"], account_id="second"
    )
    if change:
        with pytest.raises(GoogleConnectionError) as error:
            await confirm
        assert error.value.reason_code == (
            "calendar_cancelled_requires_review"
            if "status" in change
            else "calendar_diverged_requires_review"
        )
    else:
        assert (await confirm)["event"]["id"] == writes[0]["payload"]["id"]
    assert [item["method"] for item in writes] == ["POST", "GET"]
    assert writes[1]["path"] == f"/calendars/primary/events/{writes[0]['payload']['id']}"
    assert (
        writes[1]["expected_binding"] == writes[0]["expected_binding"] == owner.bindings["second"]
    )
    assert writes[1]["user_id"] == writes[0]["user_id"] == "owner"
    assert store.finished == [not change]


@pytest.mark.parametrize(
    "failure", ["wrong_insert_id", "calendar_timeout", "calendar_connection_changed"]
)
async def test_unconfirmed_create_never_follows_another_id_or_repeats_write(monkeypatch, failure):
    owner, store, service, calls = setup(monkeypatch, 2, "second")
    review = await service.propose(
        user_id="owner", action="create", payload=payload(owner, "second")
    )

    async def provider(**kwargs):
        calls.append(kwargs)
        if kwargs["method"] == "POST":
            return {"id": "another" if failure == "wrong_insert_id" else kwargs["payload"]["id"]}
        raise GoogleConnectionError("Cannot verify", status_code=409, reason_code=failure)

    monkeypatch.setattr(service, "_request", provider)
    with pytest.raises(GoogleConnectionError) as error:
        await service.execute(
            user_id="owner", proposal_id=review["proposal_id"], account_id="second"
        )
    assert error.value.reason_code == "calendar_mutation_unconfirmed"
    assert [call["method"] for call in calls] == (
        ["POST"] if failure == "wrong_insert_id" else ["POST", "GET"]
    )
    assert store.finished == [False]


@pytest.mark.parametrize("all_day", [False, True])
async def test_retry_preserves_single_event_across_dst_and_midnight(all_day):
    from hushh_mcp.services.google_calendar_booking import execute_create

    plan = {
        "booking_source": "board",
        "title": "Overnight",
        "description": "",
        "location": "Hall",
        "time_zone": "America/New_York",
        "send_updates": True,
        "meeting_type": "in_person",
        "attendees": ["guest@example.com"],
        "all_day": all_day,
        "start_at": "2030-03-09T23:30:00-05:00",
        "end_at": "2030-03-10T03:30:00-04:00",
        "start_date": "2030-03-09",
        "end_date": "2030-03-11",
    }
    events = {}

    async def request(**kwargs):
        if kwargs["method"] == "GET":
            return events[kwargs["path"].split("/")[-1]]
        event = kwargs["payload"]
        key = event["id"]
        assert re.fullmatch("[a-v0-9]{5,1024}", key)
        await asyncio.sleep(0)
        if key in events:
            raise GoogleConnectionError(
                "Duplicate", status_code=409, reason_code="calendar_event_exists"
            )
        event.update(status="confirmed", attendees=[{"email": "GUEST@example.com"}])
        if not all_day:
            event.update(
                start={"dateTime": "2030-03-10T04:30:00Z"}, end={"dateTime": "2030-03-10T07:30:00Z"}
            )
        events[key] = event
        if not all_day:
            raise GoogleConnectionError("Timeout", status_code=504, reason_code="calendar_timeout")
        return event

    calendar = SimpleNamespace(
        _request=request, _event_payload=GoogleCalendarService._event_payload
    )

    async def confirm():
        return await execute_create(
            calendar, user_id="owner", proposal_id="gcal_test", plan=plan, binding=("grant",)
        )

    first, second = await asyncio.gather(confirm(), confirm())
    assert first == second and len(events) == 1
    if all_day:
        assert first["start"] == {"date": "2030-03-09"} and first["end"] == {"date": "2030-03-11"}
