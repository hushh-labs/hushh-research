"""How Mail asks the AI: only after the whole Gmail window is listed, in few requests.

By default the same mail is sent in three requests, one for each Overview section.
``MAIL_OVERVIEW_AI_REQUESTS=1`` asks for all sections in one answer instead, to compare the two.
New mail waits to be read in groups. ``MAIL_ONE_REQUEST_ENABLED=false`` brings back the older way,
which asks while Gmail is still being listed.
"""

from __future__ import annotations

import os

MAX_FIRST_REQUESTS = 3


def mail_one_request_enabled() -> bool:
    return os.getenv("MAIL_ONE_REQUEST_ENABLED", "true").strip().lower() in {
        "1",
        "true",
        "yes",
        "on",
    }


def mail_section_requests_enabled() -> bool:
    """One request for each section, unless the single request was chosen."""
    return os.getenv("MAIL_OVERVIEW_AI_REQUESTS", "3").strip() != "1"


def followups_wait_for_group_read() -> bool:
    """Whether a followed conversation's reply is judged by the group read, not by its own check.

    Not with section requests: none of them answers for a tracked follow-up.
    """
    return mail_one_request_enabled() and not mail_section_requests_enabled()
