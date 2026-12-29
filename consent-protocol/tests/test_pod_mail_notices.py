"""A calendar email in the Inbox says what happened to which event, and when (report page 27)."""

from __future__ import annotations

import base64
from datetime import datetime, timedelta, timezone

import pytest

from hushh_mcp.services import pod_mail_notices
from hushh_mcp.services.calendar_invitation_review import event_mail_ref
from hushh_mcp.services.pod_mail_notices import _shown, calendar_notice
from tests.pod_connector_harness import OWNER_UID
from tests.test_pod_mail_inbox import _page, client, gmail  # noqa: F401

INVITE = """BEGIN:VCALENDAR
METHOD:{method}
BEGIN:VTIMEZONE
TZID:Asia/Kolkata
BEGIN:STANDARD
DTSTART:19700101T000000
END:STANDARD
END:VTIMEZONE
BEGIN:VEVENT
DTSTART;TZID=Asia/Kolkata:20261228T170000
DTEND;TZID=Asia/Kolkata:20261228T173000
ORGANIZER;CN="Rao: Priya":mailto:priya@example.test
ATTENDEE;PARTSTAT={answer};CN=Sam:mailto:sam@example.test
SUMMARY:Test meeting\\, part
  one
SEQUENCE:{sequence}
BEGIN:VALARM
SUMMARY:Alarm
END:VALARM
END:VEVENT
END:VCALENDAR
"""


def _ics(method="REQUEST", sequence="0", answer="NEEDS-ACTION") -> str:
    return INVITE.format(method=method, sequence=sequence, answer=answer).replace("\n", "\r\n")


@pytest.fixture(autouse=True)
def _nothing_read_yet():
    pod_mail_notices._read.clear()


@pytest.mark.parametrize(
    ("ics", "change"),
    [
        (_ics(), "invited"),
        (_ics(sequence="2"), "updated"),
        (_ics("CANCEL", "3"), "cancelled"),
        (_ics("REPLY", answer="ACCEPTED"), "accepted"),
        (_ics("REPLY", answer="DECLINED"), "declined"),
        (_ics("COUNTER"), "proposed"),
    ],
)
def test_the_file_says_what_happened_to_the_event(ics, change):
    assert calendar_notice(ics) == {
        "change": change,
        "title": "Test meeting, part one",
        "start": "2026-12-28T17:00:00+05:30",
        "end": "2026-12-28T17:30:00+05:30",
    }


def test_a_file_that_is_not_about_one_event_gives_nothing():
    assert calendar_notice("") is None
    assert calendar_notice(_ics("PUBLISH")) is None  # A calendar someone shared, not a notice.
    assert calendar_notice(_ics("REPLY")) is None  # Nobody answered yet.
    assert calendar_notice(_ics().replace("SUMMARY:Test", "X-A:Test")) is None
    unknown = calendar_notice(_ics().replace("Asia/Kolkata", "Made/Up"))
    assert unknown["start"] is None and unknown["end"] is None


def _notice(ics: str, *, attached: bool) -> dict:
    data = base64.urlsafe_b64encode(ics.encode()).decode().rstrip("=")
    inline = {"mimeType": "text/calendar", "filename": "", "body": {"size": 900, "data": data}}
    file = {
        "mimeType": "application/ics",
        "filename": "invite.ics",
        "body": {"size": 900, **({"attachmentId": "file-1"} if attached else {"data": data})},
    }
    headers = [
        {"name": "From", "value": "Priya Rao <priya@example.test>"},
        {"name": "Subject", "value": "Invitation from an unknown sender: Test meeting @ Mon"},
    ]
    parts = [{"mimeType": "multipart/alternative", "filename": "", "parts": [inline]}, file]
    return {"payload": {"mimeType": "multipart/mixed", "headers": headers, "parts": parts}}


@pytest.mark.parametrize("attached", [True, False])
def test_an_inbox_row_carries_its_event_and_reads_the_file_once(gmail, client, attached):  # noqa: F811
    gmail.add("t1", _notice(_ics("CANCEL"), attached=attached))
    gmail.add("t2")
    data = base64.urlsafe_b64encode(_ics("CANCEL").encode()).decode()
    gmail.broken[("GET", "/messages/t1m1/attachments/file-1")] = lambda _r: gmail._json(
        {"size": 900, "data": data}
    )

    def rows():
        return {row["sender"]: row for row in _page(client).json()["items"]}

    row = rows()["Priya Rao"]
    assert row["notice"]["change"] == "cancelled"
    assert row["notice"]["title"] == "Test meeting, part one"
    assert row["subject"].startswith("Invitation from")  # The email itself is not rewritten.
    assert "notice" not in rows()["Ada 1"]
    asked = [r.url.path for r in gmail.requests if "/messages/t1m1" in r.url.path]
    assert len(asked) == 2  # Its parts, then its file. The second page asked for neither.


def test_the_inbox_still_opens_when_a_calendar_file_cannot_be_read(gmail, client):  # noqa: F811
    gmail.add("t1", _notice(_ics(), attached=True))
    gmail.broken[("GET", "/messages/t1m1/attachments/file-1")] = 500
    page = _page(client)
    assert page.status_code == 200
    assert "notice" not in page.json()["items"][0]
    assert not pod_mail_notices._read  # So the next visit tries again.


def test_a_damaged_calendar_file_costs_only_its_own_row(gmail, client):  # noqa: F811
    good = base64.urlsafe_b64encode(_ics().encode()).decode()
    for thread, data in (("t1", "a"), ("t2", good)):  # "a" is not a whole file in base64.
        gmail.add(thread, _notice(_ics(), attached=True))
        gmail.broken[("GET", f"/messages/{thread}m1/attachments/file-1")] = lambda _r, data=data: (
            gmail._json({"size": 900, "data": data})
        )
    page = _page(client)
    assert page.status_code == 200
    assert sorted("notice" in row for row in page.json()["items"]) == [False, True]


SOON = (datetime.now(timezone.utc) + timedelta(days=3)).replace(microsecond=0)


def _asks(extra="", start=f"DTSTART:{SOON:%Y%m%dT%H%M%SZ}", title="Test meeting, part one") -> str:
    ics = _ics().replace("DTSTART;TZID=Asia/Kolkata:20261228T170000", start)
    ics = ics.replace("DTEND;TZID=Asia/Kolkata:20261228T173000\r\n", "")
    ics = ics.replace("SUMMARY:Test meeting\\, part\r\n  one", f"SUMMARY:{title}")
    return ics.replace("SEQUENCE:", f"UID:real@google.com\r\n{extra}SEQUENCE:")


def _event(**over) -> dict:
    start = {"dateTime": SOON.isoformat()}
    return {
        "ical_uid": "real@google.com",
        "title": "Test meeting, part one",
        "start": start,
        **over,
    }


def _named(ics: str, owner="owner-1") -> str | None:
    shown = _shown(calendar_notice(ics), owner)
    assert "uid" not in shown and "real@google.com" not in str(shown)
    return shown.get("invitation")


def test_an_email_names_its_invitation_as_the_calendar_does():
    assert _named(_asks()) == event_mail_ref("owner-1", _event()) is not None
    assert _named(_asks(), "owner-2") != _named(_asks())
    # The same moment written in another zone is the same meeting.
    kolkata = SOON.astimezone(timezone(timedelta(hours=5, minutes=30)))
    zoned = f"DTSTART;TZID=Asia/Kolkata:{kolkata:%Y%m%dT%H%M%S}"
    assert _named(_asks(start=zoned)) == _named(_asks())


@pytest.mark.parametrize(
    "event",
    [
        _event(title="Sign the contract"),
        _event(start={"dateTime": (SOON + timedelta(hours=1)).isoformat()}),
        _event(ical_uid="other@google.com"),
        _event(ical_uid=None),
        _event(recurring_event_id="series"),
    ],
)
def test_an_email_that_shows_another_title_or_time_never_names_that_event(event):
    # Anyone can write a file with the id of a real event. Its row must not answer that event.
    assert _named(_asks()) != event_mail_ref("owner-1", event)


def test_a_series_is_named_by_its_time_of_day_and_one_of_its_dates_is_not():
    weekly = "DTSTART;TZID=America/Chicago:20260105T090000"
    ics = _asks("RRULE:FREQ=WEEKLY\r\n", weekly)
    # Google gives a later date in the zone of the calendar it was read from, here in summer time.
    date = {"dateTime": "2026-07-06T19:30:00+05:30", "timeZone": "America/Chicago"}
    series = _event(recurring_event_id="series", start=date)
    assert _named(ics) == event_mail_ref("owner-1", series) is not None
    moved = {**date, "dateTime": "2026-07-06T20:30:00+05:30"}
    assert _named(ics) != event_mail_ref("owner-1", {**series, "start": moved})
    assert _named(_asks("RECURRENCE-ID:20260706T140000Z\r\n")) is None


@pytest.mark.parametrize(
    "ics",
    [
        _asks(start="DTSTART:20200105T090000Z"),
        _asks(start="DTSTART;VALUE=DATE:20200105"),
        _asks(start="DTSTART;TZID=Made/Up:20990105T090000"),
        _asks().replace("METHOD:REQUEST", "METHOD:CANCEL"),
        _asks().replace("UID:real@google.com\r\n", ""),
        _asks().replace("UID:real@google.com", "UID:" + "x" * 2000),
    ],
    # The text holds the current time, and parallel workers must agree on the names.
    ids=["over", "over-all-day", "unknown-zone", "cancelled", "no-uid", "long-uid"],
)
def test_nothing_that_is_over_or_does_not_ask_can_be_answered(ics):
    shown = _shown(calendar_notice(ics), "owner-1")
    assert shown["title"] and "invitation" not in shown


def test_an_invitation_in_the_inbox_is_named_on_its_row(gmail, client):  # noqa: F811
    gmail.add("t1", _notice(_asks(), attached=False))
    notice = _page(client).json()["items"][0]["notice"]
    assert set(notice) == {"change", "title", "start", "end", "invitation"}
    # The same owner id the calendar uses, or the two names would never meet.
    assert notice["invitation"] == event_mail_ref(OWNER_UID, _event())


def test_an_ordinary_file_is_not_read_for_an_event(gmail, client):  # noqa: F811
    deep = _notice(_ics(), attached=False)
    # Gmail names only the first parts of an email. What it did not name is still looked for.
    deep["payload"]["parts"] = [{"mimeType": "multipart/mixed", "filename": ""}]
    deep["payload"]["parts"].append({"mimeType": "application/pdf", "filename": "a.pdf"})
    plain = _notice(_ics(), attached=False)
    plain["payload"]["parts"] = [
        {"mimeType": "text/plain", "filename": ""},
        {"mimeType": "application/pdf", "filename": "lease.pdf", "body": {"size": 9}},
    ]
    gmail.add("t1", plain)
    gmail.add("t2", deep)
    items = _page(client).json()["items"]
    assert all(item["has_attachment"] and "calendar" not in item for item in items)
    asked = [r.url.path for r in gmail.requests if "/messages/" in r.url.path]
    assert asked and all("t2m1" in path for path in asked)
