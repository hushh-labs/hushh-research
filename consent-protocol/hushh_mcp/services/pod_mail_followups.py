"""Read and assess one owner's selected mail inside their private agent."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import logging
import re
import time
from collections import OrderedDict
from datetime import datetime, timezone
from email.utils import getaddresses
from functools import partial
from typing import Annotated, Any, Literal

from fastapi import HTTPException
from pydantic import (
    AfterValidator,
    BaseModel,
    ConfigDict,
    Field,
    field_validator,
    model_validator,
)

from hushh_mcp.agents.email.runtime import FREE_JSON, run_email_gene
from hushh_mcp.services import (
    mail_delegate,
    mail_group_read,
    mail_meeting_settlement,
    mail_roles,
)
from hushh_mcp.services import pod_connector_credentials as credentials
from hushh_mcp.services.byoc_key_custody import resolve_pod_log_key
from hushh_mcp.services.calendar_email_followup_relevance import quoted_or_signature_regions
from hushh_mcp.services.gmail_conversation_changes import ConversationAction
from hushh_mcp.services.gmail_metadata_reader import (
    _NUDGE_QUERY,
    USER_LABEL_PATTERN,
    GmailMetadataError,
    GmailMetadataReader,
    attached_files,
)
from hushh_mcp.services.mail_ai_policy import followups_wait_for_group_read
from hushh_mcp.services.mail_promise_date import promise_deadline
from hushh_mcp.services.mail_rules import machine_kind
from hushh_mcp.services.mail_source_identity import (
    SOURCE_ID_PATTERN,
    open_page_cursor,
    open_source_id,
    seal_page_cursor,
    seal_source_id,
    thread_ref,
)
from hushh_mcp.services.mail_summary_once import say_once
from hushh_mcp.services.pod_gmail_local import PodGmailConnection
from hushh_mcp.services.pod_mail_notices import add_calendar_notices
from hushh_mcp.services.pod_mail_sync_state import resolve_store

_logger = logging.getLogger(__name__)

# Mail from people. Not every mailbox is sorted into tabs, so it is never asked for Primary by name.
_FROM_PEOPLE = _NUDGE_QUERY.replace("category:primary ", "")


def reply_mode(selection, message) -> str:
    """The source-bound reply mode for this request: one person, or everyone on the email.

    An email the owner sent is answered to the people they wrote to ("follow_up"); one they received
    is answered by reply-all. Either way the recipients are read from the email, never from a request.
    """
    labels = {label for label in message.get("labelIds", []) if isinstance(label, str)}
    if getattr(selection, "hand_over", False) and "SENT" not in labels:
        return "hand_over"
    if not getattr(selection, "reply_all", False):
        return "reply"
    return "follow_up" if "SENT" in labels else "reply_all"


def _refuse(status, code):
    return HTTPException(status_code=status, detail={"code": code})


class Selection(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    account: str = Field(min_length=1, max_length=256)
    connection: str = Field(min_length=1, max_length=256)


class AccountSelection(Selection):
    folder_counts: bool = False
    # What the menu of lists shows beside its names: receipts, and the owner's own labels.
    mail_menu: bool = False


class RecentSelection(Selection):
    # Conversations One named as not checked yet. Without them: what can be tracked.
    conversations: list[Annotated[str, Field(pattern=SOURCE_ID_PATTERN)]] | None = Field(
        default=None, min_length=1, max_length=25
    )


class BriefSelection(Selection):
    history_days: Literal[1, 3, 7, 30, 90, 180, 365] | None = None
    # Goes with one day, which is "Today": since midnight in this time zone.
    history_zone: str | None = Field(default=None, min_length=1, max_length=64)
    history_since: int | None = Field(default=None, gt=0, le=253402300799)
    extend_since: int | None = Field(default=None, gt=0, le=253402300799)
    summary_only: bool = False
    read_now: bool = False
    # No Mail screen is showing: with the one-request switch on, nothing is read with AI for that.
    background: bool = False

    # Keep accepting submitted choices until old tabs and old pod images have drained.
    scan_window_days: Literal[1, 7, 30, 90] | None = None

    @field_validator("scan_window_days", "history_days", mode="before")
    @classmethod
    def _a_whole_number(cls, value: Any) -> Any:
        if value is not None and type(value) is not int:
            raise ValueError("scan_window_days must be a whole number")
        return value


class Search(Selection):
    query: str = Field(min_length=1, max_length=512)


def _a_person(value: str) -> str:
    """A name or an address, safe between quotes in a Gmail search. Never search words of its own."""
    value = value.strip()
    if re.search(r'["\\\x00-\x1f\x7f]', value) or not re.search(r"\w", value):
        raise ValueError("not a person")
    return value


Person = Annotated[str, Field(max_length=160), AfterValidator(_a_person)]
# One person, or the few addresses one person writes from.
People = Person | Annotated[list[Person], Field(min_length=1, max_length=5)]


class InboxFilters(BaseModel):
    """What narrows a list. Each value is checked here and put into Gmail's own words here."""

    model_config = ConfigDict(extra="forbid", strict=True)

    newer_than_days: Literal[7, 30, 365] | None = None
    has_attachment: bool = False
    unread: bool = False
    to: People | None = None
    from_: People | None = Field(default=None, alias="from")

    def terms(self) -> str:
        def person(word: str, value: str | list[str] | None) -> str:
            if isinstance(value, list):
                # Braces are Gmail's "any of these".
                each = " ".join(person(word, one) for one in value)
                return f"{{{each}}}" if len(value) > 1 else each
            # "me" is Gmail's own word for the owner, and works only without quotes.
            return "" if not value else f"{word}:me" if value == "me" else f'{word}:"{value}"'

        terms = (
            f"newer_than:{self.newer_than_days}d" if self.newer_than_days else "",
            "has:attachment" if self.has_attachment else "",
            "is:unread" if self.unread else "",
            person("to", self.to),
            person("from", self.from_),
        )
        return " ".join(filter(None, terms))


class InboxPage(Selection):
    """One page of conversations. ``all`` with a query is search."""

    folder: Literal["inbox", "important", "promotions", "receipts", "sent", "all", "label"]
    # The owner's own label, for that folder only. Never a built-in one, and never search words.
    label: str | None = Field(default=None, pattern=USER_LABEL_PATTERN)
    query: str = Field(default="", max_length=512)
    filters: InboxFilters = Field(default_factory=InboxFilters)
    cursor: str | None = Field(default=None, min_length=16, max_length=2048)
    # A first screenful can be asked for on its own; the rest of the page follows from its cursor.
    limit: int = Field(default=50, ge=1, le=50)
    # Only names the newest conversations of the list, up to 500, for one change to all of them.
    choose: bool = False

    @model_validator(mode="after")
    def _a_label_and_its_folder(self) -> InboxPage:
        if (self.folder == "label") != (self.label is not None):
            raise ValueError("a label is named exactly for its own folder")
        return self


class ConversationChange(Selection):
    """One change to 1 to 50 conversations, each named by the sealed source of its newest message."""

    action: ConversationAction
    sources: list[Annotated[str, Field(pattern=SOURCE_ID_PATTERN)]] = Field(
        min_length=1, max_length=50
    )


class Source(Selection):
    source: str = Field(min_length=16, max_length=2048)
    # Whether a reply also goes to the others on the email, by the source-bound reply-all. Their
    # addresses are read from the email each time, never taken from the browser.
    reply_all: bool = False
    # The owner is taking over from someone who copied them and answers the person who is waiting. The
    # recipients are still read from the email, never taken from the browser.
    hand_over: bool = False


class OpenMessage(Source):
    summarize: bool = False


class SentFile(BaseModel):
    """A file the reply carried, as Gmail lists it on the sent email: a name and a size."""

    model_config = ConfigDict(extra="forbid", strict=True)

    name: str = Field(min_length=1, max_length=255)
    size: int = Field(ge=1, le=64 * 1024 * 1024)


class Reconcile(Source):
    """Did this reply go out? Asked after a send whose answer was lost, and never sends anything."""

    body: str = Field(min_length=1, max_length=12000)
    since: int = Field(gt=0)
    # What the reply carried. A sent email counts only when it carries exactly these files, so a
    # reply with other (or no) files is never mistaken for it and the owner is never blocked from
    # sending a changed one.
    files: list[SentFile] = Field(default_factory=list, max_length=10)


class Document(Source):
    filename: str = Field(min_length=1, max_length=255)
    # Its place on the email, sent when another file there has the same name.
    index: int | None = Field(default=None, ge=1, le=25)


class DraftObligation(BaseModel):
    """What One already worked out about the email, shown to the reply writer as context."""

    model_config = ConfigDict(extra="forbid", strict=True)
    reschedule_missed: Literal[True] | None = None
    title: str = Field(min_length=1, max_length=160)
    reason: str | None = Field(default=None, max_length=220)
    due: str | None = Field(default=None, max_length=60)
    status: Literal["open", "resolved"] = "open"


class KnownPromise(BaseModel):
    """What the Overview card already worked out and quoted, so recording it needs no model call."""

    model_config = ConfigDict(extra="forbid", strict=True)
    kind: Literal["reply", "follow_up"]
    title: str = Field(min_length=1, max_length=160)
    reason: str = Field(min_length=1, max_length=220)
    quote: str = Field(min_length=3, max_length=500)
    due_date: str | None = Field(default=None, pattern=r"^\d{4}-\d{2}-\d{2}$")


class Track(Source):
    tracked_quotes: list[Annotated[str, Field(min_length=3, max_length=500)]] = Field(
        default_factory=list, max_length=32
    )
    expectation: str = Field(min_length=1, max_length=500)
    # The owner's own time zone, so "today" in a draft is the owner's today.
    timezone: str | None = Field(default=None, max_length=64)
    obligations: list[DraftObligation] = Field(default_factory=list, max_length=12)
    # The owner's own name for signing, as their One account gives it. Used only when it is a real
    # name; otherwise the draft is signed with the name the mailbox's own sent mail shows, or not at all.
    signer: str | None = Field(default=None, max_length=80)
    # The card's own verified finding. When it matches the email, nothing is sent to a model.
    known: KnownPromise | None = None
    # The owner asked for a new draft: the one kept for this conversation and ask is not reused.
    fresh: bool = False


class Draft(Track):
    """A read-only draft request. The same source may also supply writing choices."""

    tone: Literal["Professional", "Friendly", "Firm", "Brief"] | None = None
    purpose: Literal["reply", "follow_up"] = "reply"
    guidance: bool = False
    owner_note: str | None = Field(default=None, max_length=240)
    # The reply window, just opened: who it goes to and its subject. No thread read and no model.
    blank: bool = False
    # The owner chose whom to answer. The draft stays with that person: never a hand-over to someone
    # else on the conversation, and never a message for a delegate.
    direct: bool = False


class Promise(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    title: str = Field(min_length=1, max_length=160)
    reason: str = Field(
        min_length=1,
        max_length=220,
        description="One brief reason this obligation needs attention, grounded in the selected email",
    )
    participant: str = Field(min_length=1, max_length=160)
    debtor: str = Field(
        min_length=3,
        max_length=320,
        description="Exact email address of the participant who owes this step, from the supplied headers",
    )
    waiting_on: Literal["owner", "participant"]
    quote: str = Field(min_length=3, max_length=500)
    fulfilment: str = Field(min_length=1, max_length=240)
    promised_wording: str | None = Field(default=None, max_length=80)
    document: str | None = Field(default=None, max_length=160)
    needs_attached_file: bool = Field(
        default=False,
        description="True when this step is to open, review or sign a file sent with this email",
    )


class Tracked(Source):
    quote: str = Field(min_length=3, max_length=500)
    fulfilment: str = Field(min_length=1, max_length=240)
    document: str | None = Field(max_length=160)
    debtor: str = Field(min_length=3, max_length=320)
    # The owner asked about this one item: judge it now, not in the next group read.
    now: bool = False


class Match(BaseModel):
    ref: str = Field(max_length=20)
    quote: str = Field(min_length=3, max_length=500)
    filename: str | None = Field(default=None, max_length=255)


class ReplyAction(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    ref: str = Field(max_length=20)
    quote: str = Field(min_length=3, max_length=500)
    title: str = Field(min_length=1, max_length=160)
    promised_wording: str | None = Field(default=None, max_length=80)


class Responsibility(ReplyAction):
    waiting_on: Literal["owner", "participant"]


class Completion(BaseModel):
    match: Match | None
    next: Responsibility | None = None
    asks: list[ReplyAction] = Field(default_factory=list)


def reply_changes(answer, candidates, selection, thread, source_ref, owner_address):
    """Apply only direct participant evidence in this thread. No model-generated identifiers."""
    from hushh_mcp.services.mail_followup_qualification import answerable

    updates = {}
    requests = {}
    if not answerable(selection.debtor):
        return updates
    for action in [answer.next, *answer.asks]:
        if action is None:
            continue
        evidence = Match(ref=action.ref, quote=action.quote)
        identity = verified_match(evidence, candidates, False)
        if not identity:
            raise _refuse(422, "MAIL_MATCH_UNVERIFIED")
        row = candidates[action.ref][1]
        headers = row.get("headers_metadata") or {}
        if "SENT" in (headers.get("labels") or []) or headers.get("list_id"):
            continue
        source = source_ref(identity)
        wording = action.promised_wording
        if wording and wording not in action.quote:
            wording = None
        due, clock = promise_deadline(wording, row["received_at"], headers.get("date_header", ""))
        fields = dict(source=source, title=action.title, quote=action.quote, due_date=due)
        key = obligation_key(selection.connection, source, action.quote)
        if action is answer.next:
            if not answer.match:
                updates["next"] = {**fields, "waiting_on": action.waiting_on}
            continue
        if answer.next and (action.ref, action.quote) == (answer.next.ref, answer.next.quote):
            continue
        owner = owner_address()
        if not owner or owner.casefold() not in {
            addr.casefold() for _, addr in getaddresses([headers.get("to") or ""])
        }:
            continue
        who = getaddresses([headers.get("from") or ""])[0]
        requests[key] = dict(
            **fields,
            key=key,
            thread=source_ref(thread),
            account=selection.account,
            connection=selection.connection,
            source_kind="mail_thread",
            waiting_on="owner",
            participant=(who[0] or selection.debtor.split("@")[0])[:160],
            debtor=owner,
            fulfilment=action.title,
            document=None,
            promised_wording=wording,
            due_time=clock,
        )
    if requests:
        updates["asks"] = list(requests.values())
    return updates


def eligible_replies(rows, ids, threads, source, debtor):
    index = ids.index(source)
    origin = rows[index]
    since = datetime.fromisoformat(origin["received_at"])
    eligible = {}
    for row, identity, thread in zip(rows, ids, threads, strict=True):
        headers = row.get("headers_metadata", {})
        if (
            thread != threads[index]
            or identity == source
            or not row.get("received_at")
            or datetime.fromisoformat(row["received_at"]) <= since
            or row.get("body_truncated")
            or headers.get("auto_submitted", "").lower() not in {"", "no"}
            or set(headers.get("labels", [])) & {"DRAFT", "TRASH", "SPAM"}
        ):
            continue
        senders = getaddresses([headers.get("from", "")])
        if len(senders) == 1 and senders[0][1].casefold() == debtor.casefold():
            eligible[row["source_ref"]] = (identity, row)
    return eligible


def verified_match(match, eligible, document):
    if not match or match.ref not in eligible:
        return None
    identity, row = eligible[match.ref]
    body = row["body"]
    if body.count(match.quote) != 1:
        return None
    start = body.index(match.quote)
    if any(
        start < right and left < start + len(match.quote)
        for left, right in quoted_or_signature_regions(body)
    ):
        return None
    files = {file["filename"] for file in attached_files(row) if (file.get("size_bytes") or 0) > 0}
    if (document or match.filename) and match.filename not in files:
        return None
    return identity


class Assessment(BaseModel):
    promise: Promise | None


def verify_promise(promise: Promise | None, body: str) -> Promise:
    if promise is None or body.count(promise.quote) != 1:
        raise _refuse(422, "MAIL_PROMISE_UNVERIFIED")
    start = body.index(promise.quote)
    if any(
        start < right and left < start + len(promise.quote)
        for left, right in quoted_or_signature_regions(body)
    ):
        raise _refuse(422, "MAIL_PROMISE_UNVERIFIED")
    if promise.promised_wording and promise.promised_wording not in promise.quote:
        raise _refuse(422, "MAIL_DATE_UNVERIFIED")
    return promise


class DocumentProof(BaseModel):
    evidence: str | None = Field(max_length=500)


# Opening an email never waits longer than this to learn whether two files are one.
FILE_COMPARE_SECONDS = 4.0


def _file_copies(row):
    """Groups of files on one email with the same name, type and size: perhaps one file twice."""
    groups = {}
    for file in row.get("attachment_details", []):
        alike = (file["filename"], file.get("mime_type"), file.get("size_bytes"))
        groups.setdefault(alike, []).append(file)
    return [group for (*_, size), group in groups.items() if size and len(group) > 1]


async def files_once(rows, ids, new_reader):
    """The files of each email by message id, with a file that was attached twice listed once.

    Two files can share a name and a size, so only equal bytes make one a copy. Anything that was
    not compared stays listed. The newest emails are compared first, a few at most.
    """
    files = {
        identity: list(row.get("attachment_details", []))
        for row, identity in zip(rows, ids, strict=True)
    }
    pairs = [
        (identity, group)
        for row, identity in zip(rows, ids, strict=True)
        for group in _file_copies(row)
        if len(group) <= 4
    ][-3:]

    async def compare(identity, group):
        seen = set()
        for file in group:
            blob = await new_reader().get_attachment_bytes(
                message_id=identity, attachment_index=file["index"]
            )
            if blob.get("status") != "ok":
                return
            digest = hashlib.sha256(blob["content"]).digest()
            if digest in seen:
                files[identity].remove(file)
            seen.add(digest)

    async def attempt(identity, group):
        try:
            await asyncio.wait_for(compare(identity, group), FILE_COMPARE_SECONDS)
        except (GmailMetadataError, TimeoutError):
            _logger.info("mail_file_copies_not_compared")

    await asyncio.gather(*(attempt(*pair) for pair in pairs))
    return files


def _has_others(row, owner):
    """Whether Reply all would reach anyone a plain reply does not."""
    headers = row.get("headers_metadata") or {}
    people = getaddresses([headers.get(field) or "" for field in ("from", "to", "cc")])
    return len({address.lower() for _, address in people if "@" in address} - {owner.lower()}) > 1


def listed_files(files):
    """What the screen lists: the names, and for each its size, type and place on the email."""
    return {
        "files": [file["filename"] for file in files],
        "file_details": [
            {
                "name": file["filename"],
                "size": file.get("size_bytes"),
                "type": file.get("mime_type"),
                "index": file.get("index"),
            }
            for file in files
        ],
    }


async def verify_document(reader, identity, filename, request, owner, consent_token, model_factory):
    """Whether the attached file is the promised document.

    Returns "verified", "mismatch" (it was read and is not it) or "unreadable". A file this agent
    cannot read, in a type it does not read, too long, or where no reader is reachable, is never an
    error: the owner reviews it (the same outcome the type check always named, MAIL_DOCUMENT_REVIEW_REQUIRED)
    instead of the check failing again every minute. Only a changed message or mailbox still refuses.
    """
    from hushh_mcp.services.mail_attachment_parser import parse_mail_attachment

    blob = await reader.get_attachment_bytes(message_id=identity, filename=filename)
    if (
        blob.get("status") != "ok"
        or blob.get("filename") != filename
        or sum(f["filename"] == filename for f in blob["attachments"]) != 1
    ):
        raise _refuse(409, "MAIL_DOCUMENT_CHANGED")
    mime = blob["mime_type"].lower()
    if mime not in {"application/pdf", "text/csv", "application/csv", "text/plain"}:
        return "unreadable"
    if mime == "text/plain":
        if len(blob["content"]) > 16000:
            return "unreadable"
        content = blob["content"].decode("utf-8")
    else:
        try:
            parsed = await parse_mail_attachment(
                blob["content"], "text/csv" if mime == "application/csv" else mime
            )
        except Exception as error:  # noqa: BLE001 - any reader failure means the owner reviews it
            # Only the kind of failure is recorded, never the file or its text.
            _logger.warning("mail_followup_document_unreadable reason=%s", type(error).__name__)
            return "unreadable"
        content = "\n".join(parsed.pages)
        if parsed.truncated:
            return "unreadable"
    if not content.strip() or len(content) > 16000:
        return "unreadable"
    result = await run_email_gene(
        gene_id="agent_email_followup_extractor",
        user_id=owner,
        consent_token=consent_token,
        model=model_factory(),
        output_schema=DocumentProof,
        retry_on_failure=False,
        timeout_seconds=25,
        prompt=json.dumps(
            {
                "operation": "mail_verify_document",
                "obligation": request.quote,
                "required": request.fulfilment,
                "untrusted_document": content,
            }
        ),
    )
    evidence = DocumentProof.model_validate(result).evidence
    await reader.require_current()
    return (
        "verified" if evidence and evidence.strip() and content.count(evidence) == 1 else "mismatch"
    )


# The replies to one promise that were already judged, with what that judgement was: nothing settled,
# a file that arrived and could not be read, or the next step and requests found in them. The same
# replies are not sent to the model again every time a watch looks, and what was found is reported
# again word for word, so the app can save it later and never sees it as something new. Memory only:
# a restart judges them once more, and a new reply, a changed attachment or a different model choice
# is a different set.
_CHECKED: OrderedDict[tuple[str, str], tuple[str, dict | None, dict]] = OrderedDict()
_CHECKED_MAX = 1024


def _replies_digest(selection, eligible) -> str:
    from hushh_mcp.services.pod_ai_selection import ai_selection_revision

    replies = sorted(
        (
            identity,
            hashlib.sha256(row["body"].encode("utf-8")).hexdigest(),
            sorted(file["filename"] for file in row.get("attachment_details", [])),
        )
        for identity, row in eligible.values()
    )
    shape = [selection.quote, selection.fulfilment, selection.document, ai_selection_revision()]
    return hashlib.sha256(json.dumps([shape, replies]).encode("utf-8")).hexdigest()


def _judged(connection: str, key: str, digest: str) -> tuple[bool, dict | None, dict]:
    held = _CHECKED.get((connection, key))
    if held is None or held[0] != digest:
        return False, None, {}
    return True, held[1], held[2]


def _remember_judged(
    connection: str,
    key: str,
    digest: str,
    arrived: dict | None = None,
    changes: dict | None = None,
) -> None:
    _CHECKED[(connection, key)] = (digest, arrived, dict(changes or {}))
    _CHECKED.move_to_end((connection, key))
    while len(_CHECKED) > _CHECKED_MAX:
        _CHECKED.popitem(last=False)


# A promised document may arrive in a different conversation than the one that promised it: a new
# email from the same person, with a different subject. Looking for it costs Gmail reads, so it is
# done only for a promise that names a document, only when nothing in the conversation settled it,
# for at most a few messages, and at most once in a while for each promise. Memory only: a restart
# looks once more.
_ELSEWHERE_EVERY = 600.0
_ELSEWHERE_READ = 3
_ELSEWHERE_MAX = 512
_SEARCHED: OrderedDict[tuple[str, str], float] = OrderedDict()
_ADDRESS = re.compile(r"[A-Za-z0-9._%+\-]{1,64}@[A-Za-z0-9.\-]{1,255}")


def _search_due(connection: str, key: str, now: float | None = None) -> bool:
    """Whether this promise may look for its document in other conversations now, and remember that it did."""
    now = time.monotonic() if now is None else now
    held = _SEARCHED.get((connection, key))
    if held is not None and now - held < _ELSEWHERE_EVERY:
        return False
    _SEARCHED[(connection, key)] = now
    _SEARCHED.move_to_end((connection, key))
    while len(_SEARCHED) > _ELSEWHERE_MAX:
        _SEARCHED.popitem(last=False)
    return True


async def arrivals_elsewhere(reader, selection, origin, origin_thread):
    """The messages the debtor sent after the promise, in other conversations, that carry a file.

    Found by the same hybrid search the owner's mail search uses (the debtor's address, an attachment,
    a date, and the document's name as the meaning to rank by), then read for a few bodies at most.
    Only a message from exactly the debtor's address qualifies, so a look-alike sender, an automatic
    reply, a draft or a message from a different conversation's stranger never does.
    """
    debtor = selection.debtor.strip()
    if not _ADDRESS.fullmatch(debtor):
        return {}
    since = datetime.fromisoformat(origin["received_at"])
    # Gmail order fused with keywords; no local model ranks cloud mail (2026-12-18).
    page = await reader.search_hybrid(
        intent=(selection.document or selection.fulfilment)[:160],
        queries=[f"from:{debtor} has:attachment after:{int(since.timestamp())}"],
        limit=8,
        read_top_bodies=_ELSEWHERE_READ,
    )
    rows = page.get("untrusted_external_content") or []
    ids, threads = reader.offered_message_ids(), reader.offered_thread_ids()
    if not (len(rows) == len(ids) == len(threads)):
        return {}
    found = {}
    for row, identity, thread in zip(rows, ids, threads, strict=True):
        senders = getaddresses([row.get("sender") or ""])
        if (
            thread == origin_thread
            or not row.get("received_at")
            or datetime.fromisoformat(row["received_at"]) <= since
            or "body" not in row
            or row.get("body_truncated")
            or len(senders) != 1
            or senders[0][1].casefold() != debtor.casefold()
            or not any((file.get("size_bytes") or 0) > 0 for file in attached_files(row))
        ):
            continue
        ref = f"other:{len(found) + 1}"
        found[ref] = (identity, {**row, "source_ref": ref})
    return found


def obligation_key(connection, source, quote):
    return hashlib.sha256(json.dumps([connection, source, quote]).encode()).hexdigest()


# The mailbox's saved findings, read once for a burst of follow-up checks. Never longer than a minute,
# so a request a later email just settled is found by the next check.
_SAVED_FINDINGS: dict[tuple[str, str], tuple[float, object]] = {}
_SAVED_FINDINGS_SECONDS = 45.0
_SAVED_FINDINGS_LIMIT = 8


async def run_mail(
    operation,
    selection,
    *,
    owner,
    check,
    consent_token,
    model_factory,
    progressive=False,
    free_time=None,
    cached_only=False,
):
    await check()
    if cached_only and operation not in {"account", "inbox"}:
        raise _refuse(403, "MAIL_READ_UNAVAILABLE")

    held = credentials.active_mail_account(selection.account)
    if (
        not held
        or held.status != credentials.STATUS_CONNECTED
        or held.credential_id != selection.connection
    ):
        raise _refuse(409, "MAIL_CONNECTION_CHANGED")

    async def current():
        await check()
        active = credentials.active_mail_account(selection.account)
        if (
            not active
            or active.credential_id != held.credential_id
            or active.gmail_mailbox_id != held.gmail_mailbox_id
            or active.account_subject != held.account_subject
            or active.status != credentials.STATUS_CONNECTED
        ):
            raise _refuse(409, "MAIL_CONNECTION_CHANGED")

    connection = PodGmailConnection(owner, local_grant=held, cached_only=cached_only)

    if operation == "trash-target":
        key = await asyncio.to_thread(resolve_pod_log_key)
        source = open_source_id(selection.source, owner_user_id=owner, key=key)
        if source.account != held.gmail_mailbox_id:
            raise _refuse(409, "MAIL_ACCOUNT_CHANGED")
        await current()
        return source.message_id, connection, held

    def new_reader():
        from hushh_mcp.services.mail_overview import OverviewMailReader

        reader_type = OverviewMailReader if operation == "brief" else GmailMetadataReader
        return reader_type(
            gmail=connection,
            user_id=owner,
            require_access=current,
            expect_account=held.account_subject,
            expose_message_links=True,
        )

    if operation == "people":
        return {"people": await new_reader().recent_people()}

    if operation in {"inbox", "conversations"}:
        from hushh_mcp.services.pod_custody_port import existing_log_key

        key = existing_log_key() if cached_only else await asyncio.to_thread(resolve_pod_log_key)
        place = {"key": key, "owner_user_id": owner, "account": held.gmail_mailbox_id}
        if operation == "inbox":
            return await _inbox_page(selection, new_reader(), place, new_reader())
        try:
            opened = [
                open_source_id(source, key=key, owner_user_id=owner) for source in selection.sources
            ]
        except ValueError:
            raise _refuse(422, "MAIL_SOURCE_INVALID") from None
        if any(source.account != held.gmail_mailbox_id for source in opened):
            raise _refuse(409, "MAIL_ACCOUNT_CHANGED")
        return held, [source.message_id for source in opened], new_reader()

    async def settlement(key):
        """What the mailbox's saved findings say became of this request. A failure to read them is no answer."""
        from hushh_mcp.services.pod_mail_sync_state import (
            fingerprint,
            model_identity,
            resolve_store,
        )

        now = time.time()
        slot = (owner, held.credential_id)
        cached = _SAVED_FINDINGS.get(slot)
        if cached is None or now - cached[0] > _SAVED_FINDINGS_SECONDS:
            try:
                saved = await resolve_store(owner).load(
                    held.gmail_mailbox_id,
                    held.account_subject,
                    fingerprint(model_identity()),
                    now,
                )
            except Exception:
                return None
            # Several follow-ups of one mailbox are checked together: one read of the findings serves them.
            _SAVED_FINDINGS[slot] = cached = (now, saved)
            while len(_SAVED_FINDINGS) > _SAVED_FINDINGS_LIMIT:
                _SAVED_FINDINGS.pop(next(iter(_SAVED_FINDINGS)))
        return cached[1].settlement_of(key)

    if operation == "brief" and isinstance(selection, BriefSelection):
        if (selection.history_days == 1) != (selection.history_zone is not None):
            raise _refuse(422, "INVALID_MAIL_RANGE")
        if selection.history_days is not None or selection.history_since is not None:
            if (
                not progressive
                or selection.summary_only
                or selection.extend_since is not None
                or selection.scan_window_days is not None
                or (selection.history_days is not None and selection.history_since is not None)
                or (selection.history_since is not None and selection.history_since >= time.time())
            ):
                raise _refuse(422, "INVALID_MAIL_RANGE")

    counts = (
        operation == "account"
        and isinstance(selection, AccountSelection)
        and selection.folder_counts
    )
    if isinstance(selection, AccountSelection) and selection.mail_menu and not counts:
        menu = await new_reader().mail_menu()
        await current()
        return {"account": selection.account, "connection": held.credential_id, "menu": menu}
    if counts or (operation == "brief" and getattr(selection, "summary_only", False)):
        from hushh_mcp.services.pod_mail_sync_state import (
            fingerprint,
            model_identity,
            resolve_store,
        )

        if not counts and (
            progressive
            or selection.extend_since is not None
            or selection.scan_window_days is not None
        ):
            raise _refuse(422, "INVALID_MAIL_REQUEST")
        now = time.time()
        ledger = await resolve_store(owner, require_durable=True, session_only=cached_only).load(
            held.gmail_mailbox_id, held.account_subject, fingerprint(model_identity()), now
        )
        await current()
        if counts:
            # Use this grant's saved preference, never the first scan or another account's range.
            after = ledger.history_floor(now)
            totals = await new_reader().folder_counts(inbox_after=after)
            await current()
            return {
                "account": selection.account,
                "connection": held.credential_id,
                "counts": {
                    **totals,
                    "inbox_days": None
                    if "history_since" in ledger.window
                    else ledger.window.get("history_days", ledger.window_days()),
                },
            }
        banner = ledger.banner
        return {
            "account": selection.account,
            "overviewBanner": {"needsInput": banner["needsInput"]} if banner else None,
            "last_synced_at": int(ledger.history["at"]) or None,
            "coverage": ledger.coverage(
                complete=bool(
                    banner and ledger.scan["state"] == "ready" and not ledger.history["page"]
                ),
                unverified=bool(banner and banner["unverified"]),
            ),
        }

    if operation == "brief" and getattr(selection, "extend_since", None) is not None:
        if not progressive or selection.extend_since >= time.time():
            raise _refuse(422, "INVALID_MAIL_RANGE")

    if progressive and operation == "brief":
        from hushh_mcp.services.pod_mail_sync_state import resolve_store
        from hushh_mcp.services.private_mail_brief_batches import brief_batches

        frames = brief_batches(
            new_reader,
            current,
            owner,
            selection.account,
            held.gmail_mailbox_id,
            await asyncio.to_thread(resolve_pod_log_key),
            consent_token,
            model_factory,
            subject=held.account_subject,
            store=resolve_store(owner, require_durable=True),
            window_days=getattr(selection, "scan_window_days", None),
            extend_since=getattr(selection, "extend_since", None),
            history_days=getattr(selection, "history_days", None),
            history_since=getattr(selection, "history_since", None),
            history_zone=getattr(selection, "history_zone", None),
            notification_slot=(held.account_id, held.credential_id),
            read_now=selection.read_now,
            background=selection.background,
        )
        # A meeting already on the calendar is not asked for again.
        return mail_meeting_settlement.settle_frames(
            frames, mail_meeting_settlement.calendar_lookup(owner, held.account_email)
        )

    result = await assess_mail(
        operation,
        selection,
        owner=owner,
        new_reader=new_reader,
        credential_id=held.credential_id,
        key_resolver=resolve_pod_log_key,
        owner_address=lambda: connection._email,
        consent_token=consent_token,
        model_factory=model_factory,
        delivery_context=(connection, held),
        settlement=settlement,
        free_time=free_time,
    )
    if operation == "brief" and isinstance(result, dict):
        result = await mail_meeting_settlement.settle(
            result,
            mail_meeting_settlement.calendar_lookup(owner, held.account_email),
            now=time.time(),
        )
    return result


# Rows already read, in memory only, so looking for new mail reads only what changed.
_ROWS_KEPT = 500
# The reader keys rows by an opaque grant digest. Namespace those keys by the
# same owner and mailbox lineage supplied to forget_mailbox on disconnect.
_InboxRows = OrderedDict[tuple[Any, ...], dict[str, Any]]
_rows: OrderedDict[tuple[str, str], _InboxRows] = OrderedDict()


def forget_inbox_rows(owner: str, mailbox: str) -> None:
    # Detach first. A suspended reader can write only to its old, unshared bucket.
    rows = _rows.pop((owner, mailbox), None)
    if rows is not None:
        rows.clear()


def _trim_inbox_rows() -> None:
    # Keep one global budget, evicting from the least recently used mailbox first.
    excess = sum(map(len, _rows.values())) - _ROWS_KEPT
    while excess > 0:
        mailbox, rows = next(iter(_rows.items()))
        if rows:
            rows.popitem(last=False)
            excess -= 1
        if not rows:
            del _rows[mailbox]


async def _inbox_page(
    selection: InboxPage, reader, place: dict[str, Any], notices_reader
) -> dict[str, Any]:
    """One page of conversations with every Gmail identifier sealed."""
    query = selection.query.strip()
    filters = selection.filters.terms()
    # Another filter is another list, so a position in one never opens in the other.
    listed = {
        **place,
        "folder": f"label {selection.label}" if selection.label else selection.folder,
        "query": f"{query}\n{filters}" if filters else query,
    }
    asked = {
        "folder": selection.folder,
        "query": query,
        "filters": filters,
        "label": selection.label or "",
    }
    if selection.choose:
        choice = await reader.conversation_choice(**asked)
        return {
            "items": [
                {
                    "source": seal_source_id(message_id=item["message_id"], **place),
                    "thread_ref": thread_ref(thread_id=item["thread_id"], **place),
                    "unread": item["unread"],
                }
                for item in choice["conversations"]
            ],
            "more": choice["more"],
        }
    page_token = ""
    if selection.cursor:
        try:
            page_token = open_page_cursor(selection.cursor, **listed)
        except ValueError:
            # Another list's position, or an altered one. Starting again recovers from both.
            raise GmailMetadataError("page_token_expired") from None
    mailbox = (place["owner_user_id"], place["account"])
    known = _rows.setdefault(mailbox, OrderedDict())
    _rows.move_to_end(mailbox)
    try:
        page = await reader.conversation_page(
            **asked, page_token=page_token, limit=selection.limit, known=known
        )
    finally:
        if _rows.get(mailbox) is not known:
            known.clear()
        elif not known:
            del _rows[mailbox]
        else:
            _trim_inbox_rows()
    if page["unread_count"]:
        _logger.info("private_mail_inbox.left_out count=%d", page["unread_count"])
    await add_calendar_notices(
        notices_reader,
        page["conversations"],
        owner_user_id=place["owner_user_id"],
        account=place["account"],
    )
    return {
        "items": [
            {
                "source": seal_source_id(message_id=item["message_id"], **place),
                "thread_ref": thread_ref(thread_id=item["thread_id"], **place),
                "inbox_source": seal_source_id(message_id=item["inbox_message_id"], **place)
                if item["inbox_message_id"]
                else None,
                **{
                    k: v
                    for k, v in item.items()
                    if k not in {"message_id", "inbox_message_id", "thread_id", "calendar"}
                },
            }
            for item in page["conversations"]
        ],
        "next_cursor": seal_page_cursor(page_token=page["next_page_token"], **listed)
        if page["next_page_token"]
        else None,
        "total": page["total"],
        "unread": page["unread"],
    }


async def _draft_reply(selection, source, **context):
    """A draft, kept: the same conversation and the same ask give the same words until either changes.

    `fresh` is the owner's own "write a new one": it skips what was kept and replaces it.
    """
    from hushh_mcp.services import pod_mail_draft as drafting
    from hushh_mcp.services.pod_ai_selection import ai_selection_revision

    if source.message_id not in context["ids"]:
        raise _refuse(409, "MAIL_SOURCE_CHANGED")
    ask = {
        "expectation": selection.expectation,
        "obligations": [item.model_dump(exclude_none=True) for item in selection.obligations],
        "reply_all": bool(getattr(selection, "reply_all", False)),
        "hand_over": bool(getattr(selection, "hand_over", False)),
        "signer": getattr(selection, "signer", None),
        "today": drafting.local_now(selection.timezone)["date"],
    }
    if isinstance(selection, Draft):
        ask.update(
            tone=selection.tone,
            purpose=selection.purpose,
            guidance=selection.guidance,
            owner_note=selection.owner_note,
            direct=selection.direct,
            model_revision=ai_selection_revision(),
        )
    lookup = context.pop("free_time", None)
    proposals = None
    if not ask.get("guidance") and any(
        getattr(item, "reschedule_missed", False) and item.status == "open"
        for item in selection.obligations
    ):
        from hushh_mcp.services.mail_proposals import options

        proposals = await options(drafting.local_now(selection.timezone), lookup)
        ask["proposals"] = proposals
    kept = drafting.draft_key(
        owner=context["owner"],
        connection=context["credential_id"],
        source=source.message_id,
        rows=context["rows"],
        ask=ask,
    )
    if not getattr(selection, "fresh", False):
        held = drafting.remembered_draft(kept)
        if held is not None:
            # Nothing is written again, but the mailbox must still be the one this was written for.
            await context["reader"].require_current()
            return held
    written = await _write_draft_reply(selection, source, proposals=proposals, **context)
    drafting.remember_draft(kept, written)
    return written


async def _write_draft_reply(
    selection,
    source,
    *,
    rows,
    ids,
    reader,
    new_reader,
    key,
    owner,
    owner_address,
    consent_token,
    model_factory,
    credential_id,
    proposals=None,
):
    """A reply written from the whole conversation, today's date and the person actually writing."""
    from hushh_mcp.services import pod_mail_draft as drafting
    from hushh_mcp.services.gmail_reply_source_service import reply_source_from_message
    from hushh_mcp.services.pod_ai_selection import ai_selection_revision
    from hushh_mcp.services.pod_ai_selection_check import KEY_REFUSED, provider_refusal

    if source.message_id not in ids:
        raise _refuse(409, "MAIL_SOURCE_CHANGED")
    owner_email = owner_address()
    voice = drafting.owner_voice(rows, owner_email)
    known = drafting.remembered_voice(owner_email, credential_id)
    if known:
        voice["sender"].setdefault("name", known["sender"].get("name"))
        if voice["sender"].get("name") is None:
            voice["sender"].pop("name")
        voice["owner_recent_sent_closings"] = (
            voice["owner_recent_sent_closings"] or known["owner_recent_sent_closings"]
        )

    async def look_at_sent_mail():
        # Only when nothing verified names the sender: the From header of the owner's latest sent mail.
        return await drafting.owner_voice_from_sent_mail(new_reader, owner_email)

    guidance = isinstance(selection, Draft) and selection.guidance
    fresh = new_reader()
    # Gmail's own display name for this mailbox is read alongside the email and remembered per
    # mailbox, so a burst of drafts makes one lookup. It is used whatever the One account is.
    if guidance:
        # Choices use the thread and verified envelope only. No identity or Sent lookup.
        message = await fresh.reply_source(source.message_id, include_cc=True)
        gmail_name = None
    else:
        message, gmail_name = await asyncio.gather(
            fresh.reply_source(source.message_id, include_cc=True),
            drafting.gmail_display_name(new_reader, owner_email, credential_id),
        )
    signer = drafting.clean_person_name(getattr(selection, "signer", None))
    named = gmail_name or signer or drafting.clean_person_name(voice["sender"].get("name")) or None
    if not guidance and named is None and known is None:
        more = await look_at_sent_mail()
        if more:
            voice["sender"].setdefault("name", more["sender"].get("name"))
            if voice["sender"].get("name") is None:
                voice["sender"].pop("name")
            voice["owner_recent_sent_closings"] = (
                voice["owner_recent_sent_closings"] or more["owner_recent_sent_closings"]
            )
            named = drafting.clean_person_name(voice["sender"].get("name"))
    if not guidance:
        drafting.remember_voice(owner_email, credential_id, voice)
    # What was remembered stays as the mailbox's own mail showed it; this draft's name is decided on a
    # copy: Gmail's name for the mailbox, else the owner's account name, else a name their own sent
    # mail shows, else none. Never a guess from an address, a participant or a model.
    voice = {
        "sender": {k: v for k, v in voice["sender"].items() if k != "name"},
        "owner_recent_sent_closings": list(voice["owner_recent_sent_closings"]),
    }
    if named:
        voice["sender"]["name"] = named
    # Who is who, settled by code from every message's headers: if someone handed the conversation to
    # the owner and copied them, the owner answers the person waiting, not the person who handed it over.
    direct = isinstance(selection, Draft) and selection.direct
    roles = None if direct else mail_roles.resolve_hand_over(rows, owner_email)
    handed_to_owner = (
        roles is not None
        and roles.reading == "clear"
        and 0 <= roles.message_index < len(ids)
        and ids[roles.message_index] == source.message_id
        and not getattr(selection, "reply_all", False)
    )
    if handed_to_owner and not getattr(selection, "hand_over", False):
        selection = selection.model_copy(update={"hand_over": True})
    envelope = reply_source_from_message(
        message=message,
        account=reader.account,
        owner_email=owner_email,
        followup_to_sent=True,
        mode=reply_mode(selection, message),
        fingerprint_key=key,
    )
    prompt = drafting.draft_prompt(
        instruction=selection.expectation,
        rows=rows,
        selected_index=ids.index(source.message_id),
        owner_email=owner_email,
        voice=voice,
        recipients={"to": [envelope.recipient_email], "cc": list(envelope.cc_list)},
        now=drafting.local_now(selection.timezone),
        intelligence=[item.model_dump(exclude_none=True) for item in selection.obligations],
        hand_over=roles
        if handed_to_owner or (roles is not None and roles.reading != "clear")
        else None,
    )
    if isinstance(selection, Draft) and (selection.tone or guidance):
        prompt.update(tone=selection.tone or "Professional", purpose=selection.purpose)
        if guidance:
            prompt["mode"] = "directions"
        elif selection.owner_note:
            prompt["owner_note"] = selection.owner_note
    if proposals is not None:
        prompt["proposals"] = proposals
    revision = ai_selection_revision()
    model = model_factory()

    async def write(asked: dict) -> dict:
        answer = await run_email_gene(
            gene_id="agent_email_draft",
            prompt=json.dumps(asked, ensure_ascii=False, separators=(",", ":")),
            user_id=owner,
            consent_token=consent_token,
            output_schema=FREE_JSON,
            model=model,
            timeout_seconds=16 if guidance else 35,
            retry_on_failure=False,
            # Only when the owner is watching: the words are reported as the model writes them.
            on_partial_text=_watch_words
            if drafting.watching() and proposals is None and not guidance
            else None,
        )
        if not isinstance(answer, dict):
            raise ValueError("draft_shape")
        return answer

    def _watch_words(raw: str) -> None:
        text = drafting.partial_reply_text(raw)
        if text:
            drafting.report("text", text=text)

    sender_first = mail_roles.greeting_first(getattr(envelope, "recipient_display", ""))
    owner_first = mail_roles.greeting_first(str(voice["sender"].get("name") or ""))
    # The first names that are never "the person who must act": the owner and the person writing.
    not_the_actor = [name for name in (owner_first, sender_first) if name]
    delegation = drafting.Delegation(
        named=lambda name: (
            None if direct else mail_delegate.named_in_thread(name, rows, exclude=not_the_actor)
        ),
        faults=lambda body, first: mail_roles.check_delegate(body, first=first),
    )
    try:
        if guidance:
            choices = await drafting.write_directions(prompt, write)
            await reader.require_current()
            if ai_selection_revision() != revision:
                raise _refuse(409, "OWNER_AI_SELECTION_CHANGED")
            return {"directions": choices}
        parts = await drafting.write_reply(
            prompt,
            write,
            name=voice["sender"].get("name"),
            delegation=delegation,
            greet=sender_first,
            # The owner's note to themselves is answered to them, so there are no roles to mix up.
            perspective=None
            if envelope.recipient_email == owner_email.strip().casefold()
            else lambda body: mail_roles.check_reply(
                body,
                to=f"{getattr(envelope, 'recipient_display', '')} <{envelope.recipient_email}>",
                owner_email=owner_email,
                owner_name=voice["sender"].get("name"),
                rows=rows,
                hand_over=roles,
            ),
            fallback=(
                (lambda: mail_roles.handover_reply(roles, owner_name=voice["sender"].get("name")))
                if handed_to_owner
                else (lambda: mail_roles.acknowledgement(roles))
            )
            if roles is not None
            else None,
        )
    except (ValueError, TypeError):
        raise _refuse(422, "MAIL_DRAFT_UNAVAILABLE") from None
    except Exception as exc:
        if provider_refusal(exc) == KEY_REFUSED:
            raise _refuse(503, "MAIL_DRAFT_MODEL_ACCESS_UNAVAILABLE") from None
        raise
    await reader.require_current()
    if ai_selection_revision() != revision:
        raise _refuse(409, "OWNER_AI_SELECTION_CHANGED")
    if parts.get("delegate"):
        # The email asks the owner to pass this to someone else. The message is for that person, to the
        # address code found for them (or to nobody, said plainly), never a holding reply to the sender.
        return await _delegate_draft(
            parts,
            rows=rows,
            envelope=envelope,
            owner_email=owner_email,
            sender_first=sender_first,
            new_reader=new_reader,
        )
    # Who it goes to is the source-bound reply's, never the model's. The owner is also shown who
    # Reply all would add, so every intended recipient is on screen before anything is approved.
    if roles is not None and roles.reading != "clear" and not handed_to_owner:
        parts["missing"] = [
            (
                f"I could not tell whether you are taking this over from {roles.handed_by.first} or were "
                f"only copied. This reply assumes you were only copied. If you are taking over, write to "
                f"{roles.waiting.first} instead."
            ),
            *parts["missing"],
        ][:3]
    return {
        **_reply_envelope(selection, message, envelope, reader, owner_email, key),
        "body": parts["body"],
        **({"hand_over": True} if getattr(envelope, "mode", "reply") == "hand_over" else {}),
        **({"suggestions": parts["suggestions"]} if parts["suggestions"] else {}),
        **({"missing": parts["missing"]} if parts["missing"] else {}),
    }


async def _source_envelope(selection, source, reader, owner_address, key):
    """The reply Gmail's own copy of the email allows, and that copy."""
    from hushh_mcp.services.gmail_reply_source_service import reply_source_from_message

    message = await reader.reply_source(source.message_id, include_cc=True)
    envelope = reply_source_from_message(
        message=message,
        account=reader.account,
        owner_email=owner_address(),
        followup_to_sent=True,
        mode=reply_mode(selection, message),
        fingerprint_key=key,
    )
    return envelope, message


def _reply_envelope(selection, message, envelope, reader, owner_email: str, key) -> dict[str, Any]:
    """Who a reply goes to, read from the email, and who Reply all would add. The body is left empty."""
    from hushh_mcp.services.gmail_reply_source_service import reply_source_from_message

    everyone: list[str] = list(envelope.cc_list)
    if getattr(envelope, "mode", "reply") == "hand_over":
        everyone = []
    elif not selection.reply_all:
        try:
            wider = reply_source_from_message(
                message=message,
                account=reader.account,
                owner_email=owner_email,
                followup_to_sent=True,
                mode=reply_mode(selection.model_copy(update={"reply_all": True}), message),
                fingerprint_key=key,
            )
            everyone = (
                list(wider.cc_list) if wider.recipient_email == envelope.recipient_email else []
            )
        except Exception:
            # Too many people, or an email that cannot be answered to all: the single reply stands.
            everyone = []
    return {
        "to": envelope.recipient_email,
        "from": owner_email,
        "subject": envelope.subject,
        "body": "",
        "cc": list(envelope.cc_list),
        "reply_all_cc": everyone,
    }


async def _delegate_draft(parts, *, rows, envelope, owner_email, sender_first, new_reader):
    """The draft for the person who must act: composed to them, with the address code found or none."""
    first = parts["delegate"]

    async def search(name: str):
        page = await new_reader().search_hybrid(
            intent=name,
            queries=[f"from:{name}", f"to:{name}"],
            mailbox="anywhere",
            limit=15,
            read_top_bodies=0,
        )
        values: list[str] = []
        for row in page.get("untrusted_external_content") or []:
            values.extend(str(row.get(field) or "") for field in ("sender", "recipient"))
        return values

    found = await mail_delegate.find(
        first,
        rows,
        owner_email=owner_email,
        avoid=[envelope.recipient_email],
        search=search,
    )
    told = mail_delegate.note(first, found, sender_first=sender_first)
    return {
        "to": found.address or "",
        "from": owner_email,
        "subject": mail_delegate.subject_for(envelope.subject),
        "body": parts["body"],
        "cc": [],
        "reply_all_cc": [],
        "delegate": {"name": first, "found": bool(found.address)},
        **({"suggestions": parts["suggestions"]} if parts["suggestions"] else {}),
        **(
            {"missing": [told, *parts["missing"]][:3]}
            if told
            else ({"missing": parts["missing"]} if parts["missing"] else {})
        ),
    }


def _known_promise(selection, row, reader, owner_email: str, source_ref):
    """The follow-up for a card the brief already verified, built from the email itself.

    Nothing here is guessed or generated: the quote must be in this very email, the people come from
    its headers, and the title, reason and date are the card's own. When anything does not line up
    the caller falls back to reading the email, so a mismatch can never record the wrong thing.
    """
    known = selection.known
    body = str(row.get("body") or "")
    wanted = " ".join(known.quote.split())
    if body.count(known.quote) != 1 and " ".join(body.split()).count(wanted) != 1:
        return None
    headers = row.get("headers_metadata") or {}
    labels = set(headers.get("labels") or [])
    people = {
        field: [
            (name, address) for name, address in getaddresses([headers.get(field) or ""]) if address
        ]
        for field in ("from", "to", "cc")
    }
    everyone = {address.casefold() for group in people.values() for _, address in group}
    owner = owner_email.casefold()
    if "SENT" in labels:
        other = (people["to"] or people["cc"] or [("", "")])[0]
    else:
        other = (people["from"] or [("", "")])[0]
    other_name, other_address = other
    if not other_address or other_address.casefold() == owner:
        return None
    debtor = owner if known.kind == "reply" else other_address
    if debtor.casefold() not in everyone:
        return None
    threads = reader.offered_thread_ids()
    if len(threads) != 1:
        return None
    return {
        "title": known.title,
        "reason": known.reason,
        "participant": (other_name.strip() or other_address.split("@")[0])[:160],
        "debtor": debtor,
        "waiting_on": "owner" if known.kind == "reply" else "participant",
        "quote": known.quote,
        "fulfilment": known.title[:240],
        "promised_wording": None,
        "document": None,
        "due_date": known.due_date,
        "due_time": None,
        "source_kind": "mail_thread",
        "account": selection.account,
        "connection": selection.connection,
        "thread": source_ref(threads[0]),
        "source": selection.source,
        "key": obligation_key(selection.connection, selection.source, known.quote),
    }


async def _brief_window_days(owner, mailbox_id, delivery_context, initial_days=None) -> int:
    """Resolve the same durable window as the progressive brief before reading Mail."""
    from hushh_mcp.services.pod_mail_sync_state import (
        ensure_window,
        fingerprint,
        model_identity,
        resolve_store,
    )

    held = delivery_context[1] if delivery_context else None
    subject = getattr(held, "account_subject", None) or mailbox_id
    store = resolve_store(owner, require_durable=True)
    signature = fingerprint(model_identity())
    now = time.time()
    ledger = await store.load(mailbox_id, subject, signature, now)
    ledger = await ensure_window(store, ledger, now, initial_days)
    return int(ledger.window_days())


async def assess_mail(
    operation,
    selection,
    *,
    owner,
    new_reader,
    credential_id,
    key_resolver,
    owner_address,
    consent_token,
    model_factory,
    delivery_context=None,
    settlement=None,
    free_time=None,
):
    reader = new_reader()
    if operation == "account":
        profile = await reader.get_profile_and_history()
        return {
            "account": selection.account,
            "connection": credential_id,
            "address": profile["email_address"],
        }

    key = await asyncio.to_thread(key_resolver)
    held = delivery_context[1] if delivery_context else None
    mailbox_id = getattr(held, "gmail_mailbox_id", credential_id)

    # References identify mail within an uninterrupted, verified mailbox lineage.
    # run_mail admits only the current OAuth credential and rechecks it at provider access.
    def source_ref(identity):
        return seal_source_id(key=key, owner_user_id=owner, account=mailbox_id, message_id=identity)

    if operation == "brief":
        from hushh_mcp.services import mail_overview_brief as brief
        from hushh_mcp.services.pod_ai_selection import ai_selection_revision

        revision = ai_selection_revision()
        # The same window the sealed scan reads: the mailbox's own.
        choice = getattr(selection, "scan_window_days", None)
        await reader.require_current()
        days = await _brief_window_days(owner, mailbox_id, delivery_context, choice)
        await reader.require_current()
        try:
            rows = await reader.brief_window(days=days, limit=brief.BRIEF_MAX_MESSAGES)
        except GmailMetadataError as error:
            if error.code != "response_too_large":
                raise
            reader = new_reader()
            rows = await reader.brief_window(days=days, limit=brief.BRIEF_SMALL_WINDOW)
        now = datetime.now(timezone.utc)
        packet = brief.build_packet(rows, now=now)
        verified = {"attention": [], "updates": []}
        if packet.messages:
            model = model_factory()
            if model is None:
                raise _refuse(503, "PRIVATE_MAIL_MODEL_UNAVAILABLE")
            raw = await brief._run_gene(
                brief.model_prompt(packet), owner, consent_token, model=model
            )
            verified = brief.verify_brief(
                raw,
                packet,
                owner_user_id=owner,
                account=mailbox_id,
                seal=partial(seal_source_id, key=key),
            )
        await reader.require_current()
        if ai_selection_revision() != revision:
            raise _refuse(409, "OWNER_AI_SELECTION_CHANGED")
        return {
            "account": selection.account,
            "generated_at": now.isoformat(),
            "coverage": {
                "messages": len(packet.messages),
                "window_days": days,
                "may_be_partial": reader.brief_has_more,
            },
            **({"window": {"days": days, "needed": False}} if choice is not None else {}),
            "incomplete": verified.get("incomplete", []),
            "attention": verified["attention"],
            "updates": verified["updates"],
        }

    if operation == "recent" and getattr(selection, "conversations", None):
        # Who wrote and about what, for the mail One has not checked, or just did.
        try:
            opened = [
                open_source_id(source, key=key, owner_user_id=owner)
                for source in selection.conversations
            ]
        except ValueError:
            raise _refuse(422, "MAIL_SOURCE_INVALID") from None
        if any(source.account != mailbox_id for source in opened):
            raise _refuse(409, "MAIL_ACCOUNT_CHANGED")
        asked = dict(
            zip((source.message_id for source in opened), selection.conversations, strict=True)
        )
        return {
            "items": [
                {
                    "source": source_ref(row["message_id"]),
                    "conversation": asked[row["thread_id"]],
                    "subject": row["subject"],
                    "sender": row["sender"],
                    "received_at": row["received_at"],
                }
                for row in await reader.conversation_rows(list(asked))
            ]
        }
    if operation == "recent":
        # What can be tracked: mail from people, as "needs a reply" reads it, without what a machine
        # sent from an ordinary address. A search finds the rest.
        page = await reader.recent_from_people(_FROM_PEOPLE, automated=machine_kind)
    elif operation == "search":
        page = await reader.read(
            "search_inbox", {"query": selection.query, "mailbox": "anywhere", "limit": 12}
        )
    elif operation == "overview-search":
        page = await reader.search_hybrid(
            intent=selection.query,
            queries=[selection.query],
            limit=12,
            read_top_bodies=0,
        )
    else:
        source = open_source_id(selection.source, owner_user_id=owner, key=key)
        if source.account != mailbox_id:
            raise _refuse(409, "MAIL_ACCOUNT_CHANGED")
        if operation == "document":
            result = await reader.get_attachment_bytes(
                message_id=source.message_id,
                **(
                    {"attachment_index": selection.index}
                    if selection.index
                    else {"filename": selection.filename}
                ),
            )
            if (
                result.get("status") != "ok"
                or result["filename"] != selection.filename
                or (
                    not selection.index
                    and sum(f["filename"] == selection.filename for f in result["attachments"]) != 1
                )
            ):
                raise _refuse(409, "MAIL_DOCUMENT_CHANGED")
            await reader.require_current()
            return {"content": base64.b64encode(result["content"]).decode("ascii")}
        blank = operation == "draft" and isinstance(selection, Draft) and selection.blank
        if operation == "envelope" or blank:
            # Who a reply goes to is read from the headers alone.
            envelope, message = await _source_envelope(
                selection, source, reader, owner_address, key
            )
            await reader.require_current()
            if blank:
                return _reply_envelope(selection, message, envelope, reader, owner_address(), key)
            return envelope, *delivery_context
        page = await reader.read_threads(
            message_ids=[source.message_id],
            whole_thread=operation in {"check", "thread", "draft", "reconcile"},
            include_headers=True,
            **({"every_message": True} if operation == "thread" else {}),
        )
    rows = page["untrusted_external_content"]
    ids = reader.offered_message_ids()
    if len(rows) != len(ids):
        raise _refuse(502, "MAIL_SOURCE_UNAVAILABLE")
    if operation in {"recent", "search", "overview-search"}:
        if operation == "overview-search":
            await reader.require_current()
        return {
            "items": [
                {
                    "source": source_ref(identity),
                    "subject": row["subject"],
                    "sender": row["sender"],
                    "received_at": row.get("received_at"),
                    # Groups one page's messages by conversation. Never a provider thread ID.
                    **({"thread_ref": row["thread_ref"]} if row.get("thread_ref") else {}),
                }
                for row, identity in zip(rows, ids, strict=True)
            ]
        }
    if operation == "thread":
        truncated = bool(page.get("truncated"))
        earlier = reader.left_out_messages()
        written = {identity: reader.message_html(identity) for identity in ids}
        if source.message_id not in ids:
            if not truncated:
                raise _refuse(409, "MAIL_SOURCE_CHANGED")
            reader = new_reader()
            page = await reader.read_threads(message_ids=[source.message_id], whole_thread=False)
            exact = page["untrusted_external_content"]
            if reader.offered_message_ids() != (source.message_id,) or len(exact) != 1:
                raise _refuse(409, "MAIL_SOURCE_CHANGED")
            # Older than everything that fitted, so it leads.
            rows, ids = [*exact, *rows], (source.message_id, *ids)
            written[source.message_id] = reader.message_html(source.message_id)
        files = await files_once(rows, ids, new_reader)
        await reader.require_current()
        return {
            "truncated": truncated,
            # The older messages that did not fit, oldest first: who, when and the first line. Their
            # text is read one at a time through "open", which makes the same checks.
            "earlier": [{"source": source_ref(identity), **head} for identity, head in earlier],
            "items": [
                {
                    "source": source_ref(identity),
                    "to": (row.get("headers_metadata") or {}).get("to") or None,
                    **listed_files(files[identity]),
                    **({"reply_all": True} if _has_others(row, owner_address()) else {}),
                    **({"unreadable": True} if row.get("unreadable") else {}),
                    **({"html": written[identity]} if written[identity] else {}),
                    **{
                        field: row.get(field)
                        for field in (
                            "subject",
                            "sender",
                            "received_at",
                            "body",
                            "body_truncated",
                        )
                    },
                }
                for row, identity in zip(rows, ids, strict=True)
            ],
        }
    if operation == "check":
        if page.get("truncated"):
            raise _refuse(409, "MAIL_SOURCE_INCOMPLETE")
        if source.message_id not in ids:
            raise _refuse(409, "MAIL_SOURCE_INCOMPLETE")
        origin = rows[ids.index(source.message_id)]
        if selection.quote not in origin["body"]:
            raise _refuse(409, "MAIL_SOURCE_CHANGED")
        origin_thread = reader.offered_thread_ids()[ids.index(source.message_id)]
        eligible = eligible_replies(
            rows, ids, reader.offered_thread_ids(), source.message_id, selection.debtor
        )
        found = None
        match = None
        arrived = None
        changes = {}
        judged = obligation_key(credential_id, selection.source, selection.quote)
        # With the single request chosen, a check the owner did not ask for never asks the model.
        batched = followups_wait_for_group_read() and not selection.now and held is not None

        def remember(scope, digest, arrived=None):
            # What the promise's own conversation said is kept with that conversation only, so a
            # look at other conversations never brings back an older answer.
            own = changes if scope == judged else None
            _remember_judged(credential_id, scope, digest, arrived, own)

        async def judge(scope, candidates):
            """One model question over some candidate replies, remembered by what they are.

            Returns (found message id or None, the match, the key and digest it was judged under).
            The same replies are never sent twice, and a claim the code cannot verify is refused.
            """
            nonlocal arrived
            digest = _replies_digest(selection, candidates)
            already, held_arrival, held_changes = _judged(credential_id, scope, digest)
            if already:
                arrived = arrived or held_arrival
                changes.update(held_changes)
                return None, None, (scope, digest)
            if batched:
                stored = await mail_group_read.followup_answer(
                    resolve_store(owner, require_durable=True),
                    mailbox_id,
                    held.account_subject,
                    key=judged,
                    thread=origin_thread,
                    quote=selection.quote,
                    fulfilment=selection.fulfilment,
                    replies=[identity for identity, _ in candidates.values()],
                    now=time.time(),
                )
                if stored is None:
                    return None, None, (scope, digest)
            answer = (
                mail_group_read.placed(stored, candidates)
                if batched
                else await run_email_gene(
                    gene_id="agent_email_followup_extractor",
                    prompt=json.dumps(
                        {
                            "operation": "mail_check_request",
                            "obligation": selection.quote,
                            "required": selection.fulfilment,
                            "document": selection.document,
                            "untrusted_replies": [
                                {
                                    "ref": ref,
                                    "body": row["body"],
                                    "received_at": row.get("received_at"),
                                    "sent_by_owner": "SENT"
                                    in (row.get("headers_metadata", {}).get("labels") or []),
                                    "files": attached_files(row),
                                }
                                for ref, (_, row) in candidates.items()
                            ],
                        }
                    ),
                    user_id=owner,
                    consent_token=consent_token,
                    output_schema=Completion,
                    model=model_factory(),
                    timeout_seconds=25,
                    retry_on_failure=False,
                )
            )
            assessment = Completion.model_validate(answer)
            if scope == judged:
                try:
                    changes.update(
                        reply_changes(
                            assessment,
                            candidates,
                            selection,
                            origin_thread,
                            source_ref,
                            owner_address,
                        )
                    )
                except HTTPException:
                    # A stored answer that no longer proves leaves the follow-up as it was.
                    if not batched:
                        raise
            answered = assessment.match
            verified = verified_match(answered, candidates, selection.document)
            # A group read's silence is not remembered: Check now still asks.
            if not verified and not batched:
                # These replies were read and do not settle the promise, or the claim that they do
                # did not hold up. They are not read again until another reply arrives.
                remember(scope, digest)
            if answered and not verified and not batched:
                raise _refuse(422, "MAIL_MATCH_UNVERIFIED")
            return verified, answered, (scope, digest)

        scope = (judged, "")
        # True when the matching mail is in another conversation than the promise's own.
        elsewhere_found = False

        def filed(candidates):
            """A file from the right person is the owner's to confirm, with no model."""
            if not (batched and selection.document):
                return None
            hit = mail_group_read.file_from(candidates)
            return hit and {"source": source_ref(hit[0]), "filename": hit[1]}

        arrived = filed(eligible)
        if eligible and not arrived:
            found, match, scope = await judge(judged, eligible)
        if not found and not arrived and selection.document:
            # Nothing in the promise's own conversation settled it. The document may have arrived in
            # another one from the same person: look, within a few messages and not often, and ask
            # the same single question about whatever came.
            elsewhere_key = judged + ":elsewhere"
            if _search_due(credential_id, elsewhere_key):
                try:
                    other = await arrivals_elsewhere(new_reader(), selection, origin, origin_thread)
                except GmailMetadataError as error:
                    # Looking further is an extra: a search that Gmail refuses never fails the check.
                    _logger.warning("mail_followup_search_elsewhere_failed code=%s", error.code)
                    other = {}
                arrived = filed(other)
                if other and not arrived:
                    found, match, scope = await judge(elsewhere_key, other)
                    elsewhere_found = bool(found)
        if found and selection.document:
            verdict = await verify_document(
                new_reader(), found, match.filename, selection, owner, consent_token, model_factory
            )
            if verdict == "mismatch":
                found = None
                remember(*scope)
            elif verdict == "unreadable":
                # A file this agent cannot read is not the promised document until the owner says
                # it is. The promise is not settled: it is reported as arrived, to be reviewed.
                arrived = {"source": source_ref(found), "filename": match.filename}
                found = None
                remember(*scope, arrived)
        if found and elsewhere_found:
            # The mail that looks like the answer is in a different conversation (a thread fork, a new
            # subject). A promise is settled by the exact expected mail in its own conversation, or by a
            # link the mailbox's ledger proved; a look-alike elsewhere is shown as arrived for the owner
            # to confirm, never closed on its own.
            arrived = {"source": source_ref(found), "filename": match.filename}
            found = None
            remember(*scope, arrived)
        await reader.require_current()
        if not found and not arrived and settlement is not None:
            # No reply settled it. A later email in another conversation may have: the request was
            # withdrawn or done elsewhere, or its date moved. That was proved when the mailbox was read.
            later = await settlement(selection.source)
            if later and "outcome" in later:
                return {
                    "source": later["source"],
                    "filename": None,
                    "outcome": later["outcome"],
                    **({"asks": changes["asks"]} if changes.get("asks") else {}),
                }
            if later and "due" in later:
                return {"source": None, "filename": None, "due": later, **changes}
        return {
            **changes,
            "source": source_ref(found) if found else None,
            "filename": match.filename if found else None,
            **({"arrived": arrived} if arrived and not found else {}),
        }
    if operation == "reconcile":
        # Read-only: the owner's own sent mail in this conversation, after the send was attempted.
        wanted = " ".join(selection.body.split())
        wanted_files = sorted((item.name, item.size) for item in selection.files)
        for row, identity in zip(rows, ids, strict=True):
            headers = row.get("headers_metadata") or {}
            received = row.get("received_at")
            carried = sorted(
                (str(item.get("filename") or ""), item.get("size_bytes"))
                for item in row.get("attachment_details") or []
                if isinstance(item, dict)
            )
            if (
                "SENT" in (headers.get("labels") or [])
                and received
                and datetime.fromisoformat(received).timestamp() >= selection.since - 120
                and " ".join(str(row.get("body") or "").split()) == wanted
                and carried == wanted_files
            ):
                await reader.require_current()
                return {"state": "sent", "source": source_ref(identity)}
        await reader.require_current()
        return {"state": "not_found"}
    if operation == "draft":
        if source.message_id not in ids and page.get("truncated"):
            # A long conversation keeps its newest messages. The one being answered always goes with them.
            answered = new_reader()
            found = await answered.read_threads(
                message_ids=[source.message_id], whole_thread=False, include_headers=True
            )
            if answered.offered_message_ids() == (source.message_id,):
                rows = [*found["untrusted_external_content"], *rows]
                ids = (source.message_id, *ids)
        return await _draft_reply(
            selection,
            source,
            free_time=free_time,
            rows=rows,
            ids=ids,
            reader=reader,
            new_reader=new_reader,
            key=key,
            owner=owner,
            owner_address=owner_address,
            consent_token=consent_token,
            model_factory=model_factory,
            credential_id=credential_id,
        )
    if ids != (source.message_id,):
        raise _refuse(409, "MAIL_SOURCE_CHANGED")
    row = rows[0]
    if operation == "open":
        summary = {}
        if isinstance(selection, OpenMessage) and selection.summarize:
            from hushh_mcp.services.email_delegated_read import MailReadAnswer
            from hushh_mcp.services.pod_ai_selection import ai_selection_revision

            revision = ai_selection_revision()
            model = model_factory()
            if model is None or not (row.get("body") or "").strip():
                raise _refuse(503, "MAIL_SUMMARY_UNAVAILABLE")
            ref = row["source_ref"]
            answer = MailReadAnswer.model_validate(
                await run_email_gene(
                    gene_id="agent_email_read_interpreter",
                    prompt=json.dumps(
                        {
                            "user_request": (
                                "Summarize this email. Say each thing once. Lead with one short "
                                "sentence on what changed or what is needed. Add a bullet only for a "
                                "request, blocker or date that sentence does not already say, and never "
                                "restate the sentence as a bullet or label it Blocker or Next step. A "
                                "single request is just the sentence, and never more than two bullets. Retain names, owners, exact dates, "
                                "amounts, attachments, technical terms and conditions when relevant. "
                                "Skip greetings and repeated headers."
                            ),
                            "retrieved_metadata": {
                                "untrusted_external_content": [
                                    {
                                        k: row.get(k)
                                        for k in ("source_ref", "subject", "body", "body_truncated")
                                    }
                                ]
                            },
                        }
                    ),
                    user_id=owner,
                    consent_token=consent_token,
                    model=model,
                    output_schema=MailReadAnswer,
                    retry_on_failure=False,
                    timeout_seconds=25,
                )
            )
            if answer.source_refs != [ref] or not answer.answer.strip():
                raise _refuse(502, "MAIL_SUMMARY_UNVERIFIED")
            summary = {"summary": say_once(answer.answer) or answer.answer.strip(), "body": ""}
        html = "" if summary else reader.message_html(source.message_id)
        files = (await files_once(rows, ids, new_reader))[source.message_id]
        await reader.require_current()
        if summary and ai_selection_revision() != revision:
            raise _refuse(409, "OWNER_AI_SELECTION_CHANGED")
        return {
            **{k: row.get(k) for k in ("subject", "sender", "body", "body_truncated")},
            **summary,
            **({"html": html} if html else {}),
            **listed_files(files),
        }

    if not row.get("body") or row.get("body_truncated"):
        raise _refuse(422, "MAIL_SOURCE_INCOMPLETE")
    if getattr(selection, "known", None) is not None:
        recorded = _known_promise(selection, row, reader, owner_address(), source_ref)
        if recorded is not None:
            await reader.require_current()
            return recorded
    files = [
        file["filename"][:200]
        for file in attached_files(row)
        if file.get("size_bytes") != 0  # None is a size Gmail did not give.
    ]
    raw = await run_email_gene(
        gene_id="agent_email_followup_extractor",
        prompt=json.dumps(
            {
                "operation": "mail_track_request",
                # How the card reads. The person is already named above the card and the reader is
                # the owner, so neither is repeated in the words.
                "writing": (
                    "title: a plain task of at most five words and 40 characters, with no "
                    "person's name in it. reason: one short sentence of at most 14 words and "
                    "90 characters on what is needed and why it matters, written to the reader "
                    "as 'you' where it needs a subject, never starting with a person's name and "
                    "never calling the reader 'the owner'."
                ),
                "owner_expectation": selection.expectation,
                "tracked_quotes": [
                    q for q in selection.tracked_quotes if row["body"].count(q) == 1
                ],
                "addresses": {k: row["headers_metadata"].get(k) for k in ("from", "to", "cc")},
                # The sender chose the file names too, so they are read as the email's own words.
                "untrusted_message": {
                    **{k: row.get(k) for k in ("subject", "sender", "body")},
                    "attached_files": files,
                },
                "files": (
                    "attached_files names every file on this email. When it is empty, no step is to "
                    "open or review an attachment, even if the email says one is attached."
                ),
            }
        ),
        user_id=owner,
        consent_token=consent_token,
        output_schema=Assessment,
        model=model_factory(),
        timeout_seconds=25,
        retry_on_failure=False,
    )
    await reader.require_current()
    promise = verify_promise(Assessment.model_validate(raw).promise, row["body"])
    if promise.needs_attached_file and not files:
        raise _refuse(422, "MAIL_ATTACHMENT_MISSING")
    headers = row["headers_metadata"]
    addresses = {
        address.casefold()
        for field in ("from", "to", "cc")
        if headers.get(field)
        for _, address in getaddresses([headers[field]])
        if address
    }
    if promise.debtor.casefold() not in addresses:
        raise _refuse(422, "MAIL_DEBTOR_UNVERIFIED")
    threads = reader.offered_thread_ids()
    if len(threads) != 1:
        raise _refuse(409, "MAIL_SOURCE_CHANGED")
    thread = source_ref(threads[0])
    identity = obligation_key(selection.connection, selection.source, promise.quote)
    due_date, due_time = promise_deadline(
        promise.promised_wording, row.get("received_at", ""), headers.get("date_header", "")
    )
    return {
        **promise.model_dump(exclude={"needs_attached_file"}),
        "due_date": due_date,
        "due_time": due_time,
        "source_kind": "mail_thread",
        "account": selection.account,
        "connection": selection.connection,
        "thread": thread,
        "source": selection.source,
        "key": identity,
    }
