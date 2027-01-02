"""Turn-local Mail reads over the existing Gmail credential owner.

Metadata operations return senders, subjects and dates. The two body
operations (``read_message``, ``read_thread``) return size-capped readable text
under the same ``gmail.readonly`` grant when the person asked to read mail.
No receipt cache, sync, attachment, persistence, mutation or sending path is
exposed. The legacy credential envelope is observed conservatively: even a
concurrent refresh causes a safe retry rather than releasing a possibly
superseded grant.
"""

from __future__ import annotations

import asyncio
import base64
import binascii
import hashlib
import json
import re
import ssl
from collections import Counter
from collections.abc import Awaitable, Callable, Container, Mapping, Sequence
from dataclasses import dataclass, field, replace
from email.utils import getaddresses
from itertools import zip_longest
from typing import Any, Literal
from urllib.parse import quote
from weakref import WeakKeyDictionary

import httpx
from opentelemetry.instrumentation.utils import suppress_instrumentation

from hushh_mcp.services.email_authentication_results import (
    GMAIL_TRUSTED_AUTHSERV_IDS,
    GMAIL_TRUSTED_RECEIVER_SUFFIXES,
)
from hushh_mcp.services.gmail_message_text import (
    MessageTextError,
    _safe_mail_link,
    attachment_filenames,
    bare_text,
    cap_utf8,
    message_html,
    message_text,
    message_text_with_links,
    without_repeated_tail,
)
from hushh_mcp.services.gmail_nudges import derive_needs_reply_nudges
from hushh_mcp.services.gmail_receipt_scanner import (
    collapse_duplicate_deliveries,
    format_local_timestamp,
    parse_auth_and_security_headers,
)
from hushh_mcp.services.gmail_receipts_service import GmailApiError, GmailReceiptsService
from hushh_mcp.services.gmail_semantic_ranker import (
    clean_snippet,
    fuse_query_candidates,
    rerank_mail_candidates,
)
from hushh_mcp.services.mail_search_pages import MAX_SHOWN

_BASE = "https://gmail.googleapis.com/gmail/v1/users/me"
_ID = re.compile(r"[A-Za-z0-9_-]{1,200}\Z")
_PLAIN_URL_RE = re.compile(r"https?://[^\s<>()\[\]\"']+")
_SCOPE = "https://www.googleapis.com/auth/gmail.readonly"
_FIELDS = "id,threadId,internalDate,labelIds,payload/headers"
_SNIPPET_FIELDS = "id,threadId,internalDate,labelIds,snippet,sizeEstimate,payload/headers"
_SCAN_META_FIELDS = (
    "id,threadId,internalDate,labelIds,snippet,sizeEstimate,"
    "payload(headers,mimeType,filename,body/size,parts(mimeType,filename,body/size,parts(mimeType,filename,body/size)))"
)
_CONVERSATION_FIELDS = f"id,messages({_SCAN_META_FIELDS})"
_HEADERS = ["From", "Subject", "Date"]
# What tells mail a machine sent from mail a person wrote.
_MACHINE_HEADERS = ["List-Unsubscribe", "List-Post", "Precedence"]
_CHRONOLOGY_HEADERS = ["Message-ID", "In-Reply-To", "References"]
_HYBRID_HEADERS = ["From", "Subject", "Date", "To"]
_SCAN_HEADERS = ["From", "Subject", "Date", "To", "Reply-To", "List-Unsubscribe"]
# What a reply in the original thread is routed by. Never a body: the reply's
# recipient, subject and RFC thread headers come from these and nothing else.
_REPLY_HEADERS = ["From", "Reply-To", "To", "Subject", "Message-ID", "References"]
# Mailbox scope for a read. Spam and trash stay excluded everywhere.
_MAILBOX_LABELS: dict[str, str | None] = {"inbox": "INBOX", "sent": "SENT", "anywhere": None}
_BUDGET = 256 * 1024
# Full messages carry every header and both MIME alternatives. The budget still
# bounds memory; an oversized mailbox result fails truthfully, never partially.
_BODY_BUDGET = 4 * 1024 * 1024
_MULTIPAGE_SCAN_BUDGET = 14 * 1024 * 1024
_MULTIPAGE_SCAN_DEADLINE = 42.0
# A search read whole: up to this many list pages of 100, inside the route's 45 seconds.
_WHOLE_PAGES = 3
_WHOLE_DEADLINE = 38.0
_MAX_ATTACHMENT_DOWNLOAD_BYTES = 4 * 1024 * 1024
_DEADLINE = 20.0
# Gmail documents rate-limit reasons inside a 403 JSON body. Only this small
# bounded error body is inspected, and no provider text crosses the reader.
_ERROR_BUDGET = 16 * 1024
_RETRY_DELAY_SECONDS = 1.0
_MIN_RETRY_REQUEST_SECONDS = 2.0
_RETRYABLE_GET_STATUSES = frozenset({429, 500, 502, 503, 504})
# Below the agent's outgoing proxy, which ends a tunnel after 30 quiet seconds. An
# HTTP/2 client does not notice that close, so its next read would fail.
_KEEPALIVE_EXPIRY_SECONDS = 20.0
# HTTPX maps a TLS failure while connecting but not while reading, so the raw
# ``SSLError`` has to be named here.
_BROKEN_CONNECTION_ERRORS = (httpx.NetworkError, httpx.RemoteProtocolError, ssl.SSLError)
_RATE_LIMIT_REASONS = frozenset({"rateLimitExceeded", "userRateLimitExceeded"})
# Conversations on one page of the Inbox or of a search, and how they are read.
CONVERSATION_PAGE_SIZE = 50
_CONVERSATION_FETCH_CONCURRENCY = 12
# The most conversations one choice, or one counted search, reaches. Only ids are read for them.
MAX_CHOSEN_CONVERSATIONS = 500
_CHOICE_PAGES = 8
# One of the owner's own labels. Gmail's built-in ones, such as TRASH, are never named this way.
USER_LABEL_PATTERN = r"^Label_[A-Za-z0-9_-]{1,190}$"
_COUNTED_LABELS = 200
_CONVERSATION_BUDGET = 16 * 1024 * 1024
# Below this much of the budget, the remaining conversations are read with four headers
# each instead of every header, so a few very long ones cannot cost the owner the page.
_CONVERSATION_LEAN_BELOW = 8 * 1024 * 1024
# Gmail's "has:attachment" also finds pictures inside the text. Those rows are left out, and
# the page is filled up again from Gmail's next results at most this many times.
_FILE_REFILLS = 2
# The labels one message must carry to be in a folder. The first is the message that tells it.
# What the Receipts list shows, and the same emails its month total is added up from.
RECEIPTS_QUERY = (
    "{category:purchases subject:receipt subject:invoice subject:order subject:payment "
    "subject:refund subject:installment subject:instalment filename:receipt filename:invoice} "
    "-in:sent -in:drafts"
)
_CONVERSATION_LABELS: dict[str, tuple[str, ...]] = {
    "inbox": ("INBOX",),
    "important": ("INBOX", "IMPORTANT"),
    "promotions": ("INBOX", "CATEGORY_PROMOTIONS"),
    "sent": ("SENT",),
    "receipts": (),
    "all": (),
}
# A search that asks for one whole label is that label's own list, with a total Gmail knows.
_LABEL_SEARCHES = {
    "in:drafts": "DRAFT",
    "is:starred": "STARRED",
    "in:spam": "SPAM",
    "in:trash": "TRASH",
}
_ASKS_FOR_DRAFTS = re.compile(r"""(?<![\w-])(?:in|is|label):["'(]?drafts?\b""", re.IGNORECASE)
# Spam and Trash are searched only when the owner's own words ask for them.
_ASKS_FOR_SPAM_OR_TRASH = re.compile(
    r"""(?<![\w-])(?:in|label|is):["'(]?(?:trash|spam|anywhere)\b""", re.IGNORECASE
)
# A failure of the connection itself, as opposed to one unreadable message.
_CONNECTION_ERROR_CODES = frozenset(
    {
        "connect_required",
        "reconnect_required",
        "connection_changed",
        "permission_denied",
        "domain_policy",
    }
)
# Only 25 messages are looked at, so automated senders are left out here: a busy morning of
# notifications could fill every place before anybody who wrote.
# Gmail's search can return Updates mail for Primary, so the other tabs are named too.
_ORDINARY_MAIL = "-category:promotions -category:social"
_NOT_IN_OTHER_TABS = f"{_ORDINARY_MAIL} -category:updates -category:forums"
_NUDGE_QUERY = (
    f"in:inbox category:primary {_NOT_IN_OTHER_TABS} newer_than:30d -in:spam -in:trash "
    "-{from:noreply from:no-reply from:donotreply from:do-not-reply from:mailer-daemon "
    "from:notification from:notifications}"
)
# Per-message reads for one listing page run concurrently, bounded so a page
# never opens more than this many provider requests at once.
_FETCH_CONCURRENCY = 8
#: The longest an answer waits to say how many emails match.
_COUNT_SECONDS = 2.0
# Recent mail read for its people: messages from each of Sent and Inbox, bytes, and people returned.
_PEOPLE_MESSAGES = 50
_PEOPLE_BUDGET = 1024 * 1024
_MAX_PEOPLE = 200
_HYBRID_FETCH_CONCURRENCY = 16
#: Three from the model, and a fourth when it goes on with a search the mail specialist made.
_MAX_HYBRID_QUERIES = 4
# One hybrid search returns at most this many rows. The chat tool advertises
# 1 to 50 (a weekly summary asks for 50); the reader must admit the same range.
MAX_HYBRID_LIMIT = 50
_SHARED_HTTP_CLIENTS: WeakKeyDictionary[asyncio.AbstractEventLoop, httpx.AsyncClient] = (
    WeakKeyDictionary()
)


def _shared_http_client() -> httpx.AsyncClient:
    """Reuse one pooled HTTP/2 client per event loop to avoid cold TLS handshakes."""
    loop = asyncio.get_running_loop()
    client = _SHARED_HTTP_CLIENTS.get(loop)
    if client is None or client.is_closed:
        client = httpx.AsyncClient(
            http2=True,
            timeout=10.0,
            follow_redirects=False,
            limits=httpx.Limits(
                max_connections=64,
                max_keepalive_connections=32,
                keepalive_expiry=_KEEPALIVE_EXPIRY_SECONDS,
            ),
        )
        _SHARED_HTTP_CLIENTS[loop] = client
    return client


_PLAIN_WORDS = re.compile(r"[\w'()\s]+")
# "from:target.com" or "after:123", and the OR between them: what is left are words to look for.
_OPERATOR = re.compile(r"""-?\b(?!subject:)\w+:(?:"[^"]*"|\([^)]*\)|\S+)|\b(?:OR|AND)\b""")
_BODY_OPERATIONS = frozenset({"read_message", "read_thread", "read_message_by_id", "analyze_mail"})
MAX_BODY_MESSAGES = 5
MAX_ALSO_FIND = 3
# Analysis examines actual text across a smart 7-day Primary & Important sweep.
MAX_ANALYSIS_MESSAGES = 45
# A thread answer reads its newest messages; older ones are reported as omitted.
_MAX_THREAD_MESSAGES = 10
# When the owner asks in chat for a whole thread, One reads this many.
_MAX_FULL_THREAD_MESSAGES = 40
# Readable text shared by every message in one answer, inside the 24-KB result.
_BODY_TEXT_BUDGET = 16000
# Dedicated budget for analyze_mail so 40-45 recent messages are never silently
# popped down to 11 messages or starved to unreadable fragments.
_ANALYSIS_BODY_TEXT_BUDGET = 60000
_ANALYSIS_RESULT_JSON_BUDGET = 96000
_RESULT_JSON_BUDGET = 24000
# File names listed for one email in an answer.
_NAMED_FILES = 5
# Coverage is added after the trim, and the private agent refuses a larger result.
_COVERAGE_JSON_BYTES = 500
_FULL_FIELDS = "id,threadId,internalDate,labelIds,payload"
MailOperation = Literal[
    "list_needs_reply",
    "list_recent",
    "search_inbox",
    "read_message",
    "read_thread",
    "read_message_by_id",
    "analyze_mail",
]
_OPERATIONS: dict[str, frozenset[str]] = {
    "list_needs_reply": frozenset({"limit", "mailbox", "min_age_days"}),
    "list_recent": frozenset({"limit", "mailbox", "skip_ids"}),
    "search_inbox": frozenset({"limit", "query", "mailbox", "also_find", "skip_ids"}),
    "read_message": frozenset({"limit", "query", "mailbox", "also_find"}),
    "read_thread": frozenset({"query", "mailbox"}),
    # Reads exactly the messages named, with no listing and so no search. The
    # ids come from an offer this server minted, never from a model.
    "read_message_by_id": frozenset({"message_ids", "mailbox"}),
    "analyze_mail": frozenset({"limit", "query", "mailbox"}),
}
Mailbox = Literal["inbox", "sent", "anywhere"]
RequireAccess = Callable[[], Awaitable[None]]
MAIL_READ_ERROR_CODES = frozenset(
    {
        "connect_required",
        "reconnect_required",
        "connection_changed",
        "permission_denied",
        "source_changed",
        "response_too_large",
        "invalid_argument",
    }
)


# System labels a person may add or remove by name. TRASH and DRAFT remain
# gated behind their dedicated endpoints; STARRED, IMPORTANT, INBOX and SPAM
# are supported through the owner-confirmed proposal card.
_SETTABLE_SYSTEM_LABELS = frozenset({"STARRED", "IMPORTANT", "INBOX", "SPAM"})


def _is_picture_in_text(kind: str, parent_kind: str) -> bool:
    """Whether a part is a picture placed inside the text, such as a signature logo."""
    return parent_kind.lower() == "multipart/related" and kind.lower().startswith("image/")


def _extract_attachment_details(payload: dict[str, Any] | None) -> list[dict[str, Any]]:
    """Collect attachment metadata (filename, mime_type, size_bytes, attachment_id).

    ``in_text`` is there, and true, only for a picture placed inside the text.
    """
    if not isinstance(payload, dict):
        return []
    found: list[dict[str, Any]] = []
    stack: list[tuple[dict[str, Any], str]] = [(payload, "")]
    visited = 0
    while stack and visited < 128 and len(found) < 25:
        part, parent_kind = stack.pop()
        visited += 1
        if not isinstance(part, dict):
            continue
        filename = str(part.get("filename") or "").strip()
        body = part.get("body") if isinstance(part.get("body"), dict) else {}
        att_id = body.get("attachmentId")
        size = body.get("size")
        mime_type = str(part.get("mimeType") or "application/octet-stream").strip()
        if filename or (isinstance(att_id, str) and att_id):
            found.append(
                {
                    "index": len(found) + 1,
                    "filename": filename or f"attachment-{len(found) + 1}",
                    "mime_type": mime_type[:120],
                    "size_bytes": int(size) if isinstance(size, int) and size >= 0 else None,
                    "attachment_id": str(att_id) if isinstance(att_id, str) else None,
                    **({"in_text": True} if _is_picture_in_text(mime_type, parent_kind) else {}),
                }
            )
        parts = part.get("parts")
        if isinstance(parts, list):
            for child in reversed(parts):
                if isinstance(child, dict):
                    stack.append((child, mime_type))
    return found


def asks_for_files(query: str) -> bool:
    """Whether Gmail returns only emails with a file. Anything unclear counts as no."""
    # Quoted words are text to find, and a group may be a choice or left out, so neither counts.
    outside = re.sub(r"\([^()]*\)|\{[^{}]*\}", " _ ", re.sub(r'"[^"]*"', " _ ", query))
    if re.search(r'["\u201c\u201d(){}]', outside):
        return False
    words = outside.lower().split()
    return "or" not in words and any(
        word == "has:attachment" and before != "not" and not before.endswith((":", "-"))
        for before, word in zip(["", *words], words, strict=False)
    )


def _carries_a_file(payload: dict[str, Any]) -> bool:
    """Whether a message has a file to open. A picture placed inside the text is not one."""
    stack: list[tuple[dict[str, Any], str]] = [(payload, "")]
    while stack:
        part, parent_kind = stack.pop()
        kind = str(part.get("mimeType") or "")
        if str(part.get("filename") or "").strip() and not _is_picture_in_text(kind, parent_kind):
            return True
        children = part.get("parts")
        if isinstance(children, list):
            stack.extend((child, kind) for child in children if isinstance(child, dict))
    return False


def _in_view(messages: list[dict[str, Any]], opened: dict[str, Any] | None) -> list[dict[str, Any]]:
    """The messages a conversation shows and is counted by, in its list and once it is open.

    Unsent drafts and mail in Trash or Spam stay out, unless that is what the owner is looking at.
    """
    hidden = {"DRAFT", "TRASH", "SPAM"} - set((opened or {}).get("labelIds", []))
    return [m for m in messages if not hidden & set(m.get("labelIds", []))] or messages


def attached_files(row: dict[str, Any]) -> list[dict[str, Any]]:
    """The files on an email that was read, without the pictures placed inside its text."""
    return [file for file in row.get("attachment_details") or [] if not file.get("in_text")]


def _public_attachment_details(details: Sequence[dict[str, Any]]) -> list[dict[str, Any]]:
    """Strip server-side attachmentId before exposing metadata to model/UI."""
    return [
        {
            "index": item["index"],
            "filename": item["filename"],
            "mime_type": item["mime_type"],
            "size_bytes": item["size_bytes"],
            **({"in_text": True} if item.get("in_text") else {}),
        }
        for item in details
    ]


@dataclass(frozen=True)
class MailboxTargets:
    """Exact messages a reviewed mailbox change would touch, resolved server-side."""

    message_ids: tuple[str, ...] = field(repr=False)
    preview: dict[str, Any]
    label_id: str | None = field(repr=False)
    account: str = field(repr=False)
    #: The labels each message had when it was reviewed, so a change can be undone exactly.
    labels: dict[str, list[str]] = field(default_factory=dict, repr=False)
    threads: dict[str, str] = field(default_factory=dict, repr=False)

    def without(
        self, threads: Container[str], limit: int, messages: Container[str] = ()
    ) -> MailboxTargets:
        """The first ``limit`` of these emails that are not one of ``messages`` or in ``threads``."""
        rows = self.preview["untrusted_external_content"]
        kept = [
            (identity, row)
            for identity, row in zip(self.message_ids, rows, strict=True)
            if identity not in messages and self.threads.get(identity) not in threads
        ]
        preview = {
            **self.preview,
            "untrusted_external_content": [row for _, row in kept[:limit]],
            "truncated": bool(self.preview.get("truncated")) or len(kept) > limit,
        }
        return replace(
            self, message_ids=tuple(identity for identity, _ in kept[:limit]), preview=preview
        )


class GmailMetadataError(RuntimeError):
    """Authored, value-free error; never carries provider payloads or exceptions."""

    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


def _label(value: Any, maximum: int) -> tuple[str, bool]:
    raw = value if isinstance(value, str) else ""
    # Strip control characters; do not interpret markup, URLs or instructions.
    cleaned = " ".join(raw.split())
    encoded = cleaned.encode("utf-8")
    return encoded[:maximum].decode("utf-8", errors="ignore"), len(encoded) > maximum


def _merge_plain_body_links(
    body_text: str, existing: list[dict[str, str]], *, max_links: int = 8
) -> list[dict[str, str]]:
    """Preserve clickable plain-text HTTP(S) URLs alongside extracted HTML links."""
    merged = list(existing[:max_links])
    seen = {str(entry.get("url") or "") for entry in merged if isinstance(entry, dict)}
    if len(merged) >= max_links or not body_text:
        return merged
    for match in _PLAIN_URL_RE.finditer(body_text):
        raw = match.group(0).rstrip(".,;:!?")
        safe = _safe_mail_link(raw)
        if not safe or safe in seen:
            continue
        seen.add(safe)
        merged.append({"text": safe[:120], "url": safe})
        if len(merged) >= max_links:
            break
    return merged


def _arguments(operation: str, arguments: dict[str, Any]) -> tuple[int, str, str, tuple[str, ...]]:
    allowed = _OPERATIONS.get(operation)
    if allowed is None or set(arguments) - allowed:
        raise GmailMetadataError("invalid_argument")
    reads_bodies = operation in _BODY_OPERATIONS
    message_ids: tuple[str, ...] = ()
    if operation == "read_message_by_id":
        raw_ids = arguments.get("message_ids")
        if (
            not isinstance(raw_ids, list | tuple)
            or not 1 <= len(raw_ids) <= MAX_BODY_MESSAGES
            or any(not isinstance(value, str) or not _ID.fullmatch(value) for value in raw_ids)
            or len(set(raw_ids)) != len(raw_ids)
        ):
            raise GmailMetadataError("invalid_argument")
        message_ids = tuple(raw_ids)
    limit = arguments.get("limit", 1 if reads_bodies else 10)
    maximum = (
        MAX_ANALYSIS_MESSAGES
        if operation == "analyze_mail"
        else MAX_BODY_MESSAGES
        if reads_bodies
        else 25
    )
    if type(limit) is not int or not 1 <= limit <= maximum:
        raise GmailMetadataError("invalid_argument")
    query = arguments.get("query", "")
    # A search needs criteria; a body read without criteria reads the newest.
    if "query" in allowed and (
        not isinstance(query, str)
        or (operation == "search_inbox" and not query.strip())
        or len(query.encode("utf-8")) > 512
        or any(ord(char) < 32 for char in query)
    ):
        raise GmailMetadataError("invalid_argument")
    if operation == "list_needs_reply":
        min_age_days = arguments.get("min_age_days", 0)
        if type(min_age_days) is not int or not 0 <= min_age_days <= 30:
            raise GmailMetadataError("invalid_argument")
        if min_age_days > 0:
            query = f"older_than:{min_age_days}d"
    mailbox = arguments.get("mailbox", "inbox")
    # Needs-reply is defined over inbound inbox threads; it has no other scope.
    if mailbox not in _MAILBOX_LABELS or (operation == "list_needs_reply" and mailbox != "inbox"):
        raise GmailMetadataError("invalid_argument")
    if message_ids:
        limit = len(message_ids)
    return limit, query.strip(), mailbox, message_ids


def _also_find(arguments: dict[str, Any]) -> tuple[str, ...]:
    """Further searches answered by the same read, checked like the first one."""
    queries = arguments.get("also_find", ())
    if (
        not isinstance(queries, list | tuple)
        or len(queries) > MAX_ALSO_FIND
        or any(
            not isinstance(query, str)
            or not query.strip()
            or len(query.encode("utf-8")) > 512
            or any(ord(char) < 32 for char in query)
            for query in queries
        )
    ):
        raise GmailMetadataError("invalid_argument")
    return tuple(query.strip() for query in queries)


def _skip_ids(values: Any) -> frozenset[str]:
    """Emails of this search the owner already saw, so the next ones are listed instead."""
    if (
        not isinstance(values, list | tuple)
        or len(values) > MAX_SHOWN
        or any(not isinstance(value, str) or not _ID.fullmatch(value) for value in values)
    ):
        raise GmailMetadataError("invalid_argument")
    return frozenset(values)


def _recipient_label(value: str, shown: int = 1, owner: str | None = None) -> str:
    """The first recipients' display names or addresses, plus how many others.

    ``owner`` is the mailbox's own address, named as such so nobody else's task looks like theirs.
    """
    recipients = [
        "the mailbox owner" if owner and address.lower() == owner.lower() else name or address
        for name, address in getaddresses([value])
        if name or address
    ]
    if not recipients:
        return "Unknown recipient"
    extra = len(recipients) - shown
    if "the mailbox owner" in recipients[shown:]:
        recipients[shown - 1] = "the mailbox owner"  # Never hidden behind "+N more".
    return ", ".join(recipients[:shown]) + (f" (+{extra} more)" if extra > 0 else "")


def _same_people(message: dict[str, Any]) -> str:
    """The same short mark for every draft to exactly the same addresses, whatever their order."""
    addressed = [
        str(header.get("value"))
        for header in message["payload"].get("headers", [])
        if str(header.get("name")).lower() in {"to", "cc", "bcc"}
    ]
    addresses = sorted({address.lower() for _, address in getaddresses(addressed) if address})
    return hashlib.sha256("\n".join(addresses).encode()).hexdigest()[:16]


def _standing(item: dict[str, Any]) -> dict[str, Any]:
    """Whether a message was ever sent, and who it is addressed to."""
    return {
        **({"draft": True} if item.get("draft") else {}),
        **{key: _label(item[key], 320)[0] for key in ("to", "cc") if item.get(key)},
    }


def _validate_message(message: Any, *, max_headers: int = 16) -> None:
    if not isinstance(message, dict) or not isinstance(message.get("payload"), dict):
        raise GmailMetadataError("invalid_response")
    headers = message["payload"].get("headers")
    # Full messages carry every transport header, not only the requested four.
    if not isinstance(headers, list) or len(headers) > max_headers:
        raise GmailMetadataError("invalid_response")
    if any(
        not isinstance(header, dict)
        or not isinstance(header.get("name"), str)
        or not isinstance(header.get("value"), str)
        for header in headers
    ):
        raise GmailMetadataError("invalid_response")
    labels = message.get("labelIds", [])
    if (
        not isinstance(labels, list)
        or len(labels) > 100
        or any(not isinstance(label, str) for label in labels)
    ):
        raise GmailMetadataError("invalid_response")
    timestamp = message.get("internalDate")
    if timestamp is not None and (
        not isinstance(timestamp, str)
        or not timestamp.isascii()
        or not timestamp.isdigit()
        or len(timestamp) > 15
        or int(timestamp) > 253402300799999
    ):
        raise GmailMetadataError("invalid_response")


async def in_listing_order(
    items: list[str],
    fetch: Callable[[str], Awaitable[dict[str, Any]]],
    *,
    concurrency: int = _FETCH_CONCURRENCY,
) -> list[dict[str, Any]]:
    """Run bounded concurrent reads and return results in the listing's order.

    The first failure cancels the rest: an unavailable message is never read
    as an absent one, and no orphaned request outlives the read.
    """
    semaphore = asyncio.Semaphore(max(1, concurrency))

    async def one(item: str) -> dict[str, Any]:
        async with semaphore:
            return await fetch(item)

    tasks = [asyncio.create_task(one(item)) for item in items]
    try:
        return list(await asyncio.gather(*tasks))
    except BaseException:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        raise


def _coverage_scope(operation: str, query: str) -> str:
    if operation == "read_message_by_id":
        return "selected"
    if operation == "list_needs_reply":
        return "needs_reply"
    return "search" if query else "newest"


async def _names_a_missing_label(response: httpx.Response) -> bool:
    """Whether Gmail refused a listing because this mailbox does not have the label."""

    content = bytearray()
    async for chunk in response.aiter_raw():
        if len(chunk) > _ERROR_BUDGET - len(content):
            return False
        content.extend(chunk)
    return b"invalid label" in content.lower()


async def _forbidden_code(response: httpx.Response) -> str:
    """Classify documented Gmail 403 reasons without trusting provider prose."""

    if response.headers.get("content-encoding", "identity").lower() != "identity":
        return "permission_denied"
    content = bytearray()
    async for chunk in response.aiter_raw():
        if len(chunk) > _ERROR_BUDGET - len(content):
            return "permission_denied"
        content.extend(chunk)
    try:
        payload = json.loads(content)
    except (ValueError, UnicodeError):
        return "permission_denied"
    error = payload.get("error") if isinstance(payload, dict) else None
    reasons = error.get("errors") if isinstance(error, dict) else None
    if not isinstance(reasons, list) or not reasons or len(reasons) > 8:
        return "permission_denied"
    if any(
        not isinstance(item, dict) or not isinstance(item.get("reason"), str) for item in reasons
    ):
        return "permission_denied"
    exact_reasons = {item["reason"] for item in reasons}
    if exact_reasons <= _RATE_LIMIT_REASONS:
        return "retryable"
    if exact_reasons == {"dailyLimitExceeded"}:
        return "quota_exceeded"
    if exact_reasons == {"domainPolicy"}:
        return "domain_policy"
    if exact_reasons == {"insufficientPermissions"}:
        return "reconnect_required"
    return "permission_denied"


def _drop_repeats(items: list[dict[str, Any]], messages: list[dict[str, Any]]) -> None:
    """Keep each message's own words; the text it quotes is already in an earlier item."""
    earlier: dict[str, tuple[str, set[str]]] = {}
    pairs = zip(items, messages, strict=True)
    for item, message in sorted(pairs, key=lambda pair: int(pair[1].get("internalDate") or 0)):
        thread, body = str(message.get("threadId") or ""), item["body"]
        text, lines = earlier.get(thread, ("", set()))
        item["body"] = without_repeated_tail(body, text, lines)
        earlier[thread] = text + bare_text(body), lines | set(map(bare_text, body.split("\n")))


def _share_body_budget(items: list[dict[str, Any]], budget: int) -> bool:
    """Share remaining bytes equally after satisfying shorter messages first."""
    shortened = False
    for index, item in enumerate(sorted(items, key=lambda row: len(row["body"].encode()))):
        allowance = budget // (len(items) - index)
        body, cut = cap_utf8(item["body"], allowance)
        item.update(body=body, body_truncated=cut)
        shortened |= cut
        budget -= len(body.encode())
    return shortened


def _newest_first_budget(items: list[dict[str, Any]], budget: int) -> bool:
    """Shorten the oldest messages of a thread first: the newest say where it stands."""
    newest = sorted(items, key=lambda row: str(row["received_at"] or ""))[::-1]
    sizes = [len(row["body"].encode()) for row in newest]
    # Half is for the newest and half is shared by all, so the oldest are never emptied.
    half = budget // 2
    given = [min(size, half // len(sizes) if index else half) for index, size in enumerate(sizes)]
    budget -= sum(given)
    for index, size in enumerate(sizes[1:], 1):
        # Half at most, so one long message leaves something for the others.
        more = min(size - given[index], max(budget // 2, budget // (len(sizes) - index)))
        given[index] += more
        budget -= more
    shortened = False
    for item, size, share in zip(newest, sizes, given, strict=True):
        extra = min(size - share, budget)
        budget -= extra
        body, cut = cap_utf8(item["body"], share + extra)
        item.update(body=body, body_truncated=cut)
        shortened |= cut
    return shortened


class GmailMetadataReader:
    """One owner, one observed Gmail grant, one bounded read per instance."""

    def __init__(
        self,
        *,
        gmail: GmailReceiptsService,
        user_id: str,
        require_access: RequireAccess,
        transport: httpx.AsyncBaseTransport | None = None,
        expect_account: str | None = None,
        expose_message_links: bool = False,
        timezone_name: str = "UTC",
    ) -> None:
        self._gmail = gmail
        self._user_id = user_id
        self._require_access = require_access
        self._transport = transport
        # The account a caller's message ids were resolved in. The session fence
        # below pins the account for the duration of this read; this pins it to
        # the one the ids came from, which is a different question and the one
        # that matters when the owner reconnected a different Google account
        # between being shown a list and asking for the second thing on it.
        self._expect_account = expect_account
        self._expose_message_links = expose_message_links
        self._timezone_name = str(timezone_name or "UTC").strip() or "UTC"
        self._observation: dict[str, Any] | None = None
        self._account: str | None = None
        self._account_email: str | None = None
        self._used = False
        self._remaining = _BUDGET
        self._message_ids: list[str] = []
        self._message_labels: dict[str, list[str]] = {}
        self._message_threads: dict[str, str] = {}
        self._offered_message_ids: tuple[str, ...] = ()
        #: Nothing held every word asked for, so the emails found only share some of them.
        self.loosely_matched = False
        self._offered_thread_ids: tuple[str, ...] = ()
        #: How many emails match a search, and whether that is only the least there are.
        self._matching: tuple[int, bool] | None = None
        #: Every email a row of a ranked search stands for, and repeats that got no row.
        self._stands_for: dict[str, tuple[str, ...]] = {}
        self._repeats: tuple[str, ...] = ()
        self._left_out: tuple[tuple[str, dict[str, Any]], ...] = ()
        self._written: dict[str, Any] = {}
        self._deadline_at: float | None = None

    async def require_current(self) -> None:
        """Recheck after interpretation too; no stale content leaves the hop."""
        await self._require_access()
        row = await asyncio.to_thread(self._gmail._fetch_connection_row, user_id=self._user_id)
        if (
            self._observation is None
            or not row
            or row.get("status") != "connected"
            or row.get("revoked") is not False
            or self._gmail._refresh_observation(row) != self._observation
            or row.get("google_sub") != self._account
            or (self._expose_message_links and row.get("google_email") != self._account_email)
            or _SCOPE not in re.split(r"[\s,]+", str(row.get("scope_csv") or ""))
        ):
            raise GmailMetadataError("connection_changed")

    def observed_grant_fingerprint(self) -> str:
        """Hub-only digest of the grant used for this read; never a credential."""
        if self._observation is None or not self._account:
            raise GmailMetadataError("connection_changed")
        return self._grant_fingerprint(self._account, self._observation)

    def _grant_fingerprint(self, account: str, observation: dict[str, Any]) -> str:
        payload = json.dumps(
            [self._user_id, account, observation],
            sort_keys=True,
            default=str,
            separators=(",", ":"),
        )
        return hashlib.sha256(payload.encode()).hexdigest()

    async def current_grant_fingerprint(self) -> str:
        """Revalidation for a stateless pod receipt, without fetching OAuth tokens."""
        await self._require_access()
        row = await asyncio.to_thread(self._gmail._fetch_connection_row, user_id=self._user_id)
        if (
            not row
            or row.get("status") != "connected"
            or row.get("revoked") is not False
            or not row.get("google_sub")
            or _SCOPE not in re.split(r"[\s,]+", str(row.get("scope_csv") or ""))
        ):
            raise GmailMetadataError("connection_changed")
        return self._grant_fingerprint(row["google_sub"], self._gmail._refresh_observation(row))

    async def read(self, operation: MailOperation, arguments: dict[str, Any]) -> dict[str, Any]:
        limit, query, mailbox, message_ids = _arguments(operation, arguments)
        also_find = _also_find(arguments)
        skip = _skip_ids(arguments.get("skip_ids", ()))

        async def body(client: httpx.AsyncClient, token: str) -> dict[str, Any]:
            return await self._read(
                client, token, operation, limit, query, mailbox, message_ids, also_find, skip
            )

        return await self._session(body, reads_bodies=operation in _BODY_OPERATIONS)

    @property
    def account(self) -> str:
        """The Google account this read was served from. Empty before the read."""
        return str(self._account or "")

    def offered_message_ids(self) -> tuple[str, ...]:
        """Provider ids for the rows this read returned, in the order shown.

        Ordinal N in the result is index N-1 here, so a caller can bind "the
        second one" to a message rather than to a position that a later search
        would fill differently.

        Empty when the mapping cannot be trusted -- an operation that cannot name
        a message per row, or a length that does not match the rows. An empty map
        makes a later positional request refuse honestly; a misaligned one would
        read the wrong mail.
        """
        return self._offered_message_ids

    def left_out_messages(self) -> tuple[tuple[str, dict[str, Any]], ...]:
        """Older messages of an `every_message` thread read that did not fit, oldest first.

        Provider id and header only. Like the offered ids, they never sit in the result itself.
        """
        return self._left_out

    def message_html(self, identity: str) -> str:
        """The formatted body of a message `read_threads` just returned, for the owner's screen only.

        Kept out of the result itself, which a model may be shown.
        """
        return message_html(self._written.get(identity))

    def offered_thread_ids(self) -> tuple[str, ...]:
        """Provider thread ids aligned 1:1 with ``offered_message_ids()``."""
        return self._offered_thread_ids

    async def search_hybrid(
        self,
        *,
        intent: str = "",
        queries: Sequence[str] = (),
        mailbox: Mailbox = "anywhere",
        limit: int = 12,
        read_top_bodies: int = 3,
        max_candidates: int = 24,
        include_spam: bool = False,
        embedding_client: Any | None = None,
        pure_recency: bool | None = None,
        skip_ids: Sequence[str] = (),
    ) -> dict[str, Any]:
        """Pure-REST multi-query recall + in-RAM semantic re-rank + top-K body hydration."""
        if mailbox not in _MAILBOX_LABELS:
            raise GmailMetadataError("invalid_argument")
        if type(limit) is not int or not 1 <= limit <= MAX_HYBRID_LIMIT:
            raise GmailMetadataError("invalid_argument")
        if type(read_top_bodies) is not int or not 0 <= read_top_bodies <= MAX_BODY_MESSAGES:
            raise GmailMetadataError("invalid_argument")
        if type(max_candidates) is not int or not 1 <= max_candidates <= MAX_HYBRID_LIMIT:
            raise GmailMetadataError("invalid_argument")
        if not isinstance(intent, str) or len(intent.encode("utf-8")) > 512:
            raise GmailMetadataError("invalid_argument")
        if any(ord(char) < 32 for char in intent):
            raise GmailMetadataError("invalid_argument")
        if not isinstance(queries, Sequence) or isinstance(queries, str | bytes):
            raise GmailMetadataError("invalid_argument")
        cleaned_queries: list[str] = []
        for raw_query in queries:
            if not isinstance(raw_query, str):
                raise GmailMetadataError("invalid_argument")
            q = raw_query.strip()
            if len(q.encode("utf-8")) > 512 or any(ord(char) < 32 for char in q):
                raise GmailMetadataError("invalid_argument")
            if q and q not in cleaned_queries:
                cleaned_queries.append(q)
        if len(cleaned_queries) > _MAX_HYBRID_QUERIES:
            raise GmailMetadataError("invalid_argument")
        effective_bodies = 0 if include_spam else read_top_bodies
        skip = _skip_ids(skip_ids)

        async def body(client: httpx.AsyncClient, token: str) -> dict[str, Any]:
            return await self._search_hybrid(
                client=client,
                token=token,
                intent=intent.strip(),
                queries=tuple(cleaned_queries),
                mailbox=mailbox,
                limit=limit,
                read_top_bodies=effective_bodies,
                max_candidates=max_candidates,
                include_spam=bool(include_spam),
                embedding_client=embedding_client,
                pure_recency=pure_recency,
                skip=skip,
            )

        return await self._session(body, reads_bodies=effective_bodies > 0)

    def passed_ids(self, shown: Sequence[str]) -> list[str]:
        """The emails a ranked search is done with once these rows were shown.

        A row stands for every matching email of its conversation, and an email delivered twice has
        one row, so none of them comes back on the next page.
        """
        passed = [i for identity in shown for i in self._stands_for.get(identity, (identity,))]
        return list(dict.fromkeys([*passed, *self._repeats]))

    async def folder_counts(self, *, inbox_after: int) -> dict[str, int | None]:
        """Unread conversations in the whole Inbox, and conversations with a draft or sent mail.

        All are counted as their lists show them, one row for each conversation, so the unread
        number is the one ``conversation_page`` gives. Mail itself is never read. ``inbox_after``
        narrows nothing: it is given back because apps show no unread number without it.
        """
        if type(inbox_after) is not int or inbox_after <= 0:
            raise GmailMetadataError("invalid_argument")

        async def body(client: httpx.AsyncClient, token: str) -> dict[str, int | None]:
            async def count(label: str, field: str) -> int | None:
                counted = await self._get(
                    client, token, f"/labels/{label}", {"fields": field}, recheck=False
                )
                value = counted.get(field)
                return value if type(value) is int and value >= 0 else None

            unread, drafts, sent = await asyncio.gather(
                count("INBOX", "threadsUnread"),
                count("DRAFT", "threadsTotal"),
                count("SENT", "threadsTotal"),
            )
            if drafts is None:
                raise GmailMetadataError("retryable")
            return {"inbox": unread, "drafts": drafts, "sent": sent, "inbox_after": inbox_after}

        return await self._session(body, reads_bodies=False)

    async def mail_menu(self) -> dict[str, Any]:
        """How many conversations Receipts lists, and the owner's own labels with their counts.

        Gmail only estimates a search, so receipts are counted by their ids, up to 500; ``more``
        says there are others. A part that could not be read is ``None``, never zero or empty.
        Labels the owner hid in Gmail stay hidden.
        """

        async def body(client: httpx.AsyncClient, token: str) -> dict[str, Any]:
            async def receipts() -> dict[str, Any]:
                params = self._listing_params("receipts", "", "", MAX_CHOSEN_CONVERSATIONS)
                ids: set[str] = set()
                for _ in range(_CHOICE_PAGES):
                    listing = await self._get(client, token, "/threads", params, recheck=False)
                    ids.update(entry["id"] for entry in listing.get("threads") or [])
                    if not (after := listing.get("nextPageToken")):
                        return {"count": len(ids), "more": False}
                    if len(ids) >= MAX_CHOSEN_CONVERSATIONS:
                        break
                    params["pageToken"] = after
                return {"count": min(len(ids), MAX_CHOSEN_CONVERSATIONS), "more": True}

            async def labels() -> list[dict[str, Any]]:
                fields = "labels(id,name,type,labelListVisibility)"
                listing = await self._get(
                    client, token, "/labels", {"fields": fields}, recheck=False
                )
                own = sorted(
                    (
                        {"id": label["id"], "name": _label(label["name"], 225)[0], "count": None}
                        for label in listing.get("labels") or []
                        if label.get("type") == "user"
                        and label.get("labelListVisibility") != "labelHide"
                        and re.fullmatch(USER_LABEL_PATTERN, label["id"])
                    ),
                    key=lambda label: str(label["name"]).casefold(),
                )

                slots = asyncio.Semaphore(_FETCH_CONCURRENCY)

                async def count(label: dict[str, Any]) -> None:
                    async with slots:
                        counted = await attempt(
                            self._get(
                                client,
                                token,
                                f"/labels/{label['id']}",
                                {"fields": "threadsTotal"},
                                recheck=False,
                            )
                        )
                    value = (counted or {}).get("threadsTotal")
                    if type(value) is int and value >= 0:
                        label["count"] = value

                await asyncio.gather(*map(count, own[:_COUNTED_LABELS]))
                return own

            async def attempt(read: Awaitable[Any]) -> Any:
                try:
                    return await read
                except GmailMetadataError as exc:
                    if exc.code in _CONNECTION_ERROR_CODES:
                        raise
                except (httpx.HTTPError, KeyError, TypeError, AttributeError):
                    pass
                return None

            counted, own = await asyncio.gather(attempt(receipts()), attempt(labels()))
            if counted is None and own is None:
                raise GmailMetadataError("retryable")
            return {"receipts": counted, "labels": own}

        menu: dict[str, Any] = await self._session(body, reads_bodies=False)
        return menu

    @staticmethod
    def _listing_params(
        folder: str, query: str, filters: str, limit: int, label: str = ""
    ) -> dict[str, Any]:
        """How Gmail is asked for one list. A choice over a list asks for exactly the same mail."""
        labels = (label,) if label else _CONVERSATION_LABELS[folder]
        everywhere = bool(_ASKS_FOR_SPAM_OR_TRASH.search(query))
        params: dict[str, Any] = {
            "maxResults": limit,
            "includeSpamTrash": "true" if everywhere else "false",
            "fields": "threads(id),nextPageToken",
        }
        if labels:
            params["labelIds"] = list(labels)
        if folder == "important":
            query = f"-category:promotions {query}"
        elif folder == "receipts":
            query = f"{RECEIPTS_QUERY} {query}"
        elif folder == "all" and not query:
            query = "-in:drafts"
        if asked := f"{filters} {query}".strip():
            params["q"] = asked
        return params

    async def conversation_choice(
        self, *, folder: str, query: str = "", filters: str = "", label: str = ""
    ) -> dict[str, Any]:
        """The newest conversations of one list, up to 500, by id alone, for one change to them.

        Each is named by its newest message in the list, with whether it holds unread mail. A
        conversation found only by an unsent draft is left out: a change would reach its emails.
        """
        if (folder == "label") != bool(re.fullmatch(USER_LABEL_PATTERN, label)) or (
            folder != "label" and folder not in _CONVERSATION_LABELS
        ):
            raise GmailMetadataError("invalid_argument")
        params = self._listing_params(folder, query, filters, MAX_CHOSEN_CONVERSATIONS, label)
        params |= {
            "fields": "messages(id,threadId),nextPageToken",
            "q": f"-in:drafts {params.get('q', '')}".strip(),
        }

        async def body(client: httpx.AsyncClient, token: str) -> dict[str, Any]:
            async def newest(
                asked: dict[str, Any], most: int | None
            ) -> tuple[dict[str, str], bool]:
                """Each conversation's newest message, newest first, and whether there are more."""
                found: dict[str, str] = {}
                for _ in range(_CHOICE_PAGES):
                    listing = await self._get(
                        client,
                        token,
                        "/messages",
                        asked,
                        recheck=False,
                        empty_without_label=bool(asked.get("labelIds")),
                    )
                    for entry in listing.get("messages") or []:
                        message, thread = entry.get("id"), entry.get("threadId")
                        if not all(
                            isinstance(i, str) and _ID.fullmatch(i) for i in (message, thread)
                        ):
                            raise GmailMetadataError("invalid_response")
                        if thread not in found:
                            if len(found) == most:
                                return found, True
                            found[thread] = message
                    if not (after := listing.get("nextPageToken")):
                        return found, False
                    asked = {**asked, "pageToken": after}
                return found, True

            unread_only = {**params, "labelIds": [*params.get("labelIds", []), "UNREAD"]}
            (chosen, more), (unread, _) = await asyncio.gather(
                newest(params, MAX_CHOSEN_CONVERSATIONS), newest(unread_only, None)
            )
            return {
                "conversations": [
                    {"message_id": message, "thread_id": thread, "unread": thread in unread}
                    for thread, message in chosen.items()
                ],
                "more": more,
            }

        choice: dict[str, Any] = await self._session(body, reads_bodies=False, budget=_BODY_BUDGET)
        return choice

    async def conversation_page(
        self,
        *,
        folder: str,
        query: str = "",
        filters: str = "",
        page_token: str = "",
        limit: int = CONVERSATION_PAGE_SIZE,
        label: str = "",
    ) -> dict[str, Any]:
        """One page of conversations, ordered by the time each one shows.

        A folder describes a conversation by its newest message in that folder, as Gmail orders
        it: in the Inbox the owner's own later reply never moves or speaks for it, and in Sent
        nobody else's does. A search uses the newest message, or the newest one with the label when
        it asks for a whole label, such as drafts or Trash. ``inbox_message_id`` is the one the Inbox shows, whatever the list. ``filters`` are
        search words the caller made from checked values, never the owner's own text. ``label`` is
        the owner's own label for the ``label`` folder, told by the newest message like a search.

        ``message_id``, ``thread_id`` and ``next_page_token`` are Gmail's own: the caller seals
        them before anything leaves the agent. With the attachment filter on, only conversations
        whose row shows a file are returned. A conversation that vanished or could not be read
        is left out. A failure of the connection itself, or of every conversation, is raised.
        """
        if (
            (folder == "label") != bool(re.fullmatch(USER_LABEL_PATTERN, label))
            or (folder != "label" and folder not in _CONVERSATION_LABELS)
            or len(query) > 512
            or not 1 <= limit <= CONVERSATION_PAGE_SIZE
        ):
            raise GmailMetadataError("invalid_argument")
        everywhere = bool(_ASKS_FOR_SPAM_OR_TRASH.search(query))
        params = self._listing_params(folder, query, filters, limit, label)
        labels = _CONVERSATION_LABELS.get(folder, ())
        searched = _LABEL_SEARCHES.get(query) if folder == "all" else None
        told_by = labels[0] if labels else searched
        if not told_by and _ASKS_FOR_DRAFTS.search(query):
            told_by = "DRAFT"
        # Only a whole label has a total, and only the first page of its list asks for it.
        whole = searched or label or (labels[0] if len(labels) == 1 and not query else None)
        counted_label = None if filters or page_token else whole
        if page_token:
            params["pageToken"] = page_token

        # The filter as the caller wrote it. A person's name is always inside quotes.
        only_files = "has:attachment" in re.sub(r'"[^"]*"', "", filters).split()

        async def label_counts(client: httpx.AsyncClient, token: str) -> list[int | None]:
            if not counted_label:
                return [None, None]
            fields = ("threadsTotal", "threadsUnread")
            try:
                counted = await self._get(
                    client,
                    token,
                    f"/labels/{counted_label}",
                    {"fields": ",".join(fields)},
                    recheck=False,
                )
            except GmailMetadataError as exc:
                if exc.code in _CONNECTION_ERROR_CODES:
                    raise
                return [None, None]
            counts = [counted.get(field) for field in fields]
            if folder != "inbox":
                counts[1] = None
            return [count if type(count) is int and count >= 0 else None for count in counts]

        async def body(client: httpx.AsyncClient, token: str) -> dict[str, Any]:
            listing, (total, unread) = await asyncio.gather(
                self._get(
                    client,
                    token,
                    "/threads",
                    params,
                    empty_without_label=folder in {"important", "promotions", "label"},
                ),
                label_counts(client, token),
            )
            seen: set[str] = set()

            def new_ids(listing: dict[str, Any], most: int) -> list[str]:
                entries = listing.get("threads", [])
                if not isinstance(entries, list) or len(entries) > most:
                    raise GmailMetadataError("invalid_response")
                ids: list[str] = []
                for entry in entries:
                    identity = entry.get("id") if isinstance(entry, dict) else None
                    if not isinstance(identity, str) or not _ID.fullmatch(identity):
                        raise GmailMetadataError("invalid_response")
                    if identity not in seen:
                        seen.add(identity)
                        ids.append(identity)
                return ids

            unread_codes: list[str] = []
            read_any = False

            async def fetch(identity: str) -> dict[str, Any]:
                request: dict[str, Any] = {"format": "full", "fields": _CONVERSATION_FIELDS}
                if lean := self._remaining < _CONVERSATION_LEAN_BELOW:
                    request |= {"format": "metadata", "metadataHeaders": _HEADERS}
                try:
                    thread = await self._get(
                        client,
                        token,
                        f"/threads/{identity}",
                        request,
                        recheck=False,
                        max_attempts=3,
                    )
                    item = self._conversation(
                        identity, thread, everywhere=everywhere, told_by=told_by
                    )
                    if lean and only_files:
                        # Its parts were not read, so Gmail's own word that it has a file stands.
                        item["has_attachment"] = True
                    if lean:
                        item.pop("recipients", None)  # Who it is to was not read.
                    return item
                except GmailMetadataError as exc:
                    if exc.code in _CONNECTION_ERROR_CODES:
                        raise
                    unread_codes.append(exc.code)
                except httpx.HTTPError:
                    unread_codes.append("retryable")
                return {}

            await self.require_current()
            conversations: list[dict[str, Any]] = []
            ids = new_ids(listing, limit)
            for refills_left in range(_FILE_REFILLS, -1, -1):
                found = await in_listing_order(
                    ids, fetch, concurrency=_CONVERSATION_FETCH_CONCURRENCY
                )
                read_any = read_any or any(found)
                conversations += [
                    item for item in found if item and (item["has_attachment"] or not only_files)
                ]
                missing = limit - len(conversations)
                time_left = (self._deadline_at or 0) - asyncio.get_running_loop().time()
                if (
                    not (only_files and missing and refills_left and listing.get("nextPageToken"))
                    or time_left < _DEADLINE / 2
                    or self._remaining < _CONVERSATION_LEAN_BELOW
                ):
                    break
                # Exactly as many as are missing, so Gmail's next position stays the page's own.
                try:
                    more = await self._get(
                        client,
                        token,
                        "/threads",
                        {**params, "maxResults": missing, "pageToken": listing["nextPageToken"]},
                    )
                    ids = new_ids(more, missing)
                except (GmailMetadataError, httpx.HTTPError) as exc:
                    if getattr(exc, "code", None) in _CONNECTION_ERROR_CODES:
                        raise
                    break  # What was read stands, and the next page goes on from here.
                listing = more
            await self.require_current()
            # Gmail orders by the message that matched, which is not always the one shown.
            conversations.sort(key=lambda item: item["received_at"] or "", reverse=True)
            if not read_any and any(code != "source_changed" for code in unread_codes):
                # Nothing could be read. That is a failure, never an empty folder.
                raise GmailMetadataError("retryable")
            token_after = listing.get("nextPageToken")
            return {
                "conversations": conversations,
                "next_page_token": token_after if isinstance(token_after, str) else "",
                "total": total,
                "unread": unread,
                "unread_count": len(unread_codes),
            }

        page: dict[str, Any] = await self._session(
            body, reads_bodies=False, budget=_CONVERSATION_BUDGET
        )
        return page

    def _conversation(
        self, identity: str, thread: dict[str, Any], *, everywhere: bool, told_by: str | None
    ) -> dict[str, Any]:
        messages = thread.get("messages")
        if thread.get("id") != identity or not isinstance(messages, list) or not messages:
            raise GmailMetadataError("invalid_response")
        for message in messages:
            _validate_message(message, max_headers=400)
        # What the owner sees in this conversation: not their unsent draft, and not a message
        # they already put in Trash, unless that is all there is or they searched for it.
        hidden = {"DRAFT"} if everywhere else {"DRAFT", "TRASH", "SPAM"}
        hidden -= {told_by}
        shown = [m for m in messages if not hidden & set(m.get("labelIds", []))] or messages

        def sent_at(message: dict[str, Any]) -> int:
            return int(message.get("internalDate") or 0)

        def newest_with(label: str | None) -> dict[str, Any] | None:
            return max(
                (m for m in shown if label in m.get("labelIds", [])), key=sent_at, default=None
            )

        in_inbox = newest_with("INBOX")
        newest = newest_with(told_by) or max(shown, key=sent_at)
        for message in (newest, in_inbox or newest):
            if not isinstance(message.get("id"), str) or not _ID.fullmatch(message["id"]):
                raise GmailMetadataError("invalid_response")
        labels = {label for message in shown for label in message.get("labelIds", [])}
        item = self._message_item(newest, "inbox", include_snippet=True)
        draft = "DRAFT" in newest.get("labelIds", [])
        return {
            "message_id": newest["id"],
            "inbox_message_id": in_inbox["id"] if in_inbox else None,
            "thread_id": identity,
            "subject": _label(item["subject"], 320)[0],
            "sender": _label(item["sender"], 160)[0],
            "sender_address": item.get("sender_email"),
            # Who the owner wrote to. Mail they received is told by its sender.
            "to": _label(item["recipient"], 160)[0]
            if {"SENT", "DRAFT"} & set(newest.get("labelIds", [])) and item.get("recipient")
            else None,
            "preview": item.get("snippet", ""),
            "received_at": item["received_at"],
            "unread": "UNREAD" in labels,
            "starred": "STARRED" in labels,
            "has_attachment": any(_carries_a_file(message["payload"]) for message in shown),
            "message_count": len(_in_view(messages, newest)),
            # The message this row shows is the owner's own unsent draft.
            "draft": draft,
            **({"recipients": _same_people(newest)} if draft else {}),
        }

    async def conversations_of(
        self, message_ids: Sequence[str], *, with_labels: bool = False
    ) -> dict[str, dict[str, Any]]:
        """The conversation each message belongs to, for a change to the whole conversation.

        A message that is gone or unreadable is left out, so the rest can still be changed.
        ``with_labels`` also reads the labels each of its messages has now.
        """
        wanted = list(dict.fromkeys(message_ids))
        if not 1 <= len(wanted) <= CONVERSATION_PAGE_SIZE or any(
            not isinstance(value, str) or not _ID.fullmatch(value) for value in wanted
        ):
            raise GmailMetadataError("invalid_argument")

        async def body(client: httpx.AsyncClient, token: str) -> dict[str, dict[str, Any]]:
            async def fetch(identity: str) -> dict[str, Any]:
                try:
                    message = await self._get(
                        client,
                        token,
                        f"/messages/{identity}",
                        {"format": "minimal", "fields": "id,threadId"},
                        recheck=False,
                    )
                    thread_id = message.get("threadId")
                    if (
                        message.get("id") != identity
                        or not isinstance(thread_id, str)
                        or not _ID.fullmatch(thread_id)
                    ):
                        raise GmailMetadataError("invalid_response")
                    found: dict[str, Any] = {"message_id": identity, "thread_id": thread_id}
                    if with_labels:
                        thread = await self._get(
                            client,
                            token,
                            f"/threads/{thread_id}",
                            {"format": "minimal", "fields": "id,messages(id,labelIds)"},
                            recheck=False,
                        )
                        found["labels"] = {
                            entry["id"]: list(entry.get("labelIds") or [])
                            for entry in thread.get("messages") or []
                            if isinstance(entry, dict) and _ID.fullmatch(str(entry.get("id")))
                        }
                    return found
                except GmailMetadataError as exc:
                    if exc.code in _CONNECTION_ERROR_CODES:
                        raise
                except httpx.HTTPError:
                    pass
                return {}

            await self.require_current()
            found = await in_listing_order(
                wanted, fetch, concurrency=_CONVERSATION_FETCH_CONCURRENCY
            )
            await self.require_current()
            return {item["message_id"]: item for item in found if item}

        resolved: dict[str, dict[str, Any]] = await self._session(body, reads_bodies=False)
        return resolved

    async def conversation_rows(self, thread_ids: Sequence[str]) -> list[dict[str, Any]]:
        """One row, as in the Inbox, for each of these conversations. One that is gone is left out."""
        wanted = list(dict.fromkeys(thread_ids))
        if not 1 <= len(wanted) <= CONVERSATION_PAGE_SIZE or any(
            not isinstance(value, str) or not _ID.fullmatch(value) for value in wanted
        ):
            raise GmailMetadataError("invalid_argument")

        async def body(client: httpx.AsyncClient, token: str) -> list[dict[str, Any]]:
            async def fetch(identity: str) -> dict[str, Any]:
                try:
                    thread = await self._get(
                        client,
                        token,
                        f"/threads/{identity}",
                        {
                            "format": "metadata",
                            "metadataHeaders": _HEADERS,
                            "fields": f"id,messages({_FIELDS})",
                        },
                        recheck=False,
                    )
                    return self._conversation(identity, thread, everywhere=False, told_by=None)
                except GmailMetadataError as exc:
                    if exc.code in _CONNECTION_ERROR_CODES:
                        raise
                except httpx.HTTPError:
                    pass
                return {}

            await self.require_current()
            found = await in_listing_order(
                wanted, fetch, concurrency=_CONVERSATION_FETCH_CONCURRENCY
            )
            await self.require_current()
            return [row for row in found if row]

        rows: list[dict[str, Any]] = await self._session(
            body, reads_bodies=False, budget=_CONVERSATION_BUDGET
        )
        return rows

    async def recent_from_people(
        self, query: str, *, automated: Callable[[dict[str, str], str | None, str | None], object]
    ) -> dict[str, Any]:
        """The newest Inbox mail that ``automated`` does not tell apart as sent by a machine.

        Three times as many are listed as are wanted, and read only until the page is full.
        """
        wanted = 12

        async def body(client: httpx.AsyncClient, token: str) -> dict[str, Any]:
            ids, _ = await self._listing(client, token, "search_inbox", wanted * 3, query, "inbox")

            async def fetch(identity: str) -> dict[str, Any]:
                message = await self._get(
                    client,
                    token,
                    f"/messages/{identity}",
                    {
                        "format": "metadata",
                        "metadataHeaders": _HEADERS + _MACHINE_HEADERS,
                        "fields": _FIELDS,
                    },
                    recheck=False,
                )
                if message.get("id") != identity:
                    raise GmailMetadataError("invalid_response")
                _validate_message(message)
                return message

            kept: list[dict[str, Any]] = []
            await self.require_current()
            for start in range(0, len(ids), wanted):
                for message in await in_listing_order(ids[start : start + wanted], fetch):
                    headers = self._gmail._extract_headers(message)
                    _, address = self._gmail._parse_from_header(headers.get("from", ""))
                    category = next(
                        (
                            label.removeprefix("CATEGORY_").lower()
                            for label in message.get("labelIds", [])
                            if label.startswith("CATEGORY_") and label != "CATEGORY_PERSONAL"
                        ),
                        None,
                    )
                    if not automated(headers, category, address):
                        kept.append(message)
                if len(kept) >= wanted:
                    break
            await self.require_current()
            kept = kept[:wanted]
            groups: dict[str, str] = {}
            rows = []
            for message in kept:
                item = self._message_item(message, "inbox")
                thread = str(message.get("threadId") or "")
                rows.append(
                    {
                        "subject": _label(item["subject"], 320)[0],
                        "sender": _label(item["sender"], 160)[0],
                        "received_at": item["received_at"],
                        **(
                            {"thread_ref": groups.setdefault(thread, f"thread:{len(groups) + 1}")}
                            if thread
                            else {}
                        ),
                    }
                )
            self._offered_message_ids = tuple(message["id"] for message in kept)
            return {"untrusted_external_content": rows}

        page: dict[str, Any] = await self._session(body, reads_bodies=False)
        return page

    async def whole_messages(
        self, query: str, *, skip: Container[str], limit: int
    ) -> tuple[list[dict[str, Any]], list[str], int, bool]:
        """The newest messages a search finds that the caller has not read yet, whole, for rules only.

        Returns the messages, every id the search listed, how many are still to be read, and whether
        the list is complete. A message that could not be read now is still to be read.
        """

        async def body(
            client: httpx.AsyncClient, token: str
        ) -> tuple[list[dict[str, Any]], list[str], int, bool]:
            listed: list[str] = []
            params: dict[str, Any] = {
                "q": query,
                "maxResults": 100,
                "includeSpamTrash": "false",
                "fields": "messages(id),nextPageToken",
            }
            for _ in range(_WHOLE_PAGES):
                listing = await self._get(client, token, "/messages", params, recheck=False)
                entries = listing.get("messages", [])
                ids = [e.get("id") for e in entries if isinstance(e, dict)]
                known = [i for i in ids if isinstance(i, str) and _ID.fullmatch(i)]
                if len(known) != len(entries):
                    raise GmailMetadataError("invalid_response")
                listed.extend(known)
                following = listing.get("nextPageToken")
                if not isinstance(following, str) or not following:
                    params = {}
                    break
                params["pageToken"] = following
            wanted = [identity for identity in dict.fromkeys(listed) if identity not in skip]
            failed = 0

            async def fetch(identity: str) -> dict[str, Any]:
                nonlocal failed
                try:
                    message = await self._get(
                        client,
                        token,
                        f"/messages/{identity}",
                        {"format": "full", "fields": _FULL_FIELDS},
                        recheck=False,
                    )
                    _validate_message(message, max_headers=400)
                    return message if message.get("id") == identity else {}
                except GmailMetadataError as exc:
                    if exc.code in _CONNECTION_ERROR_CODES:
                        raise
                    failed += exc.code != "source_changed"  # Gone since it was listed.
                except httpx.HTTPError:
                    failed += 1
                return {}

            found = await in_listing_order(
                wanted[:limit], fetch, concurrency=_CONVERSATION_FETCH_CONCURRENCY
            )
            messages = [message for message in found if message]
            if failed and not messages:
                raise GmailMetadataError("retryable")
            return messages, listed, len(wanted[limit:]) + failed, not params

        whole: tuple[list[dict[str, Any]], list[str], int, bool] = await self._session(
            body, reads_bodies=False, budget=_MULTIPAGE_SCAN_BUDGET, deadline=_WHOLE_DEADLINE
        )
        return whole

    async def mailbox_counts(self) -> dict[str, Any]:
        """Exact unread counts (total, inbox, and today in the owner's timezone)."""
        from datetime import datetime, timezone
        from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

        try:
            tz = ZoneInfo(self._timezone_name or "UTC")
        except ZoneInfoNotFoundError:
            tz = timezone.utc
        now_local = datetime.now(tz)
        midnight_epoch = int(
            now_local.replace(hour=0, minute=0, second=0, microsecond=0).timestamp()
        )

        async def body(client: httpx.AsyncClient, token: str) -> dict[str, Any]:
            unread_label, inbox_label, today_listing = await asyncio.gather(
                self._get(client, token, "/labels/UNREAD", {}, recheck=False),
                self._get(client, token, "/labels/INBOX", {}, recheck=False),
                self._get(
                    client,
                    token,
                    "/messages",
                    {
                        "q": f"is:unread after:{midnight_epoch}",
                        "maxResults": 100,
                        "includeSpamTrash": "false",
                        "fields": "messages(id),resultSizeEstimate,nextPageToken",
                    },
                    recheck=False,
                ),
            )
            today_entries = today_listing.get("messages")
            today_count = len(today_entries) if isinstance(today_entries, list) else 0
            today_exact = not bool(today_listing.get("nextPageToken"))
            return {
                "status": "ok",
                "total_unread_messages": int(unread_label.get("messagesUnread") or 0),
                "total_unread_threads": int(unread_label.get("threadsUnread") or 0),
                "inbox_unread_messages": int(inbox_label.get("messagesUnread") or 0),
                "inbox_unread_threads": int(inbox_label.get("threadsUnread") or 0),
                "today_unread_count": today_count,
                "today_unread_exact": today_exact,
                "timezone": self._timezone_name or "UTC",
            }

        return await self._session(body, reads_bodies=False)

    async def read_threads(
        self,
        *,
        message_ids: Sequence[str] = (),
        thread_ids: Sequence[str] = (),
        mailbox: Mailbox = "anywhere",
        whole_thread: bool = True,
        include_headers: bool = False,
        every_message: bool = False,
        long_thread: bool = False,
    ) -> dict[str, Any]:
        """Read full chronological threads or specific messages by server-minted IDs.

        ``every_message`` is for the owner reading their own conversation: a message whose text
        cannot be decoded keeps its place, marked ``unreadable``, instead of failing the read, and
        `left_out_messages` names the older ones that did not fit. Drafts and mail in Trash or Spam
        are left out as in the list.

        ``long_thread`` is for chat: up to 40 messages, each without the earlier mail it quotes.
        """
        if mailbox not in _MAILBOX_LABELS:
            raise GmailMetadataError("invalid_argument")
        if bool(message_ids) == bool(thread_ids):
            raise GmailMetadataError("invalid_argument")
        raw_ids = tuple(thread_ids) if thread_ids else tuple(message_ids)
        if (
            not 1 <= len(raw_ids) <= MAX_BODY_MESSAGES
            or any(not isinstance(v, str) or not _ID.fullmatch(v) for v in raw_ids)
            or len(set(raw_ids)) != len(raw_ids)
        ):
            raise GmailMetadataError("invalid_argument")

        async def body(client: httpx.AsyncClient, token: str) -> dict[str, Any]:
            return await self._read_threads(
                client=client,
                token=token,
                raw_ids=raw_ids,
                by_thread_id=bool(thread_ids),
                mailbox=mailbox,
                whole_thread=whole_thread,
                include_headers=include_headers,
                every_message=every_message,
                long_thread=long_thread,
            )

        return await self._session(body, reads_bodies=True)

    async def scan_messages_multipage(
        self,
        *,
        query: str,
        mailbox: Mailbox = "anywhere",
        max_pages: int = 6,
        max_messages: int = 250,
        hydrate_selector: Callable[[dict[str, Any]], bool] | None = None,
        max_body_hydrations: int = 35,
        include_spam_trash: bool = False,
    ) -> dict[str, Any]:
        """Auto-paginating multi-page REST scanner with resilient backoff retries.

        Loops ``nextPageToken`` up to ``max_pages`` / ``max_messages`` inside a
        single fenced session, fetches metadata + snippet + attachment summaries
        concurrently with per-message error tolerance, and selectively hydrates
        full bodies for matched receipt/invoice candidates.
        """
        if mailbox not in _MAILBOX_LABELS:
            raise GmailMetadataError("invalid_argument")
        if not isinstance(query, str) or len(query.encode("utf-8")) > 1024:
            raise GmailMetadataError("invalid_argument")
        if any(ord(char) < 32 for char in query):
            raise GmailMetadataError("invalid_argument")
        bounded_pages = max(1, min(int(max_pages), 8))
        bounded_messages = max(1, min(int(max_messages), 300))
        bounded_hydrations = max(0, min(int(max_body_hydrations), 120))

        async def body(client: httpx.AsyncClient, token: str) -> dict[str, Any]:
            label = _MAILBOX_LABELS[mailbox]
            collected_ids: list[str] = []
            collected_tids: dict[str, str] = {}
            seen_ids: set[str] = set()
            page_token: str | None = None
            pages_scanned = 0
            estimated_total: int | None = None
            has_more_pages = False

            while pages_scanned < bounded_pages and len(collected_ids) < bounded_messages:
                remaining = bounded_messages - len(collected_ids)
                params: dict[str, Any] = {
                    "maxResults": min(100, remaining),
                    "includeSpamTrash": "true" if include_spam_trash else "false",
                    "fields": "messages(id,threadId),nextPageToken,resultSizeEstimate",
                }
                if label is not None:
                    params["labelIds"] = label
                if query.strip():
                    params["q"] = query.strip()
                if page_token:
                    params["pageToken"] = page_token
                listing = await self._get(
                    client, token, "/messages", params, recheck=False, max_attempts=3
                )
                pages_scanned += 1
                if estimated_total is None and isinstance(listing.get("resultSizeEstimate"), int):
                    estimated_total = max(0, listing["resultSizeEstimate"])
                entries = listing.get("messages") or []
                if not isinstance(entries, list):
                    raise GmailMetadataError("invalid_response")
                for entry in entries:
                    if not isinstance(entry, dict):
                        continue
                    mid = entry.get("id")
                    tid = entry.get("threadId")
                    if not isinstance(mid, str) or not _ID.fullmatch(mid) or mid in seen_ids:
                        continue
                    seen_ids.add(mid)
                    collected_ids.append(mid)
                    if isinstance(tid, str) and _ID.fullmatch(tid):
                        collected_tids[mid] = tid
                next_tok = listing.get("nextPageToken")
                if isinstance(next_tok, str) and next_tok.strip():
                    page_token = next_tok.strip()
                else:
                    page_token = None
                    break
            has_more_pages = bool(page_token)

            if not collected_ids:
                self._offered_message_ids = ()
                self._offered_thread_ids = ()
                return {
                    "status": "ok",
                    "messages": [],
                    "pages_scanned": pages_scanned,
                    "listed_count": 0,
                    "loaded_count": 0,
                    "failed_count": 0,
                    "estimated_total": estimated_total or 0,
                    "all_matches_scanned": not has_more_pages,
                    "has_more_pages": has_more_pages,
                    "bodies_hydrated": 0,
                }

            meta_params = {
                "format": "full",
                "fields": _SCAN_META_FIELDS,
            }
            semaphore = asyncio.Semaphore(12)
            failed_count = 0

            async def fetch_scan_meta(identity: str) -> tuple[str, dict[str, Any] | None]:
                nonlocal failed_count
                async with semaphore:
                    try:
                        payload = await self._get(
                            client,
                            token,
                            f"/messages/{identity}",
                            meta_params,
                            recheck=False,
                            max_attempts=3,
                        )
                        if payload.get("id") != identity or not isinstance(
                            payload.get("payload"), dict
                        ):
                            failed_count += 1
                            return identity, None
                        return identity, payload
                    except GmailMetadataError as exc:
                        if exc.code in {
                            "connect_required",
                            "reconnect_required",
                            "connection_changed",
                            "permission_denied",
                        }:
                            raise
                        failed_count += 1
                        return identity, None

            await self.require_current()
            fetched_pairs = await asyncio.gather(*(fetch_scan_meta(mid) for mid in collected_ids))
            await self.require_current()

            loaded_items: list[dict[str, Any]] = []
            loaded_msg_ids: list[str] = []
            loaded_thread_ids: list[str] = []
            for identity, payload in fetched_pairs:
                if payload is None:
                    continue
                item = self._message_item(payload, mailbox, include_snippet=True)
                details = _extract_attachment_details(payload.get("payload"))
                if details:
                    item["attachments"] = _public_attachment_details(details)
                size_est = payload.get("sizeEstimate")
                if isinstance(size_est, int) and size_est >= 0:
                    item["size_bytes"] = size_est
                headers_map = self._gmail._extract_headers(payload)
                if headers_map.get("list-unsubscribe"):
                    item["has_list_unsubscribe"] = True
                loaded_items.append(item)
                loaded_msg_ids.append(identity)
                loaded_thread_ids.append(
                    str(payload.get("threadId") or collected_tids.get(identity) or identity)
                )

            # Selective full-body hydration for receipt/invoice candidates that need deeper text
            bodies_hydrated = 0
            if hydrate_selector is not None and bounded_hydrations > 0 and loaded_items:
                hydrate_indices = [
                    idx for idx, item in enumerate(loaded_items) if hydrate_selector(item)
                ][:bounded_hydrations]
                if hydrate_indices:
                    full_params = {"format": "full", "fields": _FULL_FIELDS}
                    body_sem = asyncio.Semaphore(8)

                    async def fetch_body(idx: int) -> tuple[int, str | None, list[dict[str, str]]]:
                        mid = loaded_msg_ids[idx]
                        async with body_sem:
                            try:
                                full_payload = await self._get(
                                    client,
                                    token,
                                    f"/messages/{mid}",
                                    full_params,
                                    recheck=False,
                                    max_attempts=3,
                                )
                                if full_payload.get("id") != mid:
                                    return idx, None, []
                                _validate_message(full_payload, max_headers=400)
                                links: list[dict[str, str]] = []
                                if self._expose_message_links:
                                    text, links = message_text_with_links(full_payload["payload"])
                                    links = _merge_plain_body_links(text, links)
                                else:
                                    text = message_text(full_payload["payload"])
                                capped, _ = cap_utf8(text, 6000)
                                return idx, capped, links
                            except (GmailMetadataError, MessageTextError):
                                return idx, None, []

                    await self.require_current()
                    body_results = await asyncio.gather(*(fetch_body(i) for i in hydrate_indices))
                    await self.require_current()
                    for idx, text, links in body_results:
                        if text:
                            loaded_items[idx]["body"] = text
                            if links:
                                loaded_items[idx]["extracted_links"] = links
                            bodies_hydrated += 1

            # Offer up to top 25 scanned message IDs so follow-up "read #2" / "forward #3" works
            offer_ids = tuple(loaded_msg_ids[:25])
            offer_tids = tuple(loaded_thread_ids[:25])
            self._offered_message_ids = offer_ids
            self._offered_thread_ids = offer_tids
            return {
                "status": "ok",
                "messages": loaded_items,
                "message_ids": loaded_msg_ids,
                "thread_ids": loaded_thread_ids,
                "pages_scanned": pages_scanned,
                "listed_count": len(collected_ids),
                "loaded_count": len(loaded_items),
                "failed_count": failed_count,
                "estimated_total": max(estimated_total or 0, len(collected_ids)),
                "all_matches_scanned": not has_more_pages and failed_count == 0,
                "has_more_pages": has_more_pages,
                "bodies_hydrated": bodies_hydrated,
            }

        return await self._session(
            body,
            reads_bodies=True,
            budget=_MULTIPAGE_SCAN_BUDGET,
            deadline=_MULTIPAGE_SCAN_DEADLINE,
        )

    async def get_attachment_bytes(
        self,
        *,
        message_id: str,
        filename: str = "",
        attachment_index: int = 1,
    ) -> dict[str, Any]:
        """Download one bounded PDF/CSV attachment by verified server-side message ID."""
        if not isinstance(message_id, str) or not _ID.fullmatch(message_id):
            raise GmailMetadataError("invalid_argument")

        async def body(client: httpx.AsyncClient, token: str) -> dict[str, Any]:
            msg_payload = await self._get(
                client,
                token,
                f"/messages/{message_id}",
                {"format": "full", "fields": _FULL_FIELDS},
                max_attempts=2,
            )
            if msg_payload.get("id") != message_id:
                raise GmailMetadataError("invalid_response")
            details = _extract_attachment_details(msg_payload.get("payload"))
            if not details:
                return {
                    "status": "no_attachments",
                    "attachments": [],
                    "message": "This email has no file attachments.",
                }

            wanted_name = str(filename or "").strip().casefold()
            target: dict[str, Any] | None = None
            if wanted_name:
                target = next(
                    (d for d in details if d["filename"].casefold() == wanted_name),
                    None,
                )
                if target is None:
                    target = next(
                        (d for d in details if wanted_name in d["filename"].casefold()),
                        None,
                    )
            elif 1 <= attachment_index <= len(details):
                target = details[attachment_index - 1]
            if target is None or not target.get("attachment_id"):
                return {
                    "status": "attachment_not_found",
                    "attachments": _public_attachment_details(details),
                    "message": (
                        "That attachment was not found on this email. "
                        "Choose one of the listed attachments."
                    ),
                }

            att_id = str(target["attachment_id"])
            if not re.fullmatch(r"[A-Za-z0-9_-]{1,512}", att_id):
                raise GmailMetadataError("invalid_response")
            blob = await self._get(
                client,
                token,
                f"/messages/{message_id}/attachments/{att_id}",
                {},
                max_attempts=2,
            )
            raw_b64 = blob.get("data")
            if not isinstance(raw_b64, str) or not raw_b64:
                raise GmailMetadataError("invalid_response")
            if len(raw_b64) > ((_MAX_ATTACHMENT_DOWNLOAD_BYTES + 2) // 3) * 4 + 16:
                raise GmailMetadataError("response_too_large")
            try:
                content = base64.b64decode(
                    raw_b64 + "=" * (-len(raw_b64) % 4), altchars=b"-_", validate=True
                )
            except (binascii.Error, ValueError):
                raise GmailMetadataError("invalid_response") from None
            if len(content) > _MAX_ATTACHMENT_DOWNLOAD_BYTES:
                raise GmailMetadataError("response_too_large")
            return {
                "status": "ok",
                "filename": target["filename"],
                "mime_type": target["mime_type"],
                "size_bytes": len(content),
                "content": content,
                "attachments": _public_attachment_details(details),
            }

        return await self._session(
            body, reads_bodies=True, budget=_MULTIPAGE_SCAN_BUDGET, deadline=25.0
        )

    async def get_profile_and_history(
        self,
        *,
        start_history_id: str | None = None,
        max_results: int = 50,
        label_id: str | None = None,
    ) -> dict[str, Any]:
        """Fetch live Gmail profile (historyId, totals) and optional incremental history."""
        if start_history_id is not None and not re.fullmatch(r"\d{1,30}", str(start_history_id)):
            raise GmailMetadataError("invalid_argument")
        bounded_limit = max(1, min(int(max_results), 100))

        async def body(client: httpx.AsyncClient, token: str) -> dict[str, Any]:
            profile = await self._get(client, token, "/profile", {}, max_attempts=2)
            out: dict[str, Any] = {
                "status": "ok",
                "email_address": profile.get("emailAddress"),
                "messages_total": profile.get("messagesTotal"),
                "threads_total": profile.get("threadsTotal"),
                "history_id": str(profile.get("historyId") or ""),
            }
            if start_history_id:
                params: dict[str, Any] = {
                    "startHistoryId": str(start_history_id),
                    "maxResults": bounded_limit,
                }
                if label_id:
                    params["labelId"] = label_id
                try:
                    hist = await self._get(client, token, "/history", params, max_attempts=2)
                except GmailMetadataError as exc:
                    if exc.code == "source_changed":
                        out["history_expired"] = True
                        out["changes"] = {
                            "messages_added": 0,
                            "messages_deleted": 0,
                            "labels_added": 0,
                            "labels_removed": 0,
                        }
                        return out
                    raise
                records = hist.get("history") or []
                added, deleted, labels_added, labels_removed = 0, 0, 0, 0
                recent_added_ids: list[str] = []
                label_events: list[dict[str, Any]] = []
                for row in records:
                    if not isinstance(row, dict):
                        continue
                    for entry in row.get("messagesAdded") or []:
                        added += 1
                        mid = (entry.get("message") or {}).get("id")
                        if isinstance(mid, str) and len(recent_added_ids) < 15:
                            recent_added_ids.append(mid)
                    deleted += len(row.get("messagesDeleted") or [])
                    for entry in row.get("labelsAdded") or []:
                        labels_added += 1
                        if len(label_events) < 15:
                            label_events.append(
                                {"change": "added", "labels": entry.get("labelIds") or []}
                            )
                    for entry in row.get("labelsRemoved") or []:
                        labels_removed += 1
                        if len(label_events) < 15:
                            label_events.append(
                                {"change": "removed", "labels": entry.get("labelIds") or []}
                            )
                out["history_expired"] = False
                out["start_history_id"] = str(start_history_id)
                out["latest_history_id"] = str(hist.get("historyId") or out["history_id"])
                out["has_more_history"] = bool(hist.get("nextPageToken"))
                out["changes"] = {
                    "messages_added": added,
                    "messages_deleted": deleted,
                    "labels_added": labels_added,
                    "labels_removed": labels_removed,
                    "label_events_sample": label_events,
                }
                # Fetch safe metadata for up to 10 newly added messages (no raw IDs leaked)
                if recent_added_ids:
                    meta_req = {
                        "format": "metadata",
                        "metadataHeaders": _HEADERS,
                        "fields": _FIELDS,
                    }
                    new_msgs: list[dict[str, Any]] = []
                    for mid in recent_added_ids[:10]:
                        try:
                            p = await self._get(
                                client, token, f"/messages/{mid}", meta_req, recheck=False
                            )
                            new_msgs.append(self._message_item(p, "anywhere"))
                        except GmailMetadataError:
                            continue
                    out["new_messages_sample"] = new_msgs
            return out

        return await self._session(body, reads_bodies=False, budget=_BODY_BUDGET, deadline=25.0)

    async def get_send_as_display_name(self, address: str) -> str | None:
        """The display name Gmail itself holds for this mailbox's own sending address.

        Read from `users.settings.sendAs`, which the read-only Gmail grant already allows. Only the
        entry for exactly this address counts; nothing is inferred from the address or from mail.
        """
        wanted = str(address or "").strip().casefold()
        if not wanted:
            return None

        async def body(client: httpx.AsyncClient, token: str) -> str | None:
            data = await self._get(
                client,
                token,
                "/settings/sendAs",
                {"fields": "sendAs(sendAsEmail,displayName)"},
                recheck=False,
                max_attempts=2,
            )
            for row in data.get("sendAs") or []:
                if (
                    isinstance(row, dict)
                    and str(row.get("sendAsEmail") or "").strip().casefold() == wanted
                ):
                    name = row.get("displayName")
                    return name.strip() if isinstance(name, str) and name.strip() else None
            return None

        return await self._session(body, reads_bodies=False, budget=_BODY_BUDGET, deadline=8.0)

    async def whole_conversations(
        self, message_ids: Sequence[str], thread_ids: Mapping[str, str]
    ) -> dict[str, list[str]]:
        """Every email in the conversations of these server-offered emails, with its labels.

        ``thread_ids`` are the conversations already known, by email. The rest are looked up. It
        raises when one cannot be read, so part of a conversation is never taken for all of it.
        """
        wanted = list(dict.fromkeys(message_ids))
        if not wanted or any(
            not isinstance(v, str) or not _ID.fullmatch(v) for v in (*wanted, *thread_ids.values())
        ):
            raise GmailMetadataError("invalid_argument")

        async def body(client: httpx.AsyncClient, token: str) -> dict[str, list[str]]:
            async def read(path: str, fields: str) -> dict[str, Any]:
                request = {"format": "minimal", "fields": fields}
                return await self._get(client, token, path, request, recheck=False)

            await self.require_current()
            threads = dict(thread_ids)
            unknown = [identity for identity in wanted if identity not in threads]
            for identity, found in zip(
                unknown,
                await in_listing_order(unknown, lambda i: read(f"/messages/{i}", "id,threadId")),
                strict=True,
            ):
                threads[identity] = str(found.get("threadId") or "")
                if found.get("id") != identity or not _ID.fullmatch(threads[identity]):
                    raise GmailMetadataError("invalid_response")
            labels: dict[str, list[str]] = {}
            for payload in await in_listing_order(
                list(dict.fromkeys(threads[identity] for identity in wanted)),
                lambda tid: read(f"/threads/{tid}", "id,messages(id,labelIds)"),
            ):
                for message in payload.get("messages") or []:
                    labels[str(message.get("id") or "")] = list(message.get("labelIds") or [])
            await self.require_current()
            if not set(wanted) <= labels.keys() or not all(map(_ID.fullmatch, labels)):
                raise GmailMetadataError("invalid_response")
            return labels

        result: dict[str, list[str]] = await self._session(body, reads_bodies=False)
        return result

    async def resolve_targets_by_ids(
        self,
        message_ids: Sequence[str],
        *,
        mailbox: Mailbox = "anywhere",
        label_name: str | None = None,
    ) -> MailboxTargets:
        """Resolve exact server-offered message IDs into a reviewed metadata preview.

        IDs must come from server-minted ``STATE_MAIL_READ_OFFER``, never from a
        model argument. The session fence pins ``expect_account`` so an account
        switch refuses cleanly.
        """
        if mailbox not in _MAILBOX_LABELS:
            raise GmailMetadataError("invalid_argument")
        raw_ids = tuple(message_ids)
        if (
            not 1 <= len(raw_ids) <= 25
            or any(not isinstance(v, str) or not _ID.fullmatch(v) for v in raw_ids)
            or len(set(raw_ids)) != len(raw_ids)
        ):
            raise GmailMetadataError("invalid_argument")
        if label_name is not None and (
            not isinstance(label_name, str)
            or not label_name.strip()
            or len(label_name) > 225
            or any(ord(char) < 32 for char in label_name)
        ):
            raise GmailMetadataError("invalid_argument")

        async def body(client: httpx.AsyncClient, token: str) -> tuple[dict[str, Any], str | None]:
            label_id = (
                await self._label_id(client, token, label_name.strip()) if label_name else None
            )
            request = {
                "format": "metadata",
                "metadataHeaders": _HEADERS + (["To"] if mailbox == "sent" else []),
                "fields": _FIELDS,
            }

            async def fetch(identity: str) -> dict[str, Any]:
                payload = await self._get(
                    client, token, f"/messages/{identity}", request, recheck=False
                )
                if payload.get("id") != identity:
                    raise GmailMetadataError("invalid_response")
                _validate_message(payload, max_headers=16)
                self._message_labels[identity] = list(payload.get("labelIds") or [])
                return payload

            await self.require_current()
            payloads = await in_listing_order(list(raw_ids), fetch)
            await self.require_current()
            if mailbox == "inbox" and any(
                "INBOX" not in (entry.get("labelIds") or []) for entry in payloads
            ):
                raise GmailMetadataError("source_changed")
            raw_items = [self._message_item(payload, mailbox) for payload in payloads]
            items: list[dict[str, Any]] = []
            content_shortened = False
            for ordinal, item in enumerate(raw_items, 1):
                subject, cut_subject = _label(item["subject"], 320)
                sender, cut_sender = _label(item["sender"], 160)
                content_shortened = content_shortened or cut_subject or cut_sender
                projected: dict[str, Any] = {
                    "source_ref": f"mail:{ordinal}",
                    "subject": subject,
                    "sender": sender,
                    "received_at": item["received_at"],
                }
                if "unread" in item:
                    projected["unread"] = item["unread"]
                if "recipient" in item:
                    recipient, cut_recipient = _label(item["recipient"], 160)
                    content_shortened = content_shortened or cut_recipient
                    projected["recipient"] = recipient
                items.append(projected)
            preview: dict[str, Any] = {
                "status": "ok",
                "operation": "read_message_by_id",
                "mailbox": mailbox,
                "untrusted_external_content": items,
                "truncated": content_shortened,
                "metadata_only": True,
                "one_page_only": True,
            }
            items_omitted = False
            while len(json.dumps(preview).encode("utf-8")) > 24000 and items:
                items.pop()
                items_omitted = True
                preview["truncated"] = True
            preview["coverage"] = {
                "operation": "read_message_by_id",
                "mailbox": mailbox,
                "scope": "selected",
                "unit": "messages",
                "assessed": len(raw_ids),
                "returned": len(items),
                "matches_beyond_page": False,
                "items_omitted": items_omitted,
                "content_shortened": content_shortened,
                "content_depth": "metadata",
                "one_page_only": True,
            }
            return preview, label_id

        preview, label_id = await self._session(body, reads_bodies=False)
        shown = len(preview["untrusted_external_content"])
        return MailboxTargets(
            message_ids=tuple(raw_ids[:shown]),
            preview=preview,
            label_id=label_id,
            account=str(self._account),
            labels=self._message_labels,
        )

    async def resolve_targets(
        self, arguments: dict[str, Any], *, label_name: str | None = None
    ) -> MailboxTargets:
        """Resolve one page of messages for a reviewed mailbox change.

        The same fenced session as a read. Provider message and label IDs stay
        on the server side of the result; the preview carries only the metadata
        the owner reviews before anything changes.
        """
        operation: MailOperation = "search_inbox" if arguments.get("query") else "list_recent"
        # Mailbox changes are never targeted by id from a caller; they are
        # resolved from a listing the owner reviews, so there are no ids here.
        limit, query, mailbox, _ = _arguments(operation, arguments)
        if label_name is not None and (
            not isinstance(label_name, str)
            or not label_name.strip()
            or len(label_name) > 225
            or any(ord(char) < 32 for char in label_name)
        ):
            raise GmailMetadataError("invalid_argument")

        async def body(client: httpx.AsyncClient, token: str) -> tuple[dict[str, Any], str | None]:
            label_id = (
                await self._label_id(client, token, label_name.strip()) if label_name else None
            )
            return await self._read(client, token, operation, limit, query, mailbox), label_id

        preview, label_id = await self._session(body, reads_bodies=False)
        shown = len(preview["untrusted_external_content"])
        return MailboxTargets(
            message_ids=tuple(self._message_ids[:shown]),
            preview=preview,
            label_id=label_id,
            account=str(self._account),
            labels=self._message_labels,
            threads=self._message_threads,
        )

    async def reply_source(self, message_id: str, *, include_cc: bool = False) -> dict[str, Any]:
        """Routing headers of one message this server offered, for a reply in its thread.

        Metadata only, never a body, under the same fenced session as a read:
        the account is pinned to the one the id was offered in and the grant is
        rechecked either side of the fetch. The id comes from a server offer,
        never from a model. Returns the provider message (id, thread id, labels,
        the requested headers); the caller derives the reply envelope from it.
        """
        if not isinstance(message_id, str) or not _ID.fullmatch(message_id):
            raise GmailMetadataError("invalid_argument")

        wanted_headers = [*_REPLY_HEADERS, "Cc"] if include_cc else _REPLY_HEADERS

        async def body(client: httpx.AsyncClient, token: str) -> dict[str, Any]:
            payload = await self._get(
                client,
                token,
                f"/messages/{message_id}",
                {"format": "metadata", "metadataHeaders": wanted_headers, "fields": _FIELDS},
            )
            thread_id = payload.get("threadId")
            if (
                payload.get("id") != message_id
                or not isinstance(thread_id, str)
                or not _ID.fullmatch(thread_id)
            ):
                raise GmailMetadataError("invalid_response")
            # Six requested headers; a repeated one (two References lines) is
            # still bounded well below this.
            _validate_message(payload, max_headers=32)
            return payload

        result: dict[str, Any] = await self._session(body, reads_bodies=False)
        return result

    async def recent_people(self) -> list[dict[str, str]]:
        """Who the owner wrote to and heard from lately, for To, Cc and Bcc. Addresses and names only.

        One page of Sent and one of the Inbox, headers only: at most two lists and
        ``2 * _PEOPLE_MESSAGES`` small reads. A message that cannot be read is left out.
        """

        async def body(client: httpx.AsyncClient, token: str) -> list[dict[str, str]]:
            async def listed(label: str) -> list[str]:
                query = {"q": _ORDINARY_MAIL} if label == "INBOX" else {}
                page = await self._get(
                    client,
                    token,
                    "/messages",
                    {
                        "labelIds": label,
                        "maxResults": _PEOPLE_MESSAGES,
                        "fields": "messages(id)",
                        **query,
                    },
                    recheck=False,
                )
                ids = [row.get("id") for row in page.get("messages") or [] if isinstance(row, dict)]
                return [item for item in ids if isinstance(item, str) and _ID.fullmatch(item)][
                    :_PEOPLE_MESSAGES
                ]

            async def fetch(identity: str) -> dict[str, Any]:
                try:
                    message = await self._get(
                        client,
                        token,
                        f"/messages/{identity}",
                        {
                            "format": "metadata",
                            "metadataHeaders": ["From", "To", "Cc"],
                            "fields": "labelIds,payload/headers",
                        },
                        recheck=False,
                    )
                    _validate_message(message)
                    return message
                except GmailMetadataError as exc:
                    # Only a message that went, or that cannot be used, is passed over. Asked to
                    # slow down, this stops at once: the names are an extra.
                    if exc.code not in {"source_changed", "invalid_response"}:
                        raise
                    return {}

            sent, received = await asyncio.gather(listed("SENT"), listed("INBOX"))
            await self.require_current()
            found: dict[str, str] = {}
            messages = await in_listing_order(list(dict.fromkeys([*sent, *received])), fetch)
            for message in messages:
                wanted = {"to", "cc"} if "SENT" in message.get("labelIds", []) else {"from"}
                headers = (message.get("payload") or {}).get("headers") or []
                values = [h["value"] for h in headers if h["name"].lower() in wanted]
                for name, address in getaddresses(values):
                    address = address.strip().lower()
                    if "@" not in address or len(address) > 254:
                        continue
                    # The first name seen stands. An address alone gives way to a name seen later.
                    found[address] = found.get(address) or _label(name, 160)[0]
            found.pop((self._account_email or "").strip().lower(), None)
            return [
                {"name": name, "address": address}
                for address, name in list(found.items())[:_MAX_PEOPLE]
            ]

        people: list[dict[str, str]] = await self._session(
            body, reads_bodies=False, budget=_PEOPLE_BUDGET
        )
        return people

    async def _label_id(self, client: httpx.AsyncClient, token: str, name: str) -> str:
        """Map a label the person named to its ID: their own labels, or a star/importance."""
        listing = await self._get(client, token, "/labels", {"fields": "labels(id,name,type)"})
        labels = listing.get("labels", [])
        if not isinstance(labels, list) or len(labels) > 10000:
            raise GmailMetadataError("invalid_response")
        wanted = name.casefold()
        for label in labels:
            if not isinstance(label, dict):
                raise GmailMetadataError("invalid_response")
            identity, label_name = label.get("id"), label.get("name")
            if not isinstance(identity, str) or not isinstance(label_name, str):
                raise GmailMetadataError("invalid_response")
            usable = label.get("type") == "user" or identity in _SETTABLE_SYSTEM_LABELS
            if usable and label_name.casefold() == wanted and _ID.fullmatch(identity):
                return identity
        raise GmailMetadataError("label_not_found")

    async def _session(
        self,
        body: Callable[[httpx.AsyncClient, str], Awaitable[Any]],
        *,
        reads_bodies: bool,
        budget: int | None = None,
        deadline: float | None = None,
    ) -> Any:
        if self._used:
            raise GmailMetadataError("read_already_used")
        self._used = True
        if budget is not None:
            self._remaining = budget
        elif reads_bodies:
            self._remaining = _BODY_BUDGET
        try:
            self._deadline_at = asyncio.get_running_loop().time() + (
                deadline if deadline is not None else _DEADLINE
            )
            async with asyncio.timeout_at(self._deadline_at):
                await self._require_access()
                row = await asyncio.to_thread(
                    self._gmail._fetch_connection_row, user_id=self._user_id
                )
                if not row or row.get("status") == "disconnected":
                    raise GmailMetadataError("connect_required")
                if row.get("status") != "connected" or row.get("revoked"):
                    raise GmailMetadataError("reconnect_required")
                if _SCOPE not in re.split(r"[\s,]+", str(row.get("scope_csv") or "")):
                    raise GmailMetadataError("reconnect_required")
                access_token, row = await self._gmail._ensure_access_token(user_id=self._user_id)
                self._observation = self._gmail._refresh_observation(row)
                self._account = row.get("google_sub")
                self._account_email = (
                    row.get("google_email") if isinstance(row.get("google_email"), str) else None
                )
                if not self._account or not all(self._observation.values()):
                    raise GmailMetadataError("reconnect_required")
                if self._expect_account and self._account != self._expect_account:
                    # Refuse before any fetch. Ids are meaningless in another
                    # mailbox, and a request for "the second one" must not turn
                    # into a read of some unrelated message that now holds that
                    # position.
                    raise GmailMetadataError("source_changed")
                await self.require_current()
                if self._transport is None:
                    result = await body(_shared_http_client(), access_token)
                else:
                    async with httpx.AsyncClient(
                        transport=self._transport, timeout=10, follow_redirects=False
                    ) as client:
                        result = await body(client, access_token)
                await self.require_current()
                return result
        except GmailApiError as exc:
            code = "reconnect_required" if exc.status_code in {400, 401, 403, 404} else "retryable"
            if exc.status_code == 409:
                code = "connection_changed"
            raise GmailMetadataError(code) from None
        except (TimeoutError, httpx.HTTPError):
            raise GmailMetadataError("retryable") from None

    async def _get(
        self,
        client: httpx.AsyncClient,
        token: str,
        path: str,
        params: dict[str, Any],
        *,
        recheck: bool = True,
        max_attempts: int = 2,
        empty_without_label: bool = False,
    ) -> dict[str, Any]:
        # HTTPX URL spans otherwise retain inbox queries and provider IDs.
        with suppress_instrumentation():
            return await self._get_private(
                client,
                token,
                path,
                params,
                recheck=recheck,
                max_attempts=max_attempts,
                empty_without_label=empty_without_label,
            )

    async def _get_private(
        self,
        client: httpx.AsyncClient,
        token: str,
        path: str,
        params: dict[str, Any],
        *,
        recheck: bool,
        max_attempts: int = 2,
        empty_without_label: bool = False,
    ) -> dict[str, Any]:
        # A concurrent page is rechecked once by its caller before and after the
        # fan-out, so it holds one database connection rather than one per read.
        attempts = max(1, min(max_attempts, 4))
        for attempt in range(attempts):
            if recheck or attempt:
                # Even a harmless GET must not retry against a changed grant.
                await self.require_current()
            retry_allowed = False
            retry_delay = _RETRY_DELAY_SECONDS * (attempt + 1)
            try:
                async with client.stream(
                    "GET",
                    _BASE + path,
                    params=params,
                    headers={"Authorization": f"Bearer {token}", "Accept-Encoding": "identity"},
                ) as response:
                    if response.status_code == 401:
                        # CAS against the exact grant. A stale rejection never disables
                        # an account connected while this request was in flight.
                        await asyncio.to_thread(
                            self._gmail._mark_connection_needs_reauth,
                            user_id=self._user_id,
                            message="Reconnect Mail to continue.",
                            observed=self._observation,
                        )
                        raise GmailMetadataError("reconnect_required")
                    if response.status_code == 403:
                        code = await _forbidden_code(response)
                        retry_allowed = code == "retryable"
                    elif response.status_code == 404:
                        raise GmailMetadataError("source_changed")
                    elif response.status_code == 400 and params.get("pageToken"):
                        # Only an explicit rejection of this parameter permits a page replay.
                        data = bytearray()
                        async for chunk in response.aiter_raw():
                            if len(data) + len(chunk) > _ERROR_BUDGET:
                                raise GmailMetadataError("retryable")
                            data.extend(chunk)
                        try:
                            error = json.loads(data).get("error", {})
                            rejected = any(
                                item.get("reason") == "invalidPageToken"
                                or item.get("location") == "pageToken"
                                for item in error.get("errors", [])
                            ) or str(error.get("message", "")).lower().rstrip(".") in {
                                "invalid page token",
                                "invalid pagetoken",
                                "page token expired",
                            }
                        except (ValueError, TypeError, AttributeError):
                            rejected = False
                        raise GmailMetadataError("page_token_expired" if rejected else "retryable")
                    elif (
                        empty_without_label
                        and response.status_code == 400
                        and await _names_a_missing_label(response)
                    ):
                        return {}
                    elif response.status_code == 204 and path in {"/messages", "/threads"}:
                        # Gmail answers a list that matches nothing with no content at all.
                        return {}
                    elif response.status_code != 200:
                        code = "retryable"
                        retry_allowed = response.status_code in _RETRYABLE_GET_STATUSES
                    else:
                        if (
                            response.headers.get("content-encoding", "identity").lower()
                            != "identity"
                        ):
                            raise GmailMetadataError("invalid_response")
                        content = bytearray()
                        async for chunk in response.aiter_raw():
                            self._remaining -= len(chunk)
                            if self._remaining < 0:
                                raise GmailMetadataError("response_too_large")
                            content.extend(chunk)
                        break
                    # A provider wait longer than this turn's deadline is returned
                    # as retryable rather than silently ignored or slept through.
                    retry_after = response.headers.get("retry-after", "")
                    if retry_after:
                        retry_delay = (
                            max(retry_delay, float(retry_after))
                            if len(retry_after) <= 3
                            and retry_after.isascii()
                            and retry_after.isdecimal()
                            else _DEADLINE
                        )
            except _BROKEN_CONNECTION_ERRORS:
                # The connection died, not the request. A GET is safe to repeat, and the
                # pool opens a new connection for it at once.
                code, retry_allowed, retry_delay = "retryable", True, 0.0
            deadline_at = self._deadline_at
            can_retry = (
                attempt + 1 < attempts
                and retry_allowed
                and deadline_at is not None
                and asyncio.get_running_loop().time() + retry_delay + _MIN_RETRY_REQUEST_SECONDS
                < deadline_at
            )
            if not can_retry:
                raise GmailMetadataError(code)
            await asyncio.sleep(retry_delay)
        try:
            payload = json.loads(content)
        except (ValueError, UnicodeError):
            raise GmailMetadataError("invalid_response") from None
        if not isinstance(payload, dict):
            raise GmailMetadataError("invalid_response")
        return payload

    async def _listing(
        self,
        client: httpx.AsyncClient,
        token: str,
        operation: MailOperation,
        limit: int,
        query: str,
        mailbox: str,
        *,
        recheck: bool = True,
        skip: frozenset[str] = frozenset(),
    ) -> tuple[list[str], dict[str, Any]]:
        """One page of ids, newest first, deduplicated. No content.

        ``skip`` are emails the owner already saw. One longer list of ids then finds the next page
        and how many there are, in the same single request.
        """
        is_threads = operation in {"list_needs_reply", "read_thread"}
        maximum = 25 if operation == "list_needs_reply" else MAX_SHOWN if skip else limit
        params: dict[str, Any] = {
            "maxResults": maximum,
            "includeSpamTrash": "false",
            "fields": "messages(id,threadId),nextPageToken",
        }
        # list_recent is the newest INBOX page with no search expression; the
        # provider already returns it newest first. A body read with no
        # criteria reads the newest mail the same way.
        label = _MAILBOX_LABELS[mailbox]
        if label is not None:
            params["labelIds"] = label
        if operation == "list_needs_reply":
            params["q"] = f"{_NUDGE_QUERY} {query}".strip() if query else _NUDGE_QUERY
        elif operation != "list_recent" and query:
            params["q"] = query
        listing = await self._get(client, token, "/messages", params, recheck=recheck)
        if (
            operation == "list_needs_reply"
            and not listing.get("messages")
            and not listing.get("nextPageToken")
        ):
            # Gmail may not sort a mailbox into tabs, so an empty Primary is not an empty inbox.
            params["q"] = params["q"].replace("category:primary ", "")
            listing = await self._get(client, token, "/messages", params, recheck=recheck)
        entries = listing.get("messages", [])
        if not isinstance(entries, list) or len(entries) > maximum:
            raise GmailMetadataError("invalid_response")
        id_key = "threadId" if is_threads else "id"
        ids: list[str] = []
        for entry in entries:
            identity = entry.get(id_key) if isinstance(entry, dict) else None
            if not isinstance(identity, str) or not _ID.fullmatch(identity):
                raise GmailMetadataError("invalid_response")
            if identity not in ids:
                ids.append(identity)
        if operation == "analyze_mail" and len(ids) < maximum and listing.get("nextPageToken"):
            next_params = {
                **params,
                "maxResults": maximum - len(ids),
                "pageToken": str(listing["nextPageToken"]),
            }
            next_listing = await self._get(client, token, "/messages", next_params)
            next_entries = next_listing.get("messages", [])
            if not isinstance(next_entries, list) or len(next_entries) > (maximum - len(ids)):
                raise GmailMetadataError("invalid_response")
            for entry in next_entries:
                identity = entry.get(id_key) if isinstance(entry, dict) else None
                if not isinstance(identity, str) or not _ID.fullmatch(identity):
                    raise GmailMetadataError("invalid_response")
                if identity not in ids:
                    ids.append(identity)
            listing = {**listing, "nextPageToken": next_listing.get("nextPageToken")}
        if skip:
            self._matching = (len(ids), bool(listing.get("nextPageToken")))
            unseen = [identity for identity in ids if identity not in skip]
            ids = unseen[:limit]
            if len(unseen) > limit:
                listing = {**listing, "nextPageToken": listing.get("nextPageToken") or "dropped"}
        return ids, listing

    async def _count_matches(
        self, client: httpx.AsyncClient, token: str, query: str, mailbox: str
    ) -> tuple[int, bool] | None:
        """How many emails match, and whether there are more than one list holds.

        Ids only, and beside the read itself: a count that is slow or fails is left out, and
        never costs the owner the emails.
        """
        try:
            async with asyncio.timeout(_COUNT_SECONDS):
                ids, listing = await self._listing(
                    client, token, "search_inbox", MAX_SHOWN, query, mailbox, recheck=False
                )
        except (GmailMetadataError, GmailApiError, TimeoutError, httpx.HTTPError):
            return None
        return len(ids), bool(listing.get("nextPageToken"))

    async def _read(
        self,
        client: httpx.AsyncClient,
        token: str,
        operation: MailOperation,
        limit: int,
        query: str,
        mailbox: str = "inbox",
        message_ids: tuple[str, ...] = (),
        also_find: tuple[str, ...] = (),
        skip: frozenset[str] = frozenset(),
    ) -> dict[str, Any]:
        is_threads = operation in {"list_needs_reply", "read_thread"}
        reads_bodies = operation in _BODY_OPERATIONS
        listing: dict[str, Any] = {}
        ids: list[str] = []
        if operation == "read_message_by_id":
            # No listing, so no search whose results could have shifted since
            # these ids were offered. That is the point of the operation.
            ids = list(message_ids)
        else:
            # Newest first, a few promotions that share its words would fill the page
            # and push out the one email the person is looking for. "The latest from Target"
            # names no words, so there the newest is the right one, promotion or not.

            async def search(words: str) -> tuple[list[str], dict[str, Any]]:
                page = (client, token, operation, limit)
                if (
                    operation != "read_message"
                    or "category:" in words
                    or not re.search(r"\w", _OPERATOR.sub("", words))
                ):
                    return await self._listing(*page, words, mailbox, skip=skip)
                found, more = await self._listing(*page, f"({words}) {_ORDINARY_MAIL}", mailbox)
                if len(found) < limit:
                    every, more = await self._listing(*page, words, mailbox)
                    found = list(dict.fromkeys([*found, *every]))[:limit]
                if not found and _PLAIN_WORDS.fullmatch(words):
                    # Gmail wants every word, and people use words an email may not. Ask
                    # for each word alone: the email that matches the most words wins,
                    # not the newest one that happens to share a single word.
                    some = dict.fromkeys(re.findall(r"[\w']+", _OPERATOR.sub("", words)))
                    pages = await asyncio.gather(
                        *(
                            self._listing(client, token, operation, 50, w, mailbox, recheck=False)
                            for w in list(some)[:6]
                            if len(some) > 1
                        )
                    )
                    hits = Counter(
                        i for rank in zip_longest(*(p[0] for p in pages)) for i in rank if i
                    )
                    found = [i for i, _ in hits.most_common(limit)]
                    self.loosely_matched = bool(found)
                return found, more

            ids, listing = await search(query)
            if also_find:
                # Best of each search first, so no search crowds out another.
                pages = [ids]
                for other in also_find:
                    more_ids, more_listing = await search(other)
                    pages.append(more_ids)
                    listing = {
                        "nextPageToken": listing.get("nextPageToken")
                        or more_listing.get("nextPageToken")
                    }
                ranked = dict.fromkeys(i for rank in zip_longest(*pages) for i in rank if i)
                ids = list(ranked)[: MAX_BODY_MESSAGES if reads_bodies else 25]
                if len(ids) < len(ranked):
                    listing["nextPageToken"] = listing["nextPageToken"] or "dropped"
        if not is_threads:
            self._message_ids = ids

        if reads_bodies:
            fields = f"id,messages({_FULL_FIELDS})" if is_threads else _FULL_FIELDS
            request = {"format": "full", "fields": fields}
        else:
            request = {
                "format": "metadata",
                # Recipients are requested only for sent mail, where they
                # replace the owner as the meaningful counterparty, and for
                # possible replies, where they say who was asked.
                "metadataHeaders": _HEADERS
                + (["To"] if mailbox == "sent" else [])
                + (["To", "Cc"] if operation == "list_needs_reply" else [])
                + (_CHRONOLOGY_HEADERS if self._expose_message_links else []),
                "fields": f"id,messages({_FIELDS})" if is_threads else _FIELDS,
            }
        max_headers = 400 if reads_bodies else 16

        async def fetch(identity: str) -> dict[str, Any]:
            payload = await self._get(
                client,
                token,
                f"/{'threads' if is_threads else 'messages'}/{identity}",
                request,
                recheck=False,
            )
            if payload.get("id") != identity:
                raise GmailMetadataError("invalid_response")
            if is_threads:
                messages = payload.get("messages")
                if not isinstance(messages, list) or not messages or len(messages) > 100:
                    raise GmailMetadataError("invalid_response")
                for message in messages:
                    _validate_message(message, max_headers=max_headers)
            else:
                _validate_message(payload, max_headers=max_headers)
                self._message_labels[identity] = list(payload.get("labelIds") or [])
                self._message_threads[identity] = str(payload.get("threadId") or "")
            return payload

        # One page, bounded concurrent reads in listing order. No best-effort
        # exception swallowing: an unavailable inbox is not an empty inbox.
        await self.require_current()
        fetch_concurrency = (
            _HYBRID_FETCH_CONCURRENCY if operation == "list_needs_reply" else _FETCH_CONCURRENCY
        )
        counted = operation == "search_inbox" and not also_find
        counting = (
            asyncio.create_task(self._count_matches(client, token, query, mailbox))
            if counted and not skip and listing.get("nextPageToken")
            else None
        )
        try:
            payloads = await in_listing_order(ids, fetch, concurrency=fetch_concurrency)
            if counting:
                self._matching = await counting
        finally:
            if counting:
                counting.cancel()
        if counted and not skip and not counting:
            self._matching = (len(ids), False)
        await self.require_current()
        # "Last N" asked for exactly N newest messages, and a body read asked for
        # the newest matches, so older mail beyond the page is not an omission.
        # Search and needs-reply still report a next page as truncation because
        # matches were left out.
        matches_beyond_page = operation in {
            "list_needs_reply",
            "search_inbox",
            "analyze_mail",
        } and bool(listing.get("nextPageToken"))
        # Three different facts, not one. "More matches exist beyond this page",
        # "results were dropped to fit", and "text was shortened" lead the person
        # to do different things, and a single `truncated` bool made One say
        # "there may be more than I checked" when only a body had been clipped.
        items_omitted = False
        content_shortened = False
        assessed: int | None = len(ids)
        # One provider id per projected row, in row order, so a caller can bind
        # an ordinal to a message. Tracked alongside the rows rather than derived
        # afterwards, because needs-reply re-sorts and filters its threads and a
        # body read flattens one: neither row order matches the listing order.
        ordered_ids: list[str] = list(ids)
        if operation == "list_needs_reply":
            raw_items, matches_beyond_page, assessed, ordered_ids = await self._needs_reply_items(
                payloads, limit, matches_beyond_page
            )
        elif reads_bodies:
            messages = (
                [m for payload in payloads for m in payload["messages"]] if is_threads else payloads
            )
            assessed = len(messages)
            if operation == "read_thread" and len(messages) > _MAX_FULL_THREAD_MESSAGES:
                messages = messages[-_MAX_FULL_THREAD_MESSAGES:]
                items_omitted = True
            raw_items = [
                self._readable_item(
                    m,
                    mailbox,
                    skip_unreadable=operation == "read_thread",
                    # Like the paperclip on a row, a picture inside the text is not a file.
                    include_attachments=_carries_a_file(m["payload"]),
                )
                for m in messages
            ]
            if raw_items and all(item.get("unreadable") for item in raw_items):
                raise GmailMetadataError("invalid_response")
            ordered_ids = [str(message.get("id") or "") for message in messages]
            if operation == "analyze_mail" or self._expose_message_links:
                # Local grouping only. Provider thread IDs never leave the reader;
                # the analyzer can still compare a later update with its earlier
                # message in the same bounded page.
                thread_refs: dict[str, str] = {}
                for item, message in zip(raw_items, messages, strict=True):
                    thread_id = str(message.get("threadId") or "")
                    if thread_id:
                        item["thread_ref"] = thread_refs.setdefault(
                            thread_id, f"thread:{len(thread_refs) + 1}"
                        )
            # Every message shares one readable-text allowance. Analysis sweeps
            # carry a dedicated budget so top priority messages keep full context.
            text_budget = (
                _ANALYSIS_BODY_TEXT_BUDGET if operation == "analyze_mail" else _BODY_TEXT_BUDGET
            )
            if operation != "analyze_mail":
                _drop_repeats(raw_items, messages)
            shares_budget = operation in {"analyze_mail", "read_thread"}
            if shares_budget:
                share = _share_body_budget if operation == "analyze_mail" else _newest_first_budget
                content_shortened |= share(raw_items, text_budget)
            min_allowance = 800
            max_allowance = 12000
            allowance = max(
                min_allowance, min(max_allowance, text_budget // max(1, len(raw_items)))
            )
            for item in raw_items if not shares_budget else ():
                item["body"], cut_body = cap_utf8(item["body"], allowance)
                item["body_truncated"] = cut_body
                content_shortened = content_shortened or cut_body
        else:
            raw_items = [self._message_item(payload, mailbox) for payload in payloads]
        if self._expose_message_links and not reads_bodies and operation != "list_needs_reply":
            thread_refs = {}
            for item, message in zip(raw_items, payloads, strict=True):
                thread_id = message.get("threadId")
                if isinstance(thread_id, str) and _ID.fullmatch(thread_id):
                    item["thread_ref"] = thread_refs.setdefault(
                        thread_id, f"thread:{len(thread_refs) + 1}"
                    )
        items = []
        for ordinal, item in enumerate(raw_items, 1):
            subject, cut_subject = _label(item["subject"], 320)
            sender, cut_sender = _label(item["sender"], 160)
            content_shortened = content_shortened or cut_subject or cut_sender
            projected: dict[str, Any] = {
                "source_ref": f"mail:{ordinal}",
                "subject": subject,
                "sender": sender,
                "received_at": item["received_at"],
                **_standing(item),
            }
            if "unread" in item:
                projected["unread"] = item["unread"]
            if "recipient" in item:
                recipient, cut_recipient = _label(item["recipient"], 160)
                content_shortened = content_shortened or cut_recipient
                projected["recipient"] = recipient
            if "body" in item:
                projected["body"] = item["body"]
                projected["body_truncated"] = item["body_truncated"]
            if item.get("attachments"):
                projected["attachments"] = item["attachments"][:_NAMED_FILES]
                content_shortened |= len(item["attachments"]) > _NAMED_FILES
            if item.get("unreadable"):
                projected["unreadable"] = True
            if "thread_ref" in item:
                projected["thread_ref"] = item["thread_ref"]
            if self._expose_message_links:
                for key in (
                    "gmail_web_link",
                    "extracted_links",
                    "rfc822_message_id",
                    "in_reply_to",
                    "references",
                ):
                    if key in item:
                        projected[key] = item[key]
            items.append(projected)
        result: dict[str, Any] = {
            "status": "ok",
            "operation": operation,
            "mailbox": mailbox,
            "untrusted_external_content": items,
            "truncated": matches_beyond_page or items_omitted or content_shortened,
            "metadata_only": not reads_bodies,
            "one_page_only": True,
        }
        # Leave space inside the 32-KB specialist envelope for status and the
        # interpreted answer. Count escaped JSON too, not only Python chars.
        #
        # This pops from the END, so the surviving items keep their original
        # `mail:1..N` refs as a contiguous prefix. An ordinal the person was
        # offered therefore still means the message it meant when offered.
        result_json_budget = (
            _ANALYSIS_RESULT_JSON_BUDGET if operation == "analyze_mail" else _RESULT_JSON_BUDGET
        )
        result_json_budget -= _COVERAGE_JSON_BYTES
        # A thread runs oldest to newest, so there the front goes and the rest is renumbered: its
        # numbers were not offered yet.
        dropped_front = 0
        # An email is worth more than the names of its files, so the names go first.
        if len(json.dumps(result).encode("utf-8")) > result_json_budget:
            for item in items:
                if item.pop("attachments", None):
                    content_shortened = result["truncated"] = True
        # So are its links. Tracking links can be longer than the email's own text. The last go first.
        for item in reversed(items):
            if len(json.dumps(result).encode("utf-8")) <= result_json_budget:
                break
            if item.pop("extracted_links", None):
                content_shortened = result["truncated"] = True
        while len(json.dumps(result).encode("utf-8")) > result_json_budget and items:
            if operation == "read_thread" and len(items) > 1:
                items.pop(0)
                dropped_front += 1
            else:
                items.pop()
            items_omitted = True
            result["truncated"] = True
        # Bound after the trim, so the map covers exactly the surviving rows. A
        # length mismatch or an unusable id yields no map at all: a later
        # positional request then refuses honestly, where a misaligned map would
        # quietly read a different message.
        if dropped_front:
            for ordinal, item in enumerate(items, 1):
                item["source_ref"] = f"mail:{ordinal}"
        row_ids = ordered_ids[dropped_front : dropped_front + len(items)]
        self._offered_message_ids = (
            tuple(row_ids)
            if len(row_ids) == len(items) and all(_ID.fullmatch(value) for value in row_ids)
            else ()
        )
        # Described after the trim, so `returned` is what the person can
        # actually be shown rather than what was fetched. Coverage is not part
        # of the interpreter's evidence; the caller reads it separately.
        result["coverage"] = {
            "operation": operation,
            "mailbox": mailbox,
            # What the read covered, so a count cannot imply a whole mailbox.
            # "newest" is the front of the mailbox and nothing more: five bodies
            # is this reader's budget, not evidence that five is all there is.
            # "needs_reply" is a filtered set (threads that may need a reply),
            # so it must never be described as the newest mail.
            "scope": _coverage_scope(operation, query),
            # One row per thread for needs-reply, one per message everywhere else.
            "unit": "threads" if operation == "list_needs_reply" else "messages",
            "assessed": assessed,
            "returned": len(items),
            "matches_beyond_page": matches_beyond_page,
            "items_omitted": items_omitted,
            "content_shortened": content_shortened,
            "content_depth": "message" if reads_bodies else "metadata",
            "one_page_only": True,
            **(
                {"more_to_show": bool(listing.get("nextPageToken")) or items_omitted}
                if operation in {"search_inbox", "list_recent"}
                else {}
            ),
            **(
                {"matches_total": self._matching[0], "matches_total_is_minimum": self._matching[1]}
                if counted and self._matching
                else {}
            ),
        }
        return result

    async def _needs_reply_items(
        self, payloads: list[dict[str, Any]], limit: int, truncated: bool
    ) -> tuple[list[dict[str, Any]], bool, int, list[str]]:
        row = await asyncio.to_thread(self._gmail._fetch_connection_row, user_id=self._user_id)
        account_email = str((row or {}).get("google_email") or "")
        if not account_email:
            raise GmailMetadataError("reconnect_required")
        threads = []
        headers_of: dict[str, dict[str, str]] = {}
        for payload in payloads:
            for message in payload["messages"]:
                headers_of[str(message.get("id") or "")] = self._gmail._extract_headers(message)
            thread = self._gmail._nudge_thread_from_payload(payload)
            if thread is None:
                raise GmailMetadataError("invalid_response")
            threads.append(thread)
        nudges = derive_needs_reply_nudges(threads, user_email=account_email, limit=25)
        shown = nudges[:limit]
        items = []
        for n in shown:
            row: dict[str, Any] = {
                "subject": n.title,
                "sender": n.sender,
                "received_at": n.received_at.isoformat() if n.received_at else None,
                **{
                    key: _recipient_label(value, 8, account_email)
                    for key in ("to", "cc")
                    if (value := headers_of.get(n.message_id, {}).get(key))
                },
            }
            sender_email = getattr(n, "sender_email", None)
            if isinstance(sender_email, str) and sender_email.strip():
                row["sender_email"] = sender_email.strip()
            snippet = clean_snippet(getattr(n, "snippet", None))
            if snippet:
                row["snippet"] = snippet
            if self._timezone_name and self._timezone_name != "UTC" and n.received_at is not None:
                _, display_local, _ = format_local_timestamp(n.received_at, self._timezone_name)
                if display_local:
                    row["received_at_local"] = display_local
            if self._expose_message_links and self._gmail_web_link(n.thread_id):
                row["gmail_web_link"] = self._gmail_web_link(n.thread_id)
            items.append(row)
        # The assessed count is every thread the nudge rule evaluated, which is
        # what makes "three need a reply out of twelve I checked" sayable.
        #
        # The nudge already knows which message it is about. Dropping that id is
        # why "read the second one" had nothing to resolve against on the one
        # operation a person is most likely to say it about.
        return (
            items,
            truncated or len(nudges) > limit,
            len(payloads),
            [str(n.message_id or "") for n in shown],
        )

    async def _search_hybrid(
        self,
        *,
        client: httpx.AsyncClient,
        token: str,
        intent: str,
        queries: tuple[str, ...],
        mailbox: Mailbox,
        limit: int,
        read_top_bodies: int,
        max_candidates: int,
        include_spam: bool = False,
        embedding_client: Any | None = None,
        pure_recency: bool | None = None,
        skip: frozenset[str] = frozenset(),
    ) -> dict[str, Any]:
        """Parallel multi-query REST recall + in-RAM E5/RRF re-rank + top-K body hydration."""
        label = _MAILBOX_LABELS[mailbox]
        page_size = max(limit, min(25, max_candidates))
        listed_most = MAX_SHOWN if skip else page_size
        effective_queries: tuple[str, ...] = queries if queries else ("",)

        async def list_one(query: str) -> tuple[list[dict[str, str]], bool]:
            params: dict[str, Any] = {
                "maxResults": listed_most,
                "includeSpamTrash": "true" if include_spam else "false",
                "fields": "messages(id,threadId),nextPageToken",
            }
            if label is not None:
                params["labelIds"] = label
            if query:
                params["q"] = query
            listing = await self._get(client, token, "/messages", params, recheck=False)
            entries = listing.get("messages", [])
            if not isinstance(entries, list) or len(entries) > listed_most:
                raise GmailMetadataError("invalid_response")
            validated: list[dict[str, str]] = []
            for entry in entries:
                if not isinstance(entry, dict):
                    raise GmailMetadataError("invalid_response")
                msg_id = entry.get("id")
                thread_id = entry.get("threadId")
                if not isinstance(msg_id, str) or not _ID.fullmatch(msg_id):
                    raise GmailMetadataError("invalid_response")
                if thread_id is not None and (
                    not isinstance(thread_id, str) or not _ID.fullmatch(thread_id)
                ):
                    raise GmailMetadataError("invalid_response")
                validated.append({"id": msg_id, "threadId": thread_id or msg_id})
            # One row stands for a conversation, so its other emails are not a new result.
            seen = {entry["threadId"] for entry in validated if entry["id"] in skip}
            unseen = [entry for entry in validated if entry["threadId"] not in seen]
            return unseen[:page_size], bool(listing.get("nextPageToken")) or len(unseen) > page_size

        list_results = await asyncio.gather(*(list_one(q) for q in effective_queries))
        ranked_lists = [entries for entries, _ in list_results]
        matches_beyond_page = any(has_more for _, has_more in list_results)

        fused = fuse_query_candidates(ranked_lists, max_candidates=max_candidates)
        if not fused:
            self._offered_message_ids = ()
            self._offered_thread_ids = ()
            return {
                "status": "ok",
                "operation": "search_hybrid",
                "mailbox": mailbox,
                "untrusted_external_content": [],
                "truncated": False,
                "metadata_only": True,
                "one_page_only": True,
                "semantic_reranked": False,
                "coverage": {
                    "operation": "search_hybrid",
                    "mailbox": mailbox,
                    "scope": "search" if queries else "newest",
                    "unit": "messages",
                    "assessed": 0,
                    "returned": 0,
                    "matches_beyond_page": False,
                    "items_omitted": False,
                    "content_shortened": False,
                    "content_depth": "metadata",
                    "one_page_only": True,
                },
            }

        in_thread: dict[str, list[str]] = {}
        for entry in (entry for entries in ranked_lists for entry in entries):
            in_thread.setdefault(entry["threadId"], []).append(entry["id"])
        self._stands_for = {
            item["id"]: tuple(dict.fromkeys(in_thread[item["threadId"]])) for item in fused
        }
        candidate_ids = [item["id"] for item in fused]
        meta_request = {
            "format": "metadata",
            "metadataHeaders": _HYBRID_HEADERS,
            "fields": _SNIPPET_FIELDS,
        }

        async def fetch_meta(identity: str) -> dict[str, Any]:
            payload = await self._get(
                client, token, f"/messages/{identity}", meta_request, recheck=False
            )
            if payload.get("id") != identity:
                raise GmailMetadataError("invalid_response")
            _validate_message(payload, max_headers=16)
            return payload

        await self.require_current()
        meta_payloads = await in_listing_order(
            candidate_ids, fetch_meta, concurrency=_HYBRID_FETCH_CONCURRENCY
        )
        await self.require_current()
        raw_candidates = [
            self._message_item(payload, mailbox, include_snippet=True) for payload in meta_payloads
        ]

        # Collapse duplicate mailing-list/alias deliveries (same sender, subject, minute)
        # before ranking/slicing so "10 latest emails" never shows the same email twice.
        dedup_indices, duplicates_collapsed = collapse_duplicate_deliveries(raw_candidates)
        dedup_candidates = [raw_candidates[i] for i in dedup_indices]
        dedup_payloads = [meta_payloads[i] for i in dedup_indices]
        dedup_fused = [fused[i] for i in dedup_indices]
        kept = set(dedup_indices)
        self._repeats = tuple(
            identity
            for index, item in enumerate(fused)
            if index not in kept
            for identity in self._stands_for[item["id"]]
        )

        used_semantic = False
        is_pure_recency = (not queries) if pure_recency is None else bool(pure_recency)
        if is_pure_recency:
            # Strict newest-first chronology for "latest emails" / "recent mail" listings;
            # never scramble chronological inbox listings with semantic reranking.
            ordered_indices = sorted(
                range(len(dedup_candidates)),
                key=lambda idx: int(dedup_payloads[idx].get("internalDate") or 0),
                reverse=True,
            )
        elif intent and len(dedup_candidates) > 1:
            ordered_indices, used_semantic = await asyncio.to_thread(
                rerank_mail_candidates,
                intent,
                dedup_candidates,
                embedding_client=embedding_client,
            )
        else:
            ordered_indices = list(range(len(dedup_candidates)))

        assessed = len(raw_candidates)
        selected_indices = ordered_indices[:limit]
        items_omitted = len(ordered_indices) > limit

        hydrate_count = min(read_top_bodies, len(selected_indices))
        body_payloads: dict[int, dict[str, Any]] = {}
        if hydrate_count > 0:
            top_indices = selected_indices[:hydrate_count]
            top_ids = [dedup_fused[idx]["id"] for idx in top_indices]
            full_request = {"format": "full", "fields": _FULL_FIELDS}

            async def fetch_full(identity: str) -> dict[str, Any]:
                payload = await self._get(
                    client, token, f"/messages/{identity}", full_request, recheck=False
                )
                if payload.get("id") != identity:
                    raise GmailMetadataError("invalid_response")
                _validate_message(payload, max_headers=400)
                return payload

            await self.require_current()
            hydrated = await in_listing_order(top_ids, fetch_full)
            await self.require_current()
            for idx, payload in zip(top_indices, hydrated, strict=True):
                body_payloads[idx] = payload

        content_shortened = False
        body_allowance = (
            max(1000, min(8000, (_BODY_TEXT_BUDGET - 4000) // max(1, hydrate_count)))
            if hydrate_count > 0
            else 0
        )
        items: list[dict[str, Any]] = []
        ordered_msg_ids: list[str] = []
        ordered_thread_ids: list[str] = []

        for ordinal, idx in enumerate(selected_indices, 1):
            base = dict(dedup_candidates[idx])
            if idx in body_payloads:
                full_item = self._message_item(
                    body_payloads[idx],
                    mailbox,
                    with_body=True,
                    include_attachments=True,
                )
                body_text, cut_body = cap_utf8(full_item["body"], body_allowance)
                base["body"] = body_text
                base["body_truncated"] = cut_body
                base.update({key: full_item[key] for key in ("to", "cc") if key in full_item})
                content_shortened = content_shortened or cut_body
                if full_item.get("attachments"):
                    base["attachments"] = full_item["attachments"]
                if full_item.get("attachment_details"):
                    base["attachment_details"] = full_item["attachment_details"]
                if full_item.get("extracted_links"):
                    base["extracted_links"] = full_item["extracted_links"]
                if full_item.get("gmail_web_link") and not base.get("gmail_web_link"):
                    base["gmail_web_link"] = full_item["gmail_web_link"]

            subject, cut_subject = _label(base["subject"], 320)
            sender, cut_sender = _label(base["sender"], 160)
            content_shortened = content_shortened or cut_subject or cut_sender
            projected: dict[str, Any] = {
                "source_ref": f"mail:{ordinal}",
                "subject": subject,
                "sender": sender,
                "received_at": base["received_at"],
                "unread": base["unread"],
                **_standing(base),
            }
            if base.get("received_at_local"):
                projected["received_at_local"] = base["received_at_local"]
            if base.get("snippet"):
                projected["snippet"] = base["snippet"]
            if base.get("recipient"):
                recipient, cut_recipient = _label(base["recipient"], 160)
                content_shortened = content_shortened or cut_recipient
                projected["recipient"] = recipient
            if "body" in base:
                projected["body"] = base["body"]
                projected["body_truncated"] = base["body_truncated"]
            if base.get("attachments"):
                projected["attachments"] = base["attachments"]
            if base.get("attachment_details"):
                projected["attachment_details"] = base["attachment_details"]
            if self._expose_message_links:
                for key in (
                    "gmail_web_link",
                    "extracted_links",
                    "rfc822_message_id",
                    "in_reply_to",
                    "references",
                ):
                    if key in base:
                        projected[key] = base[key]
            if dedup_fused[idx]["thread_hits"] > 1:
                projected["thread_hits"] = dedup_fused[idx]["thread_hits"]
            items.append(projected)
            ordered_msg_ids.append(dedup_fused[idx]["id"])
            ordered_thread_ids.append(dedup_fused[idx]["threadId"])

        # For a bounded "latest N emails" request (pure recency), an inbox having
        # more than N total emails is expected, NOT incomplete coverage!
        effective_truncated = (
            content_shortened
            if is_pure_recency
            else (matches_beyond_page or items_omitted or content_shortened)
        )
        result: dict[str, Any] = {
            "status": "ok",
            "operation": "search_hybrid",
            "mailbox": mailbox,
            "untrusted_external_content": items,
            "truncated": effective_truncated,
            "metadata_only": hydrate_count == 0,
            "one_page_only": True,
            "semantic_reranked": used_semantic,
            "duplicates_collapsed": duplicates_collapsed,
        }
        while len(json.dumps(result, ensure_ascii=False).encode("utf-8")) > 24000 and items:
            items.pop()
            items_omitted = True
            result["truncated"] = True

        surviving_msg_ids = ordered_msg_ids[: len(items)]
        surviving_thread_ids = ordered_thread_ids[: len(items)]
        self._offered_message_ids = (
            tuple(surviving_msg_ids)
            if len(surviving_msg_ids) == len(items)
            and all(_ID.fullmatch(value) for value in surviving_msg_ids)
            else ()
        )
        self._offered_thread_ids = (
            tuple(surviving_thread_ids)
            if len(surviving_thread_ids) == len(items)
            and all(_ID.fullmatch(value) for value in surviving_thread_ids)
            else ()
        )
        result["coverage"] = {
            "operation": "search_hybrid",
            "mailbox": mailbox,
            "scope": "search" if queries else "newest",
            "unit": "messages",
            "assessed": assessed,
            "returned": len(items),
            "matches_beyond_page": matches_beyond_page,
            "items_omitted": items_omitted,
            "content_shortened": content_shortened,
            "duplicates_collapsed": duplicates_collapsed,
            "content_depth": "message" if hydrate_count > 0 else "metadata",
            "one_page_only": True,
            "more_to_show": matches_beyond_page or items_omitted or len(in_thread) > len(fused),
        }
        return result

    async def _read_threads(
        self,
        *,
        client: httpx.AsyncClient,
        token: str,
        raw_ids: tuple[str, ...],
        by_thread_id: bool,
        mailbox: Mailbox,
        whole_thread: bool,
        include_headers: bool = False,
        every_message: bool = False,
        long_thread: bool = False,
    ) -> dict[str, Any]:
        """Fetch full chronological threads or individual messages by verified provider ID."""
        resolved_thread_ids: list[str] = []
        if whole_thread and not by_thread_id:

            async def resolve_tid(msg_id: str) -> dict[str, Any]:
                payload = await self._get(
                    client,
                    token,
                    f"/messages/{msg_id}",
                    {"format": "minimal", "fields": "id,threadId"},
                    recheck=False,
                )
                tid = payload.get("threadId")
                if (
                    payload.get("id") != msg_id
                    or not isinstance(tid, str)
                    or not _ID.fullmatch(tid)
                ):
                    raise GmailMetadataError("invalid_response")
                return payload

            await self.require_current()
            resolved = await in_listing_order(list(raw_ids), resolve_tid)
            await self.require_current()
            for item in resolved:
                tid = str(item["threadId"])
                if tid not in resolved_thread_ids:
                    resolved_thread_ids.append(tid)
            fetch_ids = resolved_thread_ids
            is_threads = True
        elif whole_thread and by_thread_id:
            fetch_ids = list(raw_ids)
            is_threads = True
        else:
            fetch_ids = list(raw_ids)
            is_threads = False

        full_fields = f"{_FULL_FIELDS},sizeEstimate" if include_headers else _FULL_FIELDS
        if every_message:
            full_fields += ",snippet"
        fields = f"id,messages({full_fields})" if is_threads else full_fields
        request = {"format": "full", "fields": fields}

        async def fetch(identity: str) -> dict[str, Any]:
            payload = await self._get(
                client,
                token,
                f"/{'threads' if is_threads else 'messages'}/{identity}",
                request,
                recheck=False,
            )
            if payload.get("id") != identity:
                raise GmailMetadataError("invalid_response")
            if is_threads:
                messages = payload.get("messages")
                if not isinstance(messages, list) or not messages or len(messages) > 100:
                    raise GmailMetadataError("invalid_response")
                for message in messages:
                    _validate_message(message, max_headers=400)
            else:
                _validate_message(payload, max_headers=400)
            return payload

        await self.require_current()
        payloads = await in_listing_order(fetch_ids, fetch)
        await self.require_current()
        messages = (
            [m for payload in payloads for m in payload["messages"]] if is_threads else payloads
        )
        if every_message:
            messages = _in_view(
                messages, next((m for m in messages if m.get("id") in raw_ids), None)
            )
        assessed = len(messages)
        conversation = messages
        items_omitted = False
        max_messages = _MAX_FULL_THREAD_MESSAGES if long_thread else _MAX_THREAD_MESSAGES
        if is_threads and len(messages) > max_messages:
            messages = messages[-max_messages:]
            items_omitted = True

        self._written = {str(m.get("id") or ""): m.get("payload") for m in messages}

        raw_items = [
            self._readable_item(
                m,
                mailbox,
                skip_unreadable=every_message or (long_thread and is_threads),
                include_attachments=True,
                include_headers=include_headers,
            )
            for m in messages
        ]
        if long_thread and all(item.get("unreadable") for item in raw_items):
            raise GmailMetadataError("invalid_response")
        ordered_msg_ids = [str(m.get("id") or "") for m in messages]
        ordered_thread_ids = [str(m.get("threadId") or "") for m in messages]
        json_budget = _ANALYSIS_RESULT_JSON_BUDGET if long_thread else _RESULT_JSON_BUDGET
        if long_thread:
            _drop_repeats(raw_items, messages)
            _newest_first_budget(raw_items, _ANALYSIS_BODY_TEXT_BUDGET)
        allowance = max(800, min(12000, _BODY_TEXT_BUDGET // max(1, len(raw_items))))
        content_shortened = False
        items: list[dict[str, Any]] = []
        thread_refs: dict[str, str] = {}

        for ordinal, (raw_item, msg) in enumerate(zip(raw_items, messages, strict=True), 1):
            body_text, cut_body = (
                (raw_item["body"], raw_item["body_truncated"])
                if long_thread
                else cap_utf8(raw_item["body"], allowance)
            )
            subject, cut_subject = _label(raw_item["subject"], 320)
            sender, cut_sender = _label(raw_item["sender"], 160)
            content_shortened = content_shortened or cut_body or cut_subject or cut_sender
            projected: dict[str, Any] = {
                "source_ref": f"mail:{ordinal}",
                "subject": subject,
                "sender": sender,
                "received_at": raw_item["received_at"],
                "unread": raw_item["unread"],
                **_standing(raw_item),
                "body": body_text,
                "body_truncated": cut_body,
            }
            if raw_item.get("unreadable"):
                projected["unreadable"] = True
            if raw_item.get("received_at_local"):
                projected["received_at_local"] = raw_item["received_at_local"]
            if raw_item.get("recipient"):
                recipient, cut_recipient = _label(raw_item["recipient"], 160)
                content_shortened = content_shortened or cut_recipient
                projected["recipient"] = recipient
            if raw_item.get("attachments"):
                projected["attachments"] = raw_item["attachments"]
            if raw_item.get("attachment_details"):
                projected["attachment_details"] = raw_item["attachment_details"]
            if raw_item.get("headers_metadata"):
                projected["headers_metadata"] = raw_item["headers_metadata"]
            if raw_item.get("auth_security"):
                projected["auth_security"] = raw_item["auth_security"]
            if self._expose_message_links:
                for key in (
                    "gmail_web_link",
                    "extracted_links",
                    "rfc822_message_id",
                    "in_reply_to",
                    "references",
                ):
                    if key in raw_item:
                        projected[key] = raw_item[key]
            tid = str(msg.get("threadId") or "")
            if tid:
                projected["thread_ref"] = thread_refs.setdefault(
                    tid, f"thread:{len(thread_refs) + 1}"
                )
            items.append(projected)

        result: dict[str, Any] = {
            "status": "ok",
            "operation": "read_thread" if is_threads else "read_message_by_id",
            "mailbox": mailbox,
            "untrusted_external_content": items,
            "truncated": items_omitted or content_shortened,
            "metadata_only": False,
            "one_page_only": True,
        }
        popped_front = 0
        while (
            len(json.dumps(result, ensure_ascii=False).encode("utf-8")) > json_budget
            and len(items) > 1
        ):
            # Prefer dropping the oldest thread message first so latest updates stay visible.
            items.pop(0)
            popped_front += 1
            items_omitted = True
            result["truncated"] = True
        while len(json.dumps(result, ensure_ascii=False).encode("utf-8")) > json_budget and items:
            items.pop()
            items_omitted = True
            result["truncated"] = True

        if every_message:
            self._left_out = tuple(
                (str(m["id"]), self._header_only(m, mailbox))
                for m in conversation[: len(conversation) - len(items)]
            )
        surviving_msg_ids = ordered_msg_ids[popped_front : popped_front + len(items)]
        surviving_thread_ids = ordered_thread_ids[popped_front : popped_front + len(items)]
        self._offered_message_ids = (
            tuple(surviving_msg_ids)
            if len(surviving_msg_ids) == len(items)
            and all(_ID.fullmatch(value) for value in surviving_msg_ids)
            else ()
        )
        self._offered_thread_ids = (
            tuple(surviving_thread_ids)
            if len(surviving_thread_ids) == len(items)
            and all(_ID.fullmatch(value) for value in surviving_thread_ids)
            else ()
        )
        result["coverage"] = {
            "operation": result["operation"],
            "mailbox": mailbox,
            "scope": "selected",
            "unit": "messages",
            "assessed": assessed,
            "returned": len(items),
            "matches_beyond_page": False,
            "items_omitted": items_omitted,
            "content_shortened": content_shortened,
            "content_depth": "message",
            "one_page_only": True,
        }
        return result

    def _header_only(self, message: dict[str, Any], mailbox: Mailbox) -> dict[str, Any]:
        """Who, about what and when, with Gmail's first line. No body."""
        item = self._message_item(message, mailbox, include_snippet=True)
        return {
            "subject": _label(item["subject"], 320)[0],
            "sender": _label(item["sender"], 160)[0],
            "received_at": item["received_at"],
            "preview": _label(item.get("snippet") or "", 200)[0],
        }

    def _gmail_web_link(self, thread_id: Any) -> str | None:
        if (
            not self._expose_message_links
            or not isinstance(thread_id, str)
            or not _ID.fullmatch(thread_id)
        ):
            return None
        account = self._account_email
        if account is None or (isinstance(account, str) and not account.strip()):
            return f"https://mail.google.com/mail/u/0/#all/{thread_id}"
        if (
            not isinstance(account, str)
            or len(account) > 320
            or not re.fullmatch(r"[^\s@<>,]+@[^\s@<>,]+", account)
        ):
            return None
        return f"https://mail.google.com/mail/?authuser={quote(account, safe='')}#all/{thread_id}"

    def _readable_item(
        self, message: dict[str, Any], mailbox: str, *, skip_unreadable: bool, **parts: bool
    ) -> dict[str, Any]:
        """One message with its text. In a thread, one that cannot be decoded keeps its place."""
        try:
            return self._message_item(message, mailbox, with_body=True, **parts)
        except GmailMetadataError:
            if not skip_unreadable:
                raise
            parts.pop("include_attachments", None)
            return {**self._message_item(message, mailbox, **parts), "body": "", "unreadable": True}

    def _message_item(
        self,
        payload: dict[str, Any],
        mailbox: str,
        *,
        with_body: bool = False,
        include_snippet: bool = False,
        include_attachments: bool = False,
        include_headers: bool = False,
    ) -> dict[str, Any]:
        headers = self._gmail._extract_headers(payload)
        sender, email = self._gmail._parse_from_header(headers.get("from", ""))
        received = self._gmail._message_received_at(payload, headers)
        if self._timezone_name and self._timezone_name != "UTC" and received is not None:
            iso_local, display_local, _ = format_local_timestamp(received, self._timezone_name)
        else:
            iso_local = received.isoformat() if received else None
            display_local = None
        item: dict[str, Any] = {
            "subject": headers.get("subject") or "(no subject)",
            "sender": sender or email or "Unknown sender",
            **({"sender_email": email} if email else {}),
            "received_at": iso_local,
            "unread": "UNREAD" in payload.get("labelIds", []),
        }
        if "DRAFT" in payload.get("labelIds", []):
            item["draft"] = True
        if with_body:
            # Only a full read carries every header, so only it can say who was asked.
            for key in ("to", "cc"):
                if headers.get(key):
                    item[key] = _recipient_label(headers[key], 8, self._account_email)
        if self._expose_message_links:
            link = self._gmail_web_link(payload.get("threadId"))
            if link:
                item["gmail_web_link"] = link
            for source, target in (
                ("message-id", "rfc822_message_id"),
                ("in-reply-to", "in_reply_to"),
                ("references", "references"),
            ):
                value = headers.get(source)
                if isinstance(value, str) and value.strip():
                    item[target] = _label(value, 512)[0]
        if display_local:
            item["received_at_local"] = display_local
        if mailbox == "sent" or (include_snippet and headers.get("to")):
            # Sent mail (and hybrid anywhere views) benefit from counterparty recipients.
            item["recipient"] = _recipient_label(headers.get("to", ""))
        if include_snippet:
            snippet = clean_snippet(payload.get("snippet"))
            if snippet:
                item["snippet"] = snippet
        if with_body:
            try:
                if self._expose_message_links:
                    item["body"], links = message_text_with_links(payload["payload"])
                    links = _merge_plain_body_links(item["body"], links)
                    if links:
                        item["extracted_links"] = links
                else:
                    item["body"] = message_text(payload["payload"])
            except MessageTextError:
                raise GmailMetadataError("invalid_response") from None
            if include_attachments:
                files = attachment_filenames(payload["payload"], max_files=25)
                if files:
                    item["attachments"] = files
                details = _extract_attachment_details(payload.get("payload"))
                if details:
                    item["attachment_details"] = _public_attachment_details(details)
        if include_headers:
            raw_hdr_list = (payload.get("payload") or {}).get("headers") or []
            received_hops = [
                str(h.get("value") or "")
                for h in raw_hdr_list
                if isinstance(h, dict) and str(h.get("name") or "").lower() == "received"
            ]
            item["headers_metadata"] = {
                "from": (headers.get("from") or "")[:240],
                "to": (headers.get("to") or "")[:300],
                "cc": (headers.get("cc") or "")[:300],
                "reply_to": (headers.get("reply-to") or "")[:240],
                "return_path": (headers.get("return-path") or "")[:240],
                "auto_submitted": (headers.get("auto-submitted") or "")[:80],
                "message_id_header": (headers.get("message-id") or "")[:200],
                "in_reply_to": (headers.get("in-reply-to") or "")[:200],
                "date_header": (headers.get("date") or "")[:120],
                "labels": list(payload.get("labelIds") or []),
                "size_bytes": payload.get("sizeEstimate"),
            }
            item["auth_security"] = parse_auth_and_security_headers(
                headers,
                received_headers=received_hops,
                raw_headers=raw_hdr_list,
                trusted_authserv_ids=GMAIL_TRUSTED_AUTHSERV_IDS,
                trusted_receiver_suffixes=GMAIL_TRUSTED_RECEIVER_SUFFIXES,
            )
        return item
