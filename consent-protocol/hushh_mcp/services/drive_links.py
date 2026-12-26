"""The Google files an email links to, known only by a checked address.

An email is written by someone else, so its links are data. A link counts only when it
has the exact host and path Google uses for one file, and only the file's id is kept.
Nothing here opens, follows or unwraps an address: the id is read later, if at all,
through the owner's own Drive connection.
"""

from __future__ import annotations

import re
from collections.abc import Iterable, Mapping
from typing import Any
from urllib.parse import parse_qs, urlsplit

MAX_LINKS = 3
MAX_TITLE_CHARS = 80
_MAX_URL_CHARS = 2_048
_ID = r"([A-Za-z0-9_-]{20,200})"
_ACCOUNT = r"(?:/u/\d{1,2})?"
_VIEW = r"(?:/[A-Za-z]{0,20})?\Z"
_DOCS_PATH = re.compile(rf"/(document|spreadsheets|presentation){_ACCOUNT}/d/{_ID}{_VIEW}")
_FILE_PATH = re.compile(rf"/file{_ACCOUNT}/d/{_ID}{_VIEW}")
_OPEN_PATH = re.compile(rf"{_ACCOUNT}/open\Z")
_ONE_ID = re.compile(rf"{_ID}\Z")
_KINDS = {"document": "document", "spreadsheets": "spreadsheet", "presentation": "presentation"}
_UNSAFE = re.compile(r"[\x00-\x20\x7f\\]")
_CONTROL = re.compile(r"[\x00-\x1f\x7f]")


def drive_file(url: Any) -> tuple[str, str] | None:
    """The ``(kind, file id)`` behind one Google file address, or None for anything else."""
    if not isinstance(url, str) or len(url) > _MAX_URL_CHARS or _UNSAFE.search(url):
        return None
    try:
        parts = urlsplit(url)
        port = parts.port
    except ValueError:
        return None
    if parts.scheme != "https" or "@" in parts.netloc or port not in {None, 443}:
        return None
    query = parse_qs(parts.query, keep_blank_values=True)
    if any(key.casefold() == "resourcekey" for key in query):
        return None
    if parts.hostname == "docs.google.com":
        found = _DOCS_PATH.fullmatch(parts.path)
        return (_KINDS[found.group(1)], found.group(2)) if found else None
    if parts.hostname != "drive.google.com":
        return None
    if found := _FILE_PATH.fullmatch(parts.path):
        return "file", found.group(1)
    named = query.get("id", []) if _OPEN_PATH.fullmatch(parts.path) else []
    return ("file", named[0]) if len(named) == 1 and _ONE_ID.match(named[0]) else None


def _title(text: Any, subject: Any) -> str:
    """What the email calls the file, on one short line and without an email address."""
    from hushh_mcp.one_adk.contacts_tool import mailbox_hint
    from hushh_mcp.one_adk.person_history import without_raw_addresses

    words = " ".join(_CONTROL.sub(" ", str(text or "")).split())
    if not words or "://" in words:
        words = " ".join(_CONTROL.sub(" ", str(subject or "")).split())
    return str(without_raw_addresses(words, instead=mailbox_hint))[:MAX_TITLE_CHARS].strip()


def drive_links(rows: Iterable[Any]) -> list[dict[str, str]]:
    """Up to three distinct files linked in these emails, in reading order."""
    found: dict[str, dict[str, str]] = {}
    for row in rows:
        links = row.get("extracted_links") if isinstance(row, Mapping) else None
        for link in links if isinstance(links, list) else ():
            if not isinstance(link, Mapping) or not (known := drive_file(link.get("url"))):
                continue
            kind, file_id = known
            if file_id not in found:
                title = _title(link.get("text"), row.get("subject"))
                found[file_id] = {"title": title, "kind": kind, "file_id": file_id}
            if len(found) == MAX_LINKS:
                return list(found.values())
    return list(found.values())


__all__ = ["MAX_LINKS", "drive_file", "drive_links"]
