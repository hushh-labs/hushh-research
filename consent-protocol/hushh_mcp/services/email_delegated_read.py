"""Nonpersisting, two-stage Mail read orchestration for One's conversation.

The planner sees only the person's request. A separate tool-less interpreter
sees the bounded metadata, or bounded message text when the person asked to
read mail. No model that has read external content may select another
operation in this hop. The existing Email/ADK genes own all semantics.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import logging
import re
import time
from collections.abc import Awaitable, Callable, Iterator, Mapping
from contextlib import contextmanager
from datetime import date, datetime, timedelta
from datetime import timezone as datetime_timezone
from typing import Any, Literal
from zoneinfo import ZoneInfo

from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator, model_validator

from hushh_mcp.agents.email.runtime import run_email_gene
from hushh_mcp.services.drive_links import drive_links
from hushh_mcp.services.email_mail_brief import (
    ANALYSIS_CATEGORIES,
    AnalysisCategory,
    MailAnalysisFinding,
    MailAnalysisWireAnswer,
    mail_analysis_outcome,
    read_sender_summary,
)
from hushh_mcp.services.email_mail_brief import (
    MailAnalysisAnswer as MailAnalysisAnswer,
)
from hushh_mcp.services.gmail_metadata_reader import (
    MAX_ALSO_FIND,
    MAX_ANALYSIS_MESSAGES,
    MAX_BODY_MESSAGES,
    GmailMetadataError,
    GmailMetadataReader,
    RequireAccess,
    asks_for_files,
)
from hushh_mcp.services.gmail_personal_information_request_service import (
    SensitiveRequestAssessment,
    get_personal_gmail_information_request_service,
)
from hushh_mcp.services.gmail_receipts_service import GmailApiError
from hushh_mcp.services.mail_search_answer import (
    MAX_LINKED,
    MailFactCard,
    answer_text,
    email_line,
    fact_cards,
)
from hushh_mcp.services.mail_search_pages import MailSearchPlace, progress_line, search_place
from hushh_mcp.services.owner_time import owner_zone

logger = logging.getLogger(__name__)


class MailLatencySpan:
    """Lets a caller report a stage that returned normally but did not succeed
    (an unknown send outcome, an analysis that failed in some categories)."""

    __slots__ = ("status",)

    def __init__(self) -> None:
        self.status = "ok"


@contextmanager
def mail_latency(stage: str, log: logging.Logger | None = None) -> Iterator[MailLatencySpan]:
    """Log how long one Mail stage took, with bounded metadata only.

    ``stage`` and the status are short authored enums. Nothing from the
    request, the mailbox or a provider error is ever formatted into the line,
    and every token stays under the log redactor's 24-character threshold.
    A block that returns normally logs ``ok`` unless it set ``span.status``.
    """

    started = time.monotonic()
    outcome = "failed"
    span = MailLatencySpan()
    try:
        yield span
        outcome = span.status if 0 < len(span.status) < 24 else "ok"
    except TimeoutError:
        outcome = "timeout"
        raise
    except asyncio.CancelledError:
        outcome = "cancelled"
        raise
    except GmailMetadataError as exc:
        outcome = exc.code if len(exc.code) < 24 else "refused"
        raise
    finally:
        (log or logger).info(
            "one_voice.mail.latency stage=%s ms=%d status=%s",
            stage,
            int((time.monotonic() - started) * 1000),
            outcome,
        )


# Per-attempt analyzer timeout and outer job deadline. Giving the outer job
# headroom over a single attempt allows run_email_gene's one transient retry
# (0.5 s backoff + second attempt) to finish instead of being cancelled mid-retry.
_ANALYSIS_ATTEMPT_TIMEOUT = 25.0
_ANALYSIS_CATEGORY_DEADLINE = 55.0
# One delegated read's wall clock. The tail is kept for the answer stage
# (analysis is bounded at 55 s per job): the mailbox read stops when only
# the reserve remains, so mail that was read is answered instead of dropped.
_READ_DEADLINE_SECONDS = 120.0
_PLAN_SECONDS = 20.0
_PLACES_SECONDS = 1.0
_ANSWER_RESERVE_SECONDS = 60.0
_DEADLINE_NOTHING_READ = (
    "I ran out of time before I could read your mail. Please try again in a moment."
)


class MailReadPlan(BaseModel):
    # Asked for by name: the model may leave out what is optional. "my 3 newest" then read one
    # email, "What can wait?" got the whole brief, urgent emails too, and One told a brief twice.
    model_config = ConfigDict(
        extra="forbid",
        strict=True,
        json_schema_extra={"required": ["operation", "brief_view", "limit", "reading_is_all"]},
    )
    operation: Literal[
        "mail_brief",
        "list_followups",
        "list_needs_reply",
        "list_recent",
        "search_inbox",
        "read_message",
        "read_thread",
        "read_offered",
        # The next page of the mail just listed. The server holds where that list stopped.
        "next_results",
        "analyze_mail",
        # A receipts, invoices or spending question. One answers it with its own
        # receipt functions; this specialist reads nothing for it.
        "use_receipt_functions",
        "clarify",
    ]
    brief_view: Literal["overview", "can_wait", "done_or_stale", "older"] = "overview"
    query: str = Field(default="", max_length=512)
    # One more search for each further thing asked about, so "my order and my
    # appointment" is one read and one answer.
    also_find: list[str] = Field(default_factory=list, max_length=MAX_ALSO_FIND)
    # Nothing is left for One to do, so the answer can go to the person as it is.
    reading_is_all: bool = False
    # Decided from the person's words before any mail is read, so an email cannot ask for one.
    # A recent-mail page can skip interpretation only when the person asked
    # simply to see the list. Omission remains the full-answer path.
    presentation_intent: Literal["show_list", "answer_question"] = Field(
        default="answer_question",
        description=(
            "show_list only for a simple recent-mail listing fully answered by a count "
            "and visible rows; answer_question for sender, subject, date, content, "
            "summary, or comparison requests"
        ),
    )
    # Omitted means the operation's default: ten listed, one message read, 40 analyzed.
    limit: int | None = Field(
        default=None,
        ge=1,
        le=50,
        description=(
            "How many emails they asked for: 3 for 'my 3 newest', for read_message too. "
            "Null only when they named no number."
        ),
    )
    mailbox: Literal["inbox", "sent", "anywhere"] = "inbox"
    clarification: str = Field(default="", max_length=500)
    categories: list[AnalysisCategory] = Field(default_factory=list, max_length=5)
    # The model must explicitly distinguish "newest" from a reference to the
    # last shown list. An absent anchor never silently becomes the newest mail.
    target_origin: Literal["newest", "offered"] | None = None
    ordinal: int | None = Field(default=None, ge=1, le=50)
    # The one mailbox the person named, copied from the mailboxes they have.
    account: str = Field(default="", max_length=320)


class MailReadOffer(BaseModel):
    """Private, short-lived exact selection carried by One's encrypted session."""

    model_config = ConfigDict(extra="forbid", strict=True)
    owner_id: str = Field(min_length=1, max_length=256)
    conversation_id: str = Field(min_length=1, max_length=256)
    account: str = Field(min_length=1, max_length=256)
    mailbox: Literal["inbox", "sent", "anywhere"]
    message_ids: list[str] = Field(max_length=50)
    # Bound even when the first week produced no selectable messages.
    brief_connections: list[str] = Field(default_factory=list, max_length=50)
    thread_ids: list[str] = Field(default_factory=list, max_length=50)
    ordinal_accounts: list[str] = Field(default_factory=list, max_length=50)
    ordinal_connections: list[str] = Field(default_factory=list, max_length=50)
    brief_states: list[
        Literal["needs_owner", "can_wait", "waiting", "fyi", "update", "expired", "new", "settled"]
    ] = Field(default_factory=list, max_length=50)
    brief_account: str = Field(default="", max_length=320)
    brief_start: str | None = Field(default=None, pattern=r"^\d{4}-\d{2}-\d{2}$")
    created_at_ms: int = Field(ge=1)
    selected_ordinal: int | None = Field(default=None, ge=1, le=50)
    pod_credential_id: str | None = Field(default=None, pattern=r"^[A-Za-z0-9_-]{1,128}$")
    #: Where the search behind this list stopped. Absent when it showed everything.
    search: MailSearchPlace | None = None

    @model_validator(mode="before")
    @classmethod
    def reject_ambiguous_cross_account_ids(cls, data: Any) -> Any:
        """Reject mismatched or cross-account colliding message_ids before valid_ids runs."""
        if not isinstance(data, Mapping):
            return data
        raw_ids = data.get("message_ids")
        raw_accounts = data.get("ordinal_accounts")
        if isinstance(raw_ids, list) and isinstance(raw_accounts, list) and raw_accounts:
            if len(raw_accounts) != len(raw_ids):
                raise ValueError("ambiguous_cross_account_mail_offer")
            seen_by_id: dict[str, str] = {}
            for mid, acct in zip(raw_ids, raw_accounts, strict=True):
                if not isinstance(mid, str) or not isinstance(acct, str):
                    continue
                prior = seen_by_id.get(mid)
                if prior is not None and prior != acct:
                    raise ValueError("ambiguous_cross_account_mail_offer")
                seen_by_id[mid] = acct
        return data

    @field_validator("ordinal_accounts", "ordinal_connections", "brief_connections")
    @classmethod
    def valid_ordinal_accounts(cls, values: list[str]) -> list[str]:
        if any(
            not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9_.:-]{1,128}", value)
            for value in values
        ):
            raise ValueError("invalid_mail_offer_accounts")
        return values

    @field_validator("message_ids")
    @classmethod
    def valid_ids(cls, values: list[str]) -> list[str]:
        if len(set(values)) != len(values) or any(
            not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,200}", value)
            for value in values
        ):
            raise ValueError("invalid_mail_offer_ids")
        return values

    @field_validator("thread_ids")
    @classmethod
    def valid_thread_ids(cls, values: list[str]) -> list[str]:
        if any(
            not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,200}", value)
            for value in values
        ):
            raise ValueError("invalid_mail_offer_thread_ids")
        return values

    @model_validator(mode="after")
    def aligned(self) -> MailReadOffer:
        size = len(self.message_ids)
        if self.brief_connections:
            if not self.brief_start or self.mailbox != "inbox" or self.search:
                raise ValueError("unbound_brief_scope")
            if not set(self.ordinal_connections).issubset(self.brief_connections):
                raise ValueError("mismatched_brief_scope")
        if not size and (not self.brief_connections or self.selected_ordinal is not None):
            raise ValueError("missing_mail_selection")
        for values in (
            self.ordinal_accounts,
            self.ordinal_connections,
            self.thread_ids,
            self.brief_states,
        ):
            if values and len(values) != size:
                raise ValueError("misaligned_mail_offer")
        if self.brief_states and not (
            self.thread_ids and self.ordinal_connections and self.brief_start
        ):
            raise ValueError("unbound_brief")
        return self

    def connection_id_at(self, ordinal: int) -> str | None:
        if 1 <= ordinal <= len(self.ordinal_connections):
            return self.ordinal_connections[ordinal - 1]
        if len(self.ordinal_connections) == 1 and ordinal == self.selected_ordinal:
            return self.ordinal_connections[0]
        return self.pod_credential_id if self.message_id_at(ordinal) else None

    def revision_token(self) -> str:
        """Stable server fingerprint of this exact offer order, account binding, and threads."""
        digest = hashlib.sha256(
            json.dumps(
                [
                    self.owner_id,
                    self.conversation_id,
                    self.account,
                    self.mailbox,
                    self.created_at_ms,
                    self.message_ids,
                    self.thread_ids,
                    self.ordinal_accounts,
                    self.ordinal_connections,
                    self.brief_connections,
                    self.pod_credential_id,
                ],
                separators=(",", ":"),
            ).encode("utf-8")
        ).hexdigest()[:24]
        return f"off_{digest}"

    def message_id_at(self, ordinal: int) -> str | None:
        if 1 <= ordinal <= len(self.message_ids):
            return self.message_ids[ordinal - 1]
        if len(self.message_ids) == 1 and ordinal == self.selected_ordinal:
            return self.message_ids[0]
        return None

    def thread_id_at(self, ordinal: int) -> str | None:
        if 1 <= ordinal <= len(self.thread_ids):
            return self.thread_ids[ordinal - 1]
        if len(self.thread_ids) == 1 and ordinal == self.selected_ordinal:
            return self.thread_ids[0]
        return None

    def account_id_at(self, ordinal: int) -> str | None:
        if 1 <= ordinal <= len(self.ordinal_accounts):
            return self.ordinal_accounts[ordinal - 1]
        if len(self.ordinal_accounts) == 1 and ordinal == self.selected_ordinal:
            return self.ordinal_accounts[0]
        return None


# The offer names exact emails for one owner and one chat, and any newer list replaces it, so
# it can outlive a slow reader. Five minutes ran out while the person was still reading.
_OFFER_LIFETIME_MS = 60 * 60 * 1000


def current_mail_read_offer(
    raw: Any, *, owner_id: str, conversation_id: str, now_ms: int | None = None
) -> MailReadOffer | None:
    """Reject stale, cross-owner or cross-conversation selections before a read."""

    try:
        offer = MailReadOffer.model_validate(raw)
    except (ValidationError, TypeError, ValueError):
        return None
    now = int(time.time() * 1000) if now_ms is None else now_ms
    if (
        offer.owner_id != owner_id
        or offer.conversation_id != conversation_id
        or now - offer.created_at_ms > _OFFER_LIFETIME_MS
        or offer.created_at_ms - now > 5_000
    ):
        return None
    return offer


def make_mail_read_offer(raw: Any, *, owner_id: str, conversation_id: str) -> dict[str, Any] | None:
    """Bind only a reader-minted exact offer to the authenticated chat session."""

    if not isinstance(raw, dict):
        return None
    if "created_at_ms" in raw:
        # A scoped follow-up with no matches can keep the exact previous
        # selection, but cannot renew it, move it to another chat or rebind it.
        prior = current_mail_read_offer(raw, owner_id=owner_id, conversation_id=conversation_id)
        return prior.model_dump(mode="json", exclude_none=True) if prior else None
    payload: dict[str, Any] = {
        "owner_id": owner_id,
        "conversation_id": conversation_id,
        "account": raw.get("account"),
        "mailbox": raw.get("mailbox"),
        "message_ids": raw.get("message_ids"),
        "created_at_ms": int(time.time() * 1000),
        "selected_ordinal": raw.get("selected_ordinal"),
        "pod_credential_id": raw.get("pod_credential_id"),
    }
    for name in (
        "ordinal_connections",
        "brief_states",
        "brief_start",
        "brief_account",
        "brief_connections",
    ):
        if raw.get(name):
            payload[name] = raw[name]
    raw_threads = raw.get("thread_ids")
    if isinstance(raw_threads, list) and raw_threads:
        payload["thread_ids"] = raw_threads
    raw_accounts = raw.get("ordinal_accounts")
    if isinstance(raw_accounts, list) and raw_accounts:
        payload["ordinal_accounts"] = raw_accounts
    if raw.get("search"):
        payload["search"] = raw["search"]
    try:
        offer = MailReadOffer.model_validate(payload)
    except (ValidationError, TypeError, ValueError):
        return None
    dumped = offer.model_dump(mode="json")
    for name in (
        "ordinal_connections",
        "brief_states",
        "brief_start",
        "brief_account",
        "brief_connections",
    ):
        if not dumped.get(name):
            dumped.pop(name, None)
    if not dumped.get("thread_ids"):
        dumped.pop("thread_ids", None)
    if not dumped.get("ordinal_accounts"):
        dumped.pop("ordinal_accounts", None)
    if not dumped.get("search"):
        dumped.pop("search", None)
    return dumped


class MailItemGist(BaseModel):
    """What one message is about, for the row that shows it.

    Scalars only. A nested bounded array inside a bounded array is what made
    Vertex answer 400 INVALID_ARGUMENT for the Drive suggestions schema
    (measured 2026-09-25, see ``drive_suggestion_service``), so this object
    stays flat and its bound lives on the list that holds it.
    """

    model_config = ConfigDict(extra="forbid", strict=True)
    source_ref: str = Field(pattern=r"^mail:(?:[1-9]|[1-4][0-9]|50)$")
    gist: str = Field(min_length=1, max_length=280)


class MailReadAnswer(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    answer: str = Field(min_length=1, max_length=4000)
    source_refs: list[str] = Field(default_factory=list, max_length=50)
    # One line per message the person can see, so a row says what it is about
    # instead of only who sent it. Only rows whose text was actually supplied
    # may carry one; see the validation in ``run_delegated_mail_read``.
    item_summaries: list[MailItemGist] = Field(default_factory=list, max_length=50)
    cards: list[MailFactCard] = Field(default_factory=list, max_length=3)


_ERRORS = {
    "connect_required": "Connect Mail in Connections to search your inbox.",
    "reconnect_required": "Reconnect Mail in Connections to continue.",
    "connection_changed": "Your Mail connection changed. Please try that request again.",
    "permission_denied": "Mail did not allow that read. Check your connection permissions.",
    "quota_exceeded": "Gmail's daily read limit was reached. Please try again later.",
    "domain_policy": "Your Google Workspace policy does not allow this Mail read.",
    "retryable": "Gmail is temporarily unavailable. Please try again.",
    "internal_error": "I couldn't finish checking your inbox just now. Please try again.",
    "source_changed": "The inbox changed during that read. Please try again.",
    "response_too_large": "That inbox result is too large. Try a narrower search.",
    "invalid_argument": (
        "Please ask for your recent emails, an inbox search, messages needing a reply, "
        "or an email or conversation to read."
    ),
}

# Auth, permission, and verified upstream provider errors that must surface directly
# rather than being masked by a recent-inbox fallback.
_HARD_NEEDS_REPLY_ERRORS = frozenset(
    {
        "connect_required",
        "reconnect_required",
        "connection_changed",
        "permission_denied",
        "quota_exceeded",
        "domain_policy",
        "retryable",
        "invalid_argument",
    }
)


def _gmail_api_error_code(exc: GmailApiError) -> str:
    if exc.code == "GMAIL_NOT_CONNECTED":
        return "connect_required"
    if exc.code in {"GMAIL_READ_PERMISSION_REQUIRED", "GMAIL_REAUTH_REQUIRED"}:
        return "reconnect_required"
    if exc.status_code in {401, 403}:
        return "reconnect_required"
    if exc.status_code in {429, 500, 502, 503, 504} or exc.code == "GMAIL_PROVIDER_RETRYABLE":
        return "retryable"
    if exc.status_code == 409:
        return "connection_changed"
    return "internal_error"


# Calendar-date terms in a Gmail query ("after:2026/09/21"). Gmail resolves
# these at midnight Pacific time, not the person's, so a "since Monday" read can
# miss or include a day. They are rewritten to epoch seconds at local midnight
# in the person's timezone; epoch terms the planner already wrote pass through.
_DATE_TERM = re.compile(
    r"(?<![\w:])(after|before|newer|older):(\d{4})[/-](\d{1,2})[/-](\d{1,2})(?![\w/-])",
    re.IGNORECASE,
)
_DATE_OPERATOR = {"after": "after", "newer": "after", "before": "before", "older": "before"}


def _owner_zone(name: str) -> ZoneInfo:
    # One owner-zone rule for every surface; see ``owner_time.owner_zone``.
    zone: ZoneInfo = owner_zone(name)
    return zone


def _epoch_date_terms(query: str, zone: ZoneInfo) -> str:
    """Pin each calendar-date term to local midnight as an epoch-second term."""

    def convert(match: re.Match[str]) -> str:
        operator, year, month, day = match.groups()
        try:
            midnight = datetime(int(year), int(month), int(day), tzinfo=zone)
        except ValueError:
            raise GmailMetadataError("invalid_argument") from None
        return f"{_DATE_OPERATOR[operator.lower()]}:{int(midnight.timestamp())}"

    return _DATE_TERM.sub(convert, query)


_BRACKETS = re.compile(r"[(){}]")
_EXCLUDED_GROUP = re.compile(r"(?<!\S)-(?:[A-Za-z_]+:)?[({][^(){}]*[)}]")
_QUERY_TERM = re.compile(r"(-?)(?:([A-Za-z_]+):)?(\"[^\"]*\"|\S+)")
#: The most emails one listing reads. The rest are the next page.
MAX_LISTED = 25
#: What a read left out. Code tells the owner, so the model that writes the answer never sees it.
_READER_NOTES = frozenset({"coverage", "metadata_only", "one_page_only", "truncated"})
#: Reads that look for mail the person described.
_FINDS = frozenset({"search_inbox", "read_message", "read_thread"})
_DATE_OPERATORS = frozenset({"after", "before", "newer", "older", "newer_than", "older_than"})
#: Operators whose value is a word the email itself holds.
_WORD_OPERATORS = frozenset({"", "from", "to", "cc", "subject", "filename", "list"})


def _broader_query(query: str) -> str:
    """One wider search after nothing matched: any of the words then, or all of it at any time.

    It works on the shape of the query alone, never on what the words are.
    """
    words: list[str] = []
    dates: list[str] = []
    wanted = _BRACKETS.sub(" ", _EXCLUDED_GROUP.sub(" ", query))
    for minus, operator, value in _QUERY_TERM.findall(re.sub(r":\s+", ":", wanted)):
        if operator.lower() in _DATE_OPERATORS:
            dates.append(f"{minus}{operator}:{value}")
        elif not minus and operator.lower() in _WORD_OPERATORS and value not in {"OR", "AND"}:
            # A phrase becomes its words, all of them, in any order.
            word = f"({value[1:-1]})" if " " in value else value.strip('"')
            words += [word] if word not in words else []
    if not words:
        return ""  # "Anything yesterday?" has no wider form that is still the same question.
    any_of = "{" + " ".join(words) + "}" if len(words) > 1 else words[0]
    any_word = " ".join([any_of, *dates])
    if not dates:
        return any_word
    undated = query
    for term in dates:
        undated = undated.replace(term, " ")
    wider = f"({any_word}) OR ({' '.join(undated.split())})"
    return wider if len(wider.encode()) <= 512 else any_word


def _ordinal_accounts(reader: Any) -> tuple[str, ...]:
    """The mailbox of each offered row, so "the second one" is opened where it is."""
    named = getattr(reader, "ordinal_accounts", None)
    return named() if callable(named) else ()


async def _brief_reader(
    gmail: Any,
    user_id: str,
    require_access: RequireAccess,
    boxes: list[Any],
    offer: MailReadOffer,
    ordinal: int,
) -> GmailMetadataReader:
    """One credential-bound ordinal, without falling back to a new main mailbox."""
    from hushh_mcp.services import pod_connector_credentials as store

    slot = offer.account_id_at(ordinal) or "default"
    selected = [box for box in boxes if box.key == slot]
    login = offer.connection_id_at(ordinal)
    bind = getattr(gmail, "bound_reader", None)
    if not callable(bind) or not login or len(selected) != 1 or selected[0].gmail is None:
        raise GmailMetadataError("connection_changed")
    if (
        offer.brief_account
        and (selected[0].email or "").casefold() != offer.brief_account.casefold()
    ):
        raise GmailMetadataError("connection_changed")
    return await store.read_login(
        bind,
        selected[0].gmail,
        user_id,
        require_access,
        offer.account if slot == "default" else "",
        expected_credential_id=login,
    )


async def _mail_places(
    gmail: Any, user_id: str, require_access: RequireAccess, emails: list[tuple[str, str]]
) -> list[dict[str, Any] | None]:
    """Where the app opens each email itself, and its files. None where it cannot."""
    find = getattr(gmail, "mail_places", None)
    if not emails or not callable(find):
        return [None] * len(emails)
    places: list[dict[str, Any] | None] = await find(
        user_id=user_id, require_access=require_access, emails=emails
    )
    return places


def _mail_rows(places: Mapping[int, dict[str, Any] | None]) -> list[dict[str, Any]]:
    """The numbered emails of an answer that the app can open."""
    return [{"number": number, **place} for number, place in places.items() if place]


def _listed(lines: list[str]) -> str:
    """The emails of an answer: one on its own line, more as one list."""
    if len(lines) == 1:
        return f"\n\n{lines[0]}"
    return "\n\n" + "\n".join(f"- {line}" for line in lines) if lines else ""


def _mailbox_note(coverage: dict[str, Any] | None) -> str:
    """Which mailboxes an answer covers, said by code. Nothing when the owner has only one."""
    boxes = (coverage or {}).get("mailboxes") or []
    read = [box["mailbox"] for box in boxes if not box["unread_reason"]]
    unread = [box for box in boxes if box["unread_reason"]]
    if not read:
        return ""
    names = " and ".join(filter(None, [", ".join(read[:-1]), read[-1]]))
    if len(boxes) == 1:
        return f"\n\nI only checked {names}."
    note = "both mailboxes" if len(read) == 2 else f"all {len(read)} mailboxes"
    if not unread:
        return f"\n\nI checked {note}: {names}."
    lost = " and ".join(box["mailbox"] or "another mailbox" for box in unread)
    note = f"\n\nI checked {names}. I couldn't read {lost}, so mail there is not included."
    if any(box["unread_reason"] == "reconnect_required" for box in unread):
        note += " Reconnect it in Connections to include it."
    return note


async def _assess_personal_row(row: dict[str, Any]) -> SensitiveRequestAssessment:
    """Reuse the Email monitor's nonpersisting classifier for an owner read."""
    body = str(row.get("body") or "")
    encoded = base64.urlsafe_b64encode(body.encode("utf-8")).decode("ascii")
    message = {
        "payload": {
            "headers": [{"name": "Subject", "value": str(row.get("subject") or "")}],
            "mimeType": "text/plain",
            "body": {"data": encoded},
        }
    }
    return await get_personal_gmail_information_request_service().assess_without_recording(message)


def _day_only(value: str | None) -> date | None:
    try:
        return date.fromisoformat(value) if value else None
    except ValueError:
        return None


def _due_time(value: str | None, zone: ZoneInfo) -> str | None:
    """A due date with no time means the end of that day for the owner."""
    day = _day_only(value)
    if day is None:
        return value
    return datetime(day.year, day.month, day.day, 23, 59, 59, tzinfo=zone).isoformat()


def _analysis_time(value: str | None) -> bool:
    if value is None or _day_only(value):
        return True
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return False
    return parsed.tzinfo is not None


def _received_at(row: dict[str, Any]) -> datetime | None:
    value = row.get("received_at")
    if not isinstance(value, str):
        return None
    try:
        received = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return received if received.tzinfo is not None else None


def _normalize_raw_finding(entry: Any) -> Any:
    if isinstance(entry, dict) and "update_refs_csv" in entry and "update_refs" not in entry:
        item = dict(entry)
        csv_val = item.pop("update_refs_csv")
        if isinstance(csv_val, str):
            item["update_refs"] = [part.strip() for part in csv_val.split(",") if part.strip()]
        else:
            item["update_refs"] = []
        return item
    return entry


def _validate_extracted_findings(
    raw: Any,
    *,
    rejected_items: list[str] | None = None,
    requested_categories: list[AnalysisCategory],
    rows: list[dict[str, Any]],
    zone: ZoneInfo = ZoneInfo("UTC"),  # noqa: B008
) -> list[dict[str, Any]]:
    """Validate analyzer findings one by one so one malformed item never discards valid ones.

    Security invariants stay strict: invented source_refs and cross-thread or
    non-chronological update_refs are always dropped, and a non-empty response
    where every finding fails validation still fails closed.
    """
    if isinstance(raw, (MailAnalysisAnswer, MailAnalysisWireAnswer)):
        raw_dict: Any = raw.model_dump()
    else:
        raw_dict = raw
    if not isinstance(raw_dict, dict) or not isinstance(raw_dict.get("findings"), list):
        raise ValueError("invalid_mail_analysis_payload")

    raw_findings: list[Any] = raw_dict["findings"]
    by_ref = {row["source_ref"]: row for row in rows}
    requested_set = set(requested_categories)
    if len(raw_findings) > 60:
        raise ValueError("too_many_mail_findings")
    seen: set[tuple[str, ...]] = set()
    result: list[dict[str, Any]] = []
    rejected = 0

    for entry in raw_findings:
        try:
            finding = MailAnalysisFinding.model_validate(_normalize_raw_finding(entry))
        except ValidationError:
            rejected += 1
            logger.warning("one_voice.mail.analysis_finding_skipped reason=schema")
            continue
        if finding.category not in requested_set or finding.source_ref not in by_ref:
            rejected += 1
            logger.warning("one_voice.mail.analysis_finding_skipped reason=invalid_source")
            continue
        if not _analysis_time(finding.due_at) or not _analysis_time(finding.event_at):
            rejected += 1
            logger.warning("one_voice.mail.analysis_finding_skipped reason=invalid_time")
            continue
        key = (
            finding.category,
            finding.source_ref,
            " ".join(finding.detail.split()).casefold(),
            finding.due_at or "",
            finding.event_at or "",
        )
        if key in seen or len(set(finding.update_refs)) != len(finding.update_refs):
            rejected += 1
            logger.warning("one_voice.mail.analysis_finding_skipped reason=duplicate")
            continue
        origin_thread = by_ref[finding.source_ref].get("thread_ref")
        origin_received = _received_at(by_ref[finding.source_ref])
        if any(
            ref not in by_ref
            or ref == finding.source_ref
            or not origin_thread
            or by_ref[ref].get("thread_ref") != origin_thread
            or origin_received is None
            or (updated_at := _received_at(by_ref[ref])) is None
            or updated_at <= origin_received
            for ref in finding.update_refs
        ):
            rejected += 1
            logger.warning("one_voice.mail.analysis_finding_skipped reason=invalid_update_ref")
            continue
        seen.add(key)
        result.append({**finding.model_dump(), "due_at": _due_time(finding.due_at, zone)})

    if rejected and rejected_items is not None:
        rejected_items.append("invalid_findings")
    if raw_findings and not result and rejected > 0:
        raise ValueError("invalid_mail_sources")
    return result


def _analysis_error(error: BaseException) -> str:
    """Return only a bounded classification, never provider text or mailbox details."""
    if isinstance(error, TimeoutError):
        return "analysis_timeout"
    if isinstance(error, (ValueError, ValidationError)):
        return "analysis_invalid_output"
    if isinstance(error, PermissionError):
        return "analysis_denied"
    return "analysis_unavailable"


async def _analyze_rows(
    *,
    rows: list[dict[str, Any]],
    categories: list[AnalysisCategory],
    message: str,
    time_context: dict[str, str],
    user_id: str,
    consent_token: str,
    gene_runner: Callable[..., Awaitable[dict[str, Any]]],
    personal_assessor: Callable[[dict[str, Any]], Awaitable[SensitiveRequestAssessment]],
    issues: list[str] | None = None,
) -> tuple[list[dict[str, Any]], list[AnalysisCategory]]:
    """Classify one bounded page in one shared analyzer pass plus optional personal classifier."""
    if not rows:
        return [], []
    findings: list[dict[str, Any]] = []
    failed: list[AnalysisCategory] = []

    async def personal() -> list[dict[str, Any]]:
        semaphore = asyncio.Semaphore(4)

        async def one(row: dict[str, Any]) -> dict[str, Any] | None:
            async with semaphore:
                assessment = await personal_assessor(row)
            if not assessment.is_information_request:
                return None
            fields = list(assessment.requested_fields[:3])
            detail = (
                "Requests " + ", ".join(fields) + "."
                if fields
                else "Requests personal information."
            )
            return {
                "category": "personal_info",
                "source_ref": row["source_ref"],
                "update_refs": [],
                "detail": detail,
                "state": "active",
                "due_at": None,
                "event_at": None,
            }

        # A failed classifier must not leave sibling calls processing mailbox
        # text after this read has returned (or after access is withdrawn).
        async with asyncio.TaskGroup() as group:
            tasks = [group.create_task(one(row)) for row in rows]
        return [result for task in tasks if (result := task.result()) is not None]

    async def extracted(target_categories: list[AnalysisCategory]) -> list[dict[str, Any]]:
        raw = await gene_runner(
            gene_id="agent_email_read_analyzer",
            prompt=json.dumps(
                {
                    "user_request": message,
                    "requested_categories": list(target_categories),
                    "retrieved_messages": rows,
                    **time_context,
                },
                ensure_ascii=False,
            ),
            user_id=user_id,
            consent_token=consent_token,
            output_schema=MailAnalysisWireAnswer,
            timeout_seconds=_ANALYSIS_ATTEMPT_TIMEOUT,
        )
        return _validate_extracted_findings(
            raw,
            requested_categories=target_categories,
            rejected_items=issues,
            rows=rows,
            zone=_owner_zone(time_context["user_timezone"]),
        )

    jobs: list[tuple[list[AnalysisCategory], Awaitable[list[dict[str, Any]]]]] = []
    if "personal_info" in categories:
        jobs.append((["personal_info"], personal()))
    non_personal: list[AnalysisCategory] = [
        category for category in categories if category != "personal_info"
    ]
    if non_personal:
        jobs.append((list(non_personal), extracted(non_personal)))
    # Bound each job, including time queued behind the four-message personal_info
    # semaphore or one retry inside run_email_gene. A failed job cancels its own
    # work while preserving finished siblings.
    outcomes = await asyncio.gather(
        *(asyncio.wait_for(job, timeout=_ANALYSIS_CATEGORY_DEADLINE) for _, job in jobs),
        return_exceptions=True,
    )
    for (owned_categories, _), outcome in zip(jobs, outcomes, strict=True):
        if isinstance(outcome, BaseException):
            leaf_exc = (
                outcome.exceptions[0]
                if isinstance(outcome, BaseExceptionGroup) and outcome.exceptions
                else outcome
            )
            reason = _analysis_error(leaf_exc)
            if issues is not None and reason not in issues:
                issues.append(reason)
            logger.warning(
                "one_voice.mail.analysis_failed categories=%s error=%s reason=%s",
                ",".join(owned_categories),
                type(leaf_exc).__name__,
                reason,
            )
            failed.extend(owned_categories)
        else:
            findings.extend(outcome)
    return findings, failed


def _result(
    conversation_id: str,
    text: str,
    status: str,
    *,
    sources=(),
    truncated=False,
    metadata_only=True,
    items=(),
    coverage=None,
    offer=None,
    failure_stage: str | None = None,
    failure_reason: str | None = None,
    analysis_failed: tuple[AnalysisCategory, ...] = (),
    truncation_reasons: tuple[str, ...] = (),
) -> dict[str, Any]:
    """The specialist turn, plus what a surface needs to show the person.

    ``structured`` is the shared ``specialist_read.v1`` receipt. It is validated
    by ``SpecialistReadResult`` with ``extra="forbid"`` and parsed on the web by
    ``parseConnectorReadReceipt``, which rejects the whole receipt if it carries
    a key it does not know. So nothing new goes in there.

    ``items`` and ``coverage`` are siblings for that reason. Typed chat ignores
    them -- it renders the answer as the assistant's message and needs only the
    receipt's provenance. One Live Voice has no message body to render into, so
    it needs the rows themselves.

    ``coverage`` is absent, never zeroed, when no read happened. A count of
    nothing and a count nobody took are different facts.
    """
    return {
        "conversationId": conversation_id,
        "response": text,
        "isComplete": True,
        "stateChanged": False,
        "structured": {
            "schema_version": "specialist_read.v1",
            "connector": "mail",
            "status": status,
            "sources": list(sources),
            "truncated": truncated,
            "metadata_only": metadata_only,
            # A key the shared receipt already defines; present only when set.
            **({"truncation_reasons": list(truncation_reasons)} if truncation_reasons else {}),
        },
        "items": list(items),
        "coverage": dict(coverage) if coverage else None,
        **(
            {"may_be_partial": True, "partial_reasons": [failure_stage or "unavailable"]}
            if status == "unavailable"
            else {}
        ),
        # Which messages the rows are, so a caller can bind "the second one" to
        # the message it named. Absent when the operation cannot name one per
        # row, which makes a later positional request refuse instead of guess.
        "offer": dict(offer) if offer else None,
        "failure_stage": failure_stage,
        "failure_reason": failure_reason,
        # Bounded planner categories, separate from the strict shared receipt.
        # A failed read has no coverage, but One still needs to name the
        # requested analyses it could not complete.
        "analysis_failed": list(analysis_failed),
    }


# What One is told when the Email planner chose ``use_receipt_functions``.
RECEIPT_FUNCTIONS_TEXT = (
    "Use your receipt functions for receipts, invoices, bills and purchases. No mail was read."
)
_RECEIPTS_NOT_IN_VOICE = (
    "I can't read your saved receipts here yet. Ask in chat, or open Receipts in Mail."
)


def _receipt_functions_result(
    conversation_id: str, plan: MailReadPlan, typed_chat: bool
) -> dict[str, Any]:
    """Hand a receipts question back to One without reading anything.

    One answers receipts, invoices and spending with its own receipt functions
    over the owner's device snapshot. This path builds no Gmail reader, so it
    cannot reach ``search_inbox``, and it proposes no navigation. The planner's
    choice is honoured as a typed status; the skipped read is logged, not silent.
    """
    if plan.categories or plan.ordinal is not None or plan.target_origin is not None:
        raise GmailMetadataError("invalid_argument")
    if not typed_chat:
        # One Live Voice has no receipt functions. Refuse plainly instead of
        # falling back to a search of the inbox.
        return _result(
            conversation_id, _RECEIPTS_NOT_IN_VOICE, "invalid_argument", failure_stage="planning"
        )
    logger.info("one_voice.mail.latency stage=%s ms=%d status=%s", "receipts", 0, "redirected")
    return _result(conversation_id, RECEIPT_FUNCTIONS_TEXT, "receipt_functions_required")


def _voice_recent_metadata_is_safe(
    metadata: dict[str, Any],
    coverage: dict[str, Any],
    rows: list[Any],
    offered_ids: tuple[str, ...],
) -> bool:
    """Admit only a complete, metadata-only newest page to the voice fast path."""
    if (
        metadata.get("status") != "ok"
        or metadata.get("operation") != "list_recent"
        or metadata.get("metadata_only") is not True
        or not isinstance(metadata.get("truncated"), bool)
        or coverage.get("operation") != "list_recent"
        or coverage.get("scope") != "newest"
        or coverage.get("unit") != "messages"
        or coverage.get("content_depth") != "metadata"
        or coverage.get("one_page_only") is not True
        or type(coverage.get("returned")) is not int
        or coverage["returned"] != len(rows)
        or len(offered_ids) != len(rows)
    ):
        return False
    flags = ("matches_beyond_page", "items_omitted", "content_shortened")
    if any(not isinstance(coverage.get(flag), bool) for flag in flags):
        return False
    if metadata["truncated"] != any(coverage[flag] for flag in flags):
        return False
    if any(
        not isinstance(row, dict)
        or row.get("source_ref") != f"mail:{ordinal}"
        or "body" in row
        or "body_truncated" in row
        for ordinal, row in enumerate(rows, 1)
    ):
        return False
    return all(
        isinstance(message_id, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,200}", message_id)
        for message_id in offered_ids
    )


def _metadata_error_result(
    conversation_id: str,
    exc: GmailMetadataError,
    stage: str,
    analysis_categories: tuple[AnalysisCategory, ...],
) -> dict[str, Any]:
    return _result(
        conversation_id,
        _ERRORS.get(exc.code, _ERRORS["internal_error"]),
        (
            exc.code
            if exc.code in _ERRORS
            and exc.code not in {"quota_exceeded", "domain_policy", "retryable", "internal_error"}
            else "unavailable"
        ),
        failure_stage=stage,
        failure_reason=exc.code if exc.code in _ERRORS else None,
        analysis_failed=analysis_categories if stage == "analysis" else (),
    )


def _partial_read_text(rows: list[dict[str, Any]]) -> str:
    """Say what was read when no answer was written, with one next step.

    Only a count and sender display names: never bodies, subjects or
    addresses, because nothing validated an answer over the rows.
    """
    count = len(rows)
    text = f"I read {count} {'email' if count == 1 else 'emails'} but could not finish the answer."
    senders = read_sender_summary(rows)
    if senders:
        text += f" {senders}"
    return f"{text}\n\nAsk me to continue and I will finish it."


def _partial_read_result(
    conversation_id: str,
    rows: list[dict[str, Any]],
    coverage: dict[str, Any] | None,
    analysis_failed: tuple[AnalysisCategory, ...] = (),
) -> dict[str, Any]:
    """The answer stage stopped for an operational reason after mail was read."""
    return _result(
        conversation_id,
        _partial_read_text(rows),
        "ok",
        truncated=True,
        truncation_reasons=("source_limit",),
        coverage=coverage,
        analysis_failed=analysis_failed,
    )


_WINDOW = re.compile(r"\b(?:after|before|newer|older|newer_than|older_than):", re.I)


def _brief_start(plan: MailReadPlan) -> date | None:
    """The first day a brief was asked for, when that is all the person named."""
    found = re.fullmatch(r"after:(\d{4})[/-](\d{1,2})[/-](\d{1,2})", plan.query.strip())
    try:
        return date(*map(int, found.groups())) if found else None
    except ValueError:
        return None


def _saved_covers(plan: MailReadPlan) -> bool:
    """Saved findings know one thing to filter by: the day a brief starts. They must not answer a
    narrower question with the whole list."""
    if plan.ordinal or plan.categories or plan.also_find:
        return False
    if plan.target_origin == "offered" and plan.operation != "mail_brief":
        return False
    if plan.mailbox == "sent":
        return False
    if plan.operation == "mail_brief" and _brief_start(plan):
        return True
    return not plan.query.strip()


async def _saved_answer(
    gmail: Any,
    plan: MailReadPlan,
    *,
    user_id: str,
    consent_token: str,
    conversation_id: str,
    require_access: RequireAccess,
    mail_choices: str,
    account: str,
    now: datetime,
    prior: MailReadOffer | None,
) -> dict[str, Any] | None:
    """The answer from what the Mail page already found, or None to read the mailbox live."""
    from hushh_mcp.services.mail_saved_brief import (
        WINDOW_DAYS,
        Scope,
        owner_choices,
        saved_brief,
        window_start,
    )
    from hushh_mcp.services.pod_mail_accounts import public_account_id

    read_saved = getattr(gmail, "saved_mailboxes", None)
    scopes: dict[str, Scope] = {
        "mail_brief": "brief",
        "list_needs_reply": "needs_you",
        "list_followups": "followups",
    }
    if plan.operation not in scopes or not callable(read_saved) or not _saved_covers(plan):
        return None
    since = _brief_start(plan)
    scope = scopes[plan.operation]
    anchor = None
    logins: frozenset[str] | None = None
    if scope == "brief" and plan.brief_view != "overview":
        scope = plan.brief_view
        if prior and prior.brief_start and not account and not plan.account.strip():
            account = prior.brief_account
        if scope == "older":
            if plan.target_origin != "newest" or (prior and prior.brief_connections):
                if (
                    not prior
                    or not prior.brief_connections
                    or (
                        prior.brief_account
                        and (plan.account.strip() or account).casefold()
                        != prior.brief_account.casefold()
                    )
                ):
                    return _result(
                        conversation_id,
                        "Please open the mail brief again so I can check the same accounts.",
                        "input_required",
                    )
                logins = frozenset(prior.brief_connections)
            since = window_start(now) - timedelta(days=WINDOW_DAYS)
        elif scope == "can_wait" and prior and prior.brief_start == window_start(now).isoformat():
            # What can wait is already saved for the usual week, also what the brief had no room for.
            pass
        elif prior and prior.brief_states:
            anchor = set(zip(prior.ordinal_connections, prior.thread_ids, strict=True))
            since = date.fromisoformat(prior.brief_start or "")
        elif scope == "done_or_stale" or plan.target_origin == "offered":
            return _result(
                conversation_id,
                "I couldn't verify which mail list you meant. Please open the brief again.",
                "input_required",
            )
    asked = (
        datetime(since.year, since.month, since.day, tzinfo=now.tzinfo).timestamp()
        if since
        else None
    )
    if scope in {"brief", "can_wait", "needs_you"} and not since:
        asked = datetime.combine(
            window_start(now), datetime.min.time(), tzinfo=now.tzinfo
        ).timestamp()
    with mail_latency("saved") as span:
        held = await read_saved(
            user_id=user_id,
            consent_token=consent_token,
            require_access=require_access,
            address=plan.account.strip() or account,
            since=asked,
            **({"allowed_connections": logins} if logins else {}),
            **(
                {
                    "threads_by_connection": {
                        login: [thread for connection, thread in anchor if connection == login]
                        for login, _ in anchor
                    }
                }
                if anchor
                else {}
            ),
            **(
                {
                    "before": datetime.combine(
                        window_start(now), datetime.min.time(), tzinfo=now.tzinfo
                    ).timestamp()
                }
                if scope == "older"
                else {}
            ),
        )
        if held is None:
            if anchor is not None or logins:
                return _result(
                    conversation_id, "I couldn't recheck the emails in that list.", "unavailable"
                )
            span.status = "none"
            return None
    boxes, key = held
    # A single-account reader uses its default slot. If the inventory changed
    # while it was opening, never release another mailbox for a named request.
    selected_account = plan.account.strip() or account
    if selected_account and any(
        (box.address or "").casefold() != selected_account.casefold() for box in boxes
    ):
        raise GmailMetadataError("connection_changed")
    read = [box for box in boxes if box.picture and not box.refresh_failed]
    if not read and any(box.checking for box in boxes):
        return _result(
            conversation_id,
            "I'm checking your last 7 days of mail for the first time, which can take a minute or "
            "two. Ask me again shortly and I'll have your brief.",
            "ok",
        )
    if not read or (logins and any(box.connection not in logins for box in read)):
        raise GmailMetadataError("connection_changed")
    answer = saved_brief(
        boxes,
        scope=scope,
        anchor=anchor,
        choices=owner_choices(mail_choices),
        since=since,
        limit=plan.limit,
        owner_user_id=user_id,
        key=key,
        now=now,
    )
    await require_access()
    main = next((box for box in read if box.slot == "default"), read[0])
    offer: dict[str, Any] = {
        "message_ids": answer.message_ids,
        "thread_ids": [row.target.thread for row in answer.rows],
        "ordinal_connections": [row.box.connection for row in answer.rows],
        "brief_states": [row.state for row in answer.rows],
        "brief_connections": list(dict.fromkeys(box.connection for box in read)),
        "brief_start": (since or window_start(now)).isoformat(),
        "account": main.subject,
        "mailbox": "inbox",
    }
    if selected_account:
        offer["brief_account"] = selected_account
    if any(slot != "default" for slot in answer.slots):
        offer["ordinal_accounts"] = answer.slots
    elif re.fullmatch(r"[A-Za-z0-9_-]{1,128}", main.connection):
        offer["pod_credential_id"] = main.connection
    reconciled = all(getattr(box, "reconciled", True) for box in read)
    any_failed = any(getattr(box, "refresh_failed", False) for box in boxes)
    offer_valid = (
        bool(answer.message_ids)
        and len(answer.slots) == len(answer.message_ids)
        and len(set(answer.message_ids)) == len(answer.message_ids)
    )
    result = _result(
        conversation_id,
        answer.text,
        "ok",
        sources=[
            {"source_ref": f"mail:{n}", "label": "Mail", "kind": "message"}
            for n in range(1, len(answer.message_ids) + 1)
        ],
        truncated=not answer.complete or any_failed,
        metadata_only=False,
        coverage={
            "operation": "saved_brief",
            "may_be_partial": not answer.complete or any_failed,
            "reconciled": reconciled,
            **({"refresh_failed": True} if any_failed else {}),
        },
        offer=offer
        if offer_valid or (scope == "brief" and not answer.message_ids)
        else (prior.model_dump(mode="json") if prior and anchor is not None else None),
    )
    # The signed source and current login are enough to open a message.
    # A late file lookup cannot take already verified results away.
    places: list[dict[str, Any] | None] = [None] * len(answer.rows)
    try:
        async with asyncio.timeout(_PLACES_SECONDS):
            places = await _mail_places(
                gmail,
                user_id,
                require_access,
                list(zip(answer.slots, answer.message_ids, strict=True)),
            )
    except TimeoutError:
        pass
    await asyncio.gather(*(box.release() for box in read if box.release))
    await require_access()
    rows = []
    for number, row in enumerate(answer.rows, 1):
        place = places[number - 1] if number <= len(places) else None
        files = (
            place.get("files")
            if place
            and place.get("source") == row.source
            and place.get("connection") == row.box.connection
            else None
        )
        rows.append(
            {
                "number": number,
                "source": row.source,
                "connection": row.box.connection,
                "address": row.box.address,
                "account": public_account_id(row.box),
                "can_reply": row.reply,
                **({"draft": row.draft} if row.draft else {}),
                **({"files": files} if files is not None else {}),
            }
        )
    return {
        **result,
        # Private bridge hints, never part of the public connector receipt.
        "saved_brief": True,
        "filtered_view": scope in {"can_wait", "done_or_stale"} and anchor is not None,
        "reading_is_all": plan.reading_is_all,
        "rows": rows,
    }


async def run_delegated_mail_read(
    *,
    gmail: Any,
    user_id: str,
    consent_token: str,
    conversation_id: str,
    message: str,
    require_access: RequireAccess,
    timezone: str = "UTC",
    message_ids: tuple[str, ...] = (),
    offer_mailbox: str = "inbox",
    expect_account: str = "",
    # Retired receipt-memory inputs, still accepted from callers and never read.
    receipt_memory: object | None = None,
    receipt_cursor: str | None = None,
    # True only for typed chat, where One owns receipt functions.
    receipt_reads: bool = False,
    read_offer: dict[str, Any] | None = None,
    mail_choices: str = "",
    require_explicit_latest: bool = False,
    voice_metadata_listing: bool = False,
    gene_runner: Callable[..., Awaitable[dict[str, Any]]] = run_email_gene,
    reader_factory: Callable[..., GmailMetadataReader] = GmailMetadataReader,
    personal_assessor: Callable[
        [dict[str, Any]], Awaitable[SensitiveRequestAssessment]
    ] = _assess_personal_row,
    clock: Callable[[], datetime] = lambda: datetime.now(datetime_timezone.utc),
) -> dict[str, Any]:
    # No history, chat store, provider credentials or user IDs enter the model
    # prompt. One already owns the outer conversation and its encrypted answer.
    await require_access()
    if not message.strip() or len(message.encode("utf-8")) > 8000:
        return _result(conversation_id, _ERRORS["invalid_argument"], "input_required")
    zone = _owner_zone(timezone)
    # Relative dates ("this week", "since Monday") need the person's clock.
    time_context = {
        "current_time_utc": clock().astimezone(datetime_timezone.utc).isoformat(),
        "user_timezone": zone.key,
    }
    current_offer = current_mail_read_offer(
        read_offer, owner_id=user_id, conversation_id=conversation_id
    )
    # Only typed chat keeps a place, so only it can go on from one.
    next_page = current_offer.search if current_offer and receipt_reads else None
    stage = "planning"
    analysis_categories: tuple[AnalysisCategory, ...] = ()
    started = time.monotonic()
    # Set once the mailbox read returns, so a later failure can answer from it.
    read: tuple[Any, list[dict[str, Any]], dict[str, Any] | None] | None = None
    try:
        async with asyncio.timeout(_READ_DEADLINE_SECONDS) as deadline:
            if not receipt_reads:
                # Voice can only read the live mailbox. Refuse unavailable
                # grants before spending a model round trip on planning. A typed
                # receipts question is handed back to One without a Gmail grant.
                try:
                    await gmail.assert_read_ready(user_id=user_id)
                except GmailApiError as exc:
                    raise GmailMetadataError(_gmail_api_error_code(exc)) from None
            read_ids = message_ids
            read_mailbox = offer_mailbox
            read_account = expect_account
            selected_ordinal: int | None = None
            # Only a port that reads several mailboxes can name them.
            list_mailboxes = getattr(gmail, "mailboxes", None)
            boxes: list[Any] = []
            addresses: list[str] = []
            only_mailbox: dict[str, str] = {}
            if message_ids:
                # The person named a position in a list this server minted, so
                # there is nothing to plan: the operation and its target are both
                # already decided. The planner is skipped rather than asked and
                # overruled, and `plan_source` records that it was skipped -- an
                # unrecorded skip is indistinguishable from a planned read.
                plan = MailReadPlan.model_validate(
                    {"operation": "read_message", "mailbox": offer_mailbox}
                )
                logger.info("one_voice.mail.latency stage=%s ms=%d status=%s", "plan", 0, "skipped")
            else:
                # The route is unknown until planning finishes. Bound the
                # planner and mailbox discovery even if a provider stalls.
                full_deadline = deadline.when()
                plan_deadline = asyncio.get_running_loop().time() + _PLAN_SECONDS
                deadline.reschedule(min(full_deadline or plan_deadline, plan_deadline))
                if callable(list_mailboxes):
                    boxes = await list_mailboxes()
                    addresses = [box.email for box in boxes if box.email]
                with mail_latency("plan"):
                    plan = MailReadPlan.model_validate(
                        await gene_runner(
                            gene_id="agent_email_read_planner",
                            prompt=json.dumps(
                                {
                                    "user_request": message,
                                    "offered_message_count": (
                                        len(current_offer.message_ids) if current_offer else 0
                                    ),
                                    **(
                                        {"brief_states": current_offer.brief_states}
                                        if current_offer and current_offer.brief_states
                                        else {}
                                    ),
                                    **(
                                        {"last_list": {"searched_for": next_page.queries}}
                                        if next_page
                                        else {}
                                    ),
                                    **({"mailboxes": addresses} if addresses else {}),
                                    **time_context,
                                },
                                ensure_ascii=False,
                            ),
                            user_id=user_id,
                            consent_token=consent_token,
                            output_schema=MailReadPlan,
                            timeout_seconds=20,
                        )
                    )
                deadline.reschedule(full_deadline)
            await require_access()
            if plan.operation == "clarify":
                return _result(
                    conversation_id,
                    plan.clarification or "What would you like to find in your inbox?",
                    "input_required",
                )
            if plan.operation == "next_results" and (next_page is None or current_offer is None):
                return _result(
                    conversation_id,
                    "I don't have a list to continue. What should I look for in your mail?",
                    "input_required",
                )
            if plan.operation == "use_receipt_functions":
                # There is deliberately no branch from here to the reader.
                return _receipt_functions_result(conversation_id, plan, receipt_reads)
            named = plan.account.strip()
            if plan.operation == "next_results" and next_page and next_page.account:
                if not callable(list_mailboxes) or (
                    named and named.casefold() != next_page.account.casefold()
                ):
                    return _result(
                        conversation_id,
                        "I couldn't verify the mailbox for that list. Which one should I search?",
                        "input_required",
                    )
                named = next_page.account
            if named and callable(list_mailboxes) and not boxes:
                raise GmailMetadataError("connect_required")
            if named and boxes and named.casefold() not in map(str.casefold, addresses):
                # A mailbox can be connected without its address being known yet.
                unknown = len(addresses) < len(boxes)
                return _result(
                    conversation_id,
                    f"I don't see {named} among your connected mailboxes. "
                    + ("I don't know the address of every one of them yet. " if unknown else "")
                    + (
                        f"Which one should I look in: {', '.join(addresses)}?"
                        if addresses
                        else "Should I look in all your connected mail?"
                    ),
                    "input_required",
                )
            if named and boxes:
                # The live reader lists accounts again. An empty filter would include
                # a different mailbox connected after planning, even for a single login.
                only_mailbox = {"mailbox": named}
            now = clock().astimezone(zone)
            if plan.operation == "mail_brief" and plan.brief_view == "overview":
                # A whole brief is always new, also when it follows an earlier one.
                plan = plan.model_copy(update={"target_origin": None})
            if receipt_reads:
                stage = "retrieval"
                saved = await _saved_answer(
                    gmail,
                    plan,
                    user_id=user_id,
                    consent_token=consent_token,
                    conversation_id=conversation_id,
                    require_access=require_access,
                    mail_choices=mail_choices,
                    account=only_mailbox.get("mailbox", ""),
                    now=now,
                    prior=current_offer,
                )
                if saved is not None:
                    return saved
            if plan.operation == "list_followups":
                return _result(
                    conversation_id,
                    "I couldn't get your follow-ups just now. They are in Mail, under Follow-ups.",
                    "ok",
                )
            if plan.operation == "mail_brief":
                from hushh_mcp.services.mail_saved_brief import WINDOW_DAYS, window_start

                if plan.brief_view in {"can_wait", "done_or_stale"} or (
                    plan.brief_view == "older" and (plan.target_origin != "newest" or current_offer)
                ):
                    return _result(
                        conversation_id,
                        "I couldn't recheck that mail list. Please open the brief again.",
                        "input_required",
                    )
                asked = "" if _brief_start(plan) else plan.query.strip()
                since = _brief_start(plan) or window_start(now)
                terms = ["-category:promotions -category:social", asked]
                if plan.brief_view == "older":
                    end = window_start(now)
                    terms = [
                        terms[0],
                        f"after:{end - timedelta(days=WINDOW_DAYS):%Y/%m/%d}",
                        f"before:{end:%Y/%m/%d}",
                    ]
                elif not _WINDOW.search(asked):
                    terms.append(f"after:{since:%Y/%m/%d}")
                plan = plan.model_copy(
                    update={
                        "operation": "analyze_mail",
                        "categories": list(ANALYSIS_CATEGORIES),
                        "limit": 25,
                        "query": " ".join(filter(None, terms)),
                    }
                )
            operation: str = plan.operation
            if operation == "read_offered":
                if plan.ordinal is None and current_offer is not None:
                    # "Open it" with no number means the one email just found or opened.
                    plan = plan.model_copy(update={"ordinal": current_offer.selected_ordinal})
                if plan.query.strip() or plan.target_origin == "newest":
                    raise GmailMetadataError("invalid_argument")
                if plan.ordinal is None or current_offer is None:
                    return _result(
                        conversation_id,
                        "Please show me the mail list again, then tell me which message to read.",
                        "input_required",
                    )
                if plan.mailbox == "sent" and current_offer.mailbox != "sent":
                    return _result(
                        conversation_id,
                        "That list wasn't from Sent. Which sent message should I look for?",
                        "input_required",
                    )
                offered_id = current_offer.message_id_at(plan.ordinal)
                if offered_id is None:
                    return _result(
                        conversation_id,
                        f"That list has {len(current_offer.message_ids)} messages. Which one did you mean?",
                        "input_required",
                    )
                read_ids = (offered_id,)
                read_mailbox = current_offer.mailbox
                read_account = current_offer.account
                held_in = current_offer.account_id_at(plan.ordinal) or "default"
                if named and len(boxes) > 1:
                    # The first is the main one, which a list may also call "default".
                    held_by = {
                        "default": boxes[0].email,
                        **{box.key: box.email for box in boxes},
                    }.get(held_in)
                    if (held_by or "").casefold() != named.casefold():
                        return _result(
                            conversation_id,
                            f"Number {plan.ordinal} on that list is in "
                            f"{held_by or 'another mailbox'}, not {named}. Should I open it?",
                            "input_required",
                        )
                only_mailbox = {}
                if held_in != "default":
                    if not callable(list_mailboxes):
                        return _result(
                            conversation_id,
                            "Please show me the mail list again, then tell me which message to read.",
                            "input_required",
                        )
                    read_account, only_mailbox = "", {"mailbox": held_in}
                selected_ordinal = plan.ordinal
                operation = "read_message_by_id"
            elif operation == "next_results":
                pass  # What to search for is in the place that was kept, never in the plan.
            elif plan.ordinal is not None or plan.target_origin == "offered":
                # An ordinal on another operation cannot turn into a fresh search.
                raise GmailMetadataError("invalid_argument")
            if operation == "analyze_mail":
                if not plan.categories or len(set(plan.categories)) != len(plan.categories):
                    raise GmailMetadataError("invalid_argument")
                analysis_categories = tuple(plan.categories)
            elif plan.categories and operation != "next_results":
                raise GmailMetadataError("invalid_argument")
            if operation == "search_inbox" and not plan.query.strip():
                # A search with no criteria is a request for the newest inbox
                # page ("my last 10 emails"). Decided from the plan's shape,
                # never from request words; the reader still refuses an empty
                # search expression.
                operation = "list_recent"
            elif operation in {"list_recent", "list_needs_reply"} and plan.query:
                raise GmailMetadataError("invalid_argument")
            if (
                require_explicit_latest
                and operation == "read_message"
                and not plan.query.strip()
                and plan.target_origin != "newest"
            ):
                return _result(
                    conversation_id,
                    "Do you mean your newest email, or one from the list I showed you?",
                    "input_required",
                )
            continued = operation == "next_results" and next_page is not None
            arguments: dict[str, Any] = {"mailbox": read_mailbox if read_ids else plan.mailbox}
            if read_ids:
                operation = "read_message_by_id"
                arguments["message_ids"] = list(read_ids)
            elif operation == "read_message":
                # Reading bodies is bounded tighter than listing; a larger plan
                # limit is normalized to that bound, never widened.
                arguments["limit"] = min(plan.limit or 1, MAX_BODY_MESSAGES)
            elif operation == "analyze_mail":
                arguments["limit"] = min(plan.limit or 40, MAX_ANALYSIS_MESSAGES)
                if not plan.query:
                    arguments["query"] = "newer_than:7d (category:primary OR is:important)"
            elif operation != "read_thread":
                arguments["limit"] = min(plan.limit or 10, MAX_LISTED)
            if continued and next_page and current_offer:
                # The same search in the same mail. The plan says only that they want more of it.
                operation = "search_inbox" if next_page.queries else "list_recent"
                arguments["mailbox"] = current_offer.mailbox
                arguments["skip_ids"] = next_page.shown
                if next_page.queries:
                    arguments["query"] = next_page.queries[0]
                if next_page.queries[1:]:
                    arguments["also_find"] = next_page.queries[1:]
                if len(boxes) < 2 and not current_offer.ordinal_accounts:
                    read_account = current_offer.account
            if (
                operation in {"search_inbox", "read_message", "read_thread", "analyze_mail"}
                and plan.query
                and not continued
            ):
                arguments["query"] = _epoch_date_terms(plan.query, zone)
            others = [q for q in plan.also_find if q.strip()]
            if (
                others
                and operation in {"search_inbox", "read_message"}
                and plan.query
                and not continued
            ):
                arguments["also_find"] = [_epoch_date_terms(q, zone) for q in others]
            if selected_ordinal and current_offer and current_offer.ordinal_connections:
                reader = await _brief_reader(
                    gmail, user_id, require_access, boxes, current_offer, selected_ordinal
                )
            else:
                reader = reader_factory(
                    gmail=gmail,
                    user_id=user_id,
                    require_access=require_access,
                    # Ids resolved in one mailbox are meaningless in another, so a
                    # reconnect to a different Google account refuses the read
                    # rather than reading whatever now holds that position.
                    expect_account=read_account,
                    **only_mailbox,
                )
            stage = "retrieval"
            window = _READ_DEADLINE_SECONDS - _ANSWER_RESERVE_SECONDS
            window -= time.monotonic() - started
            reading = asyncio.timeout(max(window, 0.0))
            used_needs_reply_fallback = False
            broadened = False
            metadata: dict[str, Any] | None = None
            try:
                async with reading:
                    with mail_latency("fetch"):
                        try:
                            metadata = await reader.read(operation, arguments)
                        except (PermissionError, TimeoutError):
                            raise
                        except GmailMetadataError as exc:
                            if (
                                operation != "list_needs_reply"
                                or exc.code in _HARD_NEEDS_REPLY_ERRORS
                            ):
                                raise
                            logger.warning(
                                "one_voice.mail.needs_reply_fallback reason=%s",
                                exc.code[:23],
                            )
                            fallback_reader = reader_factory(
                                gmail=gmail,
                                user_id=user_id,
                                require_access=require_access,
                                expect_account=read_account,
                                **only_mailbox,
                            )
                            metadata = await fallback_reader.read(
                                "list_recent",
                                {"mailbox": "inbox", "limit": arguments.get("limit", 10)},
                            )
                            reader = fallback_reader
                            used_needs_reply_fallback = True
                        except Exception as exc:  # noqa: BLE001
                            if operation != "list_needs_reply":
                                raise
                            logger.warning(
                                "one_voice.mail.needs_reply_fallback reason=%s",
                                type(exc).__name__[:23],
                            )
                            fallback_reader = reader_factory(
                                gmail=gmail,
                                user_id=user_id,
                                require_access=require_access,
                                expect_account=read_account,
                                **only_mailbox,
                            )
                            metadata = await fallback_reader.read(
                                "list_recent",
                                {"mailbox": "inbox", "limit": arguments.get("limit", 10)},
                            )
                            reader = fallback_reader
                            used_needs_reply_fallback = True
                    if (
                        not metadata["untrusted_external_content"]
                        and operation in _FINDS
                        and not continued
                        and (wider := _broader_query(str(arguments.get("query") or "")))
                        and (wider, "anywhere") != (arguments["query"], arguments["mailbox"])
                    ):
                        # Asked once, by code, before the person hears "nothing".
                        with mail_latency("broaden"):
                            wider_reader = reader_factory(
                                gmail=gmail,
                                user_id=user_id,
                                require_access=require_access,
                                expect_account=read_account,
                                **only_mailbox,
                            )
                            wider_arguments = {
                                **arguments,
                                "query": wider,
                                "mailbox": "anywhere",
                            }
                            try:
                                near = await wider_reader.read(operation, wider_arguments)
                            except (GmailMetadataError, TimeoutError):
                                near = None  # The first search still stands on its own.
                        if near is not None:
                            broadened = True
                            if near["untrusted_external_content"]:
                                metadata, reader = near, wider_reader
                                arguments = wider_arguments
            except TimeoutError:
                if not reading.expired():
                    raise
                if metadata is None:
                    return _result(
                        conversation_id, _DEADLINE_NOTHING_READ, "unavailable", failure_stage=stage
                    )
                # Only the wider search ran out of time. The first one still stands.
            await reader.require_current()
            if metadata.get("untrusted_external_content"):
                read = (reader, metadata["untrusted_external_content"], metadata.get("coverage"))
            calendar_grant = getattr(reader, "calendar_source_credential_id", None)
            credential_id = calendar_grant() if callable(calendar_grant) else None
            owner_source = (
                {"pod_credential_id": credential_id} if isinstance(credential_id, str) else {}
            )
            if operation == "analyze_mail":
                stage = "analysis"
                rows = metadata["untrusted_external_content"]
                readable = [row for row in rows if str(row.get("body") or "").strip()]
                if rows and not readable:
                    return _result(
                        conversation_id,
                        "Mail was fetched, but its message text was unavailable for analysis.",
                        "unavailable",
                        failure_stage="analysis",
                        analysis_failed=analysis_categories,
                    )
                issues: list[str] = []
                with mail_latency("analyze") as span:
                    findings, failed = await _analyze_rows(
                        rows=readable,
                        categories=plan.categories,
                        message=message,
                        time_context=time_context,
                        user_id=user_id,
                        consent_token=consent_token,
                        gene_runner=gene_runner,
                        personal_assessor=personal_assessor,
                        issues=issues,
                    )
                    if failed:
                        span.status = "failed" if len(failed) == len(plan.categories) else "partial"
                await reader.require_current()
                if len(failed) == len(plan.categories):
                    # A failed or refused analysis is still a failed read; it
                    # says what was read instead of a bare failure.
                    return _result(
                        conversation_id,
                        _partial_read_text(rows),
                        "unavailable",
                        failure_stage="analysis",
                        analysis_failed=analysis_categories,
                        failure_reason=next(
                            (issue for issue in issues if issue.startswith("analysis_")),
                            "analysis_failed",
                        ),
                    )
                # Counts are code over the validated findings; see email_mail_brief.
                outcome = mail_analysis_outcome(
                    rows=rows,
                    analyzed=len(readable),
                    findings=findings,
                    failed=failed,
                    requested=plan.categories,
                    reader_coverage={
                        **(metadata.get("coverage") or {}),
                        "truncated": metadata["truncated"],
                        **dict.fromkeys(issues, True),
                    },
                    plan_source="offer" if read_ids else "planner",
                    checked_at=clock(),
                    checked_query=plan.query or str(arguments.get("query") or ""),
                    zone=zone,
                )
                offered_ids = reader.offered_message_ids()
                if len(offered_ids) != len(outcome.order):
                    offered_ids = ()
                analysis = _result(
                    conversation_id,
                    outcome.text + _mailbox_note(metadata.get("coverage")),
                    "ok",
                    sources=[
                        {"source_ref": ref, "label": "Mail", "kind": "message"}
                        for ref in outcome.cited
                    ],
                    truncated=metadata["truncated"],
                    metadata_only=False,
                    items=outcome.items,
                    coverage=outcome.coverage,
                    analysis_failed=tuple(failed),
                    offer=(
                        {
                            "message_ids": [offered_ids[index] for index in outcome.order],
                            **(
                                {"ordinal_accounts": [held_by[index] for index in outcome.order]}
                                if (held_by := _ordinal_accounts(reader))
                                else {}
                            ),
                            "account": reader.account,
                            "mailbox": arguments["mailbox"],
                            **owner_source,
                            **({"selected_ordinal": selected_ordinal} if selected_ordinal else {}),
                        }
                        if offered_ids
                        else None
                    ),
                )
                # A sibling of the strict shared receipt, like ``items``, for a
                # surface to render as cards. It holds no body and no address.
                analysis["brief"] = outcome.brief
                return analysis
            # Coverage is server bookkeeping, not evidence. Handing counts to the
            # interpreter would invite it to author its own totals in prose, and
            # the whole point of computing them here is that prose cannot be
            # trusted with a number. Its prompt stays exactly what it was.
            coverage = dict(metadata.get("coverage") or {})
            if used_needs_reply_fallback:
                coverage["fallback_used"] = True
                coverage["scope"] = "recent_inbox_fallback"
            rows = metadata["untrusted_external_content"]
            if not rows:
                # No evidence can support model-authored mailbox claims.
                # Empty retrieval is a server fact; retain the exact read's
                # coverage and recheck the grant at the release boundary.
                await reader.require_current()
                coverage.update(
                    cited=0, summarized=0, plan_source="offer" if read_ids else "planner"
                )
                if next_page and continued and current_offer:
                    # The list on screen stays, now without a next page.
                    listed = current_offer.model_copy(update={"search": None})
                    return _result(
                        conversation_id,
                        "That's all of them." + _mailbox_note(coverage),
                        "ok",
                        metadata_only=metadata["metadata_only"],
                        coverage=coverage,
                        offer=listed.model_dump(mode="json"),
                    )
                text = "I did not find any matching mail in the messages checked."
                if broadened:
                    text += " I also tried a broader search."
                if coverage.get("matches_beyond_page") or coverage.get("items_omitted"):
                    text += " There may be more."
                text += _mailbox_note(coverage)
                logger.info(
                    "one_voice.mail.latency stage=%s ms=%d status=%s", "interpret", 0, "skipped"
                )
                return _result(
                    conversation_id,
                    text,
                    "ok",
                    truncated=metadata["truncated"],
                    metadata_only=metadata["metadata_only"],
                    coverage=coverage,
                )
            if (
                voice_metadata_listing
                and operation == "list_recent"
                and plan.presentation_intent == "show_list"
            ):
                offered_ids = reader.offered_message_ids()
                if reader.account and _voice_recent_metadata_is_safe(
                    metadata, coverage, rows, offered_ids
                ):
                    # The voice screen renders the exact rows. No mail text or
                    # second model call is needed to describe their count.
                    # Recheck the grant and account at this release boundary.
                    await reader.require_current()
                    await require_access()
                    coverage.update(cited=len(rows), summarized=0, plan_source="planner")
                    count = coverage["returned"]
                    noun = "message" if count == 1 else "messages"
                    text = f"I found {count} recent {noun} to show you."
                    if coverage["matches_beyond_page"] or coverage["items_omitted"]:
                        text += " There may be more."
                    if coverage["content_shortened"]:
                        text += " Some long emails are shown in part; open one to read it all."
                    logger.info(
                        "one_voice.mail.latency stage=%s ms=%d status=%s",
                        "interpret",
                        0,
                        "skipped",
                    )
                    return _result(
                        conversation_id,
                        text,
                        "ok",
                        sources=[
                            {"source_ref": f"mail:{ordinal}", "label": "Mail", "kind": "metadata"}
                            for ordinal in range(1, count + 1)
                        ],
                        truncated=metadata["truncated"],
                        metadata_only=True,
                        items=rows,
                        coverage=coverage,
                        offer={
                            "message_ids": list(offered_ids),
                            "account": reader.account,
                            "mailbox": arguments["mailbox"],
                            **owner_source,
                        },
                    )
            evidence = {k: v for k, v in metadata.items() if k not in _READER_NOTES}
            # Typed chat is the only surface that shows links, and code adds them below.
            links_added = receipt_reads
            offered_ids = reader.offered_message_ids()
            places: list[dict[str, Any] | None] = [None] * len(rows)
            if links_added:
                if len(offered_ids) == len(rows):
                    slots = _ordinal_accounts(reader) or ("default",) * len(rows)
                    expected_login = None
                    if selected_ordinal and current_offer and current_offer.ordinal_connections:
                        # The bound reader opens only one mailbox. Its shortcuts
                        # must use that same slot, including a secondary account.
                        if offered_ids != read_ids:
                            raise GmailMetadataError("source_changed")
                        slots = (current_offer.account_id_at(selected_ordinal) or "default",)
                        expected_login = current_offer.connection_id_at(selected_ordinal)
                    with mail_latency("places"):
                        places = await _mail_places(
                            gmail,
                            user_id,
                            require_access,
                            list(zip(slots, offered_ids, strict=True)),
                        )
                    if expected_login and any(
                        place and place.get("connection") != expected_login for place in places
                    ):
                        raise GmailMetadataError("connection_changed")
                evidence["untrusted_external_content"] = [
                    {
                        **{k: v for k, v in row.items() if k != "gmail_web_link"},
                        **(
                            {"attachments": [file["name"] for file in place["files"]]}
                            if place and "files" in place
                            else {}
                        ),
                    }
                    for row, place in zip(rows, places, strict=True)
                ]
            searches = [str(arguments.get("query") or ""), *arguments.get("also_find", [])]
            seen = next_page.shown if next_page and continued else []

            def place_after(passed: int) -> dict[str, Any]:
                """Where this list stops once its first ``passed`` rows were shown."""
                if not links_added or operation not in {"search_inbox", "list_recent"}:
                    return {}
                left = {
                    **coverage,
                    "more_to_show": coverage.get("more_to_show") or passed < len(rows),
                }
                place = search_place(
                    left, searches, only_mailbox.get("mailbox", ""), [*seen, *offered_ids[:passed]]
                )
                return {"search": place} if place else {}

            if continued and len(offered_ids) == len(rows):
                # The next page is a list and nothing to interpret, so code writes it at once.
                await reader.require_current()
                page = list(enumerate(rows, 1))[:MAX_LINKED]
                counted = {**coverage, "cited": len(page), "summarized": 0}
                counted["plan_source"] = "offer"
                more = place_after(len(page))
                progress = progress_line(
                    {**coverage, "more_to_show": bool(more) or coverage.get("more_to_show")},
                    before=len(seen),
                    passed=len(page),
                    listed=len(page),
                )
                lines = [email_line(row, n, zone, here=bool(places[n - 1])) for n, row in page]
                held = list(_ordinal_accounts(reader))
                text = f"Here are the next {len(lines)}:" if len(lines) > 1 else "Here's one more:"
                text += _listed(lines) + (f"\n\n{progress}" if progress else "")
                following = _result(
                    conversation_id,
                    text + _mailbox_note(coverage),
                    "ok",
                    sources=[
                        {"source_ref": f"mail:{n}", "label": "Mail", "kind": "metadata"}
                        for n, _ in page
                    ],
                    truncated=metadata["truncated"],
                    metadata_only=metadata["metadata_only"],
                    items=rows,
                    coverage=counted,
                    offer={
                        "message_ids": list(offered_ids),
                        **({"ordinal_accounts": held} if held else {}),
                        "account": reader.account,
                        "mailbox": arguments["mailbox"],
                        **owner_source,
                        **more,
                    },
                )
                following["rows"] = _mail_rows({n: places[n - 1] for n, _ in page})
                following["reading_is_all"] = plan.reading_is_all
                following["more_mail"] = bool(more)
                return following
            if operation != "read_thread" and all(map(asks_for_files, searches)):
                # Gmail returned only emails with a file. The rows alone do not say so. A conversation
                # is found by one email in it, so its other emails may have none.
                evidence["untrusted_external_content"] = [
                    {**row, "has_attachment": True}
                    for row in evidence["untrusted_external_content"]
                ]
            stage = "interpretation"
            with mail_latency("interpret"):
                answer = MailReadAnswer.model_validate(
                    await gene_runner(
                        gene_id="agent_email_read_interpreter",
                        prompt=json.dumps(
                            {
                                "user_request": message,
                                "retrieved_metadata": evidence,
                                **({"broader_search": True} if broadened else {}),
                                **({"listed_below": True} if links_added else {}),
                                **time_context,
                            },
                            ensure_ascii=False,
                        ),
                        user_id=user_id,
                        consent_token=consent_token,
                        output_schema=MailReadAnswer,
                        timeout_seconds=20,
                    )
                )
            # A disconnected/superseded grant cannot release an answer prepared
            # while interpretation was running, even when no further tool ran.
            await reader.require_current()
            rows = metadata["untrusted_external_content"]
            known_refs = {item["source_ref"] for item in rows}
            looked_for = not read_ids and operation in _FINDS
            if not answer.source_refs and (broadened or looked_for):
                # None of these is what they asked for, so it was not found. The nearest are shown.
                near_ids = list(reader.offered_message_ids()[:3]) if receipt_reads else []
                near = [
                    email_line(row, n, zone, here=bool(places[n - 1]))
                    for n, row in enumerate(rows[: len(near_ids)], 1)
                ]
                held = list(_ordinal_accounts(reader)[: len(near_ids)])
                coverage.update(
                    cited=0, summarized=0, plan_source="offer" if read_ids else "planner"
                )
                text = "I did not find any matching mail."
                if broadened:
                    text += " I also tried a broader search."
                if near:
                    text += " The closest I found:" + _listed(near)
                missing = _result(
                    conversation_id,
                    text + _mailbox_note(coverage),
                    "ok",
                    sources=[
                        {"source_ref": f"mail:{n}", "label": "Mail", "kind": "message"}
                        for n in range(1, len(near) + 1)
                    ],
                    metadata_only=metadata["metadata_only"],
                    coverage={**coverage, "returned": 0},
                    offer={
                        "message_ids": near_ids,
                        **({"ordinal_accounts": held} if held else {}),
                        "account": reader.account,
                        "mailbox": arguments["mailbox"],
                        **owner_source,
                    }
                    if near
                    else None,
                )
                return {
                    **missing,
                    "reading_is_all": bool(near) and plan.reading_is_all,
                    "rows": _mail_rows(dict(enumerate(places[: len(near)], 1))),
                }
            if set(answer.source_refs) - known_refs or (known_refs and not answer.source_refs):
                raise ValueError("invalid_mail_sources")
            # A gist is a claim about what a message says, so it may exist only
            # where the message's text was supplied. Without this a metadata row
            # -- subject and sender and nothing else -- could acquire a summary
            # the model wrote from the subject alone, which reads exactly like a
            # grounded one and is not.
            text_refs = {item["source_ref"] for item in rows if str(item.get("body") or "").strip()}
            gist_refs = [item.source_ref for item in answer.item_summaries]
            if (
                len(gist_refs) != len(set(gist_refs))
                or len(gist_refs) > len(rows)
                or set(gist_refs) - text_refs
            ):
                raise ValueError("invalid_mail_sources")
            kind = "metadata" if metadata["metadata_only"] else "message"
            sources = [
                {"source_ref": ref, "label": "Mail", "kind": kind}
                for ref in dict.fromkeys(answer.source_refs)
            ]
            # How many the interpreter chose to cite is a fact about the
            # interpreter. It is never how many messages were found.
            coverage["cited"] = len(sources)
            coverage["plan_source"] = "offer" if read_ids else "planner"
            coverage["summarized"] = len(gist_refs)
            # Merged onto the rows the surface already renders, rather than sent
            # as a parallel list the caller would have to join by hand.
            gist_by_ref = {item.source_ref: item.gist for item in answer.item_summaries}
            items = [
                {**row, "gist": gist_by_ref[row["source_ref"]]}
                if row["source_ref"] in gist_by_ref
                else row
                for row in rows
            ]
            text = answer_text(answer.answer)
            if broadened:
                text = f"Nothing matched exactly, so I searched more broadly.\n\n{text}"
            if used_needs_reply_fallback:
                text += (
                    "\n\nI checked your recent inbox messages for emails that may still "
                    "need a reply; open a thread to confirm whether you have already responded."
                )
            elif operation == "list_needs_reply":
                text += (
                    "\n\nThese are possible replies based on sender metadata; "
                    "I have not confirmed each needs a response."
                )
            cited = [n for n, row in enumerate(rows, 1) if row["source_ref"] in answer.source_refs]
            shown = cited[-1:] if operation == "read_thread" else cited[:MAX_LINKED]
            # An email opened from a list keeps the number that list gave it.
            numbered = {selected_ordinal or n: n for n in shown} if links_added else {}
            if numbered:
                # Without an id behind each row, a link to open one here would lead nowhere.
                here = not selected_ordinal and bool(offered_ids)
                lines = [
                    email_line(rows[n - 1], number, zone, read=not here, here=bool(places[n - 1]))
                    for number, n in numbered.items()
                ]
                text += _listed([line for line in lines if line])
            passed = shown[-1] if len(cited) > len(shown) else len(rows)
            more = {} if read_ids else place_after(passed)
            progress = (
                progress_line(
                    {**coverage, "more_to_show": bool(more)},
                    before=0,
                    passed=passed,
                    listed=len(numbered),
                )
                if more
                else ""
            )
            if progress:
                text += f"\n\n{progress}"
            elif numbered and operation != "read_thread" and len(cited) > len(shown):
                text += f"\n\nThese are the first {len(shown)} of {len(cited)}."
            matches_cut = bool(coverage.get("matches_beyond_page") or coverage.get("items_omitted"))
            text_cut = bool(coverage.get("content_shortened"))
            if not coverage.get("operation") and metadata["truncated"]:
                # A reader that reported truncation without saying which kind
                # still reported a limitation. Degrade to the general statement
                # rather than dropping it, which would read as a complete result.
                matches_cut = bool(metadata["metadata_only"])
                text_cut = not metadata["metadata_only"]
            if matches_cut and not progress:
                text += (
                    "\n\nThe oldest messages in this conversation were left out."
                    if operation == "read_thread"
                    else "\n\nThere may be more matching mail."
                )
            if text_cut:
                text += "\n\nSome long emails are shown in part; open the email to read it all."
            text += _mailbox_note(coverage)
            # Opening one email keeps the list it came from, so the other numbers
            # on screen still open the emails they name.
            kept = current_offer if selected_ordinal else None
            selected = selected_ordinal or (cited[0] if links_added and len(cited) == 1 else None)
            if kept and only_mailbox:
                # The list stays bound to the main mailbox, whichever one this email was in.
                offer_account = kept.account
                owner_source = (
                    {"pod_credential_id": kept.pod_credential_id} if kept.pod_credential_id else {}
                )
            else:
                offer_account = reader.account
            held_by = tuple(kept.ordinal_accounts) if kept else _ordinal_accounts(reader)
            found = _result(
                conversation_id,
                text,
                "ok",
                sources=sources,
                truncated=metadata["truncated"],
                metadata_only=metadata["metadata_only"],
                items=items,
                coverage=coverage,
                offer=(
                    {
                        "message_ids": list(kept.message_ids if kept else offered_ids),
                        **({"ordinal_accounts": list(held_by)} if held_by else {}),
                        "account": offer_account,
                        "mailbox": arguments["mailbox"],
                        **owner_source,
                        **(
                            {
                                "thread_ids": kept.thread_ids,
                                "ordinal_connections": kept.ordinal_connections,
                                "brief_states": kept.brief_states,
                                "brief_connections": kept.brief_connections,
                                "brief_start": kept.brief_start,
                                "brief_account": kept.brief_account,
                            }
                            if kept
                            else {}
                        ),
                        **({"selected_ordinal": selected} if selected else {}),
                        **(
                            {"search": kept.search.model_dump(mode="json")}
                            if kept and kept.search
                            else more
                        ),
                    }
                    if offered_ids
                    else None
                ),
            )
            # A sibling of the strict shared receipt, like the brief.
            # A card is for one clear thing. Asked about two, the answer says it all.
            one_thing = len(answer.cards) == 1 and not any(q.strip() for q in plan.also_find)
            found["cards"] = (
                fact_cards(rows, answer.cards, cited)
                if one_thing and links_added and offered_ids
                else []
            )
            found["rows"] = _mail_rows({number: places[n - 1] for number, n in numbered.items()})
            found["reading_is_all"] = plan.reading_is_all
            found["more_mail"] = bool(more)
            found["drive_links"] = drive_links(rows[n - 1] for n in cited)
            return found
    except GmailMetadataError as exc:
        return _metadata_error_result(conversation_id, exc, stage, analysis_categories)
    except PermissionError:
        raise
    except Exception as error:
        # Provider exceptions may contain prompts/headers. Do not log them or
        # let partial metadata masquerade as a successful inbox read.
        if read is not None:
            # The answer stage stopped after mail was read: recheck authority
            # and the grant, then say what was covered. An answer that failed
            # validation stays a failed read; a timeout or runtime failure is
            # partial coverage the person can continue.
            read_by, read_rows, read_coverage = read
            await require_access()
            try:
                await read_by.require_current()
            except GmailMetadataError as exc:
                return _metadata_error_result(conversation_id, exc, stage, analysis_categories)
            failed_now = analysis_categories if stage == "analysis" else ()
            if isinstance(error, (ValueError, ValidationError)):
                return _result(
                    conversation_id,
                    _partial_read_text(read_rows),
                    "unavailable",
                    failure_stage=stage,
                    analysis_failed=failed_now,
                )
            return _partial_read_result(conversation_id, read_rows, read_coverage, failed_now)
        return _result(
            conversation_id,
            _ERRORS["internal_error"],
            "unavailable",
            failure_stage=stage,
            failure_reason="internal_error",
            analysis_failed=analysis_categories if stage == "analysis" else (),
        )
