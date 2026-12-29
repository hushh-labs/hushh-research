# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh

"""What a calendar email in the Inbox is about, read from the calendar file it carries.

Its subject is a sentence in the sender's language with the title and the time inside it. The file
says the same in fields: what happened, the title and the time. So nothing here reads the sentence.
"""

from __future__ import annotations

import base64
import binascii
import logging
import re
from collections import OrderedDict
from datetime import date, datetime, timedelta, timezone
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import httpx

from hushh_mcp.services.calendar_invitation_review import mail_ref
from hushh_mcp.services.gmail_metadata_reader import (
    GmailMetadataError,
    GmailMetadataReader,
    _label,
    in_listing_order,
)
from hushh_mcp.services.gmail_nudges import _ics_unfold

logger = logging.getLogger(__name__)
# The Inbox waits this long at most. What was read by then is kept, so the next visit gets the rest.
_SECONDS = 1.0
_BUDGET = 2 * 1024 * 1024
_MOST_BYTES = 64 * 1024
_ID = re.compile(r"[A-Za-z0-9_-]{1,512}")
_LINE = re.compile(r"^([A-Za-z-]+)((?:;[^:;=\"]+=(?:\"[^\"]*\"|[^;:\"]*))*):(.*)$")
_ESCAPED = re.compile(r"\\([\\,;nN])")
_ANSWERS = {"ACCEPTED": "accepted", "DECLINED": "declined", "TENTATIVE": "tentative"}


def _parts(*fields: str) -> str:
    part = ",".join(("mimeType", "filename", f"body({','.join(fields)})"))
    return f"id,payload({part},parts({part},parts({part},parts({part}))))"


# An email never changes, so its file is read once.
_read: OrderedDict[tuple[str, str, str], dict[str, Any] | None] = OrderedDict()
_KEPT = 1000


def _moment(params: str, value: str) -> str | None:
    """A date for an all-day event, else the exact instant. None when its zone is not known."""
    value = value.strip()
    try:
        if len(value) == 8:
            return date.fromisoformat(value).isoformat()
        at = datetime.strptime(value.removesuffix("Z"), "%Y%m%dT%H%M%S")
        if value.endswith("Z"):
            return at.replace(tzinfo=timezone.utc).isoformat()
        zone = re.search(r";TZID=\"?([^;:\"]+)", params, re.IGNORECASE)
        return at.replace(tzinfo=ZoneInfo(zone.group(1))).isoformat() if zone else None
    except (ValueError, ZoneInfoNotFoundError):
        return None


def calendar_notice(ics: str) -> dict[str, Any] | None:
    """The first event of a calendar file: what happened to it, its title and its time.

    A file that asks for an answer also gives its ``uid``. One that moves a single date of a series
    does not: that id names the whole series.
    """
    method, title, start, end = "", "", None, None
    sequence, answer = "0", ""
    uid, repeats, one_date = "", False, False
    inside: list[str] = []
    for line in _ics_unfold(ics).splitlines():
        found = _LINE.match(line.strip())
        if not found:
            continue
        name, params, value = found.group(1).upper(), found.group(2), found.group(3)
        if name == "BEGIN":
            inside.append(value.strip().upper())
        elif name == "END":
            if inside and inside.pop() == "VEVENT":
                break
        elif name == "METHOD" and len(inside) == 1:
            method = value.strip().upper()
        elif inside[-1:] != ["VEVENT"]:
            continue  # An alarm or a time zone has times and words of its own.
        elif name == "SUMMARY":
            title = _ESCAPED.sub(lambda m: " " if m[1] in "nN" else m[1], value)
        elif name == "DTSTART":
            start = _moment(params, value)
        elif name == "DTEND":
            end = _moment(params, value)
        elif name == "UID":
            uid = value.strip()
        elif name == "RRULE":
            repeats = True
        elif name == "RECURRENCE-ID":
            one_date = True
        elif name == "SEQUENCE":
            sequence = value.strip()
        elif name == "ATTENDEE":
            said = re.search(r";PARTSTAT=([A-Za-z-]+)", params, re.IGNORECASE)
            answer = _ANSWERS.get(said.group(1).upper(), "") if said else answer
    change = {
        "REQUEST": "invited" if sequence in {"", "0"} else "updated",
        "CANCEL": "cancelled",
        "REPLY": answer,
        "COUNTER": "proposed",
    }.get(method)
    title = _label(title, 160)[0]
    if not change or not title:
        return None
    notice = {"change": change, "title": title, "start": start, "end": end if start else None}
    if method == "REQUEST" and 0 < len(uid) <= 1024 and not one_date:
        notice |= {"uid": uid, "repeats": repeats}
    return notice


def _shown(notice: dict[str, Any], owner: str) -> dict[str, Any]:
    """The notice as the app gets it: an invitation that can still be answered is named, never by its id."""
    shown = {key: notice[key] for key in ("change", "title", "start", "end")}
    last = notice["end"] or notice["start"]
    if not notice.get("uid") or not last:
        return shown
    now = datetime.now(timezone.utc)
    # An all-day event has no zone, so it counts until its day has ended everywhere.
    over = (
        date.fromisoformat(last) < (now - timedelta(hours=12)).date()
        if len(last) == 10
        else datetime.fromisoformat(last) <= now
    )
    if notice["repeats"] or not over:
        named = mail_ref(owner, notice["uid"], notice["title"], notice["start"], notice["repeats"])
        shown |= {"invitation": named} if named else {}
    return shown


def _calendar_part(payload: Any) -> dict[str, Any] | None:
    """The calendar file of an email, preferring one that can be read by itself."""
    stack, found = [payload], []
    while stack:
        part = stack.pop()
        if not isinstance(part, dict):
            continue
        name = str(part.get("filename") or "").lower()
        if part.get("mimeType") in {"text/calendar", "application/ics"} or name.endswith(".ics"):
            found.append(part)
        stack.extend(part.get("parts") or [])
    found.sort(key=lambda part: not (part.get("body") or {}).get("attachmentId"))
    return found[0] if found else None


async def add_calendar_notices(
    reader: GmailMetadataReader, rows: list[dict[str, Any]], *, owner_user_id: str, account: str
) -> None:
    """Gives each row that is a calendar email its ``notice``. A slow or failed read adds nothing."""
    wanted = [row for row in rows if row["has_attachment"] and not row["draft"]]
    unread = [row for row in wanted if (owner_user_id, account, row["message_id"]) not in _read]

    async def body(client: httpx.AsyncClient, token: str) -> None:
        async def fetch(identity: str) -> None:
            async def get(path: str, asked: dict[str, Any]) -> dict[str, Any]:
                got: dict[str, Any] = await reader._get(client, token, path, asked, recheck=False)
                return got

            path = f"/messages/{identity}"
            try:
                message = await get(
                    path, {"format": "full", "fields": _parts("size", "attachmentId")}
                )
                part = _calendar_part(message.get("payload"))
                held = (part or {}).get("body") or {}
                notice = None
                if part and int(held.get("size") or 0) <= _MOST_BYTES:
                    file = str(held.get("attachmentId") or "")
                    if _ID.fullmatch(file):
                        held = await get(f"{path}/attachments/{file}", {})
                    else:
                        message = await get(path, {"format": "full", "fields": _parts("data")})
                        held = (_calendar_part(message.get("payload")) or {}).get("body") or {}
                    data = str(held.get("data") or "")
                    words = base64.urlsafe_b64decode(data + "=" * (-len(data) % 4))
                    notice = calendar_notice(words[:_MOST_BYTES].decode("utf-8", "replace"))
            except (GmailMetadataError, httpx.HTTPError, binascii.Error, ValueError, TypeError):
                return
            _read[(owner_user_id, account, identity)] = notice
            while len(_read) > _KEPT:
                _read.popitem(last=False)

        await in_listing_order([row["message_id"] for row in unread], fetch, concurrency=8)

    if unread:
        try:
            await reader._session(body, reads_bodies=False, budget=_BUDGET, deadline=_SECONDS)
        except GmailMetadataError as exc:
            logger.info("mail_notices.unread reason=%s", exc.code)
    for row in wanted:
        if notice := _read.get((owner_user_id, account, row["message_id"])):
            row["notice"] = _shown(notice, owner_user_id)
