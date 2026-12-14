"""The one Google authorization set a Calendar account is connected with.

Calendar, Google Meet, Google Drive and Gmail are requested in a single Google
consent so a person never meets a second Hussh permission screen. This module
is the only place that names the optional capabilities and their scopes; the
attempt store requests them and the publication code records what Google
actually returned. Google's own account chooser and consent screens remain the
provider's, and a partial grant is a normal outcome, never an error.

| Capability     | Scopes                                                     | Access       |
| -------------- | ---------------------------------------------------------- | ------------ |
| Calendar       | calendar.events, calendar.freebusy, calendarlist.readonly  | read + write |
| Meet files     | meetings.space.readonly, drive.meet.readonly               | read         |
| Drive metadata | drive.metadata.readonly (names of organizer-shared files)  | read         |
| Mail read      | gmail.readonly (follow-up discovery)                       | read         |
| Mail send      | gmail.send (only a reviewed meeting email)                 | write        |

Nothing here asks for unrestricted Drive, mailbox modification or drafts.
Gmail read is a Google restricted scope and send a sensitive one. Whether each
scope is listed on the Google Cloud consent screen and verified is Console
state this repository cannot prove; see
docs/architecture/identity/gmail-google-verification-readiness.md.
"""

from __future__ import annotations

import os
from collections.abc import Iterable
from dataclasses import dataclass

from hushh_mcp.services.google_calendar_meeting_grant import (
    CALENDAR_MEET_DRIVE_READ_SCOPE,
    CALENDAR_MEET_READ_SCOPE,
    CALENDAR_SHARED_DRIVE_METADATA_SCOPE,
)

CALENDAR_MAIL_READ_SCOPE = "https://www.googleapis.com/auth/gmail.readonly"
CALENDAR_MAIL_SEND_SCOPE = "https://www.googleapis.com/auth/gmail.send"

MEETING_FILE_SCOPES = (
    CALENDAR_MEET_READ_SCOPE,
    CALENDAR_MEET_DRIVE_READ_SCOPE,
    CALENDAR_SHARED_DRIVE_METADATA_SCOPE,
)
MAIL_SCOPES = (CALENDAR_MAIL_READ_SCOPE, CALENDAR_MAIL_SEND_SCOPE)


@dataclass(frozen=True)
class MailGrant:
    """What Google returned for Mail on one authorization, not what was asked."""

    requested: bool
    read: bool
    send: bool

    @property
    def outcome(self) -> str:
        if not self.requested:
            return "not_requested"
        return "granted" if self.read else "declined"


def meeting_file_scopes_enabled() -> bool:
    """Gate optional Meet and Drive-metadata scopes until verified in Console.

    Default OFF across all environments (including UAT/staging and production)
    so undeclared Phase-2 scopes are never emitted during OAuth verification
    unless explicitly opted in via ``CALENDAR_MEETING_FILE_SCOPES_ENABLED=true``.
    """
    explicit = str(os.getenv("CALENDAR_MEETING_FILE_SCOPES_ENABLED") or "").strip().lower()
    return explicit in {"1", "true", "yes", "on"}


def optional_scopes(
    *,
    include_meeting_files: bool,
    include_mail_access: bool,
    mail_scopes: tuple[str, ...] | None = None,
) -> tuple[str, ...]:
    """Optional scopes beyond Calendar itself, in a stable order.

    ``mail_scopes`` narrows the Mail request to what this account does not hold yet.
    """
    allow_meeting_files = bool(include_meeting_files and meeting_file_scopes_enabled())
    wanted = MAIL_SCOPES if mail_scopes is None else mail_scopes
    return (
        *(MEETING_FILE_SCOPES if allow_meeting_files else ()),
        *(tuple(scope for scope in MAIL_SCOPES if scope in wanted) if include_mail_access else ()),
    )


def mail_grant(requested_scopes: Iterable[str], granted_scope: str) -> MailGrant:
    """Per-capability Mail result from the attempt's request and Google's reply."""
    requested = set(requested_scopes)
    granted = set(granted_scope.split())
    # A request for only the missing send scope still lands on a grant that holds read.
    asked = bool(requested & set(MAIL_SCOPES))
    return MailGrant(
        requested=asked,
        read=asked and CALENDAR_MAIL_READ_SCOPE in granted,
        send=CALENDAR_MAIL_SEND_SCOPE in requested and CALENDAR_MAIL_SEND_SCOPE in granted,
    )
