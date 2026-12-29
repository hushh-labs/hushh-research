"""One Gmail draft, read for the owner's mail window and written back to that same draft.

Gmail keeps a draft's id for its whole life and gives its message a new id on every edit, so the
message id says whether the draft is still the one the owner opened. Gmail has no conditional write:
the check runs right before the write, and an edit made in Gmail in that moment would be replaced.

A draft the window cannot hold completely is read only, and why is said. Nothing in it is dropped.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
from collections.abc import Sequence
from dataclasses import dataclass, field
from email import message_from_bytes, policy
from email.message import EmailMessage
from email.utils import getaddresses
from html.parser import HTMLParser
from typing import Any

from hushh_mcp.services.gmail_delivery_service import GmailReplyContext, NormalizedEmailDraft
from hushh_mcp.services.gmail_mailbox_actions import _error
from hushh_mcp.services.gmail_message_text import _html_to_text
from hushh_mcp.services.gmail_receipts_service import GmailApiError
from hushh_mcp.services.google_provider_errors import RETRYABLE_403_REASONS
from hushh_mcp.services.mail_attachment_staging import (
    MAX_MESSAGE_BYTES,
    MAX_MESSAGE_FILES,
    AttachmentRefused,
    admissible,
)

BASE = "https://gmail.googleapis.com/gmail/v1/users/me"
MAX_WORDS = 12_000  # What the mail window holds, and what a reviewed reply may carry.
_LIST_PAGES = 4
_NEWEST = 10
# Gmail refuses a read when several pages ask at once. It answers again within about a second.
_WAITS = (0.5, 1.5)


def _busy(exc: GmailApiError) -> bool:
    """Whether Gmail may answer this same read a moment later."""
    if exc.provider_status_code == 403:
        error = (exc.payload or {}).get("error")
        rows = error.get("errors") if isinstance(error, dict) else None
        reasons = {row.get("reason") for row in rows or [] if isinstance(row, dict)}
        return bool(reasons) and reasons <= RETRYABLE_403_REASONS
    return exc.provider_status_code in {429, 500, 502, 503, 504}


def gone() -> GmailApiError:
    return _error("GMAIL_DRAFT_GONE", "This draft was sent or deleted in Gmail.")


def undeleted() -> GmailApiError:
    return _error("GMAIL_DRAFT_NOT_DELETED", "This draft is still in Gmail.")


def _names(message: EmailMessage) -> dict[str, str]:
    """What the owner's draft calls each person, by address."""
    headers = [row for name in ("To", "Cc", "Bcc") for row in message.get_all(name, [])]
    return {address.strip().lower(): name for name, address in getaddresses(headers) if name}


def _addresses(message: EmailMessage, name: str) -> tuple[str, ...]:
    """The addresses as typed. An unfinished one stays visible, so the owner can finish it."""
    found = [address.strip().lower() for _, address in getaddresses(message.get_all(name, []))]
    return tuple(dict.fromkeys(address for address in found if address))


class _Formatting(HTMLParser):
    """Whether the markup says more than paragraphs, line breaks and links shown as they are."""

    _PLAIN = frozenset({"html", "head", "body", "meta", "div", "p", "br", "span"})
    _QUIET = frozenset({"dir", "lang", "class", "id", "charset", "http-equiv", "content"})

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.found = False
        self._link: list[str] | None = None

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag == "a":
            self._link = [next((value or "" for name, value in attrs if name == "href"), ""), ""]
        elif tag not in self._PLAIN or any(
            name not in self._QUIET and (name, value) != ("style", "margin:0 0 1em 0")
            for name, value in attrs
        ):
            self.found = True

    def handle_data(self, data: str) -> None:
        if self._link:
            self._link[1] += data

    def handle_endtag(self, tag: str) -> None:
        if tag == "a" and self._link:
            target, shown = self._link
            if target.removeprefix("mailto:").rstrip("/") != shown.strip().rstrip("/"):
                self.found = True
            self._link = None


@dataclass(frozen=True)
class SavedDraft:
    draft_id: str
    message_id: str
    thread_id: str
    to: tuple[str, ...]
    cc: tuple[str, ...]
    bcc: tuple[str, ...]
    subject: str
    body: str
    html: str | None
    in_reply_to: str | None
    references: str | None
    # Why the window may show it but not change it, or None.
    read_only: str | None
    names: dict[str, str] = field(repr=False)
    files: list[tuple[str, str, bytes]] = field(repr=False)

    @property
    def formatted(self) -> bool:
        if self.html is None:
            return False
        markup = _Formatting()
        markup.feed(self.html)
        return markup.found

    @property
    def reply_context(self) -> GmailReplyContext | None:
        if not self.in_reply_to:
            return None
        return GmailReplyContext(self.thread_id, self.in_reply_to, self.references)

    def digest(self) -> str:
        return content_digest(
            self, [hashlib.sha256(content).hexdigest() for _, _, content in self.files]
        )


def content_digest(draft: SavedDraft | NormalizedEmailDraft, files: Sequence[str]) -> str:
    """What the owner would see. It finds a save whose answer was lost, and nothing else."""
    terms = [draft.to, draft.cc, draft.bcc, draft.subject.strip(), _words(draft.body), list(files)]
    return hashlib.sha256(json.dumps(terms, ensure_ascii=False).encode()).hexdigest()


def _words(text: str) -> str:
    return text.replace("\r\n", "\n").replace("\r", "\n").rstrip("\n")


def _parts(message: EmailMessage) -> tuple[str | None, str | None, list[EmailMessage], str | None]:
    """(plain text, markup, attached parts, why it cannot be edited)."""
    texts: dict[str, str] = {}
    files: list[EmailMessage] = []
    why: str | None = None

    def visit(part: Any, *, top: bool) -> None:
        nonlocal why
        kind = part.get_content_type()
        attached = part.is_attachment() or bool(part.get_filename())
        if kind == "multipart/related":
            why = "pictures"
        if (
            kind in {"multipart/mixed", "multipart/alternative", "multipart/related"}
            and not attached
        ):
            if kind == "multipart/mixed" and not top:
                why = why or "structure"
            for child in part.iter_parts():
                visit(child, top=False)
        elif attached and not part.is_multipart():
            files.append(part)
        elif kind in {"text/plain", "text/html"} and kind not in texts:
            texts[kind] = part.get_content()
        else:
            # A signed or encrypted email, an email inside this one, an invitation, a second text.
            why = why or "structure"

    visit(message, top=True)
    return texts.get("text/plain"), texts.get("text/html"), files, why


def parse(draft_id: str, item: dict[str, Any], *, address: str) -> SavedDraft:
    raw = str(item["raw"])
    message = message_from_bytes(
        base64.urlsafe_b64decode(raw + "=" * (-len(raw) % 4)), policy=policy.default
    )
    try:
        plain, html, parts, why = _parts(message)
        files = [
            (
                part.get_filename() or "File",
                part.get_content_type(),
                bytes(part.get_payload(decode=True) or b""),  # type: ignore[arg-type]
            )
            for part in parts
        ]
    except (LookupError, ValueError):
        plain, html, files, why = "", None, [], "structure"
    body = _words(plain or "")
    if not body.strip() and html:
        body = _words(_html_to_text(html)).strip("\n")
    sender = _addresses(message, "From")
    if sender and sender != (address.lower(),):
        why = why or "sender"
    if any(
        str(message.get(name) or "").strip() and not _addresses(message, name)
        for name in ("To", "Cc", "Bcc")
    ):
        why = why or "structure"
    try:
        for name, _, content in files:
            admissible(name, content)
    except AttachmentRefused:
        why = why or "files"
    if len(files) > MAX_MESSAGE_FILES or sum(len(row[2]) for row in files) > MAX_MESSAGE_BYTES:
        why = why or "files"
    if len(body) > MAX_WORDS:
        why = why or "long"
    return SavedDraft(
        draft_id=draft_id,
        message_id=str(item["id"]),
        thread_id=str(item["threadId"]),
        to=_addresses(message, "To"),
        cc=_addresses(message, "Cc"),
        bcc=_addresses(message, "Bcc"),
        subject=str(message.get("Subject") or ""),
        body=body,
        html=html,
        in_reply_to=str(message.get("In-Reply-To") or "").strip() or None,
        references=" ".join(str(message.get("References") or "").split()) or None,
        read_only=why,
        names=_names(message),
        files=files,
    )


class SavedDrafts:
    """The drafts of one verified mailbox, read with the token its grant gave."""

    def __init__(self, connection: Any, token: str, address: str) -> None:
        self._connection, self._token, self._address = connection, token, address

    async def _get(self, path: str, **params: Any) -> dict[str, Any]:
        for wait in _WAITS:
            try:
                return await self._read(path, params)
            except GmailApiError as exc:
                if not _busy(exc):
                    raise
            await asyncio.sleep(wait)
        return await self._read(path, params)

    async def _read(self, path: str, params: dict[str, Any]) -> dict[str, Any]:
        found: dict[str, Any] = await self._connection._http_get_json(
            f"{BASE}{path}", token=self._token, params=params
        )
        return found

    async def read(self, draft_id: str) -> SavedDraft:
        # ponytail: Gmail's own size limit (about 25 MB) bounds this read; stream it if that hurts.
        try:
            found = await self._get(f"/drafts/{draft_id}", format="raw")
        except GmailApiError as exc:
            raise gone() from None if exc.status_code == 404 else exc
        draft = parse(draft_id, found["message"], address=self._address)
        if draft.read_only == "sender" and (usual := await self._usual_sender()):
            # What this window writes names no sender, so Gmail puts the owner's default there.
            return parse(draft_id, found["message"], address=usual)
        return draft

    async def _usual_sender(self) -> str:
        """The address Gmail sends from when an email names none. It can be another one of the owner's."""
        try:
            found = await self._get("/settings/sendAs", fields="sendAs(sendAsEmail,isDefault)")
        except GmailApiError:
            return ""
        rows = found.get("sendAs") or []
        return next((str(row.get("sendAsEmail") or "") for row in rows if row.get("isDefault")), "")

    async def find(self, message_id: str) -> SavedDraft:
        """The draft with this message, or the one in this message's conversation."""
        rows: list[dict[str, Any]] = []
        page: dict[str, Any] = {}
        for _ in range(_LIST_PAGES):
            page = await self._get(
                "/drafts",
                maxResults=500,
                **({"pageToken": page["nextPageToken"]} if page.get("nextPageToken") else {}),
            )
            rows += page.get("drafts") or []
            if not page.get("nextPageToken"):
                break
        exact = next((row for row in rows if row["message"]["id"] == message_id), None)
        if exact is None:
            try:
                thread = (await self._get(f"/messages/{message_id}", format="minimal"))["threadId"]
            except GmailApiError as exc:
                raise gone() from None if exc.status_code == 404 else exc
            exact = next((row for row in rows if row["message"].get("threadId") == thread), None)
        if exact is None:
            raise gone()
        return await self.read(str(exact["id"]))

    async def with_content(
        self, digests: Sequence[str], answering: GmailReplyContext | None
    ) -> SavedDraft | None:
        """The recent draft a save whose answer was lost made: this content, answering this email.

        The same words can be in another conversation. When two drafts fit, neither is taken.
        """
        rows = (await self._get("/drafts", maxResults=_NEWEST)).get("drafts") or []
        fits = []
        for row in rows[:_NEWEST]:
            found = await self.read(str(row["id"]))
            if found.digest() not in digests:
                continue
            if found.in_reply_to == (answering.in_reply_to if answering else None) and (
                not answering or found.thread_id == answering.thread_id
            ):
                fits.append(found)
        return fits[0] if len(fits) == 1 else None

    async def answered(self, draft: SavedDraft) -> str | None:
        """The message a reply draft answers. An extra: without it, One asks what to write."""
        if not draft.in_reply_to:
            return None
        try:
            thread = await self._get(
                f"/threads/{draft.thread_id}", format="metadata", metadataHeaders=["Message-ID"]
            )
        except GmailApiError:
            return None
        for message in thread.get("messages") or []:
            for header in (message.get("payload") or {}).get("headers") or []:
                if (
                    str(header.get("name")).lower() == "message-id"
                    and header.get("value") == draft.in_reply_to
                ):
                    return str(message["id"])
        return None
