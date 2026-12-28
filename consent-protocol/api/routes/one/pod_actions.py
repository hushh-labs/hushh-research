"""The owner confirms a change their own agent prepared: Calendar, Gmail, Drive.

``POST /api/one/pod/actions/{proposal_id}/confirm`` runs one prepared change, once:

* ``gcal_...`` a Calendar create, reschedule or cancel (``GoogleCalendarService``
  on the agent's own login, ``pod_google_connections``);
* ``gmod_...`` a reviewed Gmail mailbox change (``pod_gmail_mailbox``);
* ``gdrv_...`` a reviewed Drive share or trash (``pod_drive``).

Only the owner's own door opens it (``pod_owner_door``): this agent's app-role session
with scope ``pod.act`` and a held incarnation. A hub-relayed consent token is refused
with 403 ``OWNER_SESSION_REQUIRED`` even when valid, because a change the hub could
confirm is a change the hub could make. Only an agent in its owner's own cloud has
this door (404 anywhere else), and the session's owner must be the agent's owner.
The proposal is claimed in the owner's own log before anything is sent, so a second
confirmation of the same id gets 409 and nothing runs twice. Answers carry authored
codes only, never a provider body.
"""

from __future__ import annotations

import base64
import binascii
import logging
import re
import time
from typing import Annotated, Any, Awaitable, Callable, Literal, Optional, Protocol

from fastapi import APIRouter, Header, HTTPException, Request
from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StrictInt,
    TypeAdapter,
    ValidationError,
    model_validator,
)

from api.middlewares.rate_limit import limiter
from api.routes.one.pod_owner_door import admit_owner_local, owner_local_door
from hushh_mcp.services.mail_attachment_staging import MAX_MESSAGE_FILES
from hushh_mcp.services.pod_connector_credentials import read_login
from hushh_mcp.services.pod_session_authority import SCOPE_POD_ACT

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/one/pod", tags=["personal-agent"])

_PROPOSAL_ID = re.compile(r"^(?:gcal|gmod|gdrv)_[A-Za-z0-9_-]{16,64}$")


class GmailMessageSelection(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    account: str = Field(pattern=r"^[a-f0-9]{32}$")
    connection: str = Field(
        pattern=r"^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$"
    )
    source: str = Field(pattern=r"^ms1\.[A-Za-z0-9_-]{16,2044}$")


class GmailDraftSelection(GmailMessageSelection):
    """A draft to open: by the message a list showed, or by its own handle once it was opened."""

    draft: str | None = Field(default=None, pattern=r"^ms1\.[A-Za-z0-9_-]{16,2044}$")


class GmailReplySelection(GmailMessageSelection):
    reply_all: bool = False
    # The owner answers the person waiting after someone handed the conversation over to them.
    hand_over: bool = False


class MailSender(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    owner: str = Field(min_length=1, max_length=256)
    account: str = Field(pattern=r"^[a-f0-9]{32}$")
    connection: str = Field(pattern=r"^[a-f0-9-]{36}$")
    address: str = Field(min_length=3, max_length=320)


class GmailSavedDraft(BaseModel):
    """The Gmail draft the mail window was opened from. Empty when it has none yet."""

    model_config = ConfigDict(extra="forbid", strict=True)

    draft: str | None = Field(default=None, pattern=r"^ms1\.[A-Za-z0-9_-]{16,2044}$")
    source: str | None = Field(default=None, pattern=r"^ms1\.[A-Za-z0-9_-]{16,2044}$")
    # What earlier saves of this window held, when their answers were lost.
    tried: list[Annotated[str, Field(pattern=r"^[a-f0-9]{64}$")]] = Field(
        default_factory=list, max_length=5
    )

    @model_validator(mode="after")
    def _both_or_neither(self) -> GmailSavedDraft:
        if bool(self.draft) != bool(self.source):
            raise ValueError("a saved draft needs its handle and its source")
        return self


class GmailProposalRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    action: Literal["save_draft", "send_email", "trash", "delete_draft"]
    draft: dict[str, Any]
    reply: GmailReplySelection | None = None
    mailbox: MailSender | None = None
    source_mail_ref: str | None = Field(default=None, pattern=r"^rs1\.[A-Za-z0-9_-]{16,2044}$")
    # The chat draft this card shows, so a typed confirmation of it cannot send a second copy.
    draft_key: str | None = Field(default=None, pattern=r"^gmod_[A-Za-z0-9_-]{16,64}$")
    message: GmailMessageSelection | None = None
    saved: GmailSavedDraft | None = None


class GmailAttachmentUpload(BaseModel):
    """One file the owner picked for a reply. Held in the pod only until the email goes out."""

    model_config = ConfigDict(extra="forbid", strict=True)

    name: str = Field(min_length=1, max_length=255)
    mime: str = Field(default="", max_length=127)
    content: str = Field(min_length=1, max_length=4 * 1024 * 1024)


class GmailAttachmentDiscard(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    ids: list[str] = Field(min_length=1, max_length=10)


class ActionConfirmation(BaseModel):
    model_config = ConfigDict(extra="forbid")

    review_contract: StrictInt | None = Field(default=None, ge=1, le=1)
    review_hash: str | None = Field(default=None, pattern=r"^[a-f0-9]{64}$")
    account_id: str | None = Field(default=None, min_length=1, max_length=128)


class CalendarCreateProposal(BaseModel):
    """The exact terms of an owner-reviewed change, keyed to a visible Schedule row."""

    model_config = ConfigDict(extra="forbid", strict=True)

    action: Literal["create", "reschedule", "cancel"] | None = None
    account_id: str = Field(
        default="default", pattern=r"^(default|[a-f0-9]{32}|[A-Za-z0-9_-]{24})$"
    )
    title: str | None = Field(default=None, min_length=1, max_length=512)
    start_at: str | None = Field(default=None, min_length=20, max_length=40)
    end_at: str | None = Field(default=None, min_length=20, max_length=40)
    time_zone: str = Field(min_length=1, max_length=128)
    attendees: list[str] = Field(default_factory=list, max_length=50)
    add_attendees: list[str] | None = Field(default=None, max_length=50)
    remove_attendees: list[str] | None = Field(default=None, max_length=50)
    description: str = Field(default="", max_length=8000)
    location: str = Field(default="", max_length=512)
    meeting_type: Literal["google_meet", "external_link", "in_person", "phone"] = "google_meet"
    meeting_link: str = Field(default="", max_length=2048)
    event_ref: str | None = Field(default=None, pattern=r"^[a-f0-9]{64}$")
    event_date: str | None = Field(default=None, pattern=r"^\d{4}-\d{2}-\d{2}$")
    focus_block: bool = False
    insights_revision: str | None = Field(default=None, pattern=r"^[a-f0-9]{64}$")
    insights_action: Literal["agenda", "shorten", "undo"] | None = None
    cancel_reason: str | None = Field(default=None, min_length=1, max_length=240)

    @model_validator(mode="after")
    def exact_terms(self) -> CalendarCreateProposal:
        if self.insights_action:
            valid = bool(
                self.action == "reschedule"
                and self.event_ref
                and self.event_date
                and self.insights_revision
                and (
                    self.insights_action == "agenda"
                    and self.description
                    or self.insights_action != "agenda"
                    and self.start_at
                    and self.end_at
                )
            )
        elif self.action == "cancel":
            valid = bool(self.event_ref and self.event_date and self.cancel_reason)
        elif self.action == "reschedule":
            # A move names both times. An edit that keeps the time names neither, only what changed.
            timed = bool(self.start_at and self.end_at)
            edited = not (self.start_at or self.end_at) and bool(
                self.model_fields_set
                & {
                    "title",
                    "description",
                    "location",
                    "attendees",
                    "add_attendees",
                    "remove_attendees",
                }
            )
            valid = bool(self.event_ref and self.event_date and (timed or edited))
        else:
            valid = bool(self.title and self.start_at and self.end_at and not self.event_ref)
        if not valid or (self.action is None and self.account_id != "default"):
            raise ValueError("Calendar review terms are incomplete")
        return self


async def _calendar_terms(payload: CalendarCreateProposal, calendar: Any, owner: str) -> dict:
    from datetime import datetime
    from zoneinfo import ZoneInfo

    from api.routes.one.pod_calendar_schedule import _event
    from hushh_mcp.services.calendar_schedule_service import CalendarScheduleService
    from hushh_mcp.services.google_calendar_booking import checked_accounts

    action = payload.action or "create"
    terms = payload.model_dump(
        exclude_none=True,
        exclude={"action", "event_ref", "event_date", "insights_action", "insights_revision"},
    )
    if action == "create":
        terms["send_updates"] = bool(payload.attendees)
    else:
        held = await read_login(calendar.connections.require_current)
        snapshot = await CalendarScheduleService(calendar=calendar).today(
            user_id=owner,
            date=payload.event_date,
            time_zone=payload.time_zone,
        )
        item = next(
            (
                event
                for event in snapshot["events"]
                if _event(event, owner, held.account_subject)["id"] == payload.event_ref
            ),
            None,
        )
        if not item:
            raise _refused(404, "CALENDAR_EVENT_NOT_FOUND")
        if (item.get("organizer") or {}).get("self") is not True:
            raise _refused(409, "CALENDAR_EVENT_NOT_MANAGEABLE")
        # An edit changes only what the owner sent: an unnamed field stays as Calendar has it.
        edited = {
            name: getattr(payload, name)
            for name in (
                "title",
                "description",
                "location",
                "attendees",
                "add_attendees",
                "remove_attendees",
            )
            if name in payload.model_fields_set and getattr(payload, name) is not None
        }
        terms = {
            "account_id": payload.account_id,
            "event_id": item["id"],
            "calendar_id": item["calendar_id"],
            "time_zone": payload.time_zone,
            "send_updates": True,
            **(
                {"cancel_reason": payload.cancel_reason}
                if action == "cancel"
                else {
                    **(
                        {"start_at": payload.start_at, "end_at": payload.end_at}
                        if payload.start_at
                        else {}
                    ),
                    **edited,
                }
            ),
        }
    # A time is checked against the owner's calendars. Changing only the words needs no such check.
    if payload.action and action != "cancel" and (action == "create" or payload.start_at):
        try:
            start = datetime.fromisoformat(payload.start_at or "")
            if start.tzinfo is None:
                raise ValueError
            local_date = start.astimezone(ZoneInfo(payload.time_zone)).date().isoformat()
        except (ValueError, KeyError):
            raise _refused(422, "CALENDAR_PROPOSAL_INVALID") from None
        terms.update(
            booking_source="board",
            named_conflicts=True,
            selected_date=local_date,
            checked_account_ids=await checked_accounts(calendar, owner),
        )
    return terms

    @model_validator(mode="after")
    def complete_review(self) -> CalendarCreateProposal:
        if self.action == "create":
            if (
                not (self.title and self.start_at and self.end_at)
                or self.event_ref
                or self.insights_action
            ):
                raise ValueError("Calendar creation terms are incomplete")
        elif not (self.event_ref and self.date and self.insights_action and self.insights_revision):
            raise ValueError("Calendar update terms are incomplete")
        return self


class CalendarOutcomeWrite(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    action: Literal["outcome"]
    account_id: str = Field(pattern=r"^(default|[a-f0-9]{32}|[A-Za-z0-9_-]{24})$")
    event_ref: str = Field(pattern=r"^[a-f0-9]{64}$")
    date: str = Field(pattern=r"^\d{4}-\d{2}-\d{2}$")
    time_zone: str = Field(min_length=1, max_length=128)
    outcome: str = Field(min_length=1, max_length=320)


_calendar_action_body: TypeAdapter[CalendarCreateProposal | CalendarOutcomeWrite] = TypeAdapter(
    CalendarCreateProposal | CalendarOutcomeWrite
)


async def _write_calendar_outcome(payload: CalendarOutcomeWrite, **door: Any) -> dict[str, str]:
    from api.routes.one.pod_todo_sources import _key
    from hushh_mcp.services.calendar_insights_activity import save_meeting_outcome
    from hushh_mcp.services.calendar_insights_service import CalendarInsightsService
    from hushh_mcp.services.calendar_schedule_service import CalendarScheduleService
    from hushh_mcp.services.pod_connector_credentials import ensure_loaded
    from hushh_mcp.services.pod_google_connections import pod_calendar_service
    from hushh_mcp.services.pod_owner_cloud import pod_owner_user_id

    claims = await admit_owner_local(**door, scope=SCOPE_POD_ACT)
    owner = str(claims.get("user_id") or "")
    if not owner or owner != pod_owner_user_id():
        raise _refused(403, "OWNER_MISMATCH")
    await ensure_loaded()
    calendar = pod_calendar_service(payload.account_id)
    if calendar is None:
        raise _refused(503, "OWNER_GOOGLE_READ_UNAVAILABLE")
    try:
        subject = (await read_login(calendar.connections.require_current)).account_subject
        result: dict[str, str] = await save_meeting_outcome(
            CalendarInsightsService(
                CalendarScheduleService(calendar=calendar), account_id=payload.account_id
            ),
            owner=owner,
            day=payload.date,
            zone=payload.time_zone,
            text=payload.outcome,
            matches=lambda event: (
                bool(event.get("id") and event.get("calendar_id"))
                and _key(owner, subject, f"{event['calendar_id']}:{event['id']}")
                == payload.event_ref
            ),
        )
        return result
    except Exception as exc:
        raise _explain(exc) from None


class _GmailProposalPort(Protocol):
    async def propose_email(
        self,
        *,
        user_id: str,
        action: str,
        draft_payload: dict[str, Any],
        require_access: Callable[[], Awaitable[dict[str, Any]]],
        draft_key: str | None = None,
    ) -> dict[str, Any]: ...


async def _require_reply_runtime() -> None:
    from hushh_mcp.services.pod_session_authority import PodSessionRefused, active_session_authority

    authority = active_session_authority()
    if authority is None:
        raise _refused(503, "PRIVATE_MAIL_RUNTIME_UNAVAILABLE")
    try:
        await authority.require_held()
    except PodSessionRefused as exc:
        raise _refused(exc.status, exc.code) from None


async def run_gmail_proposal(
    payload: GmailProposalRequest,
    *,
    consent_token: str,
    verifier: Any = None,
    session: Optional[dict] = None,
    mailbox: _GmailProposalPort | None = None,
) -> dict:
    """Keep exact email terms in the owner's log; preparation sends nothing."""
    from hushh_mcp.services.pod_gmail_mailbox import PodGmailMailboxActions
    from hushh_mcp.services.pod_owner_cloud import (
        personal_sandbox_workspace_runtime,
        pod_owner_user_id,
    )

    if not personal_sandbox_workspace_runtime():
        raise HTTPException(404, detail="not found")

    async def require_access() -> dict:
        claims = await admit_owner_local(
            consent_token, verifier=verifier, session=session, scope=SCOPE_POD_ACT
        )
        if not claims.get("user_id") or claims["user_id"] != pod_owner_user_id():
            raise _refused(403, "OWNER_MISMATCH")
        return claims

    owner = str((await require_access())["user_id"])
    service: _GmailProposalPort = mailbox if mailbox is not None else PodGmailMailboxActions(owner)
    try:
        if payload.action == "delete_draft":
            if not payload.mailbox or not payload.saved or not payload.saved.draft:
                raise _refused(422, "GMAIL_DELIVERY_INVALID")
            if payload.model_fields_set - {"action", "draft", "mailbox", "saved"} or payload.draft:
                raise _refused(422, "GMAIL_DELIVERY_INVALID")

            async def require_deletion_access() -> None:
                await _require_reply_runtime()
                await require_access()

            await _require_reply_runtime()
            deletion: dict[str, Any] = await PodGmailMailboxActions(owner).propose_draft_deletion(
                mailbox=payload.mailbox.model_dump(),
                saved=payload.saved.model_dump(exclude_none=True),
                require_access=require_deletion_access,
            )
            return deletion
        if payload.mailbox or payload.source_mail_ref:
            if (
                mailbox is not None
                or payload.action not in {"save_draft", "send_email"}
                or payload.message
            ):
                raise _refused(422, "GMAIL_DELIVERY_INVALID")
            await _require_reply_runtime()
            if payload.reply and (
                payload.source_mail_ref
                or not payload.mailbox
                or (payload.reply.account, payload.reply.connection)
                != (payload.mailbox.account, payload.mailbox.connection)
            ):
                raise _refused(422, "GMAIL_DELIVERY_INVALID")
            if payload.saved:

                async def require_draft_access() -> None:
                    await _require_reply_runtime()
                    await require_access()

                if not payload.mailbox or payload.draft_key or payload.source_mail_ref:
                    raise _refused(422, "GMAIL_DELIVERY_INVALID")
                if payload.saved.draft and payload.reply:
                    raise _refused(422, "GMAIL_DELIVERY_INVALID")
                saved_proposal: dict[str, Any] = await PodGmailMailboxActions(
                    owner
                ).propose_saved_draft(
                    action=payload.action,
                    draft_payload=payload.draft,
                    mailbox=payload.mailbox.model_dump(),
                    saved=payload.saved.model_dump(exclude_none=True),
                    reply=payload.reply,
                    require_access=require_draft_access,
                )
                return saved_proposal
            if not payload.reply:
                email_proposal: dict[str, Any] = await PodGmailMailboxActions(owner).propose_email(
                    user_id=owner,
                    action=payload.action,
                    draft_payload=payload.draft,
                    require_access=require_access,
                    mailbox=payload.mailbox.model_dump() if payload.mailbox else None,
                    source_mail_ref=payload.source_mail_ref,
                    draft_key=payload.draft_key,
                )
                return email_proposal
        if payload.action == "trash":
            if (
                mailbox is not None
                or payload.message is None
                or payload.reply is not None
                or payload.draft
            ):
                raise _refused(422, "GMAIL_DELIVERY_INVALID")

            async def require_message_access() -> None:
                await _require_reply_runtime()
                await require_access()

            trash_proposal: dict[str, Any] = await PodGmailMailboxActions(
                owner
            ).propose_message_trash(
                selection=payload.message, require_access=require_message_access
            )
            return trash_proposal
        if payload.message is not None:
            raise _refused(422, "GMAIL_DELIVERY_INVALID")
        if payload.reply is not None:
            if (
                mailbox is not None
                or payload.action != "send_email"
                or "body" not in payload.draft
                or not set(payload.draft) <= {"body", "cc", "bcc", "attachments"}
            ):
                raise _refused(422, "GMAIL_DELIVERY_INVALID")
            files = payload.draft.get("attachments", [])
            if not isinstance(files, list) or len(files) > MAX_MESSAGE_FILES:
                raise _refused(422, "GMAIL_ATTACHMENT_INVALID")
            body = payload.draft["body"]
            if not isinstance(body, str) or len(body) > 12000:
                raise _refused(422, "GMAIL_DELIVERY_INVALID")
            extras: dict[str, list[str]] = {}
            for field in ("cc", "bcc"):
                value = payload.draft.get(field, [])
                if (
                    not isinstance(value, list)
                    or len(value) > 20
                    or any(not isinstance(item, str) or not 3 <= len(item) <= 320 for item in value)
                ):
                    raise _refused(422, "GMAIL_DELIVERY_INVALID")
                extras[field] = value

            async def require_reply_access() -> None:
                await _require_reply_runtime()
                await require_access()

            proposal: dict[str, Any] = await PodGmailMailboxActions(owner).propose_thread_reply(
                selection=payload.reply,
                body=body,
                cc=extras["cc"],
                bcc=extras["bcc"],
                attachments=files,
                mailbox=payload.mailbox.model_dump() if payload.mailbox else None,
                require_access=require_reply_access,
            )
            return proposal
        return await service.propose_email(
            user_id=owner,
            action=payload.action,
            draft_payload=payload.draft,
            require_access=require_access,
            **({"draft_key": payload.draft_key} if payload.draft_key else {}),
        )
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001 - no provider or email content in failures
        raise _explain(exc) from None


@router.post("/actions/gmail/proposals")
@limiter.limit("30/minute")
async def pod_gmail_proposal_route(
    request: Request,
    x_consent_token: Optional[str] = Header(default=None, alias="X-Consent-Token"),
    authorization: Optional[str] = Header(default=None),
) -> dict:
    from hushh_mcp.services.pod_owner_cloud import personal_sandbox_workspace_runtime

    if not personal_sandbox_workspace_runtime():
        raise HTTPException(404, detail="not found")
    # Settle authority before reading content. Explicit byte bound before JSON parsing.
    door = await owner_local_door(x_consent_token, authorization, scope=SCOPE_POD_ACT, held=True)
    await admit_owner_local(**door, scope=SCOPE_POD_ACT)
    raw = bytearray()
    async for chunk in request.stream():
        if len(raw) + len(chunk) > 256 * 1024:
            raise _refused(413, "GMAIL_DRAFT_TOO_LARGE")
        raw.extend(chunk)
    try:
        payload = GmailProposalRequest.model_validate_json(raw)
    except ValidationError:
        raise _refused(422, "GMAIL_DELIVERY_INVALID") from None
    return await run_gmail_proposal(payload, **door)


@router.post("/actions/gmail/mailbox")
async def pod_gmail_mailbox_route(
    request: Request,
    x_consent_token: Optional[str] = Header(default=None, alias="X-Consent-Token"),
    authorization: Optional[str] = Header(default=None),
) -> dict[str, Any]:
    """Prepare one reversible change to 1 to 50 conversations: the owner's tap in the Inbox.

    Nothing changes in Gmail here. The single-use confirmation applies it.
    """
    from hushh_mcp.services.gmail_metadata_reader import GmailMetadataError
    from hushh_mcp.services.pod_gmail_mailbox import PodGmailMailboxActions
    from hushh_mcp.services.pod_mail_followups import ConversationChange

    owner = await _admit_acting_owner(x_consent_token, authorization)

    async def require_access() -> None:
        await _require_reply_runtime()
        if await _admit_acting_owner(x_consent_token, authorization) != owner:
            raise _refused(403, "OWNER_MISMATCH")

    raw = await _bounded_body(request, 128 * 1024, "GMAIL_MAILBOX_INVALID")
    try:
        change = ConversationChange.model_validate_json(raw)
    except ValidationError:
        raise _refused(422, "GMAIL_MAILBOX_INVALID") from None
    try:
        prepared: dict[str, Any] = await PodGmailMailboxActions(owner).propose_conversations(
            change=change, require_access=require_access
        )
        return prepared
    except HTTPException:
        raise
    except GmailMetadataError as exc:
        # Nothing was changed: only reading which conversations these are can fail here.
        if exc.code in {"connect_required", "reconnect_required", "connection_changed"}:
            raise _refused(409, "MAIL_" + exc.code.upper()) from None
        raise _refused(503, "GMAIL_MAILBOX_UNAVAILABLE") from None
    except Exception as exc:  # noqa: BLE001 - no provider or email content in failures
        raise _explain(exc) from None


async def _admit_acting_owner(x_consent_token: Optional[str], authorization: Optional[str]) -> str:
    from hushh_mcp.services.pod_owner_cloud import (
        personal_sandbox_workspace_runtime,
        pod_owner_user_id,
    )

    if not personal_sandbox_workspace_runtime():
        raise HTTPException(404, detail="not found")
    door = await owner_local_door(x_consent_token, authorization, scope=SCOPE_POD_ACT, held=True)
    claims = await admit_owner_local(**door, scope=SCOPE_POD_ACT)
    owner = str(claims.get("user_id") or "")
    if not owner or owner != pod_owner_user_id():
        raise _refused(403, "OWNER_MISMATCH")
    return owner


async def _bounded_body(request: Request, limit: int, code: str) -> bytes:
    raw = bytearray()
    async for chunk in request.stream():
        if len(raw) + len(chunk) > limit:
            raise _refused(413, code)
        raw.extend(chunk)
    return bytes(raw)


@router.post("/actions/gmail/draft")
async def pod_gmail_draft_route(
    request: Request,
    x_consent_token: Optional[str] = Header(default=None, alias="X-Consent-Token"),
    authorization: Optional[str] = Header(default=None),
) -> dict[str, Any]:
    """One Gmail draft for the owner's mail window. Its files stay in this pod's memory."""
    from hushh_mcp.services.pod_gmail_mailbox import PodGmailMailboxActions

    owner = await _admit_acting_owner(x_consent_token, authorization)

    async def require_access() -> None:
        await _require_reply_runtime()
        if await _admit_acting_owner(x_consent_token, authorization) != owner:
            raise _refused(403, "OWNER_MISMATCH")

    raw = await _bounded_body(request, 8192, "GMAIL_DELIVERY_INVALID")
    try:
        selection = GmailDraftSelection.model_validate_json(raw)
    except ValidationError:
        raise _refused(422, "GMAIL_DELIVERY_INVALID") from None
    try:
        opened: dict[str, Any] = await PodGmailMailboxActions(owner).open_saved_draft(
            selection=selection, require_access=require_access
        )
        return opened
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001 - no provider or email content in failures
        raise _explain(exc) from None


@router.post("/actions/gmail/attachments")
async def pod_gmail_attachment_route(
    request: Request,
    x_consent_token: Optional[str] = Header(default=None, alias="X-Consent-Token"),
    authorization: Optional[str] = Header(default=None),
) -> dict:
    """Hold one file for a reply in this pod's memory. Nothing is stored anywhere else."""
    from hushh_mcp.services.mail_attachment_staging import (
        MAX_FILE_BYTES,
        AttachmentRefused,
        attachment_staging,
    )

    owner = await _admit_acting_owner(x_consent_token, authorization)
    # The file travels as base64 inside a JSON body, so the cap is the encoded size plus the frame.
    raw = await _bounded_body(request, MAX_FILE_BYTES * 4 // 3 + 4096, "GMAIL_ATTACHMENT_TOO_LARGE")
    try:
        upload = GmailAttachmentUpload.model_validate_json(raw)
        content = base64.b64decode(upload.content, validate=True)
    except (ValidationError, binascii.Error, ValueError):
        raise _refused(422, "GMAIL_ATTACHMENT_INVALID") from None
    try:
        staged = attachment_staging().stage(
            owner=owner, name=upload.name, declared_mime=upload.mime, content=content
        )
    except AttachmentRefused as refusal:
        raise _refused(refusal.status, refusal.code) from None
    return {"attachment": staged.public()}


@router.post("/actions/gmail/attachments/discard")
async def pod_gmail_attachment_discard_route(
    request: Request,
    x_consent_token: Optional[str] = Header(default=None, alias="X-Consent-Token"),
    authorization: Optional[str] = Header(default=None),
) -> dict:
    """Let go of files the owner removed or no longer needs. Unknown ids are not an error."""
    from hushh_mcp.services.mail_attachment_staging import attachment_staging

    owner = await _admit_acting_owner(x_consent_token, authorization)
    raw = await _bounded_body(request, 4096, "GMAIL_ATTACHMENT_INVALID")
    try:
        payload = GmailAttachmentDiscard.model_validate_json(raw)
    except ValidationError:
        raise _refused(422, "GMAIL_ATTACHMENT_INVALID") from None
    return {"discarded": attachment_staging().discard(owner=owner, ids=payload.ids)}


async def _calendar_insights_terms(
    payload: CalendarCreateProposal, calendar: Any, owner: str
) -> dict[str, Any]:

    from api.routes.one.pod_todo_sources import _key
    from hushh_mcp.services.calendar_insights_service import CalendarInsightsService
    from hushh_mcp.services.calendar_schedule_service import CalendarScheduleService, day_window

    if payload.event_date is None:
        raise _refused(422, "CALENDAR_PROPOSAL_INVALID")
    subject = (await read_login(calendar.connections.require_current)).account_subject
    service = CalendarInsightsService(
        CalendarScheduleService(calendar=calendar), account_id=payload.account_id
    )
    start, end = day_window(payload.event_date, payload.time_zone)
    events, _ = await service.events(user_id=owner, start=start, end=end, canonical_primary=True)
    for event in events:
        event_id, calendar_id = event.get("id"), event.get("calendar_id")
        if (
            event_id
            and calendar_id
            and _key(owner, subject, f"{calendar_id}:{event_id}") == payload.event_ref
        ):
            return {
                **payload.model_dump(
                    include={
                        "account_id",
                        "time_zone",
                        "start_at",
                        "end_at",
                        "insights_action",
                        "insights_revision",
                    },
                    exclude_none=True,
                ),
                **(
                    {"description": payload.description}
                    if payload.insights_action == "agenda"
                    else {}
                ),
                "event_id": event_id,
                "calendar_id": calendar_id,
                "send_updates": True,
            }
    raise _refused(404, "CALENDAR_EVENT_NOT_FOUND")


async def run_calendar_proposal(
    payload: CalendarCreateProposal,
    *,
    consent_token: str,
    verifier: Any = None,
    session: Optional[dict] = None,
    calendar: Any = None,
) -> dict:
    """Prepare one Calendar create for the owner to confirm. Preparation writes nothing.

    The agent's own Google login rechecks every checked calendar for the exact interval and
    returns the live overlaps, so a newly occupied slot is reported before the owner confirms
    and again at confirmation. Confirmation is the existing one-time `gcal_` door.
    """
    from hushh_mcp.services.pod_owner_cloud import (
        personal_sandbox_workspace_runtime,
        pod_owner_user_id,
    )

    if not personal_sandbox_workspace_runtime():
        raise HTTPException(404, detail="not found")
    claims = await admit_owner_local(
        consent_token, verifier=verifier, session=session, scope=SCOPE_POD_ACT
    )
    if not claims.get("user_id") or claims["user_id"] != pod_owner_user_id():
        raise _refused(403, "OWNER_MISMATCH")
    owner = str(claims["user_id"])
    try:
        if calendar is None:
            from hushh_mcp.services.pod_google_connections import pod_calendar_service

            calendar = pod_calendar_service(payload.account_id)
        if calendar is None:
            raise _refused(503, "OWNER_GOOGLE_READ_UNAVAILABLE")
        if payload.action:
            from hushh_mcp.services.pod_connector_credentials import ensure_loaded

            await ensure_loaded()
            await read_login(calendar.connections.require_current)
        binding = (
            await calendar.connections.read_grant_binding(user_id=owner, service="calendar")
            if payload.insights_action
            else None
        )
        if payload.insights_action and binding is None:
            raise _refused(409, "CALENDAR_ACTION_REFUSED")
        terms = (
            await _calendar_insights_terms(payload, calendar, owner)
            if payload.insights_action
            else await _calendar_terms(payload, calendar, owner)
        )
        proposal = await calendar.propose(
            user_id=owner,
            action=payload.action or "create",
            payload=terms,
            **({"expected_binding": binding} if binding else {}),
        )
        plan = proposal["plan"]
        overlaps = [
            {
                "start_at": str((item.get("start") or {}).get("dateTime") or ""),
                "end_at": str((item.get("end") or {}).get("dateTime") or ""),
            }
            for item in plan.get("conflicts") or []
            if isinstance(item, dict)
        ]
        if payload.action:
            overlaps = [
                {
                    key: item[key]
                    for key in ("account_id", "account_email", "start_at", "end_at", "title")
                    if key in item
                }
                for item in plan.get("board_conflicts", [])[:20]
            ]
        return {
            "proposal_id": proposal["proposal_id"],
            "expires_at": proposal["expires_at"],
            "confirmation_required": True,
            **({"review_contract": 1} if plan.get("review_contract") in {1, 2} else {}),
            "plan": {
                "account_id": plan.get("account_id") or "default",
                "title": plan.get("title") or (plan.get("current_event") or {}).get("title"),
                "start_at": plan.get("start_at"),
                "end_at": plan.get("end_at"),
                "time_zone": plan.get("time_zone"),
                "attendees": plan.get("attendees") or [],
                "description": plan.get("description") or "",
                "location": plan.get("location") or "",
                "meeting_type": payload.meeting_type,
                "meeting_link": payload.meeting_link,
            },
            "overlaps": overlaps,
            "alternatives": plan.get("alternatives", []),
        }
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001 - no provider content in failures
        raise _explain(exc) from None


@router.post("/actions/calendar/proposals")
@limiter.limit("30/minute")
async def pod_calendar_proposal_route(
    request: Request,
    x_consent_token: Optional[str] = Header(default=None, alias="X-Consent-Token"),
    authorization: Optional[str] = Header(default=None),
) -> dict:
    from hushh_mcp.services.pod_owner_cloud import personal_sandbox_workspace_runtime

    if not personal_sandbox_workspace_runtime():
        raise HTTPException(404, detail="not found")
    door = await owner_local_door(x_consent_token, authorization, scope=SCOPE_POD_ACT, held=True)
    await admit_owner_local(**door, scope=SCOPE_POD_ACT)
    raw = bytearray()
    async for chunk in request.stream():
        if len(raw) + len(chunk) > 64 * 1024:
            raise _refused(413, "CALENDAR_PROPOSAL_TOO_LARGE")
        raw.extend(chunk)
    try:
        payload = _calendar_action_body.validate_json(raw)
    except ValidationError:
        raise _refused(422, "CALENDAR_PROPOSAL_INVALID") from None
    if isinstance(payload, CalendarOutcomeWrite):
        return await _write_calendar_outcome(payload, **door)
    return await run_calendar_proposal(payload, **door)


def _refused(status: int, code: str) -> HTTPException:
    return HTTPException(status_code=status, detail={"code": code})


async def _run(
    kind: str,
    owner: str,
    proposal_id: str,
    ports: dict[str, Any],
    client_review_contract: int | None = None,
    require_access: Callable[[], Awaitable[None]] | None = None,
    account_id: str | None = None,
    received_at: float | None = None,
    review_hash: str | None = None,
) -> Any:
    if kind == "calendar":
        from hushh_mcp.services.pod_google_connections import pod_calendar_service

        calendar = ports.get("calendar") or (
            pod_calendar_service(account_id)
            if account_id and account_id != "default"
            else pod_calendar_service()
        )
        return await calendar.execute(
            user_id=owner,
            proposal_id=proposal_id,
            **({"account_id": account_id} if account_id is not None else {}),
            **(
                {"client_review_contract": client_review_contract}
                if client_review_contract is not None
                else {}
            ),
        )
    if kind == "gmail_mailbox":
        from hushh_mcp.services.pod_gmail_mailbox import PodGmailMailboxActions

        if mailbox := ports.get("mailbox"):
            return await mailbox.execute(user_id=owner, proposal_id=proposal_id)
        return await PodGmailMailboxActions(owner).execute(
            user_id=owner,
            proposal_id=proposal_id,
            require_access=require_access,
            received_at=received_at,
            review_hash=review_hash,
        )
    from hushh_mcp.services.pod_drive import execute_drive_review

    return await execute_drive_review(
        owner_id=owner, proposal_id=proposal_id, transport=ports.get("drive")
    )


def _explain(exc: Exception) -> HTTPException:
    """One authored status and code per failure. Nothing from a provider rides along."""
    from hushh_mcp.services.external_connector_google_oauth import DriveOAuthError
    from hushh_mcp.services.gmail_delivery_service import GmailDeliveryError
    from hushh_mcp.services.gmail_receipts_service import GmailApiError
    from hushh_mcp.services.google_connection_service import GoogleConnectionError
    from hushh_mcp.services.google_drive_write_adapter import DriveWriteError
    from hushh_mcp.services.pod_action_proposals import ProposalStoreUnavailable

    if isinstance(exc, ProposalStoreUnavailable):
        return _refused(503, "ACTION_STORE_UNAVAILABLE")
    if isinstance(exc, GoogleConnectionError):
        status = exc.status_code if exc.status_code in {401, 403, 404, 409, 422} else 502
        if status == 409 and exc.reason_code in {
            "calendar_accounts_changed",
            "calendar_availability_changed",
            "calendar_selection_changed",
            "calendar_review_version_required",
            "calendar_cancelled_requires_review",
            "calendar_diverged_requires_review",
            "calendar_undo_out_of_date",
        }:
            return _refused(status, exc.reason_code)
        return _refused(status, "CALENDAR_ACTION_REFUSED" if status != 502 else "PROVIDER_FAILED")
    if isinstance(exc, GmailDeliveryError):
        return _refused(422, str(exc.code))
    if isinstance(exc, GmailApiError):
        status = exc.status_code if exc.status_code in {401, 403, 409, 422} else 502
        return _refused(status, str(exc.code or "GMAIL_ACTION_REFUSED"))
    if isinstance(exc, DriveWriteError):
        if exc.outcome_unknown:
            return _refused(502, "DRIVE_OUTCOME_UNKNOWN")
        return _refused(409, "DRIVE_ACTION_REFUSED")
    if isinstance(exc, DriveOAuthError):
        status = exc.status_code if exc.status_code in {401, 403, 409} else 502
        return _refused(status, "DRIVE_ACTION_REFUSED")
    return _refused(502, "ACTION_FAILED")


async def run_action_confirm(
    proposal_id: str,
    *,
    consent_token: str,
    verifier: Any = None,
    session: Optional[dict] = None,
    ports: Optional[dict[str, Any]] = None,
    client_review_contract: int | None = None,
    account_id: str | None = None,
    received_at: float | None = None,
    review_hash: str | None = None,
) -> dict:
    """Admit the owner's own session, then claim and run the one prepared change."""
    from hushh_mcp.services.pod_action_proposals import kind_of
    from hushh_mcp.services.pod_owner_cloud import (
        personal_sandbox_workspace_runtime,
        pod_owner_user_id,
    )

    if (
        not personal_sandbox_workspace_runtime()
    ):  # before admission: no other pod reveals the door exists
        raise HTTPException(status_code=404, detail="not found")
    claims = await admit_owner_local(
        consent_token, verifier=verifier, session=session, scope=SCOPE_POD_ACT
    )
    owner = str(claims.get("user_id") or "")
    if not owner or owner != pod_owner_user_id():
        raise _refused(403, "OWNER_MISMATCH")
    kind = kind_of(proposal_id) if _PROPOSAL_ID.fullmatch(proposal_id or "") else None
    if kind is None:
        raise _refused(404, "ACTION_UNKNOWN")

    async def require_access() -> None:
        await _require_reply_runtime()
        current = await admit_owner_local(
            consent_token,
            verifier=verifier,
            session=session,
            scope=SCOPE_POD_ACT,
        )
        if current.get("user_id") != owner:
            raise _refused(403, "OWNER_MISMATCH")

    try:
        result = await _run(
            kind,
            owner,
            proposal_id,
            ports or {},
            client_review_contract,
            require_access,
            account_id,
            received_at,
            review_hash,
        )
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001 - every failure becomes one authored answer
        refused = _explain(exc)
        logger.info("pod_actions.refused kind=%s code=%s", kind, refused.detail)
        raise refused from None
    logger.info("pod_actions.confirmed kind=%s", kind)
    if kind == "calendar":
        _name_created_event(owner, result, ports or {})
    return {"proposalId": proposal_id, "kind": kind, "result": result}


def _name_created_event(owner: str, result: Any, ports: dict[str, Any]) -> None:
    """Give a created event the same keyed ``event_ref`` the day reads carry for it.

    The owner's session can then recognise its own booking on a later read, for example to
    remember which task a Focus block was for, without the provider event id being keyed here.
    A failure leaves the result as it was: the booking itself already happened.
    """
    event = result.get("event") if isinstance(result, dict) else None
    if not isinstance(event, dict) or not isinstance(event.get("id"), str):
        return
    try:
        from api.routes.one.pod_todo_sources import _key
        from hushh_mcp.services.pod_google_connections import pod_calendar_service

        calendar = ports.get("calendar") or pod_calendar_service(
            result.get("account_id") or "default"
        )
        held = calendar.connections.require_current()
        event["event_ref"] = _key(owner, held.account_subject, f"event:{event['id']}")
    except Exception:  # noqa: BLE001 - naming the event is a convenience, never a reason to fail
        logger.info("pod_actions.event_ref_unavailable")


class _EmailSendStatusPort(Protocol):
    async def email_send_status(
        self, *, proposal_id: str, owner_id: str
    ) -> dict[str, Any] | None: ...

    async def calendar_reply_status(
        self, *, proposal_id: str, owner_id: str
    ) -> dict[str, Any] | None: ...


async def run_email_send_status(
    proposal_id: str,
    *,
    consent_token: str,
    verifier: Any = None,
    session: Optional[dict] = None,
    store: _EmailSendStatusPort | None = None,
) -> dict:
    """Read this owner's existing send receipt; never infer safe redispatch."""
    from hushh_mcp.services.pod_action_proposals import pod_action_proposals
    from hushh_mcp.services.pod_owner_cloud import (
        personal_sandbox_workspace_runtime,
        pod_owner_user_id,
    )

    if not personal_sandbox_workspace_runtime():
        raise HTTPException(404, detail="not found")
    claims = await admit_owner_local(
        consent_token, verifier=verifier, session=session, scope=SCOPE_POD_ACT
    )
    owner = str(claims.get("user_id") or "")
    if not owner or owner != pod_owner_user_id():
        raise _refused(403, "OWNER_MISMATCH")
    if not re.fullmatch(r"(?:gmod|gcal)_[A-Za-z0-9_-]{16,64}", proposal_id or ""):
        raise _refused(404, "ACTION_UNKNOWN")
    try:
        reader = store if store is not None else pod_action_proposals()
        read = (
            reader.calendar_reply_status
            if proposal_id.startswith("gcal_")
            else reader.email_send_status
        )
        result = await read(proposal_id=proposal_id, owner_id=owner)
        if (
            store is None
            and result
            and result.get("state") == "outcome_unknown"
            and proposal_id.startswith("gmod_")
        ):
            from hushh_mcp.services.pod_mail_delivery import sent_copy

            async def current() -> None:
                active = await admit_owner_local(
                    consent_token, verifier=verifier, session=session, scope=SCOPE_POD_ACT
                )
                if active.get("user_id") != owner:
                    raise _refused(403, "OWNER_MISMATCH")

            ledger = pod_action_proposals()
            pending = await ledger.unresolved_mail(proposal_id=proposal_id, owner_id=owner)
            if pending:
                try:
                    receipt = await sent_copy(owner, pending, current)
                except Exception:
                    receipt = None
                await current()
                if receipt:
                    await ledger.settle(proposal_id=proposal_id, status="executed", receipt=receipt)
                    result = await ledger.email_send_status(proposal_id=proposal_id, owner_id=owner)
    except Exception as exc:
        raise _explain(exc) from None
    if result is None:
        raise _refused(404, "ACTION_UNKNOWN")
    return dict(result)


@router.get("/actions/{proposal_id}/status")
async def pod_email_send_status_route(
    proposal_id: str,
    x_consent_token: Optional[str] = Header(default=None, alias="X-Consent-Token"),
    authorization: Optional[str] = Header(default=None),
) -> dict:
    from hushh_mcp.services.pod_owner_cloud import personal_sandbox_workspace_runtime

    if not personal_sandbox_workspace_runtime():
        raise HTTPException(404, detail="not found")
    door = await owner_local_door(x_consent_token, authorization, scope=SCOPE_POD_ACT, held=True)
    return await run_email_send_status(proposal_id, **door)


@router.post("/actions/{proposal_id}/confirm")
@limiter.limit("60/minute")
async def pod_action_confirm_route(
    proposal_id: str,
    request: Request,
    x_consent_token: Optional[str] = Header(default=None, alias="X-Consent-Token"),
    authorization: Optional[str] = Header(default=None),
) -> dict:
    received_at = time.monotonic()  # the owner's app is waiting from here
    from hushh_mcp.services.pod_owner_cloud import personal_sandbox_workspace_runtime

    if (
        not personal_sandbox_workspace_runtime()
    ):  # before any session check: other pods never reveal the door
        raise HTTPException(status_code=404, detail="not found")
    door = await owner_local_door(x_consent_token, authorization, scope=SCOPE_POD_ACT, held=True)
    await admit_owner_local(
        consent_token=door["consent_token"],
        verifier=door.get("verifier"),
        session=door.get("session"),
        scope=SCOPE_POD_ACT,
    )
    raw = bytearray()
    async for chunk in request.stream():
        if len(raw) + len(chunk) > 1024:
            raise _refused(413, "ACTION_CONFIRMATION_TOO_LARGE")
        raw.extend(chunk)
    try:
        payload = ActionConfirmation.model_validate_json(raw or b"{}")
    except ValidationError:
        raise _refused(422, "ACTION_CONFIRMATION_INVALID") from None
    return await run_action_confirm(
        proposal_id,
        client_review_contract=payload.review_contract,
        account_id=payload.account_id,
        received_at=received_at,
        review_hash=payload.review_hash,
        **door,
    )


async def run_calendar_cancel(
    proposal_id: str,
    *,
    consent_token: str,
    verifier: Any = None,
    session: Optional[dict] = None,
    store: Any = None,
) -> dict:
    """Expire one prepared Calendar change the owner rejected, so nothing can claim it later.

    The answer is the final status. Only ``expired`` means it was cancelled: a change
    already running or finished is reported as it is and never touched.
    """
    from hushh_mcp.services.pod_action_proposals import kind_of, pod_action_proposals
    from hushh_mcp.services.pod_owner_cloud import (
        personal_sandbox_workspace_runtime,
        pod_owner_user_id,
    )

    if not personal_sandbox_workspace_runtime():
        raise HTTPException(status_code=404, detail="not found")
    claims = await admit_owner_local(
        consent_token, verifier=verifier, session=session, scope=SCOPE_POD_ACT
    )
    owner = str(claims.get("user_id") or "")
    if not owner or owner != pod_owner_user_id():
        raise _refused(403, "OWNER_MISMATCH")
    if not _PROPOSAL_ID.fullmatch(proposal_id or "") or kind_of(proposal_id) != "calendar":
        raise _refused(404, "ACTION_UNKNOWN")
    try:
        ledger = store if store is not None else pod_action_proposals()
        status = await ledger.supersede(proposal_id=proposal_id, owner_id=owner, kind="calendar")
    except Exception as exc:  # noqa: BLE001 - every failure becomes one authored answer
        refused = _explain(exc)
        logger.info("pod_actions.cancel_refused code=%s", refused.detail)
        raise refused from None
    if status is None:
        raise _refused(404, "ACTION_UNKNOWN")
    logger.info("pod_actions.cancelled kind=calendar status=%s", status)
    return {"proposalId": proposal_id, "kind": "calendar", "status": status}


@router.post("/actions/{proposal_id}/cancel")
async def pod_action_cancel_route(
    proposal_id: str,
    x_consent_token: Optional[str] = Header(default=None, alias="X-Consent-Token"),
    authorization: Optional[str] = Header(default=None),
) -> dict:
    from hushh_mcp.services.pod_owner_cloud import personal_sandbox_workspace_runtime

    if not personal_sandbox_workspace_runtime():
        raise HTTPException(status_code=404, detail="not found")
    door = await owner_local_door(x_consent_token, authorization, scope=SCOPE_POD_ACT, held=True)
    return await run_calendar_cancel(proposal_id, **door)


__all__ = ["SCOPE_POD_ACT", "router", "run_action_confirm", "run_calendar_cancel"]
