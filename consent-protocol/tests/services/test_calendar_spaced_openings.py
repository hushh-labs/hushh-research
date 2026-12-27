"""A few round, separate daytime choices, instead of the first times back to back."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from zoneinfo import ZoneInfo

import pytest

from hushh_mcp.services import calendar_opening_selection as selection
from hushh_mcp.services.calendar_opening_selection import SpacedSearch, spaced_opening_options

IST = ZoneInfo("Asia/Kolkata")


def at(day: int, hour: int, minute: int = 0) -> datetime:
    return datetime(2030, 12, day, hour, minute, tzinfo=IST)


@pytest.fixture
def offered(monkeypatch):
    """The offered local starts for a search made at ``now``, and the raw options."""

    def run(now, start, end, busy=(), *, limit=3, minutes=30, **spread):
        monkeypatch.setattr(selection, "next_minute", lambda: now.astimezone(UTC))
        gaps, cursor = [], start
        for left, right in [*busy, (end, end)]:
            if left > cursor:
                gaps.append((cursor, left))
            cursor = max(cursor, right)
        options = spaced_opening_options(
            gaps,
            minutes,
            limit,
            window_start=start,
            window_end=end,
            spread=SpacedSearch("Asia/Kolkata", **spread),
        )
        starts = [
            f"{selection.instant(one['start_at']).astimezone(IST):%d %H:%M}"
            for one in options["openings"]
        ]
        return starts, options

    return run


NOW = at(23, 6, 47)


def test_an_open_ended_search_offers_separate_daytime_times_never_the_next_minutes(offered):
    starts, options = offered(NOW, NOW, NOW + timedelta(days=7), [(at(23, 10), at(23, 11))])
    # Before: 06:47, 07:17 and 07:47.
    assert starts == ["23 09:00", "23 12:00", "23 15:00"]
    assert options["searched_from"] == "2030-12-23T03:30:00Z"
    assert options["requested_start_free"] is True


def test_named_evening_hours_are_kept_and_the_times_are_an_hour_apart(offered):
    assert offered(NOW, at(30, 17), at(30, 21))[0] == ["30 17:00", "30 18:00", "30 19:00"]


def test_little_free_time_gives_two_clear_choices_not_three_in_a_row(offered):
    assert offered(NOW, at(30, 17), at(30, 19))[0] == ["30 17:00", "30 18:00"]
    # With no room for an hour between them, the only two that fit are still given.
    assert offered(NOW, at(30, 17), at(30, 18))[0] == ["30 17:00", "30 17:30"]


def test_a_whole_day_is_kept_to_daytime_after_what_is_on_it(offered):
    starts, options = offered(NOW, at(27, 0), at(28, 0), [(at(27, 9), at(27, 12))])
    assert starts == ["27 12:00", "27 13:00", "27 14:00"]
    assert options["requested_start_free"] is False


@pytest.mark.parametrize(
    "start,end,expected",
    [
        # Early hours are offered when the owner named them, waking ones first.
        (at(26, 6), at(26, 9), ["26 06:00", "26 07:00", "26 08:00"]),
        (at(26, 6), at(26, 12), ["26 08:00", "26 09:00", "26 10:00"]),
        # The exact minute the owner named is one of the choices.
        (at(26, 17, 10), at(26, 20), ["26 17:10", "26 18:30", "26 19:30"]),
    ],
)
def test_hours_the_owner_named_are_honoured(offered, start, end, expected):
    assert offered(NOW, start, end)[0] == expected


def test_a_late_night_search_moves_to_the_next_morning(offered):
    now = at(23, 21, 30)
    starts, options = offered(now, now, now + timedelta(days=1))
    assert starts == ["24 09:00", "24 10:00", "24 11:00"]
    assert options["searched_from"] == "2030-12-24T03:30:00Z"


def test_times_put_to_someone_else_are_passed_over_while_others_are_free(offered):
    held = tuple((at(30, hour), at(30, hour, 30)) for hour in (17, 18, 19))
    assert offered(NOW, at(30, 17), at(30, 21), avoid=held)[0] == [
        "30 17:30",
        "30 18:30",
        "30 19:30",
    ]
    # With nothing else left they are offered again, because they are not booked.
    assert offered(NOW, at(30, 17), at(30, 17, 30), avoid=held)[0] == ["30 17:00"]


def test_a_search_over_several_days_passes_a_holiday_and_says_so(offered):
    starts, options = offered(at(24, 20), at(24, 20), at(31, 20))
    assert starts == ["24 20:00", "26 09:00", "26 12:00"]
    assert options["skipped_holidays"] == ["Wed, Dec 25 (Christmas Day)"]


def test_a_holiday_the_owner_is_working_is_not_skipped(offered):
    meeting = (at(25, 14), at(25, 15))
    starts, options = offered(at(25, 8), at(25, 8), at(31, 8), [meeting], own_busy=(meeting,))
    assert starts == ["25 09:00", "25 12:00", "25 15:00"]
    assert "skipped_holidays" not in options
    # A guest's meeting that day is not the owner's work.
    assert offered(at(25, 8), at(25, 8), at(31, 8), [meeting])[1]["skipped_holidays"]


def test_tonight_is_offered_only_to_an_owner_already_working_tonight(offered):
    now, week = at(26, 20, 44), at(26, 20, 44) + timedelta(days=7)
    tonight = ((at(26, 19), at(26, 21, 30)), (at(26, 23), at(27, 1)))
    assert offered(now, now, week, tonight, own_busy=tonight)[0] == [
        "26 21:30",
        "27 09:00",
        "27 12:00",
    ]
    # The same evening on a guest's calendar, or nothing on the owner's, waits for the morning.
    assert offered(now, now, week, tonight)[0][0] == "27 09:00"
    # Being away all day is not working late.
    away = ((at(26, 0), at(27, 0)),)
    assert offered(now, now, week, own_busy=away)[0][0] == "27 09:00"


def test_nothing_after_eleven_and_a_later_evening_never_beats_the_day(offered):
    late = tuple((at(day, 20), at(day, 21)) for day in range(26, 32))
    starts, _ = offered(at(26, 22, 50), at(26, 22, 50), at(29, 0), late, own_busy=late, limit=5)
    assert starts and all("09:00" <= start[3:] <= "22:30" for start in starts)
    day = offered(NOW, at(27, 0), at(28, 0), late, own_busy=late)[0]
    assert day == ["27 09:00", "27 10:00", "27 11:00"]


def test_a_block_of_days_is_told_apart_from_meetings():
    meeting, days = (at(24, 10), at(24, 11)), (at(25, 0), at(28, 0))
    halves = [(at(25, 0), at(26, 12)), (at(26, 12), at(28, 0))]
    assert selection.split_long_blocks([days, meeting]) == ([meeting], [days])
    assert selection.split_long_blocks([*halves, meeting]) == ([meeting], [days])
    # One day off is still a day to plan around.
    assert selection.split_long_blocks([(at(25, 0), at(26, 0))])[1] == []


def test_a_search_for_the_holiday_itself_is_answered(offered):
    starts, options = offered(NOW, at(25, 0), at(26, 0))
    assert starts == ["25 09:00", "25 10:00", "25 11:00"]
    assert "skipped_holidays" not in options


def test_times_that_suit_the_other_persons_day_come_first(offered):
    starts, _ = offered(NOW, at(27, 9), at(28, 0), their_time_zone="America/New_York")
    # 17:30 in India is 7:00 in New York.
    assert starts == ["27 17:30", "27 18:30", "27 19:30"]


def test_a_gap_with_no_round_time_is_still_offered(offered):
    busy = [(at(26, 5), at(26, 5, 10)), (at(26, 5, 42), at(26, 6))]
    assert offered(NOW, at(26, 5), at(26, 6), busy)[0] == ["26 05:10"]


def test_a_long_list_stays_a_plain_list_of_what_is_free(offered):
    starts, options = offered(NOW, at(26, 9), at(26, 18), limit=20, minutes=60)
    assert len(starts) == options["available_slot_count"] == 9


def test_every_choice_fits_the_window_and_length_it_is_saved_with(offered):
    from hushh_mcp.services.calendar_opening_selection import CalendarOpening, CalendarOpeningRange

    window = CalendarOpeningRange(
        query_start=NOW.isoformat(),
        query_end=(NOW + timedelta(days=7)).isoformat(),
        duration_minutes=45,
        time_zone="Asia/Kolkata",
    )
    _, options = offered(NOW, NOW, NOW + timedelta(days=7), minutes=45)
    for one in options["openings"]:
        window.validate_slot(CalendarOpening.model_validate(one))


def test_a_window_that_has_passed_offers_nothing(offered):
    starts, options = offered(at(26, 20), at(26, 9), at(26, 12))
    assert starts == [] and options["available_slot_count"] == 0
