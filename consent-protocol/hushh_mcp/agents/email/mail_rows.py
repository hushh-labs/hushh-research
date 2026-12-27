# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh

"""Emails One lists itself open in the app, the same way as the mail specialist's do."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from typing import Any

HOW_TO_LIST = (
    "To list these emails, put each on a line of its own as **Sender** · "
    "[Subject](#one-mail-read-N), date, where N is the number in its source_ref. Never use a "
    "table. The app turns that line into a row with Open, Reply and its files, so do not add "
    "those or a Gmail link."
)


async def with_mail_rows(
    payload: dict[str, Any],
    *,
    owner: str,
    offer: Any,
    service: Any,
    require_access: Callable[[], Awaitable[None]],
) -> dict[str, Any]:
    """The result with where each listed email opens. Unchanged where the app cannot open them.

    ``offer`` is what the numbers on screen stand for, so a row can never open another email.
    """
    from hushh_mcp.services.pod_gmail_local import PodGmailConnection
    from hushh_mcp.services.pod_mail_places import MAIN_MAILBOX, mail_places

    items = payload.get("untrusted_external_content") or []
    numbered = [f"mail:{n}" for n in range(1, len(items) + 1)]
    if (
        not items
        or offer is None
        or not isinstance(service, PodGmailConnection)
        or len(offer.message_ids) != len(items)
        or [item.get("source_ref") for item in items] != numbered
    ):
        return payload
    slots = offer.ordinal_accounts or [MAIN_MAILBOX] * len(items)
    places = await mail_places(
        owner,
        list(zip(slots, offer.message_ids, strict=True)),
        main=service._credential,
        require_access=require_access,
    )
    if not any(places):
        return payload
    shown = []
    for item, place in zip(items, places, strict=True):
        if place is None:
            shown.append(item)
            continue
        row = {key: value for key, value in item.items() if key != "gmail_web_link"}
        if "files" in place:
            row.pop("has_attachment", None)
            row["attachments"] = [file["name"] for file in place["files"]]
        shown.append(row)
    result = {
        **payload,
        "untrusted_external_content": shown,
        "how_to_list": HOW_TO_LIST,
        "mail_rows": [
            {"number": number, **place} for number, place in enumerate(places, 1) if place
        ],
    }
    if all(place and "files" in place for place in places):
        result.pop("attachments_note", None)
    return result
