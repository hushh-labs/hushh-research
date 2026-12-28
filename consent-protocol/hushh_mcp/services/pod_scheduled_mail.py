"""One reviewed email, sent once at the time its owner approved.

Two approvals reach Gmail this way. A tracked follow-up reply carries its own terms and is
dropped when the other person already answered. Any other new email or reply is the exact draft
the owner approved in the action ledger (``pod_action_proposals``): the schedule holds only its
sealed id, and sending it is the ledger's own single-use claim, so it can never go out twice.

Files wait with either kind, sealed in the owner's storage (``mail_scheduled_files``) until the
email was sent or can no longer go out.
"""

from __future__ import annotations

import asyncio
import logging
import time
from dataclasses import asdict

import httpx
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from hushh_mcp.one_adk.request_secrets import resolve_request_secret
from hushh_mcp.services import mail_scheduled_files as scheduled_files
from hushh_mcp.services.byoc_key_custody import resolve_pod_log_key
from hushh_mcp.services.gmail_delivery_service import normalize_draft
from hushh_mcp.services.mail_attachment_staging import MAX_MESSAGE_FILES, AttachmentRefused
from hushh_mcp.services.mail_source_identity import seal_source_id
from hushh_mcp.services.pod_action_proposals import (
    STATUS_EXPIRED,
    DraftAlreadyHandled,
    pod_action_proposals,
)
from hushh_mcp.services.pod_connector_credentials import ensure_loaded, read_login
from hushh_mcp.services.pod_gmail_mailbox import KIND, PodGmailMailboxActions
from hushh_mcp.services.pod_mail_followups import Tracked, obligation_key, run_mail
from hushh_mcp.services.pod_mail_recipients import MAX_EXTRA_RECIPIENTS, recipients_hold
from hushh_mcp.services.pod_scheduled_contracts import ScheduleRefused
from hushh_mcp.services.pod_scheduled_model import resolve_scheduled_model

_logger = logging.getLogger(__name__)

CAPABILITY = "agent_email.send_followup.v1"
# An agent that was asleep at the chosen time may still send this late, never later.
LATEST_SEND_S = 3600
_DRAFT_SPENT = {
    "sent": "SCHEDULE_DRAFT_ALREADY_SENT",
    "scheduled": "SCHEDULE_DRAFT_ALREADY_SCHEDULED",
    "outcome_unknown": "SCHEDULE_OUTCOME_UNCERTAIN",
}


class ApprovedDraft(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    to: str = Field(min_length=3, max_length=320)
    subject: str = Field(max_length=998)
    body: str = Field(min_length=1, max_length=12000)
    # Exactly the recipients the owner saw and approved. The model never chose any of them.
    cc: list[str] = Field(default_factory=list, max_length=MAX_EXTRA_RECIPIENTS)
    bcc: list[str] = Field(default_factory=list, max_length=MAX_EXTRA_RECIPIENTS)


class ApprovedFile(BaseModel):
    """One file the owner reviewed with the draft, named by its digest."""

    model_config = ConfigDict(extra="forbid", strict=True)
    id: str = Field(pattern=r"^att_[A-Za-z0-9_-]{24}$")
    size: int = Field(gt=0)
    sha256: str = Field(pattern=r"^[a-f0-9]{64}$")


class MailTerms(Tracked):
    draft: ApprovedDraft
    attachments: list[ApprovedFile] = Field(default_factory=list, max_length=MAX_MESSAGE_FILES)
    address: str = Field(min_length=3, max_length=320)
    due: int = Field(gt=0)


class ApprovedSend(BaseModel):
    """An email the owner already approved in the action ledger, and when to send it."""

    model_config = ConfigDict(extra="forbid", strict=True)
    proposal: str = Field(pattern=r"^gmod_[A-Za-z0-9_-]{16,64}$")
    review_hash: str | None = Field(default=None, pattern=r"^[a-f0-9]{64}$")
    due: int = Field(gt=0)


class ScheduledMailFollowup:
    allow_run_now = False
    max_active_seconds = 150
    required_scopes = ("pod.act", "pkm.read")

    def __init__(self, grants, log, check):
        self.grants, self.log, self.check = grants, log, check

    async def _hold_approved(self, parameters):
        """Move the approved draft from its ten-minute review to one that waits for its time."""
        request = ApprovedSend.model_validate(parameters)
        now = int(time.time())
        if request.due <= now:
            raise ScheduleRefused("SCHEDULE_TIME_REFUSED")
        ledger, owner = pod_action_proposals(), self.grants.owner_id
        approved = await ledger.peek(proposal_id=request.proposal, owner_id=owner, kind=KIND)
        if not approved or approved.get("action") != "send_email":
            raise ScheduleRefused("SCHEDULE_MAIL_APPROVAL_INVALID")
        # Before the approval is used up: with files that cannot be kept, the owner can still send now.
        files = await self._keep_files(approved.get("attachments"), request.due)
        try:
            return await self._hold_claimed(request, files, now)
        except BaseException:
            await scheduled_files.drop(self.log, files)
            raise

    async def _keep_files(self, refs, due):
        """Where the reviewed files wait, or None for an email without files."""
        if not refs:
            return None
        try:
            return await scheduled_files.keep(
                self.log, owner=self.grants.owner_id, refs=refs, until=due + LATEST_SEND_S
            )
        except AttachmentRefused as refusal:
            raise ScheduleRefused(
                "SCHEDULE_MAIL_FILES_NOT_KEPT"
                if refusal.code == "GMAIL_ATTACHMENT_NOT_KEPT"
                else "SCHEDULE_MAIL_FILES_EXPIRED"
            ) from None

    async def _hold_claimed(self, request, files, now):
        ledger, owner = pod_action_proposals(), self.grants.owner_id
        # Retire the reviewed id first: the same approval can then never also be sent now.
        try:
            approved = await ledger.claim(
                proposal_id=request.proposal,
                owner_id=owner,
                kind=KIND,
                review_hash=request.review_hash,
                status=STATUS_EXPIRED,
            )
        except DraftAlreadyHandled as handled:
            raise ScheduleRefused(_DRAFT_SPENT[handled.outcome]) from None
        if approved is None:
            raise ScheduleRefused("SCHEDULE_MAIL_APPROVAL_INVALID")
        # Still the same draft: until this one is sent, cancelled or too late, no other copy can go.
        held = await ledger.issue(
            kind=KIND,
            owner_id=owner,
            payload={
                **approved,
                "draft_key": approved.get("draft_key") or request.proposal,
                "scheduled_for": request.due,
                **({"kept_files": files} if files else {}),
            },
            ttl_s=request.due + LATEST_SEND_S - now,
        )
        if held.get("unresolved"):
            raise ScheduleRefused("SCHEDULE_MAIL_APPROVAL_INVALID")
        return {
            "held": held["proposal_id"],
            "review_hash": request.review_hash,
            "due": request.due,
            **({"files": files} if files else {}),
        }

    async def release(self, terms):
        """This schedule will never send: free the draft and delete the files kept for it."""
        await self._free_draft(terms)
        await scheduled_files.drop(self.log, terms.get("files"))

    async def _free_draft(self, terms):
        """Let the owner approve the same draft again.

        ponytail: a crash before this leaves the draft blocked until its time plus an hour, never
        sent twice. Read the schedule's own state from the ledger if that wait ever matters.
        """
        if "held" not in terms:
            return
        try:
            await pod_action_proposals().claim(
                proposal_id=terms["held"],
                owner_id=self.grants.owner_id,
                kind=KIND,
                review_hash=terms["review_hash"],
                status=STATUS_EXPIRED,
            )
        except Exception as error:  # noqa: BLE001 - the schedule's own outcome already stands
            _logger.warning("scheduled_mail_not_released reason=%s", type(error).__name__)

    async def _send_approved(self, lease, terms):
        """The ledger claims the draft once, then re-checks mailbox, grant and thread itself."""
        try:
            await ensure_loaded()
            await PodGmailMailboxActions(self.grants.owner_id).execute(
                user_id=self.grants.owner_id,
                proposal_id=terms["held"],
                require_access=lease.check,
                review_hash=terms["review_hash"],
            )
        except Exception as error:
            _logger.warning("scheduled_mail_not_confirmed reason=%s", type(error).__name__)
            unclear = (
                isinstance(error, httpx.HTTPError)
                or getattr(error, "code", "") == "GMAIL_MAILBOX_OUTCOME_UNKNOWN"
            )
            if unclear:
                return "outcome_uncertain"
            await self._free_draft(terms)
            return "needs_review"
        return "completed"

    async def prepare(self, parameters):
        if "proposal" in parameters:
            return await self._hold_approved(parameters)
        request = MailTerms.model_validate(parameters)
        source, connection, held = await self.envelope(request, self.check)
        row = await read_login(connection._fetch_connection_row, user_id=self.grants.owner_id)
        if not await read_login(connection.modify_permission_granted, row):
            raise ScheduleRefused("SCHEDULE_GMAIL_MANAGE_REQUIRED")
        draft = normalize_draft(request.draft.model_dump())
        if (
            not recipients_hold(draft, source, subject=request.draft.subject)
            or request.address != connection._email
            or not draft.body.strip()
        ):
            raise ScheduleRefused("SCHEDULE_MAIL_ENVELOPE_CHANGED")
        model = await resolve_scheduled_model(
            self.log, pod_id=self.grants.authority.hushh_id, check=self.check
        )
        files = await self._keep_files(
            [item.model_dump() for item in request.attachments], request.due
        )
        return {
            # Without files the terms stay readable by an agent from before files could wait.
            "request": request.model_dump(exclude=None if files else {"attachments"}),
            "fingerprint": source.fingerprint,
            "model": model.binding.model_dump(),
            **({"files": files} if files else {}),
        }

    async def envelope(self, request, check):
        return await run_mail(
            "envelope",
            request,
            owner=self.grants.owner_id,
            check=check,
            consent_token=None,
            model_factory=None,
        )

    async def run_claimed(self, lease):
        terms = lease.claimed["terms"]
        try:
            return await self._run_claimed(lease, terms)
        finally:
            # Sent, stopped or unclear, this approval never sends again.
            await scheduled_files.drop(self.log, terms.get("files"))

    async def _run_claimed(self, lease, terms):
        row = lease.claimed
        held = "held" in terms
        due = terms["due"] if held else terms["request"]["due"]
        if row["repeat"] != "once" or row["first_run_at"] != due or row["next_run_at"] != due:
            await self._free_draft(terms)
            return "needs_review"
        if held:
            return await self._send_approved(lease, terms)
        request = MailTerms.model_validate(terms["request"])
        try:
            ready = await self._before_send(lease, request, terms)
        except Exception as error:
            # Every step before the send is a read or a check, so nothing has left the mailbox:
            # the owner can send again. Only the send itself can leave an outcome uncertain.
            # The class name is logged, never the message or any mailbox text.
            _logger.warning("mail_followup_send_not_sent reason=%s", type(error).__name__)
            return "needs_review"
        if isinstance(ready, str):
            return ready
        actions, token, envelope, held, key, files = ready
        result = await actions.deliver_thread_reply(
            token,
            request.draft.model_dump(),
            asdict(envelope.reply_context),
            **({"files": files} if files else {}),
        )
        if result["status"] != "sent":
            return "needs_review"
        sent = seal_source_id(
            key=key,
            owner_user_id=self.grants.owner_id,
            account=held.gmail_mailbox_id,
            message_id=result["message_id"],
        )

        def receipt(rows):
            active = lease._current(rows)
            active["last_run"]["sent_source"] = sent
            active["revision"] += 1
            return active

        await lease.journal.change(receipt, authorize=lease.journal.check_horizon)
        return "completed"

    async def _before_send(self, lease, request, terms):
        """Everything that must hold before the email is sent: an outcome, or the ready send."""
        model = await resolve_scheduled_model(
            self.log, pod_id=self.grants.authority.hushh_id, check=lease.check
        )
        if model.binding.model_dump() != terms["model"]:
            return "needs_review"
        with self.grants.invocation(lease).bind() as ref:
            matched = await run_mail(
                "check",
                request,
                owner=self.grants.owner_id,
                check=lease.check,
                consent_token=resolve_request_secret(ref),
                model_factory=model.build,
            )
        if matched["source"]:
            return "cancelled"
        envelope, connection, held = await self.envelope(request, lease.check)
        if (
            terms["fingerprint"] != envelope.fingerprint
            or request.address != connection._email
            or request.draft.to != envelope.recipient_email
        ):
            return "needs_review"
        actions = PodGmailMailboxActions(self.grants.owner_id, connection=connection)
        token = await connection.get_modify_access_token(
            user_id=self.grants.owner_id, expected_google_sub=held.account_subject
        )
        key = await asyncio.to_thread(resolve_pod_log_key)
        files = []
        if request.attachments:
            files = await scheduled_files.take(
                self.log,
                owner=self.grants.owner_id,
                key=terms["files"],
                refs=[item.model_dump() for item in request.attachments],
            )
        await lease.check()
        from hushh_mcp.services.pod_connector_credentials import active_mail_account

        current = active_mail_account(request.account)
        if (
            not current
            or current.status != "connected"
            or current.credential_id != held.credential_id
        ):
            return "needs_review"
        return actions, token, envelope, held, key, files

    @staticmethod
    def validate_request(request):
        if "proposal" in request.parameters:
            try:
                terms = ApprovedSend.model_validate(request.parameters)
            except ValidationError:
                raise ScheduleRefused("SCHEDULE_MAIL_APPROVAL_INVALID") from None
            identity = terms.proposal
        else:
            terms = MailTerms.model_validate(request.parameters)
            identity = obligation_key(terms.connection, terms.source, terms.quote)
        if (
            request.request_id != identity
            or request.repeat != "once"
            or request.first_run_at != terms.due
        ):
            raise ScheduleRefused("SCHEDULE_MAIL_APPROVAL_INVALID")
