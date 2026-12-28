# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh

"""Where a mail search stopped, so "show more" goes on from there.

The place is part of the list the owner was shown, so a newer list replaces it. It names the emails
already shown instead of a page number: mail that arrives in between can then neither repeat an
email nor hide one.
"""

from __future__ import annotations

import re
from collections.abc import Iterable, Mapping
from typing import Any

from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator

#: The most emails one search goes through. Gmail lists as many ids in one request.
MAX_SHOWN = 500
#: For One, beside a list that can go on. The unread ones among ten rows are not all the unread ones.
MORE_MAIL_NOTE = (
    "These are only some of the matching emails. To narrow or count them, such as only the unread "
    "ones, search again instead of choosing from these rows."
)
_ID = re.compile(r"[A-Za-z0-9_-]{1,200}\Z")


class MailSearchPlace(BaseModel):
    """One search or list of the newest mail, and what was already shown of it."""

    model_config = ConfigDict(extra="forbid", strict=True)
    #: Gmail's own search words. None of them means the newest mail.
    queries: list[str] = Field(default_factory=list, max_length=4)
    #: The one mailbox the owner named, or empty for all of them.
    account: str = Field(default="", max_length=320)
    shown: list[str] = Field(min_length=1, max_length=MAX_SHOWN)

    @field_validator("shown")
    @classmethod
    def valid_shown(cls, values: list[str]) -> list[str]:
        if len(set(values)) != len(values) or not all(map(_ID.fullmatch, values)):
            raise ValueError("invalid_mail_search_place")
        return values


def search_place(
    coverage: Mapping[str, Any], queries: Iterable[str], account: str, shown: Iterable[str]
) -> dict[str, Any] | None:
    """The place to go on from, or None when nothing is left to show."""
    ids = list(dict.fromkeys(shown))
    if not ids or len(ids) >= MAX_SHOWN or not coverage.get("more_to_show"):
        return None
    try:
        place = MailSearchPlace(
            queries=[query for query in queries if query], account=account, shown=ids
        )
    except ValidationError:
        return None  # The list on screen still stands without a next page.
    return place.model_dump(mode="json")


def progress_line(coverage: Mapping[str, Any], *, before: int, passed: int, listed: int) -> str:
    """How much of the matching mail was shown, counted by code. Empty when nobody counted it.

    ``before`` were shown on earlier pages, ``passed`` were gone through now and ``listed`` of those
    are on screen.
    """
    seen, total = before + passed, coverage.get("matches_total")
    if before and not coverage.get("more_to_show"):
        return f"That's all {seen} of them."
    if seen >= MAX_SHOWN:
        return (
            f"That's {seen}, the most I can list for one search. Add a date or a sender to see "
            "older ones."
        )
    if type(total) is not int or not coverage.get("more_to_show"):
        return ""
    if coverage.get("matches_total_is_minimum"):
        out_of = f"more than {total}"
    elif total > seen:
        out_of = str(total)
    else:
        return ""  # Mail came or went in between, so the count no longer fits.
    if before:
        return f"That's {seen} of {out_of} so far."
    checked = "That's" if listed == passed else "I checked"
    return f"{checked} the newest {seen} of {out_of} matching emails."
