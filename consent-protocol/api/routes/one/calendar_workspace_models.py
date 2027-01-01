"""Typed requests for the connected Calendar workspace."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, StrictBool

from hushh_mcp.services.google_calendar_account_status import CALENDAR_ACCOUNT_LIMIT


class CalendarDay(BaseModel):
    date: str = Field(min_length=10, max_length=10)
    time_zone: str = Field(min_length=1, max_length=128)


class CalendarInsightsDay(CalendarDay):
    account_id: str = Field(default="default", min_length=1, max_length=128)


class CalendarMeetingPage(CalendarInsightsDay):
    mode: Literal["files", "history", "activity", "archive", "combined"] = "files"
    history_offset: int = Field(default=0, ge=0, le=1199)
    cursor: str | None = Field(default=None, min_length=40, max_length=40000)
    query: str = Field(default="", max_length=120)
    kind: str = Field(default="all", pattern="^(all|recording|notes)$")
    days: int = Field(default=1, ge=1, le=14)


class CalendarMeetingOutcome(CalendarInsightsDay):
    model_config = ConfigDict(extra="forbid")

    calendar_id: str = Field(min_length=1, max_length=1024)
    event_id: str = Field(min_length=1, max_length=2048)
    outcome: str = Field(min_length=1, max_length=320)


class CalendarMeetingSelection(BaseModel):
    account_id: str = Field(default="default", min_length=1, max_length=128)
    expected_account_email: str | None = Field(default=None, min_length=1, max_length=512)
    expected_grant: str | None = Field(default=None, min_length=64, max_length=64)
    occurrence_id: str | None = Field(default=None, min_length=64, max_length=64)
    calendar_id: str = Field(min_length=1, max_length=1024)
    event_id: str = Field(min_length=1, max_length=2048)
    date: str | None = Field(default=None, min_length=10, max_length=10)
    time_zone: str | None = Field(default=None, min_length=1, max_length=128)


class CalendarMeetingDownload(CalendarMeetingSelection):
    file_id: str = Field(min_length=10, max_length=255)


class CalendarMeetingFileRequest(CalendarMeetingSelection):
    model_config = ConfigDict(extra="forbid")

    expected_grant: str = Field(min_length=64, max_length=64)
    occurrence_id: str = Field(min_length=64, max_length=64)
    date: str = Field(min_length=10, max_length=10)
    time_zone: str = Field(min_length=1, max_length=128)
    requested_types: list[Literal["recording", "notes"]] = Field(min_length=1, max_length=2)


class CalendarMeetingRequiredSelection(CalendarMeetingSelection):
    model_config = ConfigDict(extra="forbid")

    expected_grant: str = Field(min_length=64, max_length=64)
    occurrence_id: str = Field(min_length=64, max_length=64)
    date: str = Field(min_length=10, max_length=10)
    time_zone: str = Field(min_length=1, max_length=128)


class CalendarKnownObligation(BaseModel):
    model_config = ConfigDict(extra="forbid")

    ref: str = Field(min_length=1, max_length=120)
    text: str = Field(min_length=1, max_length=300)


class CalendarEarlierOccurrence(CalendarMeetingSelection):
    """An earlier occurrence of the same series: its own event, read live, never matched by title."""

    model_config = ConfigDict(extra="forbid")

    date: str = Field(min_length=10, max_length=10)
    time_zone: str = Field(min_length=1, max_length=128)


class CalendarMeetingWorkspace(CalendarMeetingRequiredSelection):
    """One exact occurrence, and at most two earlier occurrences of the same series."""

    earlier: list[CalendarEarlierOccurrence] = Field(default_factory=list, max_length=2)
    known: list[CalendarKnownObligation] = Field(default_factory=list, max_length=20)


class CalendarMeetingStatusBatch(BaseModel):
    model_config = ConfigDict(extra="forbid")

    meetings: list[CalendarMeetingRequiredSelection] = Field(min_length=1, max_length=20)


class CalendarOpeningWindow(CalendarDay):
    start_time: str = Field(default="09:00", max_length=5)
    end_time: str = Field(default="17:00", max_length=5)
    duration_minutes: int = Field(default=30, ge=15, le=180)


class CalendarAvailabilityWindow(CalendarDay):
    start_time: Literal["00:00"] = "00:00"
    end_time: Literal["24:00"] = "24:00"
    duration_minutes: int = Field(default=30, ge=15, le=180)
    calendar_overrides: dict[str, StrictBool] | None = Field(default=None, max_length=100)


class CalendarAttendanceReview(CalendarDay):
    account_id: str = Field(default="default", min_length=1, max_length=128)
    start_time: str = Field(default="09:00", max_length=5)
    end_time: str = Field(default="17:00", max_length=5)
    duration_minutes: int = Field(default=30, ge=1, le=1440)
    event_id: str = Field(min_length=1, max_length=2048)
    calendar_id: str = Field(default="primary", min_length=1, max_length=1024)
    response_status: Literal["accepted", "declined", "tentative"] = "declined"
    expected_account_email: str | None = Field(default=None, max_length=512)
    offer_times: bool = False
    send_message: StrictBool = False
    mail_only_retry: StrictBool = False
    exact_time: StrictBool = False
    message: str = Field(default="", max_length=8000)
    decline_reason: str = Field(default="", max_length=8000)
    compose_message: StrictBool = False
    # Reserve the exactly proposed time with a private busy hold until the organizer answers.
    hold: StrictBool = False
    # The owner's first name, closing the message they are about to review.
    signature: str = Field(default="", max_length=80)


class CalendarPeopleLookup(BaseModel):
    """One meeting on the owner's calendar, whose guests are shown with their Hussh photo."""

    model_config = ConfigDict(extra="forbid")

    account_id: str = Field(default="default", min_length=1, max_length=128)
    calendar_id: str = Field(min_length=1, max_length=1024)
    event_id: str = Field(min_length=1, max_length=2048)


class CalendarInvitationsWindow(BaseModel):
    review_card: str | None = Field(default=None, pattern=r"^[0-9]{10}\.[a-f0-9]{24}$")
    review_chat: str | None = Field(default=None, min_length=1, max_length=256)
    account_id: str = Field(default="default", min_length=1, max_length=128)
    selected_calendar_id: str | None = Field(default=None, max_length=1024)
    selected_event_id: str | None = Field(default=None, max_length=2048)
    start_at: str | None = Field(default=None, max_length=64)
    end_at: str | None = Field(default=None, max_length=64)
    time_zone: str = Field(default="UTC", min_length=1, max_length=128)


class CalendarInvitationDecision(BaseModel):
    """One invitation, checked on every connected calendar, with nothing written."""

    model_config = ConfigDict(extra="forbid")

    account_id: str = Field(default="default", min_length=1, max_length=128)
    event_id: str = Field(min_length=1, max_length=2048)
    calendar_id: str = Field(default="primary", min_length=1, max_length=1024)
    time_zone: str = Field(default="UTC", min_length=1, max_length=128)
    expected_account_email: str | None = Field(default=None, max_length=512)
    # A local day (YYYY-MM-DD): answer with the openings on that day instead of the next ones.
    opening_date: str | None = Field(default=None, pattern=r"^\d{4}-\d{2}-\d{2}$")


class CalendarInvitationDayView(BaseModel):
    """One local day around an invitation, for choosing a new time. Read only."""

    model_config = ConfigDict(extra="forbid")

    account_id: str = Field(default="default", min_length=1, max_length=128)
    event_id: str = Field(min_length=1, max_length=2048)
    calendar_id: str = Field(default="primary", min_length=1, max_length=1024)
    time_zone: str = Field(default="UTC", min_length=1, max_length=128)
    date: str = Field(pattern=r"^\d{4}-\d{2}-\d{2}$")
    expected_account_email: str | None = Field(default=None, max_length=512)


class CalendarAttendanceConfirm(BaseModel):
    account_id: str = Field(default="default", min_length=1, max_length=128)
    review_id: str = Field(min_length=16, max_length=128)
    review_token: str = Field(min_length=40, max_length=40000)


class CalendarRsvpReview(BaseModel):
    """A calendar-only response; Mail and proposed-time fields are forbidden."""

    model_config = ConfigDict(extra="forbid")

    account_id: str = Field(default="default", min_length=1, max_length=128)
    event_id: str = Field(min_length=1, max_length=2048)
    calendar_id: str = Field(default="primary", min_length=1, max_length=1024)
    response_status: Literal["accepted", "declined", "tentative"]
    time_zone: str = Field(default="UTC", min_length=1, max_length=128)
    expected_account_email: str | None = Field(default=None, max_length=512)
    # Compatibility with older clients. The current provider answer governs every reply.
    allow_change: StrictBool = False
    # Optional, and kept with a decline only: the organizer sees it on the Calendar response.
    decline_reason: str = Field(default="", max_length=500)
    # This date, this and the later ones, or the whole repeating meeting.
    scope: Literal["instance", "following", "series"] = "instance"


class CalendarRsvpConfirm(CalendarAttendanceConfirm):
    model_config = ConfigDict(extra="forbid")


class CalendarWorkspaceAttendanceReview(CalendarAttendanceReview):
    """Explicit first-party Calendar action, including reviewed organizer Mail."""

    model_config = ConfigDict(extra="forbid")
    response_status: Literal["accepted", "declined"] = "declined"


class CalendarWorkspaceAttendanceConfirm(CalendarAttendanceConfirm):
    model_config = ConfigDict(extra="forbid")


class CalendarPublicOptions(BaseModel):
    token: str = Field(min_length=40, max_length=40000)


class CalendarBoardDay(CalendarDay):
    duration_minutes: Literal[15, 30, 60] = 30
    calendar_overrides_by_account: dict[str, dict[str, StrictBool]] | None = Field(
        default=None, max_length=CALENDAR_ACCOUNT_LIMIT
    )


class CalendarBoardRange(BaseModel):
    """Inclusive civil dates for the Week and Month views (at most six weeks)."""

    start_date: str = Field(min_length=10, max_length=10)
    end_date: str = Field(min_length=10, max_length=10)
    time_zone: str = Field(min_length=1, max_length=128)


class CalendarEventRef(BaseModel):
    account_id: str = Field(min_length=1, max_length=128)
    calendar_id: str = Field(min_length=1, max_length=1024)
    event_id: str = Field(min_length=1, max_length=2048)


class CalendarDeclineChoice(CalendarEventRef):
    message: str = Field(min_length=1, max_length=8000)
    reason: str = Field(default="", max_length=8000)


class CalendarConflictReviewRequest(CalendarDay):
    keep: CalendarEventRef
    decline: list[CalendarDeclineChoice] = Field(min_length=1, max_length=2)


class CalendarConflictConfirmRequest(BaseModel):
    review_id: str = Field(min_length=16, max_length=128)
    review_token: str = Field(min_length=40, max_length=200000)


class CalendarWorkspaceConflictReview(CalendarConflictReviewRequest):
    model_config = ConfigDict(extra="forbid")


class CalendarWorkspaceConflictConfirm(CalendarConflictConfirmRequest):
    model_config = ConfigDict(extra="forbid")


class CalendarHolds(BaseModel):
    model_config = ConfigDict(extra="forbid")

    account_id: str = Field(default="default", min_length=1, max_length=128)


class CalendarHoldRelease(CalendarHolds):
    hold_id: str = Field(min_length=20, max_length=64, pattern="^[a-v0-9]+$")


class CalendarSync(BaseModel):
    """Bring the account's index up to date, then name what changed after ``since_seq``."""

    model_config = ConfigDict(extra="forbid")

    account_id: str = Field(default="default", min_length=1, max_length=128)
    since_seq: int = Field(default=0, ge=0)
    run: StrictBool = True
