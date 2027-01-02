"""Mail Overview reads: recent mail, an explicit search, an exact open and a reply source.

This is a thin adapter over the owners that already exist. It adds no mail
subsystem: reads go through ``GmailMetadataReader``'s fenced session (one
grant, one account, a grant recheck either side of every provider call), and a
reply starts from ``gmail_reply_source_service`` exactly as One's own reply
tools do. What the browser could not do before is name *a message*. One's voice
and chat lists name rows by position inside an offer that the next list
replaces, and the reply reference expires after fifteen minutes by design.

Source identity
---------------
A row carries ``source_id``: ``ms1.`` plus an authenticated, opaque encryption
of ``(account, message id)`` bound to the owner. It is deterministic, so a row
keeps the same id across refreshes, reorders and searches, and it never
expires: it is an identity, not an authority. Using it still needs the
authenticated vault owner, an unrevoked grant and the same Google account, and
every use re-reads the message. A different account, a deleted message or a
tampered value fails; none of them falls back to another message. The browser
never holds a Gmail id.

Read-only: ``gmail.readonly`` and GET requests only. Opening a message does not
mark it read, label it, archive it or complete anything.
"""

from __future__ import annotations

import asyncio
import base64
import binascii
import hashlib
import hmac
import json
import re
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from email.utils import getaddresses
from typing import Any

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.hashes import SHA256
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from hushh_mcp.operons.mail.receipt_jsonld import extract_jsonld_from_payload
from hushh_mcp.runtime_settings import get_core_security_settings
from hushh_mcp.services.calendar_email_followup_reader import automated_signals
from hushh_mcp.services.connector_feature_admission import connector_feature_enabled
from hushh_mcp.services.gmail_delivery_service import GmailDeliveryError
from hushh_mcp.services.gmail_message_text import (
    MessageTextError,
    cap_utf8,
    message_text,
)
from hushh_mcp.services.gmail_metadata_reader import (
    _BODY_BUDGET,
    _FULL_FIELDS,
    _HEADERS,
    _ID,
    _MAILBOX_LABELS,
    _SNIPPET_FIELDS,
    GmailMetadataError,
    GmailMetadataReader,
    _extract_attachment_details,
    _label,
    _recipient_label,
    _share_body_budget,
    _validate_message,
    in_listing_order,
)
from hushh_mcp.services.gmail_receipts_service import GmailReceiptsService
from hushh_mcp.services.gmail_reply_source_service import (
    SOURCE_REF_TTL_SECONDS,
    read_reply_source,
    seal_reply_source_ref,
)
from hushh_mcp.services.gmail_semantic_ranker import clean_snippet
from hushh_mcp.services.mail_reaction import reaction_in
from hushh_mcp.services.mail_rules import machine_kind

_PURPOSE = b"one-mail-overview-source-v1"
_REF_PREFIX = "ms1."
_REF_VERSION = 1
SOURCE_ID_PATTERN = r"^ms1\.[A-Za-z0-9_-]{16,2044}$"
_SOURCE_ID = re.compile(SOURCE_ID_PATTERN)

# Gmail's own page size for one provider list call is far larger; 25 matches the
# reader's metadata cap and what a phone can reasonably show. There is no
# continuation: refine the search to narrow it.
ROW_LIMIT = 25
DEFAULT_RECENT_ROWS = 5
PREVIEW_BYTES = 200
_QUERY_BYTES = 512

# The reader's own placeholders for a header that was absent. They are not mail
# content, so a row reports the field as missing instead of showing them.
# The brief reads a short, recent window: what is current, not an archive.
BRIEF_WINDOW_DAYS = 21
# How far back a newly connected mailbox is read, in days (the same as the private path's
# `DEFAULT_WINDOW_DAYS`).
BRIEF_FIRST_WINDOW_DAYS = 7
# The windows a mailbox can hold, in days: the ones its owner picked while that choice existed. The
# longest of them is as far back as the reader will go.
BRIEF_WINDOW_CHOICES = (1, 7, 30, 90)
BRIEF_WINDOW_MAX_DAYS = max(BRIEF_WINDOW_CHOICES)
BRIEF_LIST_LIMIT = 30
BRIEF_MAX_MESSAGES = 24
BRIEF_TEXT_BYTES = 1400
# The one place Gmail's own labels become the plain category the mail rules read.
_CATEGORIES = {
    "CATEGORY_PROMOTIONS": "promotions",
    "CATEGORY_SOCIAL": "social",
    "CATEGORY_FORUMS": "forums",
    "CATEGORY_UPDATES": "updates",
}
# The newest message of a conversation is what most often carries the request or the answer, so it
# is read further than the older ones around it.
BRIEF_TEXT_BYTES_NEWEST = 3200
# The private brief reads the whole mailbox, newest first, one Gmail page at a time. A page is what
# Gmail returns in one call. Nothing here counts messages or days: the reader stops only when Gmail
# has no more pages, and the caller keeps its place between runs.
BRIEF_PAGE_SIZE = 100
BRIEF_SCAN_QUERY = "-category:promotions -category:social -category:forums -in:drafts"
_BRIEF_QUERY = "newer_than:{days}d " + BRIEF_SCAN_QUERY
# A conversation is told apart from the others by its messages. Drafts, Spam and Trash are not
# part of it: a message in Trash is deleted for the owner.
_NOT_IN_CONVERSATION = frozenset({"DRAFT", "TRASH", "SPAM"})
_THREAD_FIELDS = "id,messages(id,labelIds,internalDate)"
_THREAD_MEMBER_PAGE = 50
_THREAD_CONCURRENCY = 4
_HISTORY_PAGE_SIZE = 500
_HISTORY_TYPES = ("messageAdded", "messageDeleted", "labelAdded", "labelRemoved")
# A label change matters to what One shows only when it is one of these: the two importance marks
# the owner (or Gmail) puts on a message, or a label that takes a message out of or back into the
# conversation. Reading, archiving, categories and every other label change the mailbox, not what
# a conversation says, so they cost no Gmail read and no model call.
IMPORTANCE_LABELS = frozenset({"STARRED", "IMPORTANT"})
_RELEVANT_LABELS = IMPORTANCE_LABELS | _NOT_IN_CONVERSATION
_HISTORY_ID = re.compile(r"\d{1,30}\Z")
_ATTACHMENT_NAME_BYTES = 120
_NO_SUBJECT = "(no subject)"
_NO_SENDER = "Unknown sender"

RECENT_SCOPE = {"kind": "recent", "mailbox": "inbox", "label": "Inbox"}
SEARCH_SCOPE = {
    "kind": "search",
    "mailbox": "all_mail",
    "label": "All mail (Spam and Trash excluded)",
}


_PAGE_TOKEN = re.compile(r"[A-Za-z0-9_=.~+/-]{1,2048}\Z")


def _is_page_token(value: Any) -> bool:
    return isinstance(value, str) and bool(_PAGE_TOKEN.match(value))


class MailHistoryExpired(RuntimeError):
    """Gmail no longer holds the history position a check started from. Value-free."""


class MailOverviewError(RuntimeError):
    """Authored, value-free failure. Never carries a provider payload or message text."""

    def __init__(self, code: str, message: str, status_code: int = 409) -> None:
        super().__init__(code)
        self.code = code
        self.message = message
        self.status_code = status_code


_READER_ERRORS: dict[str, tuple[str, str, int]] = {
    "connect_required": ("CONNECT_REQUIRED", "Connect your mail.", 409),
    "reconnect_required": ("RECONNECT_REQUIRED", "Reconnect your mail to continue.", 409),
    "connection_changed": (
        "CONNECTION_CHANGED",
        "Your mail connection changed. Try again.",
        409,
    ),
    "permission_denied": (
        "PERMISSION_DENIED",
        "Mail didn't allow that read. Reconnect your mail.",
        403,
    ),
    # A 404 on the message itself: it was deleted, or never belonged to this mailbox.
    "source_changed": ("SOURCE_CHANGED", "That email can't be found now.", 410),
    "response_too_large": ("RESPONSE_TOO_LARGE", "That email is too large to show here.", 413),
    "retryable": ("RETRYABLE", "Mail is temporarily unavailable. Try again.", 503),
    "invalid_argument": ("INVALID_REQUEST", "That request couldn't be used.", 400),
}


def reader_failure(exc: GmailMetadataError) -> MailOverviewError:
    code, message, status = _READER_ERRORS.get(
        exc.code, ("MAIL_UNAVAILABLE", "Mail couldn't be read. Try again.", 502)
    )
    return MailOverviewError(code, message, status)


# --- source identity ---------------------------------------------------------------


@dataclass(frozen=True)
class SourceRef:
    account: str
    message_id: str


def _signing_key() -> bytes:
    secret = get_core_security_settings().app_signing_key
    if not secret:
        raise MailOverviewError(
            "MAIL_UNAVAILABLE", "Mail couldn't be read. Try again.", status_code=503
        )
    return secret.encode("utf-8")


def _derive(info: bytes) -> bytes:
    return HKDF(algorithm=SHA256(), length=32, salt=None, info=info).derive(_signing_key())


def _aad(owner_user_id: str) -> bytes:
    return _PURPOSE + b":" + owner_user_id.encode("utf-8")


def seal_source_id(*, owner_user_id: str, account: str, message_id: str) -> str:
    """The stable, opaque identity of one message in one owner's one Google account.

    The nonce is a keyed hash of the plaintext (a synthetic IV), so equal inputs
    give equal ids while distinct inputs never share a nonce. Equality is the
    only thing this reveals, and only to a holder of both ids.
    """
    if not _ID.fullmatch(message_id) or not account or not owner_user_id:
        raise MailOverviewError("SOURCE_REF_INVALID", "That email can't be identified.", 422)
    payload = json.dumps(
        {"v": _REF_VERSION, "account": account, "message_id": message_id},
        separators=(",", ":"),
        sort_keys=True,
    ).encode("utf-8")
    aad = _aad(owner_user_id)
    nonce = hmac.new(_derive(_PURPOSE + b":iv"), aad + b"\x00" + payload, hashlib.sha256).digest()[
        :12
    ]
    sealed = AESGCM(_derive(_PURPOSE)).encrypt(nonce, payload, aad)
    return _REF_PREFIX + base64.urlsafe_b64encode(nonce + sealed).decode("ascii").rstrip("=")


def open_source_id(token: str, *, owner_user_id: str) -> SourceRef:
    """Authenticate an id for this owner. Tampered, foreign or malformed ids fail closed."""
    invalid = MailOverviewError("SOURCE_REF_INVALID", "That email can't be identified.", 422)
    if not isinstance(token, str) or not _SOURCE_ID.fullmatch(token):
        raise invalid
    body = token[len(_REF_PREFIX) :]
    try:
        packed = base64.b64decode(body + "=" * (-len(body) % 4), altchars=b"-_", validate=True)
        if len(packed) < 12 + 16:
            raise ValueError("short")
        raw = AESGCM(_derive(_PURPOSE)).decrypt(packed[:12], packed[12:], _aad(owner_user_id))
        value = json.loads(raw)
    except (ValueError, TypeError, binascii.Error, InvalidTag):
        raise invalid from None
    if (
        not isinstance(value, dict)
        or value.get("v") != _REF_VERSION
        or not isinstance(value.get("account"), str)
        or not value["account"]
        or not isinstance(value.get("message_id"), str)
        or not _ID.fullmatch(value["message_id"])
    ):
        raise invalid
    return SourceRef(account=value["account"], message_id=value["message_id"])


# --- reads -------------------------------------------------------------------------


class OverviewMailReader(GmailMetadataReader):
    """The reader's fenced session, with one more read shaped for a persistent list."""

    brief_has_more: bool = False

    async def list_rows(self, *, query: str, limit: int) -> dict[str, Any]:
        """Newest-first metadata and a short preview for one page of Inbox or search.

        No query lists the Inbox. A query searches all mail except Spam and
        Trash. One provider page only: Gmail reports whether more matches exist,
        and this reader neither fetches them nor estimates a total.
        """
        if not isinstance(limit, int) or isinstance(limit, bool) or not 1 <= limit <= ROW_LIMIT:
            raise GmailMetadataError("invalid_argument")
        if (
            not isinstance(query, str)
            or len(query.encode("utf-8")) > _QUERY_BYTES
            or any(ord(char) < 32 for char in query)
        ):
            raise GmailMetadataError("invalid_argument")
        query = query.strip()
        label = _MAILBOX_LABELS["anywhere" if query else "inbox"]

        async def body(client: Any, token: str) -> dict[str, Any]:
            params: dict[str, Any] = {
                "maxResults": limit,
                "includeSpamTrash": "false",
                "fields": "messages(id,threadId),nextPageToken",
            }
            if label is not None:
                params["labelIds"] = label
            if query:
                params["q"] = query
            listing = await self._get(client, token, "/messages", params)
            entries = listing.get("messages", [])
            if not isinstance(entries, list) or len(entries) > limit:
                raise GmailMetadataError("invalid_response")
            ids: list[str] = []
            for entry in entries:
                identity = entry.get("id") if isinstance(entry, dict) else None
                if not isinstance(identity, str) or not _ID.fullmatch(identity):
                    raise GmailMetadataError("invalid_response")
                if identity not in ids:
                    ids.append(identity)
            request = {
                "format": "metadata",
                "metadataHeaders": _HEADERS,
                "fields": _SNIPPET_FIELDS,
            }

            async def fetch(identity: str) -> dict[str, Any]:
                payload: dict[str, Any] = await self._get(
                    client, token, f"/messages/{identity}", request, recheck=False
                )
                if payload.get("id") != identity:
                    raise GmailMetadataError("invalid_response")
                _validate_message(payload, max_headers=16)
                return payload

            await self.require_current()
            # No best-effort swallowing: an unreadable message is not an absent one.
            payloads = await in_listing_order(ids, fetch)
            await self.require_current()
            return {
                "rows": [self._overview_row(payload) for payload in payloads],
                "more_available": bool(listing.get("nextPageToken")),
            }

        result: dict[str, Any] = await self._session(body, reads_bodies=False)
        return result

    def _overview_row(self, payload: dict[str, Any]) -> dict[str, Any]:
        headers = self._gmail._extract_headers(payload)
        name, address = self._gmail._parse_from_header(headers.get("from", ""))
        received = self._gmail._message_received_at(payload, headers)
        subject, _ = _label(headers.get("subject"), 320)
        sender, _ = _label(name or address, 160)
        return {
            "message_id": str(payload["id"]),
            "subject": subject or None,
            "sender": sender or None,
            "preview": clean_snippet(payload.get("snippet"), max_bytes=PREVIEW_BYTES) or None,
            "received_at": received.isoformat() if received else None,
            "unread": "UNREAD" in payload.get("labelIds", []),
        }

    async def brief_window(self, *, days: int, limit: int) -> list[dict[str, Any]]:
        """Recent received and sent mail with bounded readable text, newest first.

        Read-only. Drafts, Spam, Trash and bulk categories are left out. Message
        text comes through the same hidden-instruction stripping One's chat
        reads use, and stays untrusted data for every caller.
        """
        if (
            not isinstance(limit, int)
            or isinstance(limit, bool)
            or not 1 <= limit <= BRIEF_LIST_LIMIT
        ):
            raise GmailMetadataError("invalid_argument")
        if (
            not isinstance(days, int)
            or isinstance(days, bool)
            or not 1 <= days <= BRIEF_WINDOW_MAX_DAYS
        ):
            raise GmailMetadataError("invalid_argument")

        async def body(client, token):
            threads = await self._brief_listing(client, token, days, limit)
            return await self._brief_rows(client, token, list(threads))

        return await self._session(body, reads_bodies=True)

    async def brief_range(self, *, since: int, before: int, limit: int) -> dict[str, str]:
        """A single owner-local range, without changing the saved sync window."""
        if not 0 < since < before or not 1 <= limit <= BRIEF_LIST_LIMIT:
            raise GmailMetadataError("invalid_argument")
        query = f"{BRIEF_SCAN_QUERY} after:{since - 1} before:{before}"
        return await self._session(
            lambda client, token: self._brief_listing(client, token, None, limit, query=query),
            reads_bodies=False,
        )

    async def brief_listing(self, days: int, limit: int) -> dict[str, str]:
        """Freeze the ordered, bounded list before any batch is assessed."""
        return await self._session(
            lambda client, token: self._brief_listing(client, token, days, limit),
            reads_bodies=False,
        )

    api_calls: int = 0

    async def _get(self, *args: Any, **kwargs: Any) -> dict[str, Any]:
        """Counted, so a check can say how many Gmail calls it made."""
        self.api_calls += 1
        return await super()._get(*args, **kwargs)

    async def scan_page(
        self, *, query: str, page_token: str | None, with_baseline: bool, first: int | None = None
    ) -> dict[str, Any]:
        """One Gmail page of the mailbox, newest first, with the exact messages of each conversation.

        `with_baseline` first reads the mailbox's current `historyId`, before the listing, so
        changes that arrive while a long first scan runs are caught by the history read after it.
        With `first`, a page of more than three times that many conversations is read in part: that
        many now, the rest named in `later`. Inbox mail that is starred, or that Gmail marks
        important, comes first. The marks choose what to read first and nothing else. Read-only; no
        message body is fetched.
        """
        if (
            not isinstance(query, str)
            or len(query.encode("utf-8")) > _QUERY_BYTES
            or any(ord(char) < 32 for char in query)
            or (page_token is not None and not _is_page_token(page_token))
        ):
            raise GmailMetadataError("invalid_argument")

        async def marked(client, token) -> set[str]:
            if first is None:
                return set()
            try:
                hint = await self._get(
                    client,
                    token,
                    "/messages",
                    {
                        "maxResults": BRIEF_PAGE_SIZE,
                        "includeSpamTrash": "false",
                        "q": f"{query} in:inbox {{is:important is:starred}}",
                        "fields": "messages(id,threadId)",
                    },
                )
            except GmailMetadataError:
                # Only a hint: without it the newest mail is read first.
                return set()
            rows = hint.get("messages")
            return {
                str(row.get("threadId") or row.get("id"))
                for row in (rows if isinstance(rows, list) else [])
                if isinstance(row, dict)
            }

        async def body(client, token):
            hint = asyncio.create_task(marked(client, token))
            try:
                return await page(client, token, hint)
            finally:
                hint.cancel()
                await asyncio.gather(hint, return_exceptions=True)

        async def page(client, token, hint):
            baseline = total = None
            if with_baseline:
                profile = await self._get(
                    client, token, "/profile", {"fields": "historyId,threadsTotal"}
                )
                baseline = str(profile.get("historyId") or "")
                if not _HISTORY_ID.match(baseline):
                    raise GmailMetadataError("invalid_response")
                count = profile.get("threadsTotal")
                total = count if isinstance(count, int) and not isinstance(count, bool) else None
            params: dict[str, Any] = {
                "maxResults": BRIEF_PAGE_SIZE,
                "includeSpamTrash": "false",
                "q": query,
                "fields": "messages(id,threadId),nextPageToken",
            }
            if page_token:
                params["pageToken"] = page_token
            listing = await self._get(client, token, "/messages", params)
            entries = listing.get("messages", [])
            if not isinstance(entries, list) or len(entries) > BRIEF_PAGE_SIZE:
                raise GmailMetadataError("invalid_response")
            order: list[str] = []
            for entry in entries:
                identity = entry.get("id") if isinstance(entry, dict) else None
                if not isinstance(identity, str) or not _ID.fullmatch(identity):
                    raise GmailMetadataError("invalid_response")
                thread = entry.get("threadId") or identity
                if not isinstance(thread, str) or not _ID.fullmatch(thread):
                    raise GmailMetadataError("invalid_response")
                if thread not in order:
                    order.append(thread)
            following = listing.get("nextPageToken")
            if following is not None and not _is_page_token(following):
                raise GmailMetadataError("invalid_response")
            likely = await hint
            now = first if first is not None and len(order) > 3 * first else len(order)
            # A stable sort: newest first within what is marked, then newest first for the rest.
            order.sort(key=lambda thread: thread not in likely)
            return {
                "threads": await self._thread_members(client, token, order[:now]),
                "later": order[now:],
                "next": following or None,
                "baseline": baseline,
                "total": total,
            }

        return await self._session(body, reads_bodies=False, budget=_BODY_BUDGET, deadline=40.0)

    async def thread_states(
        self, thread_ids: list[str], *, recipients: bool = False
    ) -> dict[str, list[dict[str, Any]] | None]:
        """The messages now in each conversation, or None for one that is gone.

        A conversation with nothing left in it (every message deleted, in Spam or only a draft)
        is gone for the owner. One that cannot be read is an error, never a missing one.
        """
        if (
            not 1 <= len(thread_ids) <= _THREAD_MEMBER_PAGE
            or len(set(thread_ids)) != len(thread_ids)
            or any(not isinstance(item, str) or not _ID.fullmatch(item) for item in thread_ids)
        ):
            raise GmailMetadataError("invalid_argument")

        async def body(client, token):
            return await self._thread_members(client, token, thread_ids, recipients=recipients)

        return {
            thread: info["members"]
            for thread, info in (
                await self._session(body, reads_bodies=False, budget=_BODY_BUDGET, deadline=30.0)
            ).items()
        }

    async def _thread_members(
        self, client, token, thread_ids: list[str], *, recipients: bool = False
    ) -> dict[str, Any]:
        # Releasing a brief also needs the envelope of the exact message that asks.
        # Keep it inside this owner's request. Never persist headers in the sync ledger.
        params: dict[str, Any] = {"format": "minimal", "fields": _THREAD_FIELDS}
        if recipients:
            params = {
                "format": "metadata",
                "metadataHeaders": ["To", "Cc", "From", "List-Id"],
                "fields": "id,messages(id,labelIds,internalDate,payload/headers)",
            }

        async def fetch(thread_id: str) -> dict[str, Any]:
            try:
                payload = await self._get(
                    client,
                    token,
                    f"/threads/{thread_id}",
                    params,
                    recheck=False,
                )
            except GmailMetadataError as exc:
                if exc.code == "source_changed":
                    return {"id": thread_id, "messages": []}
                raise
            if payload.get("id") != thread_id:
                raise GmailMetadataError("invalid_response")
            return payload

        await self.require_current()
        # Four at a time: a thread read costs ten Gmail quota units, so more would meet the per-user rate limit.
        payloads = await in_listing_order(thread_ids, fetch, concurrency=_THREAD_CONCURRENCY)
        await self.require_current()
        states: dict[str, Any] = {}
        for thread_id, payload in zip(thread_ids, payloads, strict=True):
            messages = payload.get("messages") or []
            if not isinstance(messages, list):
                raise GmailMetadataError("invalid_response")
            members: list[dict[str, Any]] = []
            for message in messages:
                identity = message.get("id") if isinstance(message, dict) else None
                labels = message.get("labelIds") or [] if isinstance(message, dict) else []
                if not isinstance(identity, str) or not _ID.fullmatch(identity):
                    raise GmailMetadataError("invalid_response")
                if not isinstance(labels, list) or _NOT_IN_CONVERSATION.intersection(labels):
                    continue
                try:
                    at = int(message.get("internalDate") or 0) // 1000
                except (TypeError, ValueError):
                    at = 0
                members.append(
                    {
                        "id": identity,
                        "at": at,
                        "sent": "SENT" in labels,
                        **(
                            {"envelope": self._gmail._extract_headers(message)}
                            if recipients
                            else {}
                        ),
                        # The owner's own marks. They are part of what a conversation is to the owner,
                        # so a change in either is a change in the conversation.
                        "starred": "STARRED" in labels,
                        "important": "IMPORTANT" in labels,
                    }
                )
            states[thread_id] = {"members": members or None}
        return states

    async def history_page(self, *, start: str, page_token: str | None) -> dict[str, Any]:
        """Which conversations changed since `start`: one Gmail history page.

        Gmail answers 404 when it no longer holds `start`; that is `MailHistoryExpired`, and the
        caller reads the mailbox again from its last complete point. Read-only.
        """
        if not isinstance(start, str) or not _HISTORY_ID.match(start):
            raise GmailMetadataError("invalid_argument")
        if page_token is not None and not _is_page_token(page_token):
            raise GmailMetadataError("invalid_argument")

        async def body(client, token):
            params: dict[str, Any] = {
                "startHistoryId": start,
                "historyTypes": list(_HISTORY_TYPES),
                "maxResults": _HISTORY_PAGE_SIZE,
                "fields": (
                    "history(messages(id,threadId),"
                    "messagesAdded(message(id,threadId)),"
                    "messagesDeleted(message(id,threadId)),"
                    "labelsAdded(message(id,threadId),labelIds),"
                    "labelsRemoved(message(id,threadId),labelIds)),"
                    "nextPageToken,historyId"
                ),
            }
            if page_token:
                params["pageToken"] = page_token
            try:
                page = await self._get(client, token, "/history", params)
            except GmailMetadataError as exc:
                if exc.code == "source_changed":
                    raise MailHistoryExpired from None
                raise
            newest = str(page.get("historyId") or "")
            following = page.get("nextPageToken")
            if not _HISTORY_ID.match(newest) or (
                following is not None and not _is_page_token(following)
            ):
                raise GmailMetadataError("invalid_response")
            threads: list[str] = []
            starred: set[str] = set()
            ignored = 0

            def thread_of(message: Any) -> str:
                thread = (message or {}).get("threadId") or (message or {}).get("id")
                if not isinstance(thread, str) or not _ID.fullmatch(thread):
                    raise GmailMetadataError("invalid_response")
                return thread

            def note(thread: str) -> None:
                if thread not in threads:
                    threads.append(thread)

            for record in page.get("history") or []:
                record = record or {}
                typed = False
                for key in ("messagesAdded", "messagesDeleted"):
                    for entry in record.get(key) or []:
                        typed = True
                        note(thread_of((entry or {}).get("message")))
                for key in ("labelsAdded", "labelsRemoved"):
                    for entry in record.get(key) or []:
                        typed = True
                        thread = thread_of((entry or {}).get("message"))
                        labels = (entry or {}).get("labelIds") or []
                        if not isinstance(labels, list):
                            raise GmailMetadataError("invalid_response")
                        if _RELEVANT_LABELS.intersection(labels):
                            note(thread)
                            if IMPORTANCE_LABELS.intersection(labels):
                                starred.add(thread)
                        else:
                            ignored += 1
                if not typed:
                    # A record that names its messages and no change type: any of them may have changed.
                    for message in record.get("messages") or []:
                        note(thread_of(message))
            return {
                "threads": threads,
                "history_id": newest,
                "next": following or None,
                # Conversations whose importance marks changed, and how many label changes could not
                # affect any conversation. Counts only; nothing here is mail content.
                "marked": sorted(starred),
                "ignored": ignored,
            }

        return await self._session(body, reads_bodies=False, budget=_BODY_BUDGET, deadline=30.0)

    async def _brief_listing(self, client, token, days, limit, *, query=None):
        params: dict[str, Any] = {
            "maxResults": limit,
            "includeSpamTrash": "false",
            "q": query or _BRIEF_QUERY.format(days=days),
            "fields": "messages(id,threadId),nextPageToken",
        }
        listing = await self._get(client, token, "/messages", params)
        entries = listing.get("messages", [])
        if not isinstance(entries, list) or len(entries) > limit:
            raise GmailMetadataError("invalid_response")
        threads: dict[str, str] = {}
        for entry in entries:
            identity = entry.get("id") if isinstance(entry, dict) else None
            if not isinstance(identity, str) or not _ID.fullmatch(identity):
                raise GmailMetadataError("invalid_response")
            thread = entry.get("threadId") or identity
            if not isinstance(thread, str) or not _ID.fullmatch(thread):
                raise GmailMetadataError("invalid_response")
            threads[identity] = thread
        self.brief_has_more = bool(listing.get("nextPageToken"))
        return threads

    async def brief_batch(
        self, ids: list[str], *, text_bytes: dict[str, int] | None = None
    ) -> list[dict[str, Any]]:
        """Up to six messages sharing a single readable-text budget.

        `text_bytes` names the budget of a message by id; any other message gets
        `BRIEF_TEXT_BYTES`. A cut message says so (`text_cut`), and the model is told.
        """
        if not 1 <= len(ids) <= 6 or any(
            not isinstance(i, str) or not _ID.fullmatch(i) for i in ids
        ):
            raise GmailMetadataError("invalid_argument")
        budgets = {
            identity: max(200, min(int(size), 6000))
            for identity, size in (text_bytes or {}).items()
            if identity in ids
        }
        return await self._session(
            lambda client, token: self._brief_rows(client, token, ids, budgets), reads_bodies=True
        )

    async def _brief_rows(self, client, token, ids, budgets=None):
        request = {"format": "full", "fields": _FULL_FIELDS}

        async def fetch(identity: str) -> dict[str, Any]:
            payload: dict[str, Any] = await self._get(
                client, token, f"/messages/{identity}", request, recheck=False
            )
            if payload.get("id") != identity:
                raise GmailMetadataError("invalid_response")
            _validate_message(payload, max_headers=400)
            return payload

        await self.require_current()
        payloads = await in_listing_order(ids, fetch)
        await self.require_current()
        # Reserve the original newest-message allowance first. Short messages
        # lend unused bytes to longer ones without growing the model packet.
        reserved = [(budgets or {}).get(identity, BRIEF_TEXT_BYTES) for identity in ids]
        total = sum(reserved)
        rows = [row for payload in payloads if (row := self._brief_row(payload, total))]
        spare = total
        tails = []
        for row in rows:
            text = row["text"]
            allowance = (budgets or {}).get(row["message_id"], BRIEF_TEXT_BYTES)
            head, _ = cap_utf8(text, allowance)
            spare -= len(head.encode())
            row["text"] = head
            tails.append({"body": text[len(head) :]})
        _share_body_budget(tails, spare)
        for row, tail in zip(rows, tails, strict=True):
            row["text"] += tail["body"]
            row["text_cut"] |= tail["body_truncated"]
        return rows

    def _brief_row(
        self, payload: dict[str, Any], text_bytes: int | None = None
    ) -> dict[str, Any] | None:
        labels = payload.get("labelIds") or []
        if "DRAFT" in labels:
            return None
        headers = self._gmail._extract_headers(payload)
        name, address = self._gmail._parse_from_header(headers.get("from", ""))
        received = self._gmail._message_received_at(payload, headers)
        if received is None:
            return None
        try:
            text = message_text(payload["payload"])
        except MessageTextError:
            raise GmailMetadataError("invalid_response") from None
        # A Gmail reaction is a message in the conversation, but it is not a request, an answer or a
        # thing anyone wrote: it is who reacted, with what, to which message. It carries no text.
        reaction = reaction_in(payload.get("payload"))
        if reaction is not None:
            text = ""
        text, text_cut = cap_utf8(text, text_bytes or BRIEF_TEXT_BYTES)
        subject, _ = _label(headers.get("subject"), 320)
        details = _extract_attachment_details(payload.get("payload"))
        to_addresses = _addresses(headers.get("to", ""))
        cc_addresses = _addresses(headers.get("cc", ""))
        me = (self._account_email or "").strip().lower()
        category = next((_CATEGORIES[label] for label in labels if label in _CATEGORIES), None)
        invitation = any(item.get("mime_type") == "text/calendar" for item in details)
        return {
            "message_id": str(payload["id"]),
            "thread_id": str(payload.get("threadId") or ""),
            "direction": "sent" if "SENT" in labels else "received",
            "from_name": _label(name, 160)[0] or None,
            "from_address": (address or "").strip().lower() or None,
            "to": _recipient_label(headers.get("to", "")) or None,
            # Who was copied, read from the Cc header and never guessed.
            "cc": _recipient_label(headers.get("cc", "")) if cc_addresses else None,
            # Keep only the transport signal, never the list address or unsubscribe URL.
            "automated": bool(
                automated_signals(headers)
                or category in ("promotions", "social", "forums")
                or headers.get("x-github-reason")
                or headers.get("x-auto-response-suppress")
                or invitation
            ),
            # What the rules need to settle automated mail without the AI (see mail_rules). An
            # invitation waits for an answer, so a rule never settles one.
            "machine": None if invitation else machine_kind(headers, category, address),
            "events": [
                record["event"]
                for record in extract_jsonld_from_payload(payload.get("payload"))
                if record.get("event")
            ],
            # The message is from the owner's own address, whatever Gmail labelled it (a send-as
            # alias, a copy sent to oneself that arrived in the Inbox).
            "sender_is_owner": bool(me and (address or "").strip().lower() == me),
            # Whether the owner was written to or only copied, and who else was on it. The addresses
            # only feed the owner's own contact counts; they are never shown or sent to the model.
            "audience": (
                "direct"
                if me and me in to_addresses
                else "copied"
                if me and me in cc_addresses
                else None
            ),
            "recipients": len(to_addresses | cc_addresses),
            "to_addresses": sorted(to_addresses)[:8],
            "subject": _field(subject, _NO_SUBJECT),
            "received_at": received.isoformat(),
            "unread": "UNREAD" in labels,
            "starred": "STARRED" in labels,
            "important": "IMPORTANT" in labels,
            "reaction": reaction,
            # Only to tell which message a reaction is about; never shown and never sent on.
            "header_id": _header_id(headers.get("message-id")),
            "reply_to_header": _header_id(headers.get("in-reply-to")),
            "text": text,
            "text_cut": text_cut,
            "attachments": [
                _label(item["filename"], _ATTACHMENT_NAME_BYTES)[0] for item in details[:5]
            ],
        }

    async def sent_proofs(self, message_ids: list[str]) -> list[dict[str, Any]]:
        """Which of these Gmail ids are real sent messages in this connected mailbox.

        A message that is missing here (another account's, or deleted) is left
        out, never guessed at. A draft, or anything without the SENT label, is
        not a sent message.
        """
        if not message_ids or len(message_ids) > 10:
            raise GmailMetadataError("invalid_argument")
        if any(not isinstance(value, str) or not _ID.fullmatch(value) for value in message_ids):
            raise GmailMetadataError("invalid_argument")

        async def body(client: Any, token: str) -> list[dict[str, Any]]:
            request = {"format": "full", "fields": _FULL_FIELDS}

            async def fetch(identity: str) -> dict[str, Any]:
                try:
                    payload: dict[str, Any] = await self._get(
                        client, token, f"/messages/{identity}", request, recheck=False
                    )
                except GmailMetadataError as exc:
                    if exc.code == "source_changed":
                        return {"_missing": True}
                    raise
                if payload.get("id") != identity:
                    raise GmailMetadataError("invalid_response")
                _validate_message(payload, max_headers=400)
                return payload

            await self.require_current()
            payloads = await in_listing_order(list(message_ids), fetch)
            await self.require_current()
            proofs: list[dict[str, Any]] = []
            for payload in payloads:
                if payload.get("_missing"):
                    continue
                labels = payload.get("labelIds") or []
                if "SENT" not in labels or "DRAFT" in labels:
                    continue
                headers = self._gmail._extract_headers(payload)
                sent_at = self._gmail._message_received_at(payload, headers)
                if sent_at is None:
                    continue
                subject, _ = _label(headers.get("subject"), 320)
                details = _extract_attachment_details(payload.get("payload"))
                proofs.append(
                    {
                        "message_id": str(payload["id"]),
                        "thread_id": str(payload.get("threadId") or ""),
                        "subject": _field(subject, _NO_SUBJECT),
                        "to": _recipient_label(headers.get("to", "")) or None,
                        "sent_at": sent_at.isoformat(),
                        "attachments": [
                            _label(item["filename"], _ATTACHMENT_NAME_BYTES)[0]
                            for item in details[:5]
                        ],
                    }
                )
            return proofs

        result: list[dict[str, Any]] = await self._session(body, reads_bodies=True)
        return result


def _addresses(value: Any) -> set[str]:
    """The lowercase addresses in a To or Cc header. Never more than 40, never a name."""
    if not isinstance(value, str) or len(value) > 8000:
        return set()
    return {
        address.strip().lower()
        for _, address in getaddresses([value])[:40]
        if address and "@" in address
    }


def _header_id(value: Any) -> str | None:
    """An RFC 5322 message id as written between its angle brackets, or None."""
    if not isinstance(value, str):
        return None
    found = re.search(r"<([^<>\s]{1,300})>", value)
    return found.group(1) if found else None


RequireAccess = Callable[[], Awaitable[None]]
ReaderFactory = Callable[..., OverviewMailReader]


def reads_admitted(user_id: str) -> bool:
    """Owner-authorized Mail reads, the same admission One's typed Chat reads use."""
    return bool(connector_feature_enabled("gmail_chat_reads", user_id))


async def _connection_gate(
    gmail: GmailReceiptsService, user_id: str, expected_account: str | None
) -> str:
    """The connected account, or the precise reason there is none.

    Checked before any provider call, so a row that was listed under one account
    can never be answered from another: an account is compared, never assumed.
    """
    row = await asyncio.to_thread(gmail._fetch_connection_row, user_id=user_id)
    if not row or row.get("status") == "disconnected":
        raise MailOverviewError("CONNECT_REQUIRED", "Connect your mail.", 409)
    if row.get("status") != "connected" or row.get("revoked"):
        raise MailOverviewError("RECONNECT_REQUIRED", "Reconnect your mail to continue.", 409)
    account = str(row.get("google_sub") or "")
    if not account:
        raise MailOverviewError("RECONNECT_REQUIRED", "Reconnect your mail to continue.", 409)
    if expected_account and expected_account != account:
        raise MailOverviewError(
            "ACCOUNT_CHANGED", "Your mail account changed. Refresh to see the new one.", 409
        )
    return account


def _reads_access(user_id: str) -> RequireAccess:
    async def require() -> None:
        if not reads_admitted(user_id):
            raise PermissionError("Mail reads are unavailable")

    return require


def _require_reads(user_id: str) -> None:
    if not reads_admitted(user_id):
        raise MailOverviewError(
            "MAIL_READS_UNAVAILABLE", "Mail isn't available for this account.", 403
        )


def _row_view(row: dict[str, Any], *, owner_user_id: str, account: str) -> dict[str, Any]:
    return {
        "source_id": seal_source_id(
            owner_user_id=owner_user_id, account=account, message_id=row["message_id"]
        ),
        "subject": row["subject"],
        "sender": row["sender"],
        "preview": row["preview"],
        "received_at": row["received_at"],
        "unread": row["unread"],
    }


async def list_messages(
    *,
    gmail: GmailReceiptsService,
    user_id: str,
    query: str,
    limit: int,
    expected_account: str | None,
    reader_factory: ReaderFactory = OverviewMailReader,
) -> dict[str, Any]:
    """Recent Inbox mail (empty ``query``) or one explicit search, newest first."""
    _require_reads(user_id)
    await _connection_gate(gmail, user_id, expected_account)
    reader = reader_factory(
        gmail=gmail,
        user_id=user_id,
        require_access=_reads_access(user_id),
        expect_account=expected_account or None,
    )
    try:
        page = await reader.list_rows(query=query, limit=limit)
    except PermissionError:
        raise MailOverviewError(
            "MAIL_READS_UNAVAILABLE", "Mail isn't available for this account.", 403
        ) from None
    except GmailMetadataError as exc:
        raise reader_failure(exc) from None
    account = reader.account
    items = [_row_view(row, owner_user_id=user_id, account=account) for row in page["rows"]]
    scope = dict(SEARCH_SCOPE if query.strip() else RECENT_SCOPE)
    return {
        "account": account,
        "scope": scope,
        "items": items,
        # What the provider reported for this one page, and nothing more. There is
        # no total, no continuation and no claim that this is all mail.
        "coverage": {
            "requested": limit,
            "returned": len(items),
            "more_available": bool(page["more_available"]),
            "cap": ROW_LIMIT,
        },
    }


async def _resolve(
    *,
    gmail: GmailReceiptsService,
    user_id: str,
    source_id: str,
    expected_account: str | None,
) -> SourceRef:
    ref = open_source_id(source_id, owner_user_id=user_id)
    # The id names the account its message lived in. If the browser's own idea
    # of the account differs, or the connection is now another one, refuse
    # before reading anything.
    if expected_account and expected_account != ref.account:
        raise MailOverviewError(
            "ACCOUNT_CHANGED", "Your mail account changed. Refresh to see the new one.", 409
        )
    account = await _connection_gate(gmail, user_id, ref.account)
    return SourceRef(account=account, message_id=ref.message_id)


def _field(value: Any, placeholder: str) -> str | None:
    text = value.strip() if isinstance(value, str) else ""
    return None if not text or text == placeholder else text


async def open_message(
    *,
    gmail: GmailReceiptsService,
    user_id: str,
    source_id: str,
    expected_account: str | None,
    reader_factory: ReaderFactory = OverviewMailReader,
) -> dict[str, Any]:
    """The exact message this id names, as safe text. Never a different message."""
    _require_reads(user_id)
    ref = await _resolve(
        gmail=gmail, user_id=user_id, source_id=source_id, expected_account=expected_account
    )
    reader = reader_factory(
        gmail=gmail,
        user_id=user_id,
        require_access=_reads_access(user_id),
        expect_account=ref.account,
    )
    try:
        result = await reader.read(
            "read_message_by_id", {"message_ids": [ref.message_id], "mailbox": "anywhere"}
        )
    except PermissionError:
        raise MailOverviewError(
            "MAIL_READS_UNAVAILABLE", "Mail isn't available for this account.", 403
        ) from None
    except GmailMetadataError as exc:
        raise reader_failure(exc) from None
    items = result.get("untrusted_external_content") or []
    if len(items) != 1:
        raise MailOverviewError("SOURCE_CHANGED", "That email can't be found now.", 410)
    item = items[0]
    return {
        "account": reader.account,
        "message": {
            "source_id": source_id,
            "subject": _field(item.get("subject"), _NO_SUBJECT),
            "sender": _field(item.get("sender"), _NO_SENDER),
            "received_at": item.get("received_at"),
            "unread": bool(item.get("unread")),
            "body": item.get("body") if isinstance(item.get("body"), str) else "",
            "body_truncated": item.get("body_truncated") is True,
            # Named only when the mail carries files, so an answer without any is unchanged.
            **({"files": files} if (files := _file_details(item.get("attachments"))) else {}),
        },
    }


def _file_details(attachments: Any) -> list[dict[str, Any]]:
    """The attachments of an opened message by name and size in bytes (None when Gmail did not say)."""
    found: list[dict[str, Any]] = []
    for entry in attachments if isinstance(attachments, list) else []:
        if not isinstance(entry, dict):
            continue
        name = str(entry.get("filename") or entry.get("name") or "").strip()
        size = entry.get("size_bytes", entry.get("size"))
        if name:
            found.append(
                {
                    "name": name[:120],
                    "size": size
                    if isinstance(size, int) and not isinstance(size, bool) and size >= 0
                    else None,
                }
            )
    return found[:25]


def replies_admitted() -> bool:
    """A reply re-reads the original, so both voice mail switches gate it, as at send."""
    from hushh_mcp.one_voice.config import voice_mail_reads_enabled, voice_mail_reply_enabled

    return voice_mail_reply_enabled() and voice_mail_reads_enabled()


async def prepare_reply(
    *,
    gmail: GmailReceiptsService,
    user_id: str,
    source_id: str,
    expected_account: str | None,
    reader_factory: Callable[..., GmailMetadataReader] = GmailMetadataReader,
) -> dict[str, Any]:
    """A fresh, short-lived reply reference for the exact message this id names.

    The recipient, subject and thread are derived from the message by the same
    service the delivery routes use on every prepare and send; the browser
    supplies only the body. A message that cannot be replied to says why.
    """
    _require_reads(user_id)
    if not replies_admitted():
        raise MailOverviewError("MAIL_REPLY_UNAVAILABLE", "Replying from One is switched off.", 403)
    ref = await _resolve(
        gmail=gmail, user_id=user_id, source_id=source_id, expected_account=expected_account
    )

    async def require_access() -> None:
        if not replies_admitted() or not reads_admitted(user_id):
            raise PermissionError("Mail replies are disabled")

    try:
        source = await read_reply_source(
            gmail=gmail,
            user_id=user_id,
            message_id=ref.message_id,
            expected_account=ref.account,
            require_access=require_access,
            reader_factory=reader_factory,
        )
    except GmailDeliveryError as exc:
        raise MailOverviewError(exc.code, exc.message, exc.status_code) from None
    return {
        "account": ref.account,
        "reply": {
            "source_mail_ref": seal_reply_source_ref(source, owner_user_id=user_id),
            "to": source.recipient_email,
            "recipient_label": source.recipient_display,
            "subject": source.subject,
            "expires_in_seconds": SOURCE_REF_TTL_SECONDS,
        },
    }
