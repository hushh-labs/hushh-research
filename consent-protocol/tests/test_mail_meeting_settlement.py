"""A request to meet leaves the brief once the calendar shows that meeting."""

import asyncio
from datetime import datetime, timezone
from types import SimpleNamespace

import pytest

from hushh_mcp.services import mail_meeting_settlement as settlement
from hushh_mcp.services import pod_google_connections
from hushh_mcp.services.calendar_read_runtime import invalidate_calendar_reads
from hushh_mcp.services.google_connection_contract import GoogleConnectionError
from hushh_mcp.services.pod_custody_port import clear_pod_log_key_cache

NOW = datetime(2026, 12, 24, 12, tzinfo=timezone.utc).timestamp()
ASKED = "2026-12-14T09:00:00+00:00"


def request(obligation_id="obl_meet", title="Reschedule exit interview with Parth", **extra):
    return {
        "id": obligation_id,
        "kind": "reply",
        "title": title,
        "reason": "Parth asked to reschedule.",
        "summary": "Parth asks you to reschedule the exit interview.",
        "status": "open",
        "request_type": "meeting_request",
        "due": None,
        "term": None,
        "evidence": [
            {
                "source_id": "source-" + obligation_id,
                "from": "Parth Mawai",
                "sender_address": "parth@example.com",
                "at": ASKED,
                "on": ASKED[:10],
                "direction": "received",
                "quote": "Can we move the exit interview?",
            }
        ],
        **extra,
    }


def brief(*obligations):
    lead = obligations[0]
    return {
        "account": "default",
        "attention": [
            {
                "id": "att_1",
                "person": "Parth Mawai",
                "kind": lead["kind"],
                "title": lead["title"],
                "reason": lead["reason"],
                "summary": lead["summary"],
                "due": None,
                "term": None,
                "evidence": lead["evidence"],
                "action": {"kind": "draft_reply", "source_id": "source", "draft": "Sure."},
                "obligations": list(obligations),
            }
        ],
    }


def event(start="2026-12-16T14:30:00+00:00", end="2026-12-16T15:25:00+00:00", **extra):
    return {
        "title": "HUSSH | Exit Interview & Clearance - Parth Mawai",
        "status": "confirmed",
        "start": {"dateTime": start},
        "end": {"dateTime": end},
        "created": "2026-12-10T09:00:00+00:00",
        "updated": "2026-12-15T09:00:00+00:00",
        "organizer": {"email": "owner@example.com"},
        "attendees": [
            {"email": "owner@example.com", "response_status": "accepted"},
            {"email": "Parth@example.com", "response_status": "accepted"},
        ],
        **extra,
    }


def settle(frame, *events):
    asked = []

    async def lookup(sender, since):
        asked.append((sender, since.isoformat()))
        return list(events)

    return asyncio.run(settlement.settle(frame, lookup, now=NOW)), asked


def test_a_meeting_held_since_the_request_closes_it():
    result, asked = settle(brief(request()), event())

    assert result["attention"] == []
    assert asked == [("parth@example.com", ASKED)]


def later(**extra):
    """A meeting with the same person, booked after they asked and not held yet."""
    return event(
        start="2026-12-29T10:00:00+00:00",
        end="2026-12-29T10:30:00+00:00",
        created="2026-12-20T09:00:00+00:00",
        **extra,
    )


@pytest.mark.parametrize(
    ("asked", "booked"),
    [
        # Booked about what they asked.
        (request(), later(title="Exit interview, new time")),
        # The topic is in the invite's description.
        (request(), later(title="Parth x Jhumma", description="Exit interview handover")),
        # They only asked to meet, and a one-to-one was booked.
        (request(title="Meet with Parth next week"), later(title="Parth x Jhumma")),
        # A one-to-one on the day they named.
        (
            request(due={"date": "2026-12-29", "role": "event", "label": "29 Dec"}),
            later(title="Parth x Jhumma"),
        ),
    ],
)
def test_a_meeting_that_answers_the_request_closes_it(asked, booked):
    assert settle(brief(asked), booked)[0]["attention"] == []


@pytest.mark.parametrize(
    ("asked", "unrelated"),
    [
        (request(), later(title="Parth x Jhumma")),
        (request(), later(title="Salary discussion")),
        # One shared word of a two-word topic is not enough.
        (request(), later(title="Interview panel for hiring")),
        # A small group meeting about something else, even with no topic asked.
        (
            request(title="Meet with Parth"),
            later(
                title="Sprint planning",
                attendees=[
                    {"email": "owner@example.com"},
                    {"email": "parth@example.com"},
                    {"email": "lee@example.com"},
                ],
            ),
        ),
        # A one-to-one on another day than the one they named.
        (
            request(due={"date": "2026-12-30", "role": "event", "label": "30 Dec"}),
            later(title="Parth x Jhumma"),
        ),
    ],
)
def test_an_unrelated_meeting_with_the_same_person_keeps_the_request(asked, unrelated):
    frame = brief(asked)

    assert settle(frame, unrelated)[0] == frame


@pytest.mark.parametrize(
    "still_open",
    [
        # Booked before they asked and not held yet: this is the meeting they want moved.
        event(start="2026-12-29T10:00:00+00:00", end="2026-12-29T10:30:00+00:00"),
        # Held before they asked.
        event(start="2026-12-12T10:00:00+00:00", end="2026-12-12T10:30:00+00:00"),
        event(status="cancelled"),
        event(self_response_status="declined"),
        event(is_recurring=True),
        event(attendees=[{"email": "parth@example.com", "response_status": "declined"}]),
        event(attendees=[{"email": "someone@example.com", "response_status": "accepted"}]),
        # They were in a meeting about something else that was already booked.
        event(title="Team standup"),
        # Booked before they asked, never moved, and now past: it was missed, not answered.
        event(updated="2026-12-10T09:00:00+00:00"),
    ],
)
def test_other_meetings_leave_the_request_open(still_open):
    frame = brief(request())

    assert settle(frame, still_open)[0] == frame


def test_a_large_unrelated_meeting_does_not_close_it():
    crowd = [{"email": f"person{index}@example.com"} for index in range(8)]
    all_hands = event(
        title="All hands",
        created="2026-12-15T09:00:00+00:00",
        attendees=[{"email": "parth@example.com"}, *crowd],
    )
    frame = brief(request())

    assert settle(frame, all_hands)[0] == frame


def test_the_next_open_request_leads_the_card():
    documents = request(
        "obl_docs",
        title="Send Parth the clearance form",
        request_type="document_or_information",
        summary="Parth asks for the clearance form.",
    )

    card = settle(brief(request(), documents), event())[0]["attention"][0]

    assert [item["id"] for item in card["obligations"]] == ["obl_docs"]
    assert card["title"] == "Send Parth the clearance form"
    assert card["action"] == {
        "kind": "draft_reply",
        "source_id": "source-obl_docs",
        "draft": None,
    }


def test_calendar_is_not_read_without_a_request_to_meet():
    frame = brief(request(request_type="document_or_information"))

    result, asked = settle(frame, event())

    assert result == frame
    assert asked == []


def test_an_unreadable_calendar_keeps_the_request():
    async def lookup(sender, since):
        raise RuntimeError("calendar unavailable")

    frame = brief(request())

    assert asyncio.run(settlement.settle(frame, lookup, now=NOW)) == frame


@pytest.fixture
def remembered(monkeypatch):
    """The real cache over a stubbed Calendar, with the grant in force open to change."""
    held = SimpleNamespace(grants=(("default", "grant-1"),), reads=[])

    async def grants(owner, mailbox):
        return held.grants

    async def read(owner, grants, sender, since):
        held.reads.append(sender)
        return [event()]

    async def in_force(owner, grants):
        return grants == held.grants

    monkeypatch.setattr(settlement, "_grants", grants)
    monkeypatch.setattr(settlement, "_in_force", in_force)
    monkeypatch.setattr(settlement, "_read", read)
    settlement.forget()
    yield held
    settlement.forget()


def _open_mail(*between):
    """Open Mail once, then once more after each change."""

    async def read():
        for change in (lambda: None, *between):
            change()
            lookup = settlement.calendar_lookup("owner", "Owner@example.com")
            await settlement.settle(brief(request()), lookup, now=NOW)

    asyncio.run(read())


def test_one_brief_asks_for_the_accounts_once(remembered, monkeypatch):
    asked = []

    async def grants(owner, mailbox):
        asked.append(owner)
        return remembered.grants

    monkeypatch.setattr(settlement, "_grants", grants)

    async def read():
        lookup = settlement.calendar_lookup("owner", "owner@example.com")
        since = datetime.fromtimestamp(NOW, timezone.utc)
        await asyncio.gather(lookup("a@example.com", since), lookup("b@example.com", since))
        await lookup("c@example.com", since)

    asyncio.run(read())

    assert asked == ["owner"]
    assert len(remembered.reads) == 3


def test_reopening_mail_reads_the_calendar_once(remembered):
    _open_mail(lambda: None)

    assert remembered.reads == ["parth@example.com"]


@pytest.mark.parametrize(
    "change",
    [
        clear_pod_log_key_cache,
        lambda: invalidate_calendar_reads("owner"),
    ],
    ids=["key-clear-or-erase", "calendar-write"],
)
def test_nothing_remembered_outlives_a_key_clear_or_a_calendar_write(remembered, change):
    _open_mail(change)

    assert len(remembered.reads) == 2


def test_a_new_grant_reads_again_and_no_grant_reads_nothing(remembered):
    def reconnect():
        remembered.grants = (("default", "grant-2"),)

    def disconnect():
        remembered.grants = ()

    _open_mail(reconnect, disconnect)

    assert len(remembered.reads) == 2


def test_one_shared_word_in_a_group_description_is_not_enough():
    group = later(
        title="Weekly planning",
        description="Includes the clearance update",
        attendees=[
            {"email": "owner@example.com"},
            {"email": "parth@example.com"},
            {"email": "lee@example.com"},
        ],
    )
    frame = brief(request(title="Meet about clearance"))

    assert settle(frame, group)[0] == frame


def test_a_met_request_is_taken_out_of_the_cards_wording_and_weight():
    documents = request(
        "obl_docs",
        title="Send Parth the clearance form",
        request_type="document_or_information",
        summary="Parth asks for the clearance form.",
        priority={"level": "normal"},
    )
    meet = request(priority={"level": "urgent"})
    frame = brief(documents, meet)
    frame["attention"][0].update(
        title="Send the form and reschedule the interview",
        summary="Parth asks for the form and a new time.",
        priority={"level": "urgent"},
    )

    card = settle(frame, event())[0]["attention"][0]

    assert card["title"] == "Send Parth the clearance form"
    assert card["summary"] == "Parth asks for the clearance form."
    assert card["priority"] == {"level": "normal"}
    assert card["action"]["draft"] == "Sure."


def test_every_streamed_frame_is_checked_and_the_stream_is_closed():
    closed = []

    async def frames():
        try:
            yield brief(request())
            yield brief(request())
        finally:
            closed.append(True)

    async def lookup(sender, since):
        return [event()]

    async def read():
        return [item async for item in settlement.settle_frames(frames(), lookup)]

    result = asyncio.run(read())

    assert [frame["attention"] for frame in result] == [[], []]
    assert closed == [True]


def test_the_calendar_of_the_mailbox_is_read_for_that_person(monkeypatch):
    reads = []

    class Grant:
        def __init__(self, account_id):
            self.account_id = account_id

        async def read_grant_binding(self, *, user_id, service):
            return (user_id, service, "credential-" + self.account_id)

    class Connections:
        def for_calendar_account(self, account_id):
            return Grant(account_id)

        async def calendar_accounts_status(self, *, user_id):
            return {
                "accounts": [
                    {"account_id": "default", "google_email": "me@example.com", "connected": True},
                    {"account_id": "work", "google_email": "Owner@work.example", "connected": True},
                ]
            }

    class Calendar:
        connections = Connections()

        def __init__(self, account_id):
            self.account_id = account_id

        async def list_events(self, **params):
            reads.append((self.account_id, params["query"], params["user_id"]))
            return {"events": [event()]}

    monkeypatch.setattr(
        pod_google_connections,
        "pod_calendar_service",
        lambda account_id="default": Calendar(account_id),
    )
    settlement.forget()

    async def read():
        lookup = settlement.calendar_lookup("owner", "owner@work.example")
        return await settlement.settle(brief(request()), lookup, now=NOW)

    result = asyncio.run(read())
    settlement.forget()

    assert result["attention"] == []
    assert reads == [("work", "parth@example.com", "owner")]


@pytest.fixture
def reconnectable(monkeypatch):
    """The real grant check and paged read, over a Calendar that can be reconnected."""
    held = SimpleNamespace(
        grant="account-a", pages=[], during_first_page=None, meetings=[event()], release=None
    )

    class Grant:
        async def read_grant_binding(self, *, user_id, service):
            return (user_id, service, held.grant)

    class Connections:
        def for_calendar_account(self, account_id):
            return Grant()

        async def calendar_accounts_status(self, *, user_id):
            row = {"account_id": "default", "google_email": "owner@example.com", "connected": True}
            return {"accounts": [row]}

    class Calendar:
        connections = Connections()

        async def list_events(self, *, page_token=None, expected_binding=None, **_params):
            if expected_binding not in (None, ("owner", "calendar", held.grant)):
                raise GoogleConnectionError("Google Calendar connection changed")
            held.pages.append((held.grant, page_token))
            meetings = held.meetings
            if held.release:
                await held.release.wait()
            if held.during_first_page and page_token is None:
                held.during_first_page()
                return {"events": [], "next_page_token": "page-2"}
            return {"events": meetings}

    monkeypatch.setattr(
        pod_google_connections, "pod_calendar_service", lambda account_id="default": Calendar()
    )
    settlement.forget()
    yield held
    settlement.forget()


def test_a_reconnect_between_frames_never_reuses_the_old_accounts_meetings(reconnectable):
    async def read():
        lookup = settlement.calendar_lookup("owner", "owner@example.com")

        async def frame():
            return (await settlement.settle(brief(request()), lookup, now=NOW))["attention"]

        unchanged = [await frame(), await frame()]
        reconnectable.grant = "account-b"
        return unchanged, await frame(), await frame()

    unchanged, changed, refreshed = asyncio.run(read())

    assert unchanged == [[], []]
    assert changed, "a meeting read before the reconnect must not close the request"
    assert refreshed == []
    # One read while the grant held, then one more under the new one.
    assert reconnectable.pages == [("account-a", None), ("account-b", None)]


def test_a_reconnect_during_a_read_keeps_the_request(reconnectable):
    def reconnect():
        reconnectable.grant = "account-b"
        reconnectable.during_first_page = None

    reconnectable.during_first_page = reconnect

    async def read():
        lookup = settlement.calendar_lookup("owner", "owner@example.com")

        async def frame():
            return (await settlement.settle(brief(request()), lookup, now=NOW))["attention"]

        return await frame(), await frame()

    interrupted, retried = asyncio.run(read())

    assert interrupted, "the next page must not come from the new account"
    assert retried == [], "the same brief must read under the new grant next time"
    assert reconnectable.pages == [("account-a", None), ("account-b", None)]


def test_a_meeting_cancelled_during_a_read_keeps_the_request(reconnectable):
    async def read():
        reconnectable.release = asyncio.Event()
        lookup = settlement.calendar_lookup("owner", "owner@example.com")

        async def frame():
            return (await settlement.settle(brief(request()), lookup, now=NOW))["attention"]

        waiting = asyncio.create_task(frame())
        while not reconnectable.pages:
            await asyncio.sleep(0)
        # Cancelled in Calendar while the older list was still on its way.
        reconnectable.meetings = []
        invalidate_calendar_reads("owner")
        reconnectable.release.set()
        return await waiting, await frame()

    stale, fresh = asyncio.run(read())

    assert stale, "a list read before the cancellation must not close the request"
    assert fresh, "the next read sees the meeting is gone"
    assert reconnectable.pages == [("account-a", None), ("account-a", None)]


def test_a_verified_slot_cannot_be_closed_by_a_similar_meeting_at_another_time():
    """A verified interval and participants are required to retire a dated request."""
    ask = request(
        meeting_proposal={
            "date": "2026-12-29",
            "start": "10:00",
            "end": "10:30",
            "time_zone": "UTC",
        }
    )
    assert settle(brief(ask), later(title="Other wording"))[0]["attention"] == []
    other = {**later(), "start": {"dateTime": "2026-12-29T09:30:00+00:00"}}
    assert settle(brief(ask), other)[0]["attention"] == brief(ask)["attention"]


def test_a_fresh_mail_check_does_not_substitute_a_different_mailbox(reconnectable):
    """The grant must name the mailbox whose private request is being checked."""

    async def check():
        since = datetime.fromtimestamp(NOW, timezone.utc)
        with pytest.raises(PermissionError, match="calendar_unavailable"):
            await settlement.calendar_lookup("owner", "", fresh=True)("sender@example.com", since)
        # No calendar for that mailbox can answer the request, so it stays open.
        other = settlement.calendar_lookup("owner", "another@example.com", fresh=True)
        assert await other("sender@example.com", since) == []
        assert not reconnectable.pages
        assert await settlement.calendar_lookup("owner", "Owner@Example.com", fresh=True)(
            "sender@example.com", since
        )
        assert await settlement.calendar_lookup("owner", None)("sender@example.com", since)

    asyncio.run(check())


def test_a_truncated_calendar_check_cannot_certify_a_missing_or_complete_meeting(
    reconnectable, monkeypatch
):
    """A partial listing never confirms an assessment of the whole request."""
    monkeypatch.setattr(settlement, "_MAX_PAGES", 1)
    reconnectable.during_first_page = lambda: None

    async def check():
        since = datetime.fromtimestamp(NOW, timezone.utc)
        with pytest.raises(PermissionError, match="calendar_incomplete"):
            await settlement.calendar_lookup("owner", "owner@example.com", fresh=True)(
                "sender@example.com", since
            )
        reconnectable.during_first_page = None
        assert await settlement.calendar_lookup("owner", "owner@example.com", fresh=True)(
            "sender@example.com", since
        )

    asyncio.run(check())
