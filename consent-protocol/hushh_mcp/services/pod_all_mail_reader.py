"""One bounded mail read, run in each of the owner's mailboxes and returned as one list.

The specialist plans once and answers once, however many mailboxes there are. Every row says
which mailbox it is from, and the coverage names the mailboxes that were read and the ones that
could not be, so an answer never stands for a mailbox nobody checked.
"""

from __future__ import annotations

import asyncio
import json
from dataclasses import dataclass, field, replace
from datetime import datetime, timezone
from itertools import zip_longest
from typing import Any

from hushh_mcp.services import pod_connector_credentials as store
from hushh_mcp.services.gmail_metadata_reader import (
    _ANALYSIS_RESULT_JSON_BUDGET,
    _RESULT_JSON_BUDGET,
    MAX_BODY_MESSAGES,
    GmailMetadataError,
)

MAIN = "default"
_FILTERED = {"search_inbox", "analyze_mail", "list_needs_reply"}
_OLDEST = datetime.min.replace(tzinfo=timezone.utc)


@dataclass(frozen=True, repr=False)
class MailboxLogin:
    """Non-secret identity observed at inventory. Broker listings may give only an address."""

    credential_id: str | None = None
    subject: str = ""
    generation: int = 0
    address_known: bool = False

    @classmethod
    def capture(cls, held: store.ConnectorCredential) -> MailboxLogin:
        return cls(
            held.credential_id, held.account_subject, held.generation, bool(held.account_email)
        )


@dataclass(frozen=True)
class Mailbox:
    """``key`` is the public account id, or "default" for the main one."""

    key: str
    email: str
    gmail: Any | None
    #: Why it cannot be read, when that is known before asking Google.
    reason: str = ""
    login: MailboxLogin | None = field(default=None, repr=False)


def require_mailbox_login(mailbox: Mailbox, held: store.ConnectorCredential | None) -> None:
    """Refuse a replacement default or renamed mailbox before reading any mail."""
    if held is None:
        raise GmailMetadataError("connection_changed")
    observed = getattr(mailbox, "login", None)
    # A broker may list an address before an older grant carries it. Its
    # account is verified from the Gmail profile before the first message.
    if mailbox.email and (held.account_email or not observed or observed.address_known):
        if (held.account_email or "").casefold() != mailbox.email.casefold():
            raise GmailMetadataError("connection_changed")
    if observed and observed.credential_id is not None and observed != MailboxLogin.capture(held):
        raise GmailMetadataError("connection_changed")


def _received(row: dict[str, Any]) -> datetime:
    try:
        at = datetime.fromisoformat(str(row.get("received_at") or "").replace("Z", "+00:00"))
    except ValueError:
        return _OLDEST
    return at if at.tzinfo else at.replace(tzinfo=timezone.utc)


class AllMailReader:
    """The part of ``GmailMetadataReader`` a delegated read uses, over several mailboxes.

    With one mailbox the read is passed through untouched. ``only`` is one mailbox's key or address.
    """

    def __init__(self, *, port: Any, user_id: str, require_access: Any, only: str = "") -> None:
        self._port = port
        self._user_id = user_id
        self._require_access = require_access
        self._only = only.strip().casefold()
        self._read: list[tuple[Mailbox, Any]] = []
        self._ids: tuple[str, ...] = ()
        self._keys: tuple[str, ...] = ()
        self._main = MAIN

    async def read(self, operation: Any, arguments: dict[str, Any]) -> dict[str, Any]:
        boxes: list[Mailbox] = await self._port.mailboxes()
        self._main = boxes[0].key if boxes else MAIN
        if self._only:
            boxes = [box for box in boxes if self._only in (box.key, box.email.casefold())]
        elif operation == "read_message_by_id":
            boxes = boxes[:1]  # Ids belong to one mailbox. The main one, unless another is named.
        if not boxes:
            raise GmailMetadataError("connection_changed")

        async def one(box: Mailbox) -> tuple[Any, dict[str, Any]]:
            if box.gmail is None:
                raise GmailMetadataError(box.reason or "reconnect_required")
            reader = await store.read_login(
                self._port.bound_reader, box.gmail, self._user_id, self._require_access
            )
            return reader, await reader.read(operation, arguments)

        pages: list[tuple[Mailbox, Any, dict[str, Any]]] = []
        failed: dict[str, str] = {}
        first_error: GmailMetadataError | None = None
        results = await asyncio.gather(*(one(box) for box in boxes), return_exceptions=True)
        for box, result in zip(boxes, results, strict=True):
            if isinstance(result, GmailMetadataError):
                failed[box.key] = result.code
                first_error = first_error or result
            elif isinstance(result, BaseException):
                raise result
            else:
                reader, page = result
                # A login the hub holds learns its address only while reading.
                email = box.email or str(getattr(reader, "_account_email", None) or "")
                pages.append((replace(box, email=email), reader, page))
        if not pages:
            raise first_error or GmailMetadataError("retryable")
        self._read = [(box, reader) for box, reader, _ in pages]
        if len(boxes) == 1 and not self._only:
            self._ids = pages[0][1].offered_message_ids()
            return pages[0][2]
        return self._merge(operation, arguments, boxes, pages, failed)

    def _merge(
        self,
        operation: str,
        arguments: dict[str, Any],
        boxes: list[Mailbox],
        pages: list[tuple[Mailbox, Any, dict[str, Any]]],
        failed: dict[str, str],
    ) -> dict[str, Any]:
        shown = pages
        addresses = {box.key: box.email for box in boxes} | {
            box.key: box.email for box, _, _ in pages
        }
        if operation == "read_thread":
            # Two conversations are never one: keep the one with the newest message.
            shown = [
                max(
                    pages,
                    key=lambda page: max(
                        map(_received, page[2]["untrusted_external_content"]), default=_OLDEST
                    ),
                )
            ]
        several = bool(arguments.get("also_find"))
        if not several:
            # An email with every word asked for is never pushed out by a newer near match.
            exact = [page for page in shown if not getattr(page[1], "loosely_matched", False)]
            if any(page["untrusted_external_content"] for _, _, page in exact):
                shown = exact
        found: list[list[tuple[dict[str, Any], str, str]]] = []
        threads: dict[tuple[str, str], str] = {}
        for box, reader, page in shown:
            items = page["untrusted_external_content"]
            found.append([])
            ids = reader.offered_message_ids()
            for index, item in enumerate(items):
                row = {**item, "account_email": box.email}
                if ref := row.get("thread_ref"):
                    row["thread_ref"] = threads.setdefault(
                        (box.key, ref), f"thread:{len(threads) + 1}"
                    )
                found[-1].append((row, ids[index] if len(ids) == len(items) else "", box.key))
        limit = arguments.get("limit")
        if several:
            # Each mailbox lists the best of every search first, so take them in turn.
            rows = [row for turn in zip_longest(*found) for row in turn if row]
            limit = MAX_BODY_MESSAGES if operation == "read_message" else 25
        else:
            rows = [row for each in found for row in each]
            if len(shown) > 1:
                rows.sort(key=lambda entry: _received(entry[0]), reverse=True)
        cut = isinstance(limit, int) and len(rows) > limit
        rows = rows[:limit] if cut else rows
        for ordinal, (row, _, _) in enumerate(rows, 1):
            row["source_ref"] = f"mail:{ordinal}"

        covered = [page["coverage"] for _, _, page in shown]
        omitted = any(each["items_omitted"] for each in covered)
        budget = (
            _ANALYSIS_RESULT_JSON_BUDGET if operation == "analyze_mail" else _RESULT_JSON_BUDGET
        )
        while rows and len(json.dumps([row for row, _, _ in rows]).encode()) > budget:
            rows.pop()
            omitted = True
        ids = tuple(identity for _, identity, _ in rows)
        self._ids = ids if all(ids) else ()
        self._keys = tuple(key for _, _, key in rows)
        # "My last 5" asked for five, so older mail is not left out of it. A search is.
        beyond = any(each["matches_beyond_page"] for each in covered) or (
            cut and operation in _FILTERED
        )
        shortened = any(each["content_shortened"] for each in covered)
        counted = {}
        if all("matches_total" in each for each in covered):
            counted = {
                "matches_total": sum(each["matches_total"] for each in covered),
                "matches_total_is_minimum": any(
                    each["matches_total_is_minimum"] for each in covered
                ),
            }
        first = {k: v for k, v in covered[0].items() if not k.startswith("matches_total")}
        if "more_to_show" in first:
            counted["more_to_show"] = (
                cut or omitted or any(each.get("more_to_show") for each in covered)
            )
        return {
            **shown[0][2],
            "untrusted_external_content": [row for row, _, _ in rows],
            "truncated": beyond or omitted or shortened,
            "coverage": {
                **first,
                **counted,
                "assessed": sum(each.get("assessed") or 0 for each in covered),
                "returned": len(rows),
                "matches_beyond_page": beyond,
                "items_omitted": omitted,
                "content_shortened": shortened,
                "mailboxes": [
                    {"mailbox": address, "unread_reason": failed.get(key, "")}
                    for key, address in addresses.items()
                ],
            },
        }

    async def require_current(self) -> None:
        await asyncio.gather(*(reader.require_current() for _, reader in self._read))

    @property
    def account(self) -> str:
        """The main mailbox's Google account when it was read, as an offer is bound to it."""
        return str(self._read[0][1].account) if self._read else ""

    def offered_message_ids(self) -> tuple[str, ...]:
        return self._ids

    def ordinal_accounts(self) -> tuple[str, ...]:
        """The mailbox of each offered row. Empty when the main one holds them all."""
        return self._keys if any(key != MAIN for key in self._keys) else ()

    def calendar_source_credential_id(self) -> str | None:
        """Only mail in the main mailbox can start a calendar invitation."""
        box, reader = self._read[0]
        return reader.calendar_source_credential_id() if box.key == self._main else None
