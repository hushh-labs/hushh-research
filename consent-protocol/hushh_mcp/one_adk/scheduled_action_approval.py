# SPDX-License-Identifier: Apache-2.0
"""Unified first-party scheduled action review and one-time Allow-once execution port.

When One runs unattended in ``execution_mode="task"`` (``scheduled_task`` surface),
first-party Pod write proposals (Calendar, Gmail mailbox changes, Drive share/trash,
and the non-production scheduled checkpoint note verification tool) prepare their
exact one-time proposal in ``PodActionProposalStore`` and pause the ADK invocation
via ``tool_context.request_confirmation(...)`` so the occurrence parks in
``needs_review``.

Only an authenticated owner app-role Pod session opening ``POST /api/one/pod/tasks/review``
mints the one-time ``receipt`` (bound by SHA-256 and current authority ``epoch`` inside
the Pod's AEAD-sealed schedule checkpoint), and ``POST /api/one/pod/tasks/continue``
verifies that receipt, transitions the checkpoint to ``dispatching`` before any side
effect, and claims the ``PodActionProposalStore`` proposal once with zero Hub SQL
dependency.
"""

from __future__ import annotations

import hashlib
import json
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import UTC, datetime
from secrets import compare_digest, token_urlsafe
from typing import Any, Iterator, Literal

from google.adk.sessions import Session
from google.adk.tools.tool_context import ToolContext
from pydantic import BaseModel, ConfigDict, Field, field_validator

from hushh_mcp.one_adk.mcp_pending_call import (
    PendingCallStorageError,
    capture_pending_call,
    pending_call_details,
    review_refusal,
)
from hushh_mcp.one_adk.request_secrets import resolve_request_secret, store_request_secret
from hushh_mcp.services.action_directive_ledger import ActionDirectiveAuthorityError
from hushh_mcp.services.pod_action_proposals import (
    PodActionProposalStore,
    bind_pod_action_proposals,
    kind_of,
    pod_action_proposals,
)
from hushh_mcp.services.pod_sandbox_scheduled_delivery import sandbox_scheduled_delivery_enabled
from hushh_mcp.services.pod_scheduled_authority import scheduled_tool_owner
from hushh_mcp.services.pod_scheduled_contracts import ScheduleRefused

STATE_SCHEDULED_ACTION_APPROVAL = "temp:hussh:scheduled_action_approval"
POD_ACTION_REVIEW_KIND = "pod_action_v1"

SCHEDULED_POD_ACTION_TOOLS: frozenset[str] = frozenset(
    {
        "propose_calendar_event",
        "propose_calendar_reschedule",
        "propose_calendar_cancellation",
        "propose_gmail_mailbox_change",
        "propose_drive_file_share",
        "propose_drive_file_trash",
        "propose_scheduled_checkpoint_note",
        "propose_scheduled_gmail_send",
    }
)


class PodActionReviewTerms(BaseModel):
    """Pod-local authority binding for a parked first-party scheduled proposal."""

    model_config = ConfigDict(extra="forbid", strict=True)

    kind: Literal["pod_action_review_v1"] = "pod_action_review_v1"
    ownerId: str = Field(min_length=1, max_length=128)
    hushhId: str = Field(min_length=1, max_length=128)
    podKeyId: str = Field(min_length=1, max_length=128)
    environment: str = Field(min_length=1, max_length=32)
    epoch: int = Field(ge=1)
    conversationId: str = Field(min_length=1, max_length=256)
    connectorId: str = Field(pattern=r"^[A-Za-z0-9_-]{1,128}$")
    toolName: str = Field(min_length=1, max_length=128)
    callId: str = Field(min_length=1, max_length=256)
    proposalId: str = Field(pattern=r"^(?:gcal|gmod|gdrv|gsbx)_[A-Za-z0-9_-]{16,64}$")
    proposalKind: Literal["calendar", "gmail_mailbox", "drive", "sandbox_note"]

    @field_validator("toolName")
    @classmethod
    def _known_tool(cls, value: str) -> str:
        if value not in SCHEDULED_POD_ACTION_TOOLS:
            raise ValueError("Unsupported scheduled action tool")
        return value


class ScheduledActionPort:
    """Invocation-local bridge between scheduled ADK tools and the sealed checkpoint."""

    def __init__(
        self,
        owner: Any,
        storage: Any,
        *,
        proposals: PodActionProposalStore | None = None,
    ) -> None:
        self.owner = owner
        self.storage = storage
        journal = getattr(storage, "journal", None)
        hushh_id = getattr(owner, "hushh_id", None)
        self.proposals = proposals or (
            PodActionProposalStore(
                log_resolver=lambda: journal.log,
                clock=journal.clock,
                hushh_id=hushh_id,
            )
            if journal is not None
            else PodActionProposalStore(hushh_id=hushh_id)
        )


_SCHEDULED_ACTION_PORT: ContextVar[ScheduledActionPort | None] = ContextVar(
    "scheduled_action_port", default=None
)


def active_scheduled_action_port() -> ScheduledActionPort | None:
    return _SCHEDULED_ACTION_PORT.get()


@contextmanager
def bind_scheduled_action_port(port: ScheduledActionPort) -> Iterator[ScheduledActionPort]:
    token = _SCHEDULED_ACTION_PORT.set(port)
    try:
        with bind_pod_action_proposals(port.proposals):
            yield port
    finally:
        _SCHEDULED_ACTION_PORT.reset(token)


def receipt_digest(receipt: str) -> str:
    return hashlib.sha256(receipt.encode("utf-8")).hexdigest()


def _normalize_iso_expiry(expires_at: Any) -> str:
    if isinstance(expires_at, datetime):
        dt = expires_at if expires_at.tzinfo is not None else expires_at.replace(tzinfo=UTC)
        return dt.astimezone(UTC).isoformat()
    if isinstance(expires_at, (int, float)) and not isinstance(expires_at, bool):
        ts = float(expires_at) / 1000.0 if float(expires_at) > 10_000_000_000 else float(expires_at)
        return datetime.fromtimestamp(ts, tz=UTC).isoformat()
    raw = str(expires_at or "").strip()
    parsed = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=UTC)
    return parsed.astimezone(UTC).isoformat()


def _sanitize_display_arguments(values: dict[str, Any]) -> dict[str, Any]:
    """Keep review arguments JSON-safe, bounded, and readable in ReviewArguments."""
    cleaned: dict[str, Any] = {}
    for key, value in values.items():
        if value in (None, "", [], {}):
            continue
        cleaned[str(key)] = value
    encoded = json.dumps(cleaned, allow_nan=False, default=str)
    if len(encoded.encode("utf-8")) > 16_000:
        raise ActionDirectiveAuthorityError("Scheduled action preview exceeds bounds.")
    parsed = json.loads(encoded)
    return dict(parsed) if isinstance(parsed, dict) else {}


def is_scheduled_action_surface(tool_context: Any) -> bool:
    state = getattr(tool_context, "state", None)
    return bool(
        state is not None
        and state.get("temp:one_execution_surface") == "scheduled_task"
        and _SCHEDULED_ACTION_PORT.get() is not None
    )


def _captured_adk_call_args(tool_context: Any, fallback: dict[str, Any]) -> dict[str, Any]:
    call_id = getattr(tool_context, "function_call_id", None)
    inv = getattr(tool_context, "_invocation_context", None)
    session = getattr(inv, "session", None)
    for event in reversed(getattr(session, "events", None) or ()):
        for call in event.get_function_calls():
            if call.id == call_id and isinstance(call.args, dict):
                return dict(call.args)
    return dict(fallback)


async def park_scheduled_pod_action(
    tool_context: ToolContext,
    *,
    tool_name: str,
    raw_arguments: dict[str, Any],
    proposal_id: str,
    connector_id: str,
    connector_label: str,
    tool_label: str,
    expires_at: Any,
    display_arguments: dict[str, Any],
) -> dict[str, Any]:
    """Capture a prepared Pod action proposal and pause ADK for owner Allow-once review."""
    port = _SCHEDULED_ACTION_PORT.get()
    if port is None:
        return {"status": "blocked", "error": "SCHEDULED_ACTION_PORT_UNAVAILABLE"}
    owner_id = await scheduled_tool_owner(tool_context)
    if not owner_id or owner_id != port.owner.owner:
        raise ActionDirectiveAuthorityError("Scheduled action authority changed.")
    proposal_kind = kind_of(proposal_id)
    if proposal_kind not in {"calendar", "gmail_mailbox", "drive", "sandbox_note"}:
        raise ActionDirectiveAuthorityError("Scheduled action proposal is invalid.")

    conversation_id = str(tool_context.state.get("hussh:conversation_id") or "")
    call_id = str(getattr(tool_context, "function_call_id", "") or "")
    expires_iso = _normalize_iso_expiry(expires_at)
    authority = port.owner.authority
    terms = PodActionReviewTerms(
        ownerId=owner_id,
        hushhId=port.owner.hushh_id,
        podKeyId=authority.pod_key_id,
        environment=authority.environment,
        epoch=authority.epoch,
        conversationId=conversation_id,
        connectorId=connector_id,
        toolName=tool_name,
        callId=call_id,
        proposalId=proposal_id,
        proposalKind=proposal_kind,  # type: ignore[arg-type]
    )
    safe_display = _sanitize_display_arguments(display_arguments)
    captured_args = _captured_adk_call_args(tool_context, raw_arguments)
    try:
        pending_handle = await capture_pending_call(
            tool_context,
            tool_name=tool_name,
            arguments=captured_args,
            review={
                "reviewKind": POD_ACTION_REVIEW_KIND,
                "proposalId": proposal_id,
                "proposalKind": proposal_kind,
                "connectorId": connector_id,
                "connectorLabel": connector_label,
                "toolLabel": tool_label,
                "expiresAt": expires_iso,
                "displayArguments": safe_display,
                "podActionReview": terms.model_dump(),
            },
        )
    except PendingCallStorageError:
        return {"status": "unavailable", "error": "SCHEDULED_REVIEW_UNAVAILABLE"}

    tool_context.request_confirmation(
        hint="Review this scheduled action before continuing.",
        payload={
            "kind": "pod_action_review",
            "version": 1,
            "connectorId": connector_id,
            "toolName": tool_name,
            "proposalId": proposal_id,
            "pendingHandle": pending_handle,
            "expiresAt": expires_iso,
        },
    )
    tool_context.actions.skip_summarization = True
    return {"status": "review_required"}


def admit_scheduled_action_receipt(
    approval: dict[str, Any] | None, *, owner_id: str, conversation_id: str
) -> str:
    """Store a validated pod-action continuation envelope in request-scoped memory."""
    if not approval or "proposalId" not in approval:
        return ""
    if not owner_id or not conversation_id:
        raise ActionDirectiveAuthorityError("Scheduled action owner context is unavailable.")
    required = {"proposalId", "connectorId", "toolName", "pendingHandle", "receipt"}
    if set(approval) != required or any(
        not isinstance(approval.get(k), str) or not approval[k] for k in required
    ):
        raise ActionDirectiveAuthorityError("Invalid scheduled action confirmation.")
    if approval["toolName"] not in SCHEDULED_POD_ACTION_TOOLS:
        raise ActionDirectiveAuthorityError("Unsupported scheduled action confirmation.")
    return store_request_secret(
        json.dumps({**approval, "owner": owner_id, "thread": conversation_id})
    )


async def _execute_sandbox_note(
    owner_id: str, proposal_id: str, port: ScheduledActionPort
) -> dict[str, Any]:
    saved = await port.proposals.save_checkpoint_note(
        proposal_id=proposal_id, owner_id=owner_id, occurrence_id=port.storage.occurrence_id
    )
    if saved is None:
        raise ActionDirectiveAuthorityError("Scheduled checkpoint note expired or already ran.")
    return {"recorded": True, "label": saved["label"], "note": saved["note"]}


async def execute_resumed_scheduled_pod_action(
    tool_context: ToolContext,
    *,
    tool_name: str,
) -> dict[str, Any]:
    """Consume the owner's one-time scheduled action receipt and run the exact proposal once."""
    confirmation = getattr(tool_context, "tool_confirmation", None)
    if confirmation is None or confirmation.confirmed is not True:
        return {"status": "blocked", "error": "POD_ACTION_REVIEW_DECLINED", "retryable": False}

    port = _SCHEDULED_ACTION_PORT.get()
    if port is None:
        raise review_refusal("scheduled_port_missing", "Scheduled action review is unavailable.")
    owner_id = await scheduled_tool_owner(tool_context)
    if not owner_id or owner_id != port.owner.owner:
        raise ActionDirectiveAuthorityError("Scheduled action authority changed.")

    reference = tool_context.state.get(STATE_SCHEDULED_ACTION_APPROVAL)
    if not isinstance(reference, str) or not reference.startswith("one_secret_ref:"):
        raise review_refusal("approval_reference_missing", "Scheduled action review is required.")
    try:
        approval = json.loads(resolve_request_secret(reference))
    except (TypeError, ValueError):
        raise review_refusal(
            "approval_reference_missing", "Scheduled action review expired."
        ) from None

    conversation_id = str(tool_context.state.get("hussh:conversation_id") or "")
    pending_handle = str(approval.get("pendingHandle") or "")
    if (
        not isinstance(approval, dict)
        or approval.get("owner") != owner_id
        or approval.get("thread") != conversation_id
        or approval.get("toolName") != tool_name
        or not pending_handle
    ):
        raise review_refusal("binding_mismatch", "Scheduled action review changed.")

    pending = await pending_call_details(
        Session(id=conversation_id, user_id=owner_id, app_name="hussh_one"),
        pending_handle,
    )
    review = pending.get("review") or {}
    terms = PodActionReviewTerms.model_validate(review.get("podActionReview"))
    expected_digest = str(review.get("receiptSha256") or "")
    submitted_receipt = str(approval.get("receipt") or "")
    if (
        review.get("reviewKind") != POD_ACTION_REVIEW_KIND
        or pending.get("call_id") != tool_context.function_call_id
        or pending.get("tool_name") != tool_name
        or terms.proposalId != approval.get("proposalId")
        or terms.connectorId != approval.get("connectorId")
        or terms.epoch != port.owner.authority.epoch
        or not expected_digest
        or not submitted_receipt
        or not compare_digest(receipt_digest(submitted_receipt), expected_digest)
    ):
        raise review_refusal("pending_call_changed", "Pending scheduled action changed.")

    proposal_id = terms.proposalId
    proposal_kind = terms.proposalKind
    if (
        await port.proposals.peek(proposal_id=proposal_id, owner_id=owner_id, kind=proposal_kind)
        is None
    ):
        raise review_refusal("proposal_unavailable", "Scheduled action proposal expired.")

    # Durable checkpoint intent BEFORE side effect so lost responses fail closed to
    # outcome_uncertain instead of permitting replay.
    await port.storage.begin_dispatch(pending_handle)

    if proposal_kind == "sandbox_note":
        outcome = await _execute_sandbox_note(owner_id, proposal_id, port)
    else:
        from api.routes.one.pod_actions import _run as run_pod_proposal

        outcome = await run_pod_proposal(
            proposal_kind,
            owner_id,
            proposal_id,
            {},
            require_access=port.owner.require_access,
        )

    return {
        "status": "ok",
        "connectorId": terms.connectorId,
        "review": "approved",
        "proposalId": proposal_id,
        "result": outcome,
    }


async def prepare_scheduled_pod_action_review(
    review_owner: Any,
    pending_handle: str,
    pending: dict[str, Any],
) -> dict[str, Any]:
    """Prepare owner preview and mint/rebind a one-time receipt for a parked Pod action."""
    from hushh_mcp.one_adk.mcp_pending_call import restore_pending_call

    await review_owner.require_access()
    session = await review_owner.sessions.get_session(
        app_name="hussh_one",
        user_id=review_owner.owner,
        session_id=review_owner.storage.session_id,
    )
    if session is None:
        raise ScheduleRefused("SCHEDULE_SESSION_NOT_FOUND")
    await restore_pending_call(session, pending_handle)

    review = dict(pending.get("review") or {})
    try:
        terms = PodActionReviewTerms.model_validate(review.get("podActionReview"))
    except ValueError:
        raise ScheduleRefused("SCHEDULE_REVIEW_BINDING_REFUSED") from None

    authority = review_owner.authority
    if (terms.ownerId, terms.hushhId, terms.podKeyId, terms.environment) != (
        review_owner.owner,
        authority.hushh_id,
        authority.pod_key_id,
        authority.environment,
    ) or terms.epoch > authority.epoch:
        raise ScheduleRefused("SCHEDULE_REVIEW_BINDING_REFUSED")

    proposals = PodActionProposalStore(
        log_resolver=lambda: review_owner.runtime.journal.log,
        clock=review_owner.runtime.journal.clock,
        hushh_id=review_owner.hushh_id,
    )
    if (
        await proposals.peek(
            proposal_id=terms.proposalId,
            owner_id=review_owner.owner,
            kind=terms.proposalKind,
        )
        is None
    ):
        raise ScheduleRefused("SCHEDULE_REVIEW_EXPIRED")

    receipt = token_urlsafe(32)
    rebound_terms = terms.model_copy(update={"epoch": authority.epoch})
    updated_review = {
        **review,
        "podActionReview": rebound_terms.model_dump(),
        "receiptSha256": receipt_digest(receipt),
    }
    await review_owner.mcp_pending.replace_review(
        session,
        pending_handle,
        expected=pending["review"],
        review=updated_review,
    )
    await review_owner.require_access()
    return {
        "status": "review_required",
        "reviewKind": POD_ACTION_REVIEW_KIND,
        "proposalId": rebound_terms.proposalId,
        "expiresAt": review["expiresAt"],
        "pendingHandle": pending_handle,
        "connectorId": rebound_terms.connectorId,
        "toolName": rebound_terms.toolName,
        "connectorLabel": str(review.get("connectorLabel") or "Personal Agent"),
        "toolLabel": str(review.get("toolLabel") or rebound_terms.toolName),
        "arguments": dict(review.get("displayArguments") or {}),
        "podActionReview": rebound_terms.model_dump(),
        "receipt": receipt,
    }


def scheduled_verification_tools_enabled(environment: str | None = None) -> bool:
    """Harmless Dev/Staging scheduled Allow-once verification fixture; disabled in Production."""
    return bool(sandbox_scheduled_delivery_enabled(environment))


async def propose_scheduled_gmail_send(
    tool_context: ToolContext,
    to: list[str],
    subject: str,
    body: str,
) -> dict[str, Any]:
    """Offer one outbound Gmail message for the owner's scheduled Allow once review.

    Use only when the owner's scheduled instructions ask for an email and
    identify the recipients. Display the exact message for approval. Preparing
    this review does not send mail.
    """
    from hushh_mcp.one_adk.workspace_mcp_tools import _owner
    from hushh_mcp.services.gmail_delivery_service import GmailDeliveryError
    from hushh_mcp.services.gmail_receipts_service import GmailApiError
    from hushh_mcp.services.pod_gmail_mailbox import PodGmailMailboxActions

    port = _SCHEDULED_ACTION_PORT.get()
    if (
        port is None
        or port.owner.authority.environment != "dev"
        or not is_scheduled_action_surface(tool_context)
    ):
        return {"status": "unavailable", "message": "Scheduled email review is unavailable."}
    owner_id = await _owner(tool_context, "gmail")
    if owner_id is None or owner_id != port.owner.owner:
        return {
            "status": "permission_required",
            "message": "Connect Gmail for your private agent before scheduling email.",
        }
    if getattr(tool_context, "tool_confirmation", None) is not None:
        return await execute_resumed_scheduled_pod_action(
            tool_context, tool_name="propose_scheduled_gmail_send"
        )

    async def require_access() -> None:
        if await _owner(tool_context, "gmail") != owner_id:
            raise ActionDirectiveAuthorityError("Scheduled Gmail authority changed.")

    draft = {"to": to, "subject": subject, "body": body}
    try:
        _sanitize_display_arguments(draft)
    except ActionDirectiveAuthorityError:
        return {
            "status": "input_required",
            "message": "Shorten the email so it can be reviewed in full.",
        }
    try:
        proposal = await PodGmailMailboxActions(owner_id).propose_email(
            user_id=owner_id,
            action="send_email",
            draft_payload=draft,
            require_access=require_access,
        )
    except GmailDeliveryError:
        return {
            "status": "input_required",
            "message": "Review the recipients and text of the email.",
        }
    except GmailApiError:
        return {
            "status": "unavailable",
            "message": "Check the recipients and the private agent's Gmail access before trying again.",
        }
    envelope = proposal["preview"]
    return await park_scheduled_pod_action(
        tool_context,
        tool_name="propose_scheduled_gmail_send",
        raw_arguments=draft,
        proposal_id=proposal["proposal_id"],
        connector_id="gmail",
        connector_label="Gmail",
        tool_label="Send email",
        expires_at=proposal["expires_at"],
        display_arguments={field: envelope[field] for field in ("to", "subject", "body")},
    )


async def propose_scheduled_checkpoint_note(
    tool_context: ToolContext,
    note: str,
    label: str = "Scheduled check",
) -> dict[str, Any]:
    """Prepare a harmless owner-reviewed checkpoint note that pauses for Allow-once approval.

    Use during scheduled task execution when the owner asks to record or verify a
    reviewed scheduled checkpoint note requiring explicit one-time confirmation.
    Nothing is recorded until the owner approves Allow once.
    """
    if getattr(tool_context, "tool_confirmation", None) is not None:
        return await execute_resumed_scheduled_pod_action(
            tool_context, tool_name="propose_scheduled_checkpoint_note"
        )
    if not is_scheduled_action_surface(tool_context):
        return {
            "status": "unavailable",
            "message": "Scheduled checkpoint notes are only available during scheduled runs.",
        }
    port = _SCHEDULED_ACTION_PORT.get()
    if port is None or not scheduled_verification_tools_enabled(port.owner.authority.environment):
        return {
            "status": "unavailable",
            "message": "Scheduled checkpoint verification is disabled in this environment.",
        }
    owner_id = await scheduled_tool_owner(tool_context)
    if not owner_id:
        return {"status": "unavailable", "message": "Owner authority is unavailable."}
    clean_note = " ".join(str(note or "").split()).strip()[:500]
    clean_label = (
        " ".join(str(label or "Scheduled check").split()).strip()[:80] or "Scheduled check"
    )
    if not clean_note:
        return {"status": "invalid_argument", "message": "Provide a non-empty checkpoint note."}
    issued = await pod_action_proposals().issue(
        kind="sandbox_note",
        owner_id=owner_id,
        payload={"note": clean_note, "label": clean_label},
        ttl_s=900,
    )
    return await park_scheduled_pod_action(
        tool_context,
        tool_name="propose_scheduled_checkpoint_note",
        raw_arguments={"note": note, "label": label},
        proposal_id=issued["proposal_id"],
        connector_id="hussh_sandbox",
        connector_label="Personal Agent",
        tool_label="Record checkpoint note",
        expires_at=issued["expires_at_ms"],
        display_arguments={"label": clean_label, "note": clean_note},
    )


__all__ = [
    "POD_ACTION_REVIEW_KIND",
    "PodActionReviewTerms",
    "SCHEDULED_POD_ACTION_TOOLS",
    "STATE_SCHEDULED_ACTION_APPROVAL",
    "ScheduledActionPort",
    "active_scheduled_action_port",
    "admit_scheduled_action_receipt",
    "bind_scheduled_action_port",
    "execute_resumed_scheduled_pod_action",
    "is_scheduled_action_surface",
    "park_scheduled_pod_action",
    "prepare_scheduled_pod_action_review",
    "propose_scheduled_checkpoint_note",
    "receipt_digest",
    "scheduled_verification_tools_enabled",
]
