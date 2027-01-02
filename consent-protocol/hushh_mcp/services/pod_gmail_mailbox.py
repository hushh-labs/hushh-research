"""Reviewed Gmail mailbox changes inside the owner's own agent.

``GmailMailboxActions`` resolves the exact messages a change would touch, keeps the
plan in a hub table until the owner confirms, then applies it with the
``gmail.modify`` grant. :class:`PodGmailMailboxActions` is the same review in an
owner-cloud agent: the agent's own Gmail login (``PodGmailConnection``), the plan in
the owner's own sealed log (``pod_action_proposals``, kind ``gmail_mailbox``), and the
same ``_apply`` that talks to Gmail. Nothing changes in Gmail until the owner's own
session confirms through ``POST /api/one/pod/actions/{proposal_id}/confirm``.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import logging
import re
import time
from collections.abc import Mapping, Sequence
from dataclasses import asdict, replace
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any, Optional, cast

import httpx
from opentelemetry.instrumentation.utils import suppress_instrumentation

from hushh_mcp.services import mail_scheduled_files as scheduled_files
from hushh_mcp.services import pod_connector_credentials as credentials
from hushh_mcp.services.gmail_conversation_changes import change_conversations
from hushh_mcp.services.gmail_delivery_service import (
    GmailReplyContext,
    _message_for,
    normalize_draft,
)
from hushh_mcp.services.gmail_mailbox_actions import (
    LABEL_ACTIONS,
    MAILBOX_ACTIONS,
    GmailMailboxActions,
    _error,
    _unknown_outcome,
    busy_error,
    gmail_busy,
    label_changes,
)
from hushh_mcp.services.gmail_metadata_reader import (
    GmailMetadataError,
    GmailMetadataReader,
    RequireAccess,
)
from hushh_mcp.services.gmail_receipts_service import GmailApiError
from hushh_mcp.services.mail_attachment_staging import (
    AttachmentRefused,
    StagedAttachment,
    attachment_staging,
)
from hushh_mcp.services.pod_action_proposals import (
    STATUS_EXPIRED,
    STATUS_UNCERTAIN,
    DraftAlreadyHandled,
    PodActionProposalStore,
    draft_message_id,
    pod_action_proposals,
)
from hushh_mcp.services.pod_gmail_local import HubTableRefused, PodGmailConnection
from hushh_mcp.services.pod_mail_delivery import (
    bind_review,
    changed,
    held_mailbox,
    verified_mailbox,
)
from hushh_mcp.services.pod_mail_recipients import recipients_hold
from hushh_mcp.services.pod_mail_saved_drafts import (
    _WAITS,
    SavedDraft,
    SavedDrafts,
    content_digest,
    gone,
    undeleted,
)

if TYPE_CHECKING:
    from hushh_mcp.services.gmail_reply_source_service import GmailReplySource
    from hushh_mcp.services.pod_mail_followups import ConversationChange

logger = logging.getLogger(__name__)
KIND = "gmail_mailbox"
EMAIL_ACTIONS = frozenset({"save_draft", "send_email", "send_draft"})
_BASE = "https://gmail.googleapis.com/gmail/v1/users/me"
_SAFE_DRAFT_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,200}$")
# The app waits 60 s for a confirmation, then tells the owner the email did not go out. Gmail
# itself gets 20 s, so nothing is handed to Gmail later than this after the owner's tap arrived.
SEND_WINDOW_S = 40.0


def envelope_sha256(
    *,
    to: Any = "",
    cc: Any = "",
    bcc: Any = "",
    subject: str = "",
    body: str = "",
    thread_id: str = "",
) -> str:
    """Compute SHA-256 over canonical JSON of normalized email envelope fields."""
    draft = normalize_draft(
        {
            "to": to,
            "cc": cc,
            "bcc": bcc,
            "subject": subject,
            "body": body,
        }
    )
    canonical_payload = {
        "to": list(draft.to),
        "cc": list(draft.cc),
        "bcc": list(draft.bcc),
        "subject": draft.subject,
        "body": draft.body,
        "thread_id": str(thread_id or "").strip(),
    }
    encoded = json.dumps(
        canonical_payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False
    ).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def undo_steps(
    action: str, label_id: str | None, message_ids: Sequence[str], before: Mapping[str, list[str]]
) -> list[dict[str, Any]]:
    """The label changes that put each message back exactly as it was reviewed.

    Only what the change itself did is taken back: an email that was already read stays read.
    """
    added, removed = label_changes(action, label_id)
    steps = [
        {"ids": [i for i in message_ids if label in before[i]], "add": [label], "remove": []}
        for label in removed
    ]
    steps += [
        {"ids": [i for i in message_ids if label not in before[i]], "add": [], "remove": [label]}
        for label in added
    ]
    return [step for step in steps if step["ids"]]


# A change, and the one before it that it takes back.
_UNDOES = {"unarchive": "archive", "untrash": "trash", "trash": "untrash"}


def _what_it_moves(action: str, labels: Mapping[str, list[str]]) -> dict[str, Any]:
    """What one change to a whole conversation is about to do, so Undo takes back that and no more."""
    record: dict[str, Any] = {}
    if action in ("archive", "trash"):
        record["inbox"] = [i for i, held in labels.items() if "INBOX" in held]
    if action in ("trash", "untrash"):
        moved = [i for i, held in labels.items() if ("TRASH" in held) is (action == "untrash")]
        # Nearly always all of it, which Gmail takes back out of Trash in one request. Going back
        # to Trash needs every id, because mail that came since the restore has to stay.
        whole = action == "trash" and len(moved) == len(labels)
        record["moved"] = "all" if whole else moved
    if action == "trash" and (spam := [i for i, held in labels.items() if "SPAM" in held]):
        record["spam"] = spam
    return record


class _SendExpired(GmailApiError):
    """The owner's app has stopped waiting. Gmail was never asked, so a retry is safe."""

    def __init__(self) -> None:
        super().__init__(
            "This took too long, so nothing was sent. Try again.",
            status_code=409,
            code="GMAIL_SEND_EXPIRED",
        )


def _draft_spent(outcome: str) -> GmailApiError:
    """This draft went out, may have, or is scheduled, from the card or a typed confirmation."""
    if outcome == "scheduled":
        return _error(
            "EMAIL_ACTION_SCHEDULED",
            "This draft is already scheduled, so nothing was sent now. "
            "Cancel the scheduled email first to send it another way.",
        )
    if outcome == "sent":
        return _error(
            "EMAIL_ACTION_ALREADY_USED", "This draft was already sent. Nothing was sent again."
        )
    return _error(
        "EMAIL_ACTION_OUTCOME_UNKNOWN",
        "This draft may already have been sent. Check Sent in Gmail before sending it again.",
    )


def _settlement(exc: Exception) -> str:
    """How a claimed change that raised is recorded: only an expired send surely never ran."""
    if getattr(exc, "code", "") == "GMAIL_MAILBOX_OUTCOME_UNKNOWN":
        return STATUS_UNCERTAIN
    return STATUS_EXPIRED if isinstance(exc, _SendExpired) else "failed"


def _status(refusal: AttachmentRefused) -> int:
    """A refusal here is a reviewable problem (409 or 422), never a server failure."""
    return 409 if refusal.status == 409 else 422


class PodGmailMailboxActions(GmailMailboxActions):
    """``GmailMailboxActions`` with the agent's own login and the owner's own log."""

    def __init__(
        self,
        owner_user_id: str,
        *,
        connection: Optional[PodGmailConnection] = None,
        store: Optional[PodActionProposalStore] = None,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        super().__init__(
            gmail=connection or PodGmailConnection(owner_user_id),
            reader_factory=GmailMetadataReader,
            transport=transport,
        )
        self._owner = owner_user_id
        self._store = store

    @property
    def db(self) -> Any:
        raise HubTableRefused("gmail_mailbox_action_proposals is a hub table")

    def _proposals(self) -> PodActionProposalStore:
        return self._store if self._store is not None else pod_action_proposals()

    @staticmethod
    def _credential(credential_id: Optional[str] = None) -> credentials.ConnectorCredential:
        try:
            held = credentials.active_connector_credential("gmail")
        except credentials.ConnectorCredentialsUnavailable:
            raise _error("GMAIL_CONNECTION_UNAVAILABLE", "Gmail is unavailable.", 503) from None
        if held is None or held.status != credentials.STATUS_CONNECTED:
            raise _error("GMAIL_NOT_CONNECTED", "Connect Gmail first.")
        if credential_id is not None and held.credential_id != credential_id:
            raise _error("GMAIL_MAILBOX_CONNECTION_CHANGED", "Review this change again.")
        return held

    async def _purge(self, *, user_id: str) -> None:
        # Expiry is checked on every claim; the owner's log is append-only.
        return None

    async def propose(
        self,
        *,
        user_id: str,
        action: str,
        query: str,
        mailbox: str,
        limit: int,
        label: str,
        require_access: RequireAccess,
        message_ids: Sequence[str] | None = None,
        expect_account: str | None = None,
        spare: bool = False,
        followups: Sequence[Any] | None = None,
        all_followups: bool = False,
    ) -> dict[str, Any]:
        """``spare`` leaves out emails in conversations that still need something: what Mail lists
        as open, and the owner's own ``followups``, which only their device can name. When not all
        of those are known, no email is picked for Trash."""
        if user_id != self._owner:
            raise _error("GMAIL_NOT_CONNECTED", "Connect Gmail first.")
        if action not in MAILBOX_ACTIONS or (action in LABEL_ACTIONS) != bool(label.strip()):
            raise _error("GMAIL_MAILBOX_INVALID", "Choose one mailbox change.", 422)
        # Sparing reads more than was asked for, so the reader never sees the number asked for.
        if spare and (type(limit) is not int or not 1 <= limit <= 25):
            raise GmailMetadataError("invalid_argument")
        held = await credentials.read_login(self._credential)
        bound = held.credential_id
        unchecked = False
        await self.assert_modify_ready(user_id=user_id)
        target_mailbox = "inbox" if action == "archive" else mailbox
        label_name = label.strip() if action in LABEL_ACTIONS else None
        if message_ids:
            reader = self._reader_factory(
                gmail=self._gmail,
                user_id=user_id,
                require_access=require_access,
                transport=self._transport,
                expect_account=expect_account,
            )
            targets = await reader.resolve_targets_by_ids(
                message_ids,
                mailbox=target_mailbox,
                label_name=label_name,
            )
        else:
            arguments: dict[str, Any] = {
                "limit": 25 if spare else limit,
                "mailbox": target_mailbox,
            }
            if query.strip():
                arguments["query"] = query.strip()
            reader = self._reader_factory(
                gmail=self._gmail,
                user_id=user_id,
                require_access=require_access,
                transport=self._transport,
            )
            targets = await reader.resolve_targets(arguments, label_name=label_name)
            if spare:
                from hushh_mcp.services.pod_mail_saved_findings import open_mail

                still = await open_mail(user_id, held, followups, all_followups=all_followups)
                unchecked = not still.followups_known
                if unchecked and action == "trash":
                    return {"status": "followups_unchecked"}
                targets = targets.without(still.threads, limit, still.messages)
        if not targets.message_ids:
            return {"status": "no_match", "preview": targets.preview}
        await credentials.read_login(self._credential, bound)
        await require_access()
        issued = await self._proposals().issue(
            kind=KIND,
            owner_id=user_id,
            payload={
                "action": action,
                "message_ids": list(targets.message_ids),
                "label_id": targets.label_id,
                "before": {i: targets.labels.get(i, []) for i in targets.message_ids},
                "google_sub": targets.account,
                "credential_id": bound,
            },
        )
        return {
            "status": "confirmation_required",
            "proposal_id": issued["proposal_id"],
            "action": action,
            "expires_at": datetime.fromtimestamp(issued["expires_at_ms"] / 1000, UTC).isoformat(),
            "preview": targets.preview,
            **({"followups_unchecked": True} if unchecked else {}),
        }

    async def propose_email(
        self,
        *,
        user_id: str,
        action: str,
        draft_payload: dict[str, Any],
        require_access: RequireAccess,
        mailbox: dict[str, str] | None = None,
        source_mail_ref: str | None = None,
        draft_key: str | None = None,
    ) -> dict[str, Any]:
        """Keep the exact reviewed draft/send envelope in this owner's sealed log.

        ``draft_key`` names the chat draft the card shows, so the card and a typed
        confirmation can never both send it, even after the owner edits the card.
        """
        if user_id != self._owner or action not in {"save_draft", "send_email"}:
            raise _error("GMAIL_DELIVERY_INVALID", "Choose a Gmail draft or send action.", 422)
        # Files are bound to the reviewed hash, which only a send from a named mailbox has.
        refs: Sequence[dict[str, Any]] = ()
        if mailbox and action == "send_email" and not source_mail_ref:
            draft_payload = dict(draft_payload)
            refs = draft_payload.pop("attachments", ())
        if not isinstance(draft_payload, dict) or set(draft_payload) - {
            "to",
            "cc",
            "bcc",
            "subject",
            "body",
            "html_body",
        }:
            raise _error("GMAIL_DELIVERY_UNSUPPORTED", "Review an email without attachments.", 422)
        draft = normalize_draft(draft_payload)
        await require_access()
        exact = json.loads(draft.canonical_json())
        reviewed = [item.public() for item in self._reviewed_files(refs)]
        binding = {}
        if source_mail_ref:
            await credentials.ensure_loaded()
            from hushh_mcp.services.gmail_reply_source_service import (
                open_reply_source_ref,
                verified_reply_source,
            )

            ref = open_reply_source_ref(source_mail_ref, owner_user_id=user_id)
            if not mailbox:
                matches = [
                    held
                    for held in await credentials.read_login(credentials.mail_account_credentials)
                    if held.account_subject == ref.account
                ]
                if len(matches) != 1:
                    raise changed()
                account = matches[0]
                address = account.account_email
                if not address:
                    _, row = await PodGmailConnection(
                        user_id, local_grant=account
                    )._ensure_access_token(user_id=user_id)
                    address = row["google_email"]
                mailbox = {
                    "owner": user_id,
                    "account": credentials.public_account_id(account),
                    "connection": account.credential_id,
                    "address": address,
                }
            bound, connection = await verified_mailbox(user_id, mailbox)
            if bound.account_subject != ref.account:
                raise changed()
            source = await verified_reply_source(
                gmail=connection, user_id=user_id, ref=ref, require_access=require_access
            )
            if (
                draft.to != (source.recipient_email,)
                or draft.subject != source.subject
                or draft.cc != source.cc_list
                or draft.bcc
            ):
                raise changed()
            binding = bind_review(
                mailbox, exact, {"source": source_mail_ref}, thread_id=source.thread_id
            )
            binding["source_mail_ref"] = source_mail_ref
        elif mailbox:
            bound, _ = await verified_mailbox(user_id, mailbox)
            binding = bind_review(mailbox, exact, None, reviewed)
        else:
            bound = await credentials.read_login(self._credential)
            await self.assert_modify_ready(user_id=user_id)
            await credentials.read_login(self._credential, bound.credential_id)
        if action == "send_email" and not source_mail_ref:
            draft_key = draft_key or await self._proposals().chat_draft_key(
                owner_id=user_id,
                envelope=envelope_sha256(
                    **{field: exact[field] for field in ("to", "cc", "bcc", "subject", "body")}
                ),
            )
            if draft_key:
                outcome = await self._proposals().draft_outcome(
                    owner_id=user_id, draft_key=draft_key
                )
                if outcome:
                    raise _draft_spent(outcome)
                binding["draft_key"] = draft_key
        issued = await self._proposals().issue(
            kind=KIND,
            owner_id=user_id,
            payload={
                "action": action,
                "draft": exact,
                **binding,
                "google_sub": bound.account_subject,
                "credential_id": bound.credential_id,
                **({"attachments": reviewed} if reviewed else {}),
            },
        )
        await require_access()
        if mailbox:
            held_mailbox(mailbox)
        else:
            await credentials.read_login(self._credential, bound.credential_id)
        return {
            "status": "outcome_unknown" if issued.get("unresolved") else "confirmation_required",
            "proposal_id": issued["proposal_id"],
            "action": action,
            "preview": {**exact, **({"attachments": reviewed} if reviewed else {})},
            **({"mailbox": mailbox, "review_hash": binding["review_hash"]} if mailbox else {}),
            "expires_at": datetime.fromtimestamp(issued["expires_at_ms"] / 1000, UTC).isoformat(),
        }

    async def _saved_drafts(
        self, mailbox: dict[str, str]
    ) -> tuple[credentials.ConnectorCredential, SavedDrafts]:
        held, connection = await verified_mailbox(self._owner, mailbox)
        token = await connection.get_modify_access_token(
            user_id=self._owner, expected_google_sub=held.account_subject
        )
        return held, SavedDrafts(connection, token, mailbox["address"])

    async def _place(self, held: credentials.ConnectorCredential, kind: str = "") -> dict[str, Any]:
        """What seals an id of this mailbox. A draft's own id can never pass for a message's."""
        from hushh_mcp.services.byoc_key_custody import resolve_pod_log_key

        return {
            "key": await asyncio.to_thread(resolve_pod_log_key),
            "owner_user_id": self._owner,
            "account": f"{held.gmail_mailbox_id}{kind}",
        }

    async def _unseal(
        self, held: credentials.ConnectorCredential, sealed: str, kind: str = ""
    ) -> str:
        from hushh_mcp.services.mail_source_identity import open_source_id

        place = await self._place(held, kind)
        account = place.pop("account")
        try:
            opened = open_source_id(sealed, **place)
        except ValueError:
            raise _error("GMAIL_DELIVERY_INVALID", "Open this draft again.", 422) from None
        if opened.account != account:
            raise changed()
        return str(opened.message_id)

    async def open_saved_draft(
        self, *, selection: Any, require_access: RequireAccess
    ) -> dict[str, Any]:
        """One Gmail draft as the mail window shows it. Its files are held here, never sent out."""
        from hushh_mcp.services.mail_source_identity import seal_source_id
        from hushh_mcp.services.pod_scheduled_contracts import schedule_id_for

        await credentials.ensure_loaded()
        held = await credentials.read_login(
            held_mailbox, {"account": selection.account, "connection": selection.connection}
        )
        connection = PodGmailConnection(self._owner, local_grant=held)
        address = held.account_email
        if not address:
            address = (await connection._ensure_access_token(user_id=self._owner))[1][
                "google_email"
            ]
        box = {
            "owner": self._owner,
            "account": selection.account,
            "connection": selection.connection,
            "address": address,
        }
        held, drafts = await self._saved_drafts(box)
        if selection.draft:
            # Its own id stays the same when it is edited in Gmail, so this finds it as it is now.
            found = await drafts.read(await self._unseal(held, selection.draft, ":draft"))
        else:
            found = await drafts.find(await self._unseal(held, selection.source))
        answers = await drafts.answered(found)
        waits = await self._proposals().scheduled_draft(
            owner_id=self._owner,
            google_sub=held.account_subject,
            draft_id=found.draft_id,
            message_id=found.message_id,
            digest=found.digest(),
        )
        await require_access()
        held_mailbox(box)
        why, files = found.read_only, []
        try:
            for name, mime, content in found.files if not why else ():
                files.append(
                    attachment_staging().stage(
                        owner=self._owner, name=name, declared_mime=mime, content=content
                    )
                )
        except AttachmentRefused as refusal:
            attachment_staging().discard(owner=self._owner, ids=[item.id for item in files])
            raise _error(refusal.code, "Too many files are waiting.", 409) from None
        place = await self._place(held)
        return {
            "draft": seal_source_id(**await self._place(held, ":draft"), message_id=found.draft_id),
            "source": seal_source_id(**place, message_id=found.message_id),
            **{name: ", ".join(getattr(found, name)) for name in ("to", "cc", "bcc")},
            "subject": found.subject,
            "body": found.body,
            "attachments": [item.public() for item in files]
            if not why
            else [
                {"name": name, "mime": mime, "size": len(content)}
                for name, mime, content in found.files
            ],
            "formatted": found.formatted,
            "read_only": why,
            "reply": found.reply_context is not None,
            "answers": seal_source_id(**place, message_id=answers) if answers else None,
            # Any change to the draft ends this send, so the window says so and cancels it first.
            "scheduled": {
                "id": schedule_id_for(self._owner, waits[0]),
                "at": waits[1],
                "changed": waits[2],
            }
            if waits
            else None,
        }

    async def _current_draft(
        self,
        drafts: SavedDrafts,
        target: dict[str, Any],
        *,
        answering: GmailReplyContext | None = None,
        writes: bool = True,
    ) -> SavedDraft | None:
        """The Gmail draft this write belongs to, still as the owner left it, or None for a new one."""
        tried = target["tried"]
        if not target.get("draft_id"):
            return await drafts.with_content(tried, answering) if tried else None
        found = await drafts.read(target["draft_id"])
        if found.message_id != target["message_id"] and found.digest() not in tried:
            raise _error("GMAIL_DRAFT_CHANGED", "This draft changed in Gmail.")
        if found.read_only and writes:
            raise _error("GMAIL_DRAFT_READ_ONLY", "This draft cannot be changed here.")
        return found

    async def _draft_target(
        self, held: credentials.ConnectorCredential, saved: dict[str, Any]
    ) -> dict[str, Any]:
        return {
            "tried": saved.get("tried") or [],
            "draft_id": await self._unseal(held, saved["draft"], ":draft"),
            "message_id": await self._unseal(held, saved["source"]),
        }

    async def propose_draft_deletion(
        self, *, mailbox: dict[str, str], saved: dict[str, Any], require_access: RequireAccess
    ) -> dict[str, Any]:
        """Prepare deleting one Gmail draft, still as the owner opened it. Nothing is deleted yet."""
        held, drafts = await self._saved_drafts(mailbox)
        target = await self._draft_target(held, saved)
        await self._current_draft(drafts, target, writes=False)
        await require_access()
        issued = await self._proposals().issue(
            kind=KIND,
            owner_id=self._owner,
            payload={
                "action": "delete_draft",
                "mailbox": mailbox,
                "saved": target,
                "google_sub": held.account_subject,
                "credential_id": held.credential_id,
            },
        )
        return {
            "status": "confirmation_required",
            "proposal_id": issued["proposal_id"],
            "action": "delete_draft",
        }

    async def _delete_draft(
        self, token: str, proposal: dict[str, Any], require_access: RequireAccess
    ) -> dict[str, Any]:
        """Gmail deletes a draft for good, so it is asked once and only for the draft that was opened.

        When Gmail's answer is lost, reading the draft again says what happened.
        """
        _, drafts = await self._saved_drafts(proposal["mailbox"])
        found = await self._current_draft(drafts, proposal["saved"], writes=False)
        draft_id = found.draft_id if found else ""
        if not _SAFE_DRAFT_ID_RE.fullmatch(draft_id):
            raise _error("GMAIL_DELIVERY_INVALID", "Open this draft again.", 422)
        await require_access()
        held_mailbox(proposal["mailbox"])
        done = {"status": "executed", "action": "delete_draft"}
        from opentelemetry.instrumentation.utils import suppress_instrumentation  # noqa: PLC0415

        try:
            with suppress_instrumentation():
                async with httpx.AsyncClient(
                    transport=self._transport, timeout=20, follow_redirects=False
                ) as client:
                    answer = await client.delete(
                        f"{_BASE}/drafts/{draft_id}", headers={"Authorization": f"Bearer {token}"}
                    )
        except httpx.TransportError:
            answer = None
        if answer is not None:
            if answer.is_success:
                return done
            if answer.status_code == 404:
                raise gone()
            if gmail_busy(answer):
                raise busy_error()
            if answer.status_code in {401, 403}:
                raise _error(
                    "GMAIL_MODIFY_PERMISSION_REQUIRED", "Reconnect Gmail with changes allowed."
                )
        try:
            await drafts.read(draft_id)
        except Exception as exc:
            if getattr(exc, "code", "") == "GMAIL_DRAFT_GONE":
                return done
            raise _unknown_outcome() from None
        raise undeleted()

    async def propose_saved_draft(
        self,
        *,
        action: str,
        draft_payload: dict[str, Any],
        mailbox: dict[str, str],
        saved: dict[str, Any],
        reply: Any = None,
        require_access: RequireAccess,
    ) -> dict[str, Any]:
        """Prepare saving the mail window as a Gmail draft, or sending the draft it was opened from.

        With ``saved["draft"]`` it is that same draft, still as the owner left it. Without, it is a new
        draft, in the thread of ``reply`` when there is one. Nothing changes in Gmail yet.
        """
        allowed = {"to", "cc", "bcc", "subject", "body", "attachments"}
        if set(draft_payload) - allowed or (action == "send_email" and not saved.get("draft")):
            raise _error("GMAIL_DELIVERY_INVALID", "Review this draft again.", 422)
        held, drafts = await self._saved_drafts(mailbox)
        target: dict[str, Any] = {"tried": saved.get("tried") or []}
        terms: dict[str, Any] = {}
        thread_id = ""
        if saved.get("draft"):
            target = await self._draft_target(held, saved)
            found = await self._current_draft(drafts, target)
            if found and found.reply_context:
                # Gmail keeps a reply in its conversation only under the conversation's own subject.
                draft_payload = {**draft_payload, "subject": found.subject}
                thread_id = found.thread_id
        elif reply:
            source, _, _ = await self._reply_envelope(reply, require_access)
            draft_payload = {
                **draft_payload,
                "to": source.recipient_email,
                "subject": source.subject,
            }
            thread_id = source.reply_context.thread_id
            terms = {"answering": reply.model_dump(), "answering_fingerprint": source.fingerprint}
        draft = normalize_draft(
            {key: value for key, value in draft_payload.items() if key != "attachments"},
            needs_recipient=action != "save_draft",
        )
        exact = json.loads(draft.canonical_json())
        reviewed = [
            item.public() for item in self._reviewed_files(draft_payload.get("attachments", ()))
        ]
        selection = {"source": saved.get("source") or (reply.source if reply else "")}
        binding = bind_review(mailbox, exact, selection, reviewed, thread_id)
        await require_access()
        issued = await self._proposals().issue(
            kind=KIND,
            owner_id=self._owner,
            payload={
                "action": action,
                "draft": exact,
                **binding,
                **terms,
                "saved": target,
                "google_sub": held.account_subject,
                "credential_id": held.credential_id,
                **({"attachments": reviewed} if reviewed else {}),
            },
        )
        return {
            "status": "outcome_unknown" if issued.get("unresolved") else "confirmation_required",
            "proposal_id": issued["proposal_id"],
            "action": action,
            "preview": {**exact, **({"attachments": reviewed} if reviewed else {})},
            "mailbox": mailbox,
            "review_hash": binding["review_hash"],
            "content": content_digest(draft, [str(item["sha256"]) for item in reviewed]),
            "expires_at": datetime.fromtimestamp(issued["expires_at_ms"] / 1000, UTC).isoformat(),
        }

    async def _saved_terms(
        self, proposal: dict[str, Any], require_access: RequireAccess
    ) -> dict[str, Any]:
        """Where this draft goes, checked again right before Gmail is asked to write it."""
        answering: GmailReplyContext | None = None
        if proposal.get("answering"):
            from hushh_mcp.services.pod_mail_followups import Source

            source, _, _ = await self._reply_envelope(
                Source.model_validate(proposal["answering"]), require_access
            )
            if source.fingerprint != proposal["answering_fingerprint"]:
                raise changed()
            answering = source.reply_context
        _, drafts = await self._saved_drafts(proposal["mailbox"])
        found = await self._current_draft(drafts, proposal["saved"], answering=answering)
        terms: dict[str, Any] = {}
        if found:
            terms = {
                "draft_id": found.draft_id,
                "reply_context": found.reply_context,
                "names": found.names,
            }
            if found.html and found.body == proposal["draft"]["body"]:
                # The words did not change, so neither does the formatting they have in Gmail.
                terms["html"] = found.html
        if answering:
            terms["reply_context"] = answering
        return terms

    async def _saved_names(
        self, held: credentials.ConnectorCredential, draft_id: str, message_id: str
    ) -> dict[str, str] | None:
        """The sealed names of the draft Gmail just saved, so the window never has to look for it."""
        from hushh_mcp.services.mail_source_identity import seal_source_id

        # It is saved either way: failing to name it never fails the save.
        try:
            place = await self._place(held)
            own = await self._place(held, ":draft")
            return {
                "draft": seal_source_id(**own, message_id=draft_id),
                "source": seal_source_id(**place, message_id=message_id),
            }
        except Exception as error:  # noqa: BLE001
            logger.warning("pod_mail_saved_draft_not_named reason=%s", type(error).__name__)
            return None

    async def propose_prepared_draft(
        self,
        *,
        user_id: str,
        draft_payload: dict[str, Any],
        draft_id: str = "",
        thread_id: str = "",
        draft_key: str = "",
        require_access: RequireAccess | None = None,
    ) -> dict[str, Any]:
        """Bind a saved Gmail draft or prepared envelope to a server-verified send proposal.

        ``draft_key`` names the chat draft this was saved from, so only one of them is sent.
        """
        if user_id != self._owner:
            raise _error("GMAIL_NOT_CONNECTED", "Connect Gmail first.")
        clean_draft_id = str(draft_id or "").strip()
        if clean_draft_id and not _SAFE_DRAFT_ID_RE.fullmatch(clean_draft_id):
            raise _error("GMAIL_DELIVERY_INVALID", "Invalid draft reference.", 422)
        clean_thread_id = str(thread_id or "").strip()
        if clean_thread_id and not _SAFE_DRAFT_ID_RE.fullmatch(clean_thread_id):
            raise _error("GMAIL_DELIVERY_INVALID", "Invalid thread reference.", 422)
        if not isinstance(draft_payload, dict) or set(draft_payload) - {
            "to",
            "cc",
            "bcc",
            "subject",
            "body",
            "html_body",
        }:
            raise _error("GMAIL_DELIVERY_UNSUPPORTED", "Review an email without attachments.", 422)
        draft = normalize_draft(draft_payload)
        if require_access is not None:
            await require_access()
        await credentials.ensure_loaded()
        bound = await credentials.read_login(self._credential)
        await self.assert_modify_ready(user_id=user_id)
        await credentials.read_login(self._credential, bound.credential_id)
        exact = json.loads(draft.canonical_json())
        digest = envelope_sha256(
            to=draft.to,
            cc=draft.cc,
            bcc=draft.bcc,
            subject=draft.subject,
            body=draft.body,
            thread_id=clean_thread_id,
        )
        action = "send_draft" if clean_draft_id else "send_email"
        issued = await self._proposals().issue(
            kind=KIND,
            owner_id=user_id,
            payload={
                "action": action,
                "draft": exact,
                "draft_id": clean_draft_id,
                "thread_id": clean_thread_id,
                "envelope_sha256": digest,
                "google_sub": bound.account_subject,
                "credential_id": bound.credential_id,
                **({"draft_key": draft_key} if draft_key else {}),
            },
        )
        if require_access is not None:
            await require_access()
        await credentials.read_login(self._credential, bound.credential_id)
        return {
            "status": "confirmation_required",
            "proposal_id": issued["proposal_id"],
            "action": action,
            "draft_id": clean_draft_id,
            "thread_id": clean_thread_id,
            "envelope_sha256": digest,
            "preview": exact,
            "expires_at": datetime.fromtimestamp(issued["expires_at_ms"] / 1000, UTC).isoformat(),
        }

    async def confirm_prepared_draft_send(
        self,
        *,
        user_id: str,
        proposal_id: str,
        expected_envelope_sha256: str | None = None,
        require_access: RequireAccess | None = None,
        received_at: float | None = None,
    ) -> dict[str, Any]:
        """Verify ownership, pending state, and envelope digest before single-claim send."""
        if user_id != self._owner:
            raise _error(
                "GMAIL_MAILBOX_PROPOSAL_UNAVAILABLE",
                "That prepared email is no longer available. Prepare it again before sending.",
            )
        peeked = await self._proposals().peek(proposal_id=proposal_id, owner_id=user_id, kind=KIND)
        if not peeked:
            raise _error(
                "GMAIL_MAILBOX_PROPOSAL_UNAVAILABLE",
                "That prepared email is no longer available or was already sent.",
            )
        if peeked.get("action") not in {"send_draft", "send_email"}:
            raise _error(
                "GMAIL_DELIVERY_INVALID", "That proposal is not a prepared email send.", 422
            )
        self._verify_envelope_digest(peeked, expected_envelope_sha256=expected_envelope_sha256)
        return await self.execute(
            user_id=user_id,
            proposal_id=proposal_id,
            require_access=require_access,
            received_at=received_at,
        )

    @staticmethod
    def _verify_envelope_digest(
        proposal: dict[str, Any], *, expected_envelope_sha256: str | None = None
    ) -> None:
        stored_digest = str(proposal.get("envelope_sha256") or "").strip()
        draft_data = proposal.get("draft")
        if not stored_digest or not isinstance(draft_data, dict):
            raise _error(
                "GMAIL_ENVELOPE_MISMATCH",
                "Prepared email contents did not match the sealed envelope. Review the draft again.",
                409,
            )
        recomputed = envelope_sha256(
            to=draft_data.get("to", ""),
            cc=draft_data.get("cc", ""),
            bcc=draft_data.get("bcc", ""),
            subject=str(draft_data.get("subject") or ""),
            body=str(draft_data.get("body") or ""),
            thread_id=str(proposal.get("thread_id") or ""),
        )
        if not hmac.compare_digest(stored_digest, recomputed):
            raise _error(
                "GMAIL_ENVELOPE_MISMATCH",
                "Prepared email contents did not match the sealed envelope. Review the draft again.",
                409,
            )
        if expected_envelope_sha256 is not None:
            clean_expected = str(expected_envelope_sha256).strip()
            if not clean_expected or not hmac.compare_digest(stored_digest, clean_expected):
                raise _error(
                    "GMAIL_ENVELOPE_MISMATCH",
                    "Prepared email contents changed since review. Review the draft again.",
                    409,
                )

    async def _reply_envelope(
        self, selection: Any, require_access: RequireAccess
    ) -> tuple[GmailReplySource, PodGmailConnection, credentials.ConnectorCredential]:
        from hushh_mcp.services.pod_mail_followups import run_mail

        result = await run_mail(
            "envelope",
            selection,
            owner=self._owner,
            check=require_access,
            consent_token=None,
            model_factory=None,
        )
        return cast(
            "tuple[GmailReplySource, PodGmailConnection, credentials.ConnectorCredential]",
            result,
        )

    async def propose_thread_reply(
        self,
        *,
        selection: Any,
        body: str,
        cc: Sequence[str] = (),
        bcc: Sequence[str] = (),
        attachments: Sequence[dict[str, Any]] = (),
        require_access: RequireAccess,
        mailbox: dict[str, str] | None = None,
    ) -> dict[str, Any]:
        source, _, held = await self._reply_envelope(selection, require_access)
        if not credentials.connector_permissions(held)["capabilities"]["manage"]:
            raise _error(
                "GMAIL_MODIFY_PERMISSION_REQUIRED", "Reconnect this mailbox with send access.", 403
            )
        draft = normalize_draft(
            {
                "to": source.recipient_email,
                "cc": list(cc),
                "bcc": list(bcc),
                "subject": source.subject,
                "body": body,
            }
        )
        if not recipients_hold(draft, source, subject=source.subject):
            raise _error("GMAIL_DELIVERY_INVALID", "Review the recipients again.", 422)
        exact = json.loads(draft.canonical_json())
        # The files are named, never carried: id, name, type, size and digest. They must be held
        # here, this owner's and unchanged, or nothing is prepared.
        reviewed = [item.public() for item in self._reviewed_files(attachments)]
        binding = {}
        if mailbox:
            checked, _ = await verified_mailbox(self._owner, mailbox)
            if (
                checked.credential_id != held.credential_id
                or selection.account != mailbox["account"]
            ):
                raise changed()
            binding = bind_review(
                mailbox, exact, selection.model_dump(), reviewed, source.reply_context.thread_id
            )
        issued = await self._proposals().issue(
            kind=KIND,
            owner_id=self._owner,
            payload={
                "action": "send_email",
                "draft": exact,
                "source": selection.model_dump(),
                "google_sub": held.account_subject,
                **binding,
                "reply_fingerprint": source.fingerprint,
                "credential_id": held.credential_id,
                **({"attachments": reviewed} if reviewed else {}),
            },
        )
        await require_access()
        return {
            "status": "outcome_unknown" if issued.get("unresolved") else "confirmation_required",
            "proposal_id": issued["proposal_id"],
            "action": "send_email",
            "preview": {**exact, **({"attachments": reviewed} if reviewed else {})},
            **({"mailbox": mailbox, "review_hash": binding["review_hash"]} if mailbox else {}),
            "expires_at": datetime.fromtimestamp(issued["expires_at_ms"] / 1000, UTC).isoformat(),
        }

    async def _trash_target(
        self, selection: Any, require_access: RequireAccess
    ) -> tuple[str, PodGmailConnection, credentials.ConnectorCredential]:
        from hushh_mcp.services.pod_mail_followups import run_mail

        target: tuple[str, PodGmailConnection, credentials.ConnectorCredential] = await run_mail(
            "trash-target",
            selection,
            owner=self._owner,
            check=require_access,
            consent_token=None,
            model_factory=None,
        )

        return target

    async def propose_message_trash(
        self, *, selection: Any, require_access: RequireAccess
    ) -> dict[str, Any]:
        _, _, held = await self._trash_target(selection, require_access)
        if not credentials.connector_permissions(held)["capabilities"]["manage"]:
            raise _error(
                "GMAIL_MODIFY_PERMISSION_REQUIRED",
                "Reconnect this mailbox with manage access.",
                403,
            )
        reviewed = selection.model_dump()
        await require_access()
        issued = await self._proposals().issue(
            kind=KIND,
            owner_id=self._owner,
            payload={"action": "trash", "reviewed_message": reviewed},
        )
        return {
            "status": "confirmation_required",
            "proposal_id": issued["proposal_id"],
            "expires_at": datetime.fromtimestamp(issued["expires_at_ms"] / 1000, UTC).isoformat(),
            "action": "trash",
            "preview": reviewed,
        }

    async def _trash_reviewed_message(
        self, proposal: dict[str, Any], require_access: RequireAccess | None
    ) -> dict[str, Any]:
        from hushh_mcp.services.pod_mail_followups import Source

        if require_access is None:
            raise _error("GMAIL_DELIVERY_INVALID", "Open Mail and review this message again.", 403)
        selection = Source.model_validate(proposal["reviewed_message"])
        message_id, connection, held = await self._trash_target(selection, require_access)
        token = await connection.get_modify_access_token(
            user_id=self._owner, expected_google_sub=held.account_subject
        )
        # Re-open the sealed source against the current grant immediately before the write.
        current_message_id, _, current = await self._trash_target(selection, require_access)
        if (
            current_message_id != message_id
            or current.gmail_mailbox_id != held.gmail_mailbox_id
            or current.account_subject != held.account_subject
        ):
            raise _error("GMAIL_MAILBOX_CONNECTION_CHANGED", "Review this message again.")
        result = await self._apply(token, "trash", [message_id], None)
        return {"action": "trash", "total": 1, **result}

    async def propose_conversations(
        self, *, change: ConversationChange, require_access: RequireAccess
    ) -> dict[str, Any]:
        """Prepare one change to 1 to 50 whole conversations. Nothing changes in Gmail yet."""
        from hushh_mcp.services.pod_mail_followups import run_mail

        action = change.action
        box = {"account": change.account, "connection": change.connection}
        await credentials.ensure_loaded()
        held, message_ids, reader = await run_mail(
            "conversations",
            change,
            owner=self._owner,
            check=require_access,
            consent_token=None,
            model_factory=None,
        )
        held_mailbox(box)
        message_ids = list(dict.fromkeys(message_ids))
        undoing = change.undo and action in _UNDOES
        found = await reader.conversations_of(
            # Taking back a Trash needs no labels: its own record says what to put back.
            message_ids,
            with_labels=action in _UNDOES.values() and not (undoing and action == "untrash"),
        )
        if not found:
            return {"status": "no_match", "action": action}
        store = self._proposals()
        now: dict[str, dict[str, list[str]]] = {}
        for item in found.values():
            if (labels := item.pop("labels", None)) is not None:
                now[item["thread_id"]] = labels
                item.update(_what_it_moves(action, labels))
        if undoing or action in ("unarchive", "untrash"):
            # Put back only what this app moved.
            last = await store.last_change(
                owner_id=self._owner,
                mailbox=held.gmail_mailbox_id,
                action=_UNDOES[action],
                undone_by=action,
            )
            for item in found.values():
                if (before := last.get(item["thread_id"])) is None:
                    continue
                if action != "trash":
                    item["inbox"] = before.get("inbox") or []
                if undoing:
                    item.update({k: before[k] for k in ("moved", "spam") if k in before})
                if undoing and (moved := before.get("moved", "all")) != "all":
                    # What stays where it is does not change its place in the Inbox either.
                    item["inbox"] = [i for i in item.get("inbox") or [] if i in moved]
                    if action == "trash":
                        # Named one by one, so a reply that arrives meanwhile is never among them.
                        item["moved"] = [i for i in moved if i in now[item["thread_id"]]]
        await require_access()
        held_mailbox(box)
        issued = await store.issue(
            kind=KIND,
            owner_id=self._owner,
            payload={
                "action": action,
                "conversations": list(found.values()),
                "missing": [identity for identity in message_ids if identity not in found],
                "undo": undoing,
                **box,
                "mailbox_lineage": held.gmail_mailbox_id,
                "google_sub": held.account_subject,
            },
        )
        return {
            "status": "confirmation_required",
            "proposal_id": issued["proposal_id"],
            "action": action,
            "count": len(found),
            "expires_at": datetime.fromtimestamp(issued["expires_at_ms"] / 1000, UTC).isoformat(),
        }

    async def _change_conversations(
        self, proposal: dict[str, Any], require_access: RequireAccess | None
    ) -> tuple[dict[str, Any], list[str]]:
        """The answer for the app, and the conversations Gmail confirmed."""
        from hushh_mcp.services.byoc_key_custody import resolve_pod_log_key
        from hushh_mcp.services.mail_source_identity import seal_source_id

        if require_access is None:
            raise changed()
        await credentials.ensure_loaded()

        def current() -> credentials.ConnectorCredential:
            held = held_mailbox(proposal)
            if (
                held.gmail_mailbox_id != proposal["mailbox_lineage"]
                or held.account_subject != proposal["google_sub"]
            ):
                raise changed()
            return held

        connection = PodGmailConnection(self._owner, local_grant=current())
        # Everything that can refuse without touching Gmail comes before the first change.
        key = await asyncio.to_thread(resolve_pod_log_key)
        try:
            token = await connection.get_modify_access_token(
                user_id=self._owner, expected_google_sub=proposal["google_sub"]
            )
        except GmailApiError as exc:
            current()
            if exc.code not in {"GMAIL_MODIFY_PERMISSION_REQUIRED", "GMAIL_PROVIDER_UNAVAILABLE"}:
                raise
            # The permission is still held, so Google could not be reached. Asking the owner to
            # allow changes again would not help, and nothing was changed.
            raise _error("GMAIL_MAILBOX_NOT_STARTED", "Try this change again.") from None
        await require_access()
        current()
        action = str(proposal["action"])
        outcomes = await change_conversations(
            token,
            action,
            proposal["conversations"],
            undo=proposal.get("undo") is True,
            transport=self._transport,
        )
        changed_threads = [
            item["thread_id"]
            for item in proposal["conversations"]
            if outcomes[item["message_id"]] == "done"
        ]
        outcomes |= dict.fromkeys(proposal["missing"], "failed")
        result: dict[str, Any] = {"action": action, "done": [], "failed": [], "unknown": []}
        for message_id, state in outcomes.items():
            # Sealing is stable, so these are exactly the sources the app sent.
            result[state].append(
                seal_source_id(
                    key=key,
                    owner_user_id=self._owner,
                    account=proposal["mailbox_lineage"],
                    message_id=message_id,
                )
            )
        result["status"] = "outcome_unknown" if result["unknown"] else "executed"
        return result, changed_threads

    def _reviewed_files(self, refs: Sequence[dict[str, Any]]) -> list[StagedAttachment]:
        if not refs:
            return []
        try:
            files: list[StagedAttachment] = attachment_staging().check(owner=self._owner, refs=refs)
            return files
        except AttachmentRefused as refusal:
            raise _error(refusal.code, "Review the attachments again.", _status(refusal)) from None

    async def _files_to_send(self, proposal: dict[str, Any]) -> list[tuple[str, str, bytes]]:
        """The reviewed files, checked again at the last moment and never left out of the email."""
        reviewed = proposal.get("attachments") or []
        if not reviewed:
            return []
        files: list[tuple[str, str, bytes]]
        try:
            if proposal.get("kept_files"):
                # A scheduled email's files waited in storage, because memory ends with a restart.
                files = await scheduled_files.take(
                    self._proposals()._log(),
                    owner=self._owner,
                    key=proposal["kept_files"],
                    refs=reviewed,
                )
            else:
                files = attachment_staging().take(owner=self._owner, refs=reviewed)
        except AttachmentRefused as refusal:
            raise _error(refusal.code, "Attach the files again.", _status(refusal)) from None
        return files

    async def _send_scoped_reply(
        self,
        proposal: dict[str, Any],
        require_access: RequireAccess | None,
        send_by: float,
    ) -> dict[str, Any]:
        from hushh_mcp.services.pod_mail_followups import Source

        if require_access is None:
            raise _error("GMAIL_DELIVERY_INVALID", "Open Mail and review this reply again.", 403)
        selection = Source.model_validate(proposal["source"])
        source, connection, held = await self._reply_envelope(selection, require_access)
        draft = normalize_draft(proposal["draft"])
        if (
            source.fingerprint != proposal["reply_fingerprint"]
            or (
                proposal.get("thread_id")
                and proposal["thread_id"] != source.reply_context.thread_id
            )
            or held.account_subject != proposal.get("google_sub", held.account_subject)
            or held.credential_id != proposal["credential_id"]
            or not recipients_hold(draft, source, subject=source.subject)
        ):
            raise _error("GMAIL_MAILBOX_CONNECTION_CHANGED", "Review this reply again.")
        # The reviewed files are checked again at the last moment: a file that expired or changed is
        # refused before Gmail is asked, never left out of the email.
        reviewed = proposal.get("attachments") or []
        files = await self._files_to_send(proposal)
        token = await connection.get_modify_access_token(
            user_id=self._owner,
            expected_google_sub=held.account_subject,
        )
        await require_access()
        current = credentials.active_mail_account(selection.account)
        if (
            not current
            or current.status != credentials.STATUS_CONNECTED
            or current.credential_id != held.credential_id
        ):
            raise _error("GMAIL_MAILBOX_CONNECTION_CHANGED", "Review this reply again.")
        result = await self.deliver_thread_reply(
            token,
            proposal["draft"],
            asdict(source.reply_context),
            files=files,
            **({"rfc_id": proposal["rfc_id"]} if proposal.get("rfc_id") else {}),
            send_by=send_by,
        )
        if result.get("status") == "sent" and reviewed:
            # Sent: the pod lets go of the files at once. Any other outcome keeps them for a retry.
            attachment_staging().discard(
                owner=self._owner, ids=[str(item.get("id")) for item in reviewed]
            )
        if result.get("status") == "sent" and isinstance(result.get("message_id"), str):
            # A sealed pointer to the sent email, the same kind the scheduled send records, so the
            # app can open it without ever holding a Gmail id.
            # The email has gone out either way: failing to point at it never fails the send.
            try:
                from hushh_mcp.services.byoc_key_custody import resolve_pod_log_key
                from hushh_mcp.services.mail_source_identity import seal_source_id

                key = await asyncio.to_thread(resolve_pod_log_key)
                result["source"] = seal_source_id(
                    key=key,
                    owner_user_id=self._owner,
                    account=held.gmail_mailbox_id,
                    message_id=result["message_id"],
                )
            except Exception as error:  # noqa: BLE001
                logger.warning("pod_mail_send_source_not_sealed reason=%s", type(error).__name__)
        return result

    async def execute(
        self,
        *,
        user_id: str,
        proposal_id: str,
        require_access: RequireAccess | None = None,
        received_at: float | None = None,
        review_hash: str | None = None,
    ) -> dict[str, Any]:
        """Run one reviewed change. ``received_at`` is the monotonic time the owner's tap arrived."""
        send_by = (time.monotonic() if received_at is None else received_at) + SEND_WINDOW_S
        try:
            proposal = (
                await self._proposals().claim(
                    proposal_id=proposal_id,
                    owner_id=user_id,
                    kind=KIND,
                    **({"review_hash": review_hash} if review_hash else {}),
                )
                if user_id == self._owner
                else None
            )
        except DraftAlreadyHandled as handled:
            raise _draft_spent(handled.outcome) from None
        if not proposal:
            raise _error(
                "GMAIL_MAILBOX_PROPOSAL_UNAVAILABLE",
                "That mailbox change is no longer available. Check Gmail before preparing another change.",
            )

        if proposal["action"] == "send_email" and not proposal.get("rfc_id"):
            proposal["rfc_id"] = draft_message_id(proposal.get("draft_key") or proposal_id)

        def receipt(result: dict) -> dict:
            if result.get("status") != "sent" or not proposal.get("review_hash"):
                return {}
            return {
                "receipt": {
                    "review_hash": proposal["review_hash"],
                    "message_id": result["message_id"],
                    "source": result.get("source"),
                }
            }

        if "conversations" in proposal:
            try:
                result, threads = await self._change_conversations(proposal, require_access)
            except Exception as exc:
                await self._proposals().settle(proposal_id=proposal_id, status=_settlement(exc))
                raise
            await self._proposals().settle(
                proposal_id=proposal_id,
                status=STATUS_UNCERTAIN
                if result["unknown"]
                else "executed"
                if result["done"]
                else "failed",
                changed_threads=threads,
            )
            return result
        if "reply_fingerprint" in proposal or "reviewed_message" in proposal:
            is_trash = proposal["action"] == "trash" and "reviewed_message" in proposal
            try:
                if is_trash:
                    result = await self._trash_reviewed_message(proposal, require_access)
                else:
                    result = await self._send_scoped_reply(proposal, require_access, send_by)
            except httpx.TransportError:
                await self._proposals().settle(proposal_id=proposal_id, status=STATUS_UNCERTAIN)
                raise _unknown_outcome() from None
            except Exception as exc:
                await self._proposals().settle(proposal_id=proposal_id, status=_settlement(exc))
                raise
            await self._proposals().settle(
                proposal_id=proposal_id,
                status="failed" if is_trash and result["status"] != "executed" else "executed",
                **receipt(result),
            )
            return result
        message_ids = [str(item) for item in proposal.get("message_ids") or []]
        try:
            box = proposal.get("mailbox")
            context = None
            if box:
                if require_access is None:
                    raise changed()
                await require_access()
                bound, connection = await verified_mailbox(user_id, box)
                if proposal.get("source_mail_ref"):
                    from hushh_mcp.services.gmail_reply_source_service import (
                        open_reply_source_ref,
                        verified_reply_source,
                    )

                    ref = open_reply_source_ref(proposal["source_mail_ref"], owner_user_id=user_id)
                    source = await verified_reply_source(
                        gmail=connection, user_id=user_id, ref=ref, require_access=require_access
                    )
                    if source.thread_id != proposal["thread_id"]:
                        raise changed()
                    context = source.reply_context
            else:
                bound = await credentials.read_login(
                    self._credential, str(proposal.get("credential_id") or "")
                )
                connection = self._gmail
            token = await connection.get_modify_access_token(
                user_id=user_id, expected_google_sub=str(proposal.get("google_sub") or "")
            )
            if box:
                held_mailbox(box)
            else:
                await credentials.read_login(self._credential, bound.credential_id)
            if proposal["action"] in EMAIL_ACTIONS:
                if "envelope_sha256" in proposal and proposal["action"] in {
                    "send_draft",
                    "send_email",
                }:
                    self._verify_envelope_digest(proposal)
                terms: dict[str, Any] = {"reply_context": context}
                if box and "saved" in proposal:
                    terms = await self._saved_terms(proposal, require_access)
                reviewed = proposal.get("attachments") or []
                if reviewed:
                    terms["files"] = await self._files_to_send(proposal)
                if require_access is not None:
                    await require_access()
                if box:
                    held_mailbox(box)
                result = await self._deliver(token, proposal, send_by=send_by, **terms)
                message_id = result.pop("draft_message_id", "")
                if box and "saved" in proposal and result["status"] == "saved":
                    result["saved"] = await self._saved_names(bound, result["draft_id"], message_id)
                if result["status"] == "sent" and reviewed:
                    attachment_staging().discard(
                        owner=self._owner, ids=[str(item.get("id")) for item in reviewed]
                    )
            elif box and proposal["action"] == "delete_draft" and require_access:
                result = await self._delete_draft(token, proposal, require_access)
            else:
                outcome = (
                    await self._undo(token, message_ids, proposal)
                    if proposal["action"] == "undo"
                    else await self._apply(
                        token, str(proposal["action"]), message_ids, proposal.get("label_id")
                    )
                )
                result = {
                    "action": proposal["action"],
                    **outcome,
                }
                if outcome["status"] != "executed":
                    result["total"] = len(message_ids)
            try:
                if box:
                    held_mailbox(box)
                else:
                    await credentials.read_login(self._credential, bound.credential_id)
            except Exception:
                raise _unknown_outcome() from None
        except httpx.TransportError:
            await self._proposals().settle(proposal_id=proposal_id, status=STATUS_UNCERTAIN)
            raise _unknown_outcome() from None
        except Exception as exc:
            await self._proposals().settle(proposal_id=proposal_id, status=_settlement(exc))
            raise
        if proposal["action"] in EMAIL_ACTIONS or result["status"] == "executed":
            await self._proposals().settle(
                proposal_id=proposal_id, status="executed", **receipt(result)
            )
        if result["status"] == "executed" and proposal.get("before"):
            result.update(await self._offer_undo(proposal, message_ids))
        return result

    async def _offer_undo(self, proposal: dict[str, Any], message_ids: list[str]) -> dict[str, Any]:
        """The way back from a change that just ran, for the owner's next tap. It works once."""
        action = str(proposal["action"])
        # An email that was in Trash before this change stays there.
        message_ids = [
            i for i in message_ids if action != "trash" or "TRASH" not in proposal["before"][i]
        ]
        if not message_ids:
            return {}
        steps = undo_steps(action, proposal.get("label_id"), message_ids, proposal["before"])
        if not steps and action != "trash":
            return {}
        try:
            issued = await self._proposals().issue(
                kind=KIND,
                owner_id=self._owner,
                payload={
                    "action": "undo",
                    "message_ids": message_ids,
                    "untrash": action == "trash",
                    "steps": steps,
                    "google_sub": proposal["google_sub"],
                    "credential_id": proposal["credential_id"],
                },
            )
        except Exception as exc:  # noqa: BLE001 - the change itself is done either way
            logger.warning("gmail_mailbox.undo_not_offered error=%s", type(exc).__name__)
            return {}
        expires = datetime.fromtimestamp(issued["expires_at_ms"] / 1000, UTC).isoformat()
        return {"undo": {"proposal_id": issued["proposal_id"], "expires_at": expires}}

    async def _undo(
        self, token: str, message_ids: list[str], proposal: dict[str, Any]
    ) -> dict[str, Any]:
        started = bool(proposal["untrash"])
        if started:
            outcome = await self._apply(token, "untrash", message_ids, None)
            if outcome["status"] != "executed":
                return outcome
        headers = {"Authorization": f"Bearer {token}"}
        # HTTPX spans would otherwise record message IDs.
        with suppress_instrumentation():
            async with httpx.AsyncClient(
                transport=self._transport, timeout=15, follow_redirects=False
            ) as client:
                for step in proposal["steps"]:
                    try:
                        outcome = await self._relabel(
                            client, headers, step["ids"], step["add"], step["remove"]
                        )
                    except GmailApiError:
                        if not started:
                            raise
                        # Part of it is already back, so the whole result is not known.
                        return {"status": "outcome_unknown", "count": 0}
                    if outcome["status"] != "executed":
                        return outcome
                    started = True
        return {"status": "executed", "count": len(message_ids)}

    async def linked_calendar_token(self, *, credential_id: str, account: str) -> str:
        await credentials.read_login(self._credential, credential_id)
        token: str = await self._gmail.get_modify_access_token(
            user_id=self._owner, expected_google_sub=account
        )
        await credentials.read_login(self._credential, credential_id)
        return token

    async def send_linked_calendar_reply(
        self, *, credential_id: str, account: str, envelope: dict[str, Any]
    ) -> dict[str, Any]:
        token = await self.linked_calendar_token(credential_id=credential_id, account=account)
        return await self.deliver_thread_reply(token, envelope["draft"], envelope["reply"])

    async def deliver_thread_reply(
        self,
        token: str,
        draft: dict[str, Any],
        reply: dict[str, Any],
        *,
        files: Sequence[tuple[str, str, bytes]] = (),
        send_by: float | None = None,
        rfc_id: str | None = None,
    ) -> dict[str, Any]:
        return await self._deliver(
            token,
            {"action": "send_email", "draft": draft, "rfc_id": rfc_id},
            reply_context=GmailReplyContext(**reply),
            files=files,
            send_by=send_by,
        )

    async def _deliver(
        self,
        token: str,
        proposal: dict[str, Any],
        *,
        reply_context: GmailReplyContext | None = None,
        files: Sequence[tuple[str, str, bytes]] = (),
        send_by: float | None = None,
        draft_id: str = "",
        html: str | None = None,
        names: Mapping[str, str] | None = None,
    ) -> dict[str, Any]:
        """``draft_id`` is the Gmail draft this email replaces, or is sent from.

        ``html`` and the people's ``names`` are kept as that draft has them.
        """
        action = str(proposal["action"])
        save = action == "save_draft"
        draft = normalize_draft(proposal["draft"], needs_recipient=not save)
        if html:
            draft = replace(draft, html_body=html)
        existing = draft_id
        send_draft = action == "send_draft"
        draft_id = str(proposal.get("draft_id") or "").strip()
        if send_draft:
            if not draft_id or not _SAFE_DRAFT_ID_RE.fullmatch(draft_id):
                raise _error("GMAIL_DELIVERY_REFUSED", "Review the email again.", 422)
            path = "/drafts/send"
            payload: dict[str, Any] = {"id": draft_id}
        else:
            message = _message_for(draft, names=names, reply_context=reply_context, files=files)
            if proposal.get("rfc_id"):
                message["Message-ID"] = proposal["rfc_id"]
            raw = base64.urlsafe_b64encode(message.as_bytes()).decode("ascii")
            path = "/drafts" if save else "/messages/send"
            payload = {"message": {"raw": raw}} if save else {"raw": raw}
            if reply_context is not None:
                (payload["message"] if save else payload)["threadId"] = reply_context.thread_id
            elif not save:
                thread_id = str(proposal.get("thread_id") or "").strip()
                if thread_id and _SAFE_DRAFT_ID_RE.fullmatch(thread_id):
                    payload["threadId"] = thread_id
            if existing and save:
                path = f"/drafts/{existing}"
            elif existing:
                # Gmail sends the draft with these words and removes it, so it cannot go out twice.
                path = "/drafts/send"
                payload = {"id": existing, "message": payload}
        from opentelemetry.instrumentation.utils import suppress_instrumentation  # noqa: PLC0415

        with suppress_instrumentation():
            async with httpx.AsyncClient(
                transport=self._transport, timeout=20, follow_redirects=False
            ) as client:
                for wait in (*_WAITS, None):
                    if send_by is not None and time.monotonic() > send_by:
                        logger.warning("pod_gmail_mailbox.send_expired action=%s", action)
                        raise _SendExpired()
                    response = await client.request(
                        "PUT" if existing and save else "POST",
                        f"{_BASE}{path}",
                        headers={"Authorization": f"Bearer {token}"},
                        json=payload,
                    )
                    # Asking again is safe here only: a busy Gmail took nothing.
                    if wait is None or not gmail_busy(response):
                        break
                    await asyncio.sleep(wait)
        if gmail_busy(response):
            raise busy_error()
        if response.status_code in {401, 403}:
            raise _error(
                "GMAIL_MODIFY_PERMISSION_REQUIRED", "Reconnect Gmail with changes allowed."
            )
        if response.status_code == 413:
            # Gmail refused the size before accepting anything: nothing was sent.
            raise _error("GMAIL_ATTACHMENT_TOO_LARGE", "The attachments are too large.", 422)
        if existing and response.status_code == 404:
            raise gone()
        if response.status_code in {400, 404}:
            raise _error("GMAIL_DELIVERY_REFUSED", "Review the email again.", 422)
        if response.status_code != 200:
            raise _unknown_outcome()
        try:
            body = response.json()
        except ValueError:
            raise _unknown_outcome() from None
        identifier = body.get("id") if isinstance(body, dict) else None
        if (
            not isinstance(identifier, str)
            or not 1 <= len(identifier) <= 256
            or (
                reply_context is not None
                and (body.get("message", {}) if save else body).get("threadId")
                != reply_context.thread_id
            )
        ):
            raise _unknown_outcome()
        if save:
            return {
                "status": "saved",
                "draft_id": identifier,
                "draft_message_id": str((body.get("message") or {}).get("id") or ""),
                "action": action,
            }
        sent_at = datetime.now(UTC).isoformat().replace("+00:00", "Z")
        result: dict[str, Any] = {
            "status": "sent",
            "message_id": identifier,
            "action": action,
            "sent_at": sent_at,
            "to": ", ".join(draft.to),
            "subject": draft.subject,
        }
        if send_draft and draft_id:
            result["draft_id"] = draft_id
        return result


def pod_mailbox_actions() -> Optional[PodGmailMailboxActions]:
    """The owner-cloud or Personal Sandbox mailbox actions, or None anywhere else."""
    from hushh_mcp.services.pod_owner_cloud import (
        personal_sandbox_workspace_runtime,
        pod_owner_user_id,
    )

    if not personal_sandbox_workspace_runtime():
        return None
    return PodGmailMailboxActions(pod_owner_user_id())


__all__ = ["EMAIL_ACTIONS", "PodGmailMailboxActions", "envelope_sha256", "pod_mailbox_actions"]
