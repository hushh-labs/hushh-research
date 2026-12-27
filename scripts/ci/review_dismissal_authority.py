# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Correlate GitHub issue events with the PR review inventory (EPIC #11902)."""

from __future__ import annotations

import re
from collections.abc import Callable
from datetime import datetime


def _login(value: object) -> str:
    if (
        not isinstance(value, str)
        or value.lower() == "ghost"
        or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]*(?:\[bot\])?", value)
    ):
        raise ValueError("#11902: Missing or invalid review identity")
    return value.lower()


def _time(value: object) -> datetime:
    if isinstance(value, str):
        try:
            return datetime.strptime(value, "%Y-%m-%dT%H:%M:%SZ")
        except ValueError:
            pass
    raise ValueError("#11902: Missing or invalid UTC review timestamp")


def _sha(value: object) -> str:
    if not isinstance(value, str) or not re.fullmatch(r"[a-f0-9]{40}", value):
        raise ValueError("#11902: Missing or invalid review commit")
    return value


def check_review_dismissals(
    *, author: str, head: str, events: list[dict], reviews: list[dict],
    is_authority: Callable[[str], bool],
) -> set[int]:
    """Return only resolved dismissal IDs eligible for the queue's withdrawal exception.

    The caller supplies complete REST inventories and live pipeline-editors membership.
    The review holds the reviewer and current state. Only the event identifies the
    actor, prior state and dismissal time. A dismissal can outlive a head change.
    """
    author = _login(author)
    _sha(head)
    if not isinstance(reviews, list) or not isinstance(events, list):
        raise ValueError("#11902: Missing review or event inventory")

    def authorized(login: str) -> bool:
        result = is_authority(login)
        if type(result) is not bool:
            raise ValueError("#11902: Unknown pipeline-editors membership")
        return result

    seen: set[int] = set()
    dismissed: dict[int, tuple[str, datetime]] = {}
    latest: dict[str, tuple[datetime, bool]] = {}
    for review in reviews:
        if not isinstance(review, dict) or not isinstance(review.get("user"), dict):
            raise ValueError("#11902: Invalid review record")
        identity = review.get("id")
        if type(identity) is not int or identity <= 0 or identity in seen:
            raise ValueError("#11902: Missing or duplicate review ID")
        seen.add(identity)
        reviewer = _login(review["user"].get("login"))
        state = review.get("state")
        if state in ("COMMENTED", "PENDING"):
            continue
        if state not in ("DISMISSED", "APPROVED", "CHANGES_REQUESTED"):
            raise ValueError("#11902: Unknown review state")
        commit = _sha(review.get("commit_id"))
        submitted = _time(review.get("submitted_at"))
        if state == "DISMISSED":
            dismissed[identity] = (reviewer, submitted)
        # A superseding decision invalidates an approval. Ambiguous ties cannot grant it.
        approved = state == "APPROVED" and commit == head
        if reviewer not in latest or submitted > latest[reviewer][0]:
            latest[reviewer] = (submitted, approved)
        elif submitted == latest[reviewer][0] and not approved:
            latest[reviewer] = (submitted, False)

    resolved: set[int] = set()
    blocked: dict[int, datetime] = {}
    for event in events:
        if not isinstance(event, dict) or not isinstance(event.get("event"), str) or not event["event"]:
            raise ValueError("#11902: Invalid issue event")
        if event["event"] != "review_dismissed":
            continue
        previous = event.get("dismissed_review")
        if not isinstance(previous, dict) or not isinstance(event.get("actor"), dict):
            raise ValueError("#11902: Missing dismissed review or actor")
        identity = previous.get("review_id")
        if type(identity) is not int or identity not in dismissed:
            raise ValueError("#11902: Dismissal does not match a unique dismissed review")
        reviewer, submitted = dismissed.pop(identity)
        actor = _login(event["actor"].get("login"))
        when = _time(event.get("created_at"))
        if when < submitted or previous.get("state") not in ("approved", "changes_requested"):
            raise ValueError("#11902: Invalid dismissal chronology or prior state")
        if previous["state"] != "changes_requested" or actor not in (author, reviewer):
            continue
        if not authorized(reviewer):
            continue
        if actor == author:
            blocked[identity] = when
        else:
            resolved.add(identity)
    if dismissed:
        raise ValueError("#11902: Missing event for a dismissed review")

    if blocked:
        cutoff = max(blocked.values())
        if not any(
            approved and submitted > cutoff and reviewer != author and authorized(reviewer)
            for reviewer, (submitted, approved) in latest.items()
        ):
            raise ValueError(
                "#11902: PR author dismissed pipeline-editors CHANGES_REQUESTED. "
                "Obtain a later independent pipeline-editors approval on the current head."
            )
        resolved.update(blocked)
    return resolved
