"""One reply to a repeating meeting: which dates it writes, and the answers it never touches."""

from __future__ import annotations

import copy
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from api.routes.one import pod_calendar_invitations as doors
from hushh_mcp.services import calendar_rsvp_batch as batch
from hushh_mcp.services.calendar_invitation_review import digest, series_review
from hushh_mcp.services.calendar_schedule_service import CalendarScheduleService
from hushh_mcp.services.calendar_series_reply import MAX_DATES
from hushh_mcp.services.google_connection_service import GoogleConnectionError
from tests.services.test_calendar_attendance_service import _service
from tests.test_calendar_series_replies_and_whole_days import _Log, _series, _snapshot
from tests.test_pod_calendar_invitations import WINDOW

EMAIL = "owner@example.com"
FIRST = (datetime.now(UTC) + timedelta(days=3)).replace(microsecond=0)


class _Google:
    """A weekly meeting as Google keeps it: one series, its dates, and a version on each."""

    def __init__(self, answers, *, series_answer="needsAction"):
        self.series_answer = series_answer
        self.answers = {f"d{n:03}": answer for n, answer in enumerate(answers)}
        self.versions = dict.fromkeys(["weekly", *self.answers], 1)
        self.writes: list[tuple[str, str, str]] = []
        self.moved: set[str] = set()
        self.broken: set[str] = set()
        self.overwrites = False
        self.pages = 1
        self.hidden: set[str] = set()  # Dates listed without their guests.
        self.sealed: set[str] = set()  # Dates that never show their guests.
        self.detached: set[str] = set()  # Dates that read as part of another series.
        self.leaves: set[str] = set()  # Dates taken out of the series once it is answered.
        self.stays: set[str] = set()  # Dates a reply to the series does not reach.
        self.becomes: dict[str, str] = {}  # What a date turns into once the series is answered.

    def event(self, identity):
        series = identity == "weekly"
        start = FIRST + timedelta(weeks=0 if series else int(identity[1:]))
        when = {"dateTime": start.isoformat()}
        return {
            "id": identity,
            "etag": f"v{self.versions[identity]}",
            "status": "confirmed",
            "summary": "Weekly sync",
            "iCalUID": "weekly@example.com",
            "organizer": {"email": "boss@example.com"},
            "start": when,
            "end": {"dateTime": (start + timedelta(minutes=30)).isoformat()},
            "attendees": [
                {
                    "email": EMAIL,
                    "self": True,
                    "responseStatus": self.series_answer if series else self.answers[identity],
                }
            ],
            **(
                {"recurrence": ["RRULE:FREQ=WEEKLY"]}
                if series
                else {"recurringEventId": "weekly", "originalStartTime": when}
            ),
        }

    @staticmethod
    def _without_guests(event):
        return {**event, "attendees": [], "attendeesOmitted": True}

    def _left(self):
        return self.leaves if self.series_answer != "needsAction" else set()

    async def __call__(self, **call):
        parts = call["path"].split("/")
        if parts[-1] == "instances":
            since = datetime.fromisoformat(call["params"]["timeMin"])
            until = datetime.fromisoformat(call["params"]["timeMax"])
            items = [self.event(identity) for identity in self.answers]
            return {
                "items": [
                    item
                    for item in reversed(items)
                    if since <= datetime.fromisoformat(item["start"]["dateTime"]) < until
                ]
            }
        if parts[-1] == "events":
            # Unexpanded: the series, and only the dates that differ from it.
            assert call["params"]["iCalUID"] == "weekly@example.com"
            assert call["params"]["singleEvents"] == "false"
            page = int(call["params"].get("pageToken", 0)) + 1
            apart = [d for d, held in self.answers.items() if held != self.series_answer]
            return {
                "items": [
                    self._without_guests(self.event(identity))
                    if identity in self.hidden | self.sealed
                    else self.event(identity)
                    for identity in ("weekly", *apart)
                    if identity not in self._left()
                ],
                **({"nextPageToken": str(page)} if page < self.pages else {}),
            }
        identity = parts[-1]
        if call["method"] == "PATCH":
            if call.get("before_write"):
                await call["before_write"]()
            if identity in self.broken:
                raise GoogleConnectionError("Unavailable", status_code=503)
            if identity in self.moved:
                self.moved.discard(identity)
                self.versions[identity] += 1
            if call["headers"] != {"If-Match": f"v{self.versions[identity]}"}:
                raise GoogleConnectionError("Changed", status_code=409)
            answer = call["payload"]["attendees"][0]["responseStatus"]
            self.writes.append((identity, answer, call["params"]["sendUpdates"]))
            self.versions[identity] += 1
            if identity == "weekly":
                self.series_answer = answer
                for date, held in self.answers.items():
                    if date not in self.stays and (
                        self.overwrites or held in ("needsAction", "tentative")
                    ):
                        self.answers[date] = answer
            else:
                self.answers[identity] = answer
        event = copy.deepcopy(self.event(identity))
        if identity in self.sealed:
            event = self._without_guests(event)
        if identity in self._left() | self.detached:
            event["recurringEventId"] = "another"
        turned = self.becomes.get(identity) if self.series_answer != "needsAction" else None
        if turned == "cancelled":
            event["status"] = "cancelled"
        elif turned == "not invited":
            event["attendees"] = []
        elif turned:
            event["attendees"][0]["responseStatus"] = turned
        return event


async def _shared(monkeypatch, google, date, answer, scope):
    service, calendar, _, mail = _service(monkeypatch)
    calendar._request = google
    review = await service.review(
        user_id="owner",
        event_id=date,
        response_status=answer,
        time_zone="UTC",
        review_kind="rsvp",
        scope=scope,
    )
    assert google.writes == []  # A review never answers anything.
    result = await service.confirm_rsvp(
        user_id="owner", review_id=review["review_id"], review_token=review["review_token"]
    )
    assert mail.sends == []
    return result


async def _private(monkeypatch, google, date, answer, scope, admit=None):
    service = CalendarScheduleService.__new__(CalendarScheduleService)
    service._read_binding = AsyncMock(return_value=("grant",))  # type: ignore[method-assign]
    service.calendar = SimpleNamespace(
        _request=google,
        _check_read_binding=AsyncMock(),
        connections=SimpleNamespace(
            status=AsyncMock(return_value={"google_email": EMAIL}),
            require_current=lambda: SimpleNamespace(account_subject="subject"),
        ),
    )
    monkeypatch.setattr(doors, "_schedule", lambda _account: (service.calendar, service))
    monkeypatch.setattr(doors, "_admit_act", admit or AsyncMock(return_value="owner"))
    monkeypatch.setattr(doors, "lookup_event_digest", lambda **_: ("primary", date))
    return await doors.run_meeting_reply(
        doors.MeetingReply(
            time_zone="UTC",
            event_ref="a" * 64,
            date="2030-01-01",
            response_status=answer,
            scope=scope,
        )
    )


async def _refused(reply) -> str:
    """Why nothing was saved. The shared server answers "failed", and a private agent refuses."""
    try:
        result = await reply
    except doors.HTTPException as refused:
        assert refused.status_code in (403, 409)
        return str(refused.detail)
    assert result["calendar"] == "failed" and "series" not in result
    return result["calendar_error"]


both_doors = pytest.mark.parametrize("door", [_shared, _private], ids=["shared", "private"])


@both_doors
async def test_this_and_following_answers_only_later_open_dates_and_tells_the_host_once(
    monkeypatch, door
):
    google = _Google(["needsAction", "needsAction", "accepted", "tentative", "needsAction"])
    result = await door(monkeypatch, google, "d001", "declined", "following")
    assert result["calendar"] == "declined"
    # The earlier date and the Yes stay. The tapped date goes first and is the only one announced.
    assert google.answers == {
        "d000": "needsAction",
        "d001": "declined",
        "d002": "accepted",
        "d003": "declined",
        "d004": "declined",
    }
    assert google.writes[0] == ("d001", "declined", "all")
    assert sorted(google.writes[1:]) == [("d003", "declined", "none"), ("d004", "declined", "none")]
    assert google.series_answer == "needsAction"
    last = (FIRST + timedelta(weeks=4)).isoformat()
    assert result["series"] == {"scope": "following", "saved": 3, "failed": 0, "through": last}


@both_doors
async def test_all_events_is_one_write_and_covers_the_open_dates(monkeypatch, door):
    google = _Google(["declined", "needsAction", "tentative", "tentative"])
    google.stays = {"d002"}
    result = await door(monkeypatch, google, "d001", "declined", "series")
    assert result["calendar"] == "declined"
    assert result["series"] == {"scope": "series", "settled": True}
    assert set(google.answers.values()) == {"declined"}
    # The organiser hears about the series once. A date Google left behind is answered quietly.
    assert google.writes == [("weekly", "declined", "all"), ("d002", "declined", "none")]


@both_doors
@pytest.mark.parametrize("apart", [1, 60], ids=["next week", "more than a year away"])
async def test_all_events_writes_nothing_over_an_earlier_yes_or_no(monkeypatch, door, apart):
    google = _Google(["needsAction"] * apart + ["accepted"])
    google.overwrites = True
    before = dict(google.answers)
    said = await _refused(door(monkeypatch, google, "d000", "declined", "series"))
    assert "already answered some dates" in said and "This and following" in said
    assert google.writes == [] and google.answers == before


@both_doors
@pytest.mark.parametrize("shown", ["on its own", "never"])
async def test_all_events_writes_nothing_over_a_no_whose_guests_were_left_out(
    monkeypatch, door, shown
):
    google = _Google(["needsAction", "accepted"])
    google.overwrites = True
    setattr(google, "hidden" if shown == "on its own" else "sealed", {"d001"})
    said = await _refused(door(monkeypatch, google, "d000", "declined", "series"))
    assert ("already answered" if shown == "on its own" else "couldn't be checked") in said
    assert google.writes == [] and google.answers["d001"] == "accepted"


async def test_all_events_reads_a_hidden_open_date_and_goes_on(monkeypatch):
    google = _Google(["needsAction", "tentative"])
    google.hidden = {"d001"}
    result = await _private(monkeypatch, google, "d000", "accepted", "series")
    assert result["series"] == {"scope": "series", "settled": True}


@pytest.mark.parametrize("left", ["d000", "d001"], ids=["chosen date", "earlier answer"])
async def test_a_date_taken_out_of_the_series_is_never_repaired(monkeypatch, left):
    google = _Google(["needsAction", "accepted"])
    google.leaves = google.stays = {left}
    result = await _private(monkeypatch, google, "d000", "accepted", "series")
    assert google.writes == [("weekly", "accepted", "all")]
    assert result["calendar"] == ("unknown" if left == "d000" else "accepted")
    assert result["series"] == {"scope": "series", "settled": False}


async def test_a_retry_never_writes_to_a_date_that_left_the_series(monkeypatch):
    google = _Google(["needsAction", "needsAction"])
    # The first try meets a newer version, and the fresh read shows another series.
    google.moved, google.detached = {"d001"}, {"d001"}
    result = await _private(monkeypatch, google, "d000", "accepted", "following")
    assert [write[0] for write in google.writes] == ["d000"]
    assert (result["series"]["saved"], result["series"]["failed"]) == (1, 1)


@both_doors
@pytest.mark.parametrize("now", ["cancelled", "not invited", "tentative"])
async def test_all_events_is_not_called_saved_until_the_chosen_date_shows_it(
    monkeypatch, door, now
):
    google = _Google(["needsAction", "needsAction"])
    google.becomes = {"d000": now}
    result = await door(monkeypatch, google, "d000", "declined", "series")
    assert result["calendar"] == "unknown"
    assert "this date couldn't be confirmed" in result["calendar_error"]
    assert result["series"] == {"scope": "series", "settled": False}


@both_doors
async def test_all_events_writes_nothing_when_the_answered_dates_cannot_all_be_read(
    monkeypatch, door
):
    google = _Google(["needsAction", "accepted"])
    google.pages = 99
    said = await _refused(door(monkeypatch, google, "d000", "declined", "series"))
    assert "couldn't be checked" in said
    assert google.writes == []


async def test_all_events_says_so_when_another_date_could_not_be_answered(monkeypatch):
    google = _Google(["needsAction", "tentative"])
    google.stays = google.broken = {"d001"}
    result = await _private(monkeypatch, google, "d000", "accepted", "series")
    assert result["calendar"] == "accepted"
    assert result["series"] == {"scope": "series", "settled": False}


@both_doors
async def test_this_event_still_writes_one_date(monkeypatch, door):
    google = _Google(["needsAction", "needsAction"])
    result = await door(monkeypatch, google, "d000", "declined", "instance")
    assert google.writes == [("d000", "declined", "all")] and "series" not in result


async def test_a_series_that_never_ends_stops_at_the_limit(monkeypatch):
    monkeypatch.setattr(
        "hushh_mcp.services.calendar_series_reply.HORIZON", timedelta(weeks=MAX_DATES * 2)
    )
    google = _Google(["needsAction"] * (MAX_DATES + 20))
    result = await _private(monkeypatch, google, "d000", "accepted", "following")
    assert result["series"]["saved"] == MAX_DATES == len(google.writes)
    assert google.answers[f"d{MAX_DATES - 1:03}"] == "accepted"
    assert google.answers[f"d{MAX_DATES:03}"] == "needsAction"


async def test_a_moved_version_is_read_again_and_an_unconfirmed_date_is_never_counted(monkeypatch):
    google = _Google(["needsAction"] * 4)
    google.moved, google.broken = {"d001"}, {"d003"}
    result = await _private(monkeypatch, google, "d000", "accepted", "following")
    assert google.answers["d001"] == "accepted" and google.answers["d003"] == "needsAction"
    assert (result["series"]["saved"], result["series"]["failed"]) == (3, 1)
    assert result["series"]["through"] == (FIRST + timedelta(weeks=2)).isoformat()


async def test_a_failed_first_date_writes_nothing_else(monkeypatch):
    google = _Google(["needsAction"] * 3)
    google.broken = {"d000"}
    result = await _private(monkeypatch, google, "d000", "accepted", "following")
    assert result["calendar"] == "unknown" and "series" not in result and google.writes == []


@both_doors
@pytest.mark.parametrize("held", ["accepted", "declined"])
async def test_a_series_already_answered_cannot_be_answered_again(monkeypatch, door, held):
    google = _Google(["needsAction"], series_answer=held)
    try:
        result = await door(monkeypatch, google, "d000", "declined", "series")
        assert result["calendar"] == "failed" and "already answered" in result["calendar_error"]
    except doors.HTTPException as refused:
        assert refused.status_code == 409
    assert google.writes == []


@pytest.mark.parametrize(
    ("scope", "admitted", "written"),
    [
        ("instance", 1, []),
        ("following", 1, []),
        ("series", 1, []),
        ("following", 2, ["d000"]),
        ("series", 2, ["weekly"]),
    ],
)
async def test_nothing_is_written_after_the_owner_left(monkeypatch, scope, admitted, written):
    google = _Google(["needsAction", "accepted", "tentative"])
    google.overwrites, google.stays = True, {"d002"}
    # Admitted at the door, and then for the first write only in the last two cases.
    gone = doors._refuse(403, "POD_OWNER_CHANGED")
    admit = AsyncMock(side_effect=["owner"] * admitted + [gone] * 20)
    with pytest.raises(doors.HTTPException) as refused:
        await _private(monkeypatch, google, "d000", "accepted", scope, admit)
    assert refused.value.status_code == 403
    assert [write[0] for write in google.writes] == written
    assert google.answers["d001"] == "accepted"


async def test_an_earlier_no_is_untouched_even_when_the_owner_leaves_during_all_events(monkeypatch):
    google = _Google(["needsAction", "declined"])
    google.overwrites = True
    # Without the check first, the series would be written and the repair would then be refused.
    admit = AsyncMock(side_effect=["owner"] * 2 + [doors._refuse(403, "POD_OWNER_CHANGED")] * 20)
    await _refused(_private(monkeypatch, google, "d000", "accepted", "series", admit))
    assert google.writes == [] and google.answers["d001"] == "declined"


def _signed_schedule(google, event):
    return SimpleNamespace(
        _read_binding=AsyncMock(return_value=("grant",)),
        invitations=AsyncMock(return_value={**_snapshot(event), "account_email": EMAIL}),
        attendance_patch=CalendarScheduleService.attendance_patch,
        calendar=SimpleNamespace(
            _request=google,
            connections=SimpleNamespace(status=AsyncMock(return_value={"google_email": EMAIL})),
        ),
    )


async def test_a_signed_invitation_can_answer_this_and_following():
    google = _Google(["needsAction", "accepted", "needsAction"])
    event = _series(id="d000", recurring_event_id="weekly", following_available=True)
    schedule = _signed_schedule(google, event)
    assert event["master_revision"] == digest("v1")
    review = await series_review(
        schedule, "person", "default", {**_snapshot(event), "account_email": EMAIL}
    )
    request = doors.InvitationBatch(
        **WINDOW,
        card=review["card"],
        chat=review["chat"],
        items=[{**review["rows"][0], "response": "accepted", "scope": "following"}],
    )
    log = _Log()
    (row,) = (await batch.execute(log, "person", request, schedule, AsyncMock()))["results"]
    assert row["status"] == "accepted" and row["dates"]["saved"] == 2
    assert [write[0] for write in google.writes] == ["d000", "d002"]
    # A second tap replays the receipt. Nothing is written twice.
    assert (await batch.execute(log, "person", request, schedule, AsyncMock()))["results"] == [row]
    assert len(google.writes) == 2


@pytest.mark.parametrize(
    ("answers", "becomes", "status", "said"),
    [
        (["needsAction", "declined"], {}, "failed", {"scope": "series", "refused": "answered"}),
        (
            ["needsAction", "needsAction"],
            {"d000": "cancelled"},
            "unknown",
            {"scope": "series", "settled": False},
        ),
    ],
    ids=["earlier no", "chosen date gone"],
)
async def test_a_signed_all_events_reply_is_refused_or_unconfirmed_in_plain_facts(
    answers, becomes, status, said
):
    google = _Google(answers)
    google.overwrites, google.becomes = True, becomes
    event = _series(id="d000", recurring_event_id="weekly", following_available=True)
    schedule = _signed_schedule(google, event)
    review = await series_review(
        schedule, "person", "default", {**_snapshot(event), "account_email": EMAIL}
    )

    def request(**choice):
        return doors.InvitationBatch(
            **WINDOW,
            card=review["card"],
            chat=review["chat"],
            items=[{**review["rows"][0], "response": "accepted", **choice}],
        )

    log = _Log()
    first = request(scope="series")
    (row,) = (await batch.execute(log, "person", first, schedule, AsyncMock()))["results"]
    assert (row["status"], row["dates"]) == (status, said)
    if status == "failed":
        # Nothing was sent, so the same card can still answer the dates that are open.
        assert google.writes == []
        again = request(scope="following", attempt=1)
        (row,) = (await batch.execute(log, "person", again, schedule, AsyncMock()))["results"]
        assert row["status"] == "accepted" and google.answers["d001"] == "declined"
