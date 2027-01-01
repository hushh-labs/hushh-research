"""Direct Gmail REST tools for Labels CRUD, Drafts/Scheduled Sends & Settings.

All write operations obey two-layer safety:
1. CaMeL external-read barrier: blocked automatically after any untrusted mail
   read in the same model invocation so email text can never invoke mutations.
2. Explicit confirmation discipline: high-impact or destructive writes
   (delete label, delete draft, cancel scheduled send, create/delete filter,
   update vacation responder, update signature/send-as) return a structured
   preview with ``status="confirmation_required"`` unless ``confirmed=True``
   after the owner has explicitly confirmed.
"""

from __future__ import annotations

import logging
import re
from datetime import datetime, timezone
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from google.adk.tools.tool_context import ToolContext

from hushh_mcp.services.gmail_delivery_service import (
    GmailDeliveryError,
    get_gmail_delivery_service,
)
from hushh_mcp.services.gmail_labels_drafts_settings_service import (
    GMAIL_LABEL_COLORS,
    get_gmail_labels_drafts_settings_service,
)
from hushh_mcp.services.gmail_receipts_service import GmailApiError

logger = logging.getLogger(__name__)

_STATE_TIMEZONE = "hussh:timezone"
_STATE_DRAFT_OFFER = "hussh:mail_draft_offer"
_STATE_SCHEDULED_OFFER = "hussh:mail_scheduled_offer"
_STATE_PREPARED_DRAFT_PROPOSALS = "hussh:mail_prepared_draft_proposals"
_UNSENT_CARDS_LIMIT = 20
_STATE_DRAFT_ONLY_RESTRICTIONS = "hussh:mail_draft_only_restrictions"
_STATE_REPLY_DRAFT_BINDING = "hussh:mail_reply_draft_binding"
_STATE_PENDING_DIRECTIVE = "hussh:pending_directive:gmail_mailbox"
_PROPOSAL_ID_RE = re.compile(r"^gmod_[A-Za-z0-9_-]{16,64}$")


async def _owner_id(tool_context: ToolContext) -> str | None:
    from hushh_mcp.one_adk.workspace_mcp_tools import _owner

    return await _owner(tool_context, "gmail")


def _connect_directive(
    tool_context: ToolContext, *, purpose: str, message: str, label: str
) -> dict[str, Any]:
    tool_context.state[_STATE_PENDING_DIRECTIVE] = {
        "kind": "action",
        "delegateAgentId": "agent_email",
        "payload": {
            "type": "gmail.connect",
            "purpose": purpose,
            "summary": message,
            "confirmLabel": label,
        },
    }
    return {
        "status": "connection_required",
        "purpose": purpose,
        "message": message,
        "next_step": "The app is showing a Gmail permission control. Ask the person to approve it.",
    }


def _handle_gmail_error(tool_context: ToolContext, exc: GmailApiError) -> dict[str, Any]:
    if exc.code == "GMAIL_NOT_CONNECTED":
        return _connect_directive(
            tool_context,
            purpose="read",
            message="Connect Gmail to check your inbox.",
            label="Connect Gmail",
        )
    if exc.code == "GMAIL_MODIFY_PERMISSION_REQUIRED":
        return _connect_directive(
            tool_context,
            purpose="modify",
            message="Allow One to organize your Gmail (labels, archive, spam, trash) first.",
            label="Allow Gmail changes",
        )
    if exc.code == "GMAIL_COMPOSE_PERMISSION_REQUIRED":
        return _connect_directive(
            tool_context,
            purpose="compose",
            message="Allow One to create and manage Gmail drafts first.",
            label="Allow Gmail drafts",
        )
    if exc.code == "GMAIL_SETTINGS_PERMISSION_REQUIRED":
        return _connect_directive(
            tool_context,
            purpose="settings",
            message="Allow Gmail settings permission so One can view or update filters, signatures, and vacation responder.",
            label="Allow Gmail settings",
        )
    if exc.code == "GMAIL_REAUTH_REQUIRED":
        return _connect_directive(
            tool_context,
            purpose="read",
            message="Reconnect Gmail to check your inbox.",
            label="Reconnect Gmail",
        )
    return {"status": "failed", "code": exc.code, "message": exc.message}


def _date_to_epoch_ms(date_str: str, tz_name: str, *, end_of_day: bool = False) -> int | None:
    raw = str(date_str or "").strip()
    if not raw:
        return None
    try:
        zone = ZoneInfo(tz_name)
    except (ZoneInfoNotFoundError, ValueError):
        zone = ZoneInfo("UTC")
    try:
        if "T" in raw:
            dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=zone)
        else:
            dt = datetime.strptime(raw, "%Y-%m-%d").replace(
                hour=23 if end_of_day else 0,
                minute=59 if end_of_day else 0,
                second=59 if end_of_day else 0,
                tzinfo=zone,
            )
        return int(dt.timestamp() * 1000)
    except ValueError:
        return None


async def gmail_manage_labels(
    tool_context: ToolContext,
    action: str = "list",
    filter_type: str = "all",
    name: str = "",
    new_name: str = "",
    color: str = "",
    label_list_visibility: str = "",
    message_list_visibility: str = "",
    confirmed: bool = False,
) -> dict[str, Any]:
    """List, create, rename/color/hide/show, or delete Gmail labels.

    Args:
        action: One of ``"list"``, ``"create"``, ``"update"``, or ``"delete"``.
        filter_type: For ``list``: ``"all"``, ``"user"`` (custom), or ``"system"``.
        name: Label name (or ID). Supports nested labels like ``"Work/Clients"``
            and Unicode/Hindi names.
        new_name: New label name for ``action="update"`` (rename).
        color: Optional color name (``blue``, ``green``, ``red``, ``yellow``,
            ``orange``, ``purple``, ``pink``, ``teal``, ``gray``, ``navy``).
        label_list_visibility: ``"show"``, ``"show_if_unread"``, or ``"hide"``.
        message_list_visibility: ``"show"`` or ``"hide"``.
        confirmed: Set ``True`` ONLY after the person explicitly confirms
            deleting a label (or renaming when confirmation was requested).
    """
    user_id = await _owner_id(tool_context)
    if user_id is None:
        return {
            "status": "unavailable",
            "message": "Gmail label management requires an authorized chat.",
        }
    svc = get_gmail_labels_drafts_settings_service()
    act = str(action or "list").strip().lower()

    try:
        if act == "list":
            return await svc.list_labels(
                user_id=user_id,
                filter_type=str(filter_type or "all"),
                include_counts=True,
            )
        if act == "create":
            if not str(name or "").strip():
                return {
                    "status": "invalid_argument",
                    "message": "Provide a name for the new label.",
                }
            if (
                color
                and color.strip().lower().replace("-", "_").replace(" ", "_")
                not in GMAIL_LABEL_COLORS
            ):
                return {
                    "status": "invalid_argument",
                    "message": f"Unsupported color '{color}'. Supported colors: {', '.join(sorted(GMAIL_LABEL_COLORS))}.",
                }
            return await svc.create_label(
                user_id=user_id,
                name=name,
                color_name=color or None,
                label_list_visibility=label_list_visibility or None,
                message_list_visibility=message_list_visibility or None,
            )
        if act == "update":
            if not str(name or "").strip():
                return {"status": "invalid_argument", "message": "Specify which label to update."}
            if new_name and not confirmed:
                return {
                    "status": "confirmation_required",
                    "action": "rename_label",
                    "current_name": name.strip(),
                    "new_name": new_name.strip(),
                    "message": (
                        f"Ready to rename label '{name.strip()}' to '{new_name.strip()}'. "
                        "Ask the person to confirm, then call again with confirmed=True."
                    ),
                }
            return await svc.update_label(
                user_id=user_id,
                current_name_or_id=name,
                new_name=new_name or None,
                color_name=color or None,
                label_list_visibility=label_list_visibility or None,
                message_list_visibility=message_list_visibility or None,
            )
        if act == "delete":
            if not str(name or "").strip():
                return {"status": "invalid_argument", "message": "Specify which label to delete."}
            if not confirmed:
                return {
                    "status": "confirmation_required",
                    "action": "delete_label",
                    "label_name": name.strip(),
                    "message": (
                        f"Deleting label '{name.strip()}' will remove the label only — all emails "
                        "stay safe in All Mail. Ask the person to confirm, then call again with confirmed=True."
                    ),
                }
            return await svc.delete_label(user_id=user_id, name_or_id=name)
        return {
            "status": "invalid_argument",
            "message": "action must be one of list, create, update, or delete.",
        }
    except GmailApiError as exc:
        return _handle_gmail_error(tool_context, exc)
    except Exception:  # noqa: BLE001
        logger.exception("one_adk.gmail_manage_labels_failed")
        return {
            "status": "failed",
            "message": "Could not update Gmail labels right now. Try again.",
        }


# A typed confirmation that must never be retried, and the state the app shows for it.
_DRAFT_NOT_RESENDABLE = {
    "EMAIL_ACTION_ALREADY_USED": "already_sent",
    "EMAIL_ACTION_OUTCOME_UNKNOWN": "outcome_unknown",
    "GMAIL_MAILBOX_OUTCOME_UNKNOWN": "outcome_unknown",
}


def _owner_local_time(tool_context: ToolContext, value: Any) -> str:
    """The owner's own clock ("Today, 9:14 AM IST"), or "" when their time zone is unknown."""
    from hushh_mcp.services.owner_time import format_schedule_echo  # noqa: PLC0415

    zone = str(tool_context.state.get(_STATE_TIMEZONE) or "").strip()
    try:
        moment = datetime.fromisoformat(str(value))
        return format_schedule_echo(moment, ZoneInfo(zone), now=datetime.now(timezone.utc))
    except (ZoneInfoNotFoundError, ValueError):
        return ""


def asked_action(primary_action: str, draft_only: bool | None) -> str:
    """What the owner asked for: ``send``, ``save_draft``, ``schedule``, or "" when unsaid.

    Either way of saying "don't send it" counts. ``draft_only=False`` alone is not a yes to send,
    because a model may fill it in by default.
    """
    if draft_only is True:
        return "save_draft"
    asked = str(primary_action or "").strip().lower()
    return asked if asked in {"send", "save_draft", "schedule"} else ""


def keep_unsent(tool_context: ToolContext, primary_action: str, *, card: str) -> bool:
    """Whether the owner said not to send this reply or forward, so nothing about it may send.

    Changing the draft on screen keeps that, even when the call does not repeat it. Only an
    explicit ``send`` or ``schedule`` lifts it. ``card`` names the draft by the email it is about.
    """
    from hushh_mcp.one_adk.pending_email_draft import (  # noqa: PLC0415
        STATE_PENDING_EMAIL_DRAFT,
        STATE_UNSENT_CARDS,
    )

    asked = str(primary_action or "").strip().lower()
    state = tool_context.state
    raw = state.get(STATE_UNSENT_CARDS)
    names = raw if isinstance(raw, list) else []
    unsent = asked == "save_draft" or (
        asked not in {"send", "schedule"}
        and card in names
        and bool(state.get(STATE_PENDING_EMAIL_DRAFT))
    )
    held = [name for name in names if name != card] + ([card] if unsent else [])
    if raw is not None or held:
        state[STATE_UNSENT_CARDS] = held[-_UNSENT_CARDS_LIMIT:]
    return unsent


def keep_personal_unsent(
    tool_context: ToolContext,
    primary_action: str,
    *,
    to: str,
    subject: str,
    whole: bool = False,
    another: bool | None = None,
) -> bool:
    """``keep_unsent`` for a personal email, which has no id, only who it is to and its subject.

    The rule stays with the draft it was said about, so changing one card never takes it from
    another. ``whole`` is an email with words of its own, ``another`` one more beside the rest.
    """
    from hushh_mcp.one_adk.pending_email_draft import (  # noqa: PLC0415
        STATE_PERSONAL_DRAFTS,
        addresses,
        card_to_revise,
        draft_name,
        drafts_named,
        kept_unsent,
        personal_cards,
        personal_drafts,
        several_cards_open,
    )

    asked = str(primary_action or "").strip().lower()
    state = tool_context.state
    turn = getattr(tool_context, "invocation_id", None)
    known = personal_drafts(state.get)
    name = draft_name(to, subject)
    cards = [] if another else personal_cards(state.get)
    card = card_to_revise(cards or [], to, subject)
    shown = draft_name(card.get("to"), card.get("subject")) if card else {}
    if card:
        was_kept = kept_unsent(known, shown)
    else:
        # A card is there and cannot be read, so it may be the one to keep.
        was_kept = cards is None and any(item.get("unsent") is True for item in known)
    unsent = asked == "save_draft" or (asked not in {"send", "schedule"} and was_kept)

    there = addresses(card.get("to")) if card else set()
    # The app opens a whole email to somebody else beside the card, which stays as it was.
    beside = whole and another is None and bool(there) and there.isdisjoint(addresses(to) or there)
    if card and not beside:
        replaced = earlier = drafts_named(known, shown)
        if replaced and not several_cards_open(state.get):
            # It was the only card, so every other draft from before this turn is closed.
            replaced = [item for item in known if item in replaced or item.get("turn") != turn]
    else:
        again = [item for item in known if name.items() <= item.items()]
        replaced = earlier = [] if another or cards is None else again
    others = [item for item in known if item not in replaced]
    latest = {**name, "unsent": unsent, "turn": turn}
    state[STATE_PERSONAL_DRAFTS] = [*others, latest][-_UNSENT_CARDS_LIMIT:]
    prepared = state.get(_STATE_PREPARED_DRAFT_PROPOSALS)
    if unsent and isinstance(prepared, dict) and prepared:
        # A typed yes to an earlier version is not a yes to send this one.
        beside_it = [{key: item.get(key) for key in name} for item in known if item not in earlier]
        state[_STATE_PREPARED_DRAFT_PROPOSALS] = {
            pid: entry
            for pid, entry in prepared.items()
            if isinstance(entry, dict)
            and (entry.get("draft_id") or name != entry.get("name") in beside_it)
        }
    return unsent


DRAFT_ONLY_FLAGS = {"primary_action": "save_draft", "draft_only": True, "allow_send": False}
DRAFT_ONLY_SCHEDULE_CONFLICT = {
    "status": "clarification_required",
    "code": "draft_only_schedule_conflict",
    "message": (
        "Clarify whether you want an unsent draft only or a scheduled send before I open the email."
    ),
}


def _resolve_draft_send_affordances(*, draft_only_requested: bool) -> Any:
    from hushh_mcp.one_adk.capability_contract import (  # noqa: PLC0415
        SettledExecutionState,
        resolve_card_affordances,
        resolve_tool_capability,
    )

    return resolve_card_affordances(
        resolve_tool_capability("gmail_manage_drafts", action="send_prepared"),
        SettledExecutionState(
            draft_only_requested=bool(draft_only_requested),
            resolved_clarifications=frozenset({"recipient", "subject_or_body"}),
            supports_draft_save=True,
            send_label="Send",
            save_draft_label="Save draft",
        ),
    )


def _draft_only_blocked_response(affordances: Any | None = None) -> dict[str, Any]:
    resolved = (
        affordances
        if affordances is not None
        else _resolve_draft_send_affordances(draft_only_requested=True)
    )
    return {
        "status": "blocked",
        "code": "EMAIL_DRAFT_ONLY_RESTRICTION",
        "draft_only": True,
        "allow_send": False,
        "affordances": resolved.to_dict(),
        "message": (
            "This draft was requested as draft-only and cannot be sent "
            "without fresh explicit send authorization from the owner."
        ),
    }


def _safe_envelope_digest(
    *,
    to: Any = "",
    cc: Any = "",
    bcc: Any = "",
    subject: str = "",
    body: str = "",
    thread_id: str = "",
) -> str:
    if not str(to or "").strip() or not (str(subject or "").strip() or str(body or "").strip()):
        return ""
    try:
        from hushh_mcp.services.pod_gmail_mailbox import envelope_sha256  # noqa: PLC0415

        return str(
            envelope_sha256(
                to=to,
                cc=cc,
                bcc=bcc,
                subject=str(subject or ""),
                body=str(body or ""),
                thread_id=str(thread_id or "").strip(),
            )
        )
    except Exception:  # noqa: BLE001
        return ""


def _screen_reply_thread_id(tool_context: ToolContext, *, user_id: str = "") -> str:
    """Return the verified thread_id of a source-bound reply card currently on screen, if any."""
    from hushh_mcp.one_adk.pending_email_draft import STATE_PENDING_EMAIL_DRAFT  # noqa: PLC0415
    from hushh_mcp.one_adk.request_secrets import resolve_request_secret  # noqa: PLC0415

    raw = tool_context.state.get(STATE_PENDING_EMAIL_DRAFT)
    if not raw:
        return ""
    draft = resolve_request_secret(raw)
    if not isinstance(draft, str) or not draft.strip():
        return ""
    head = draft.partition("\nBody:\n")[0]
    match = re.search(r"(?m)^Source mail reference: (rs1\.[A-Za-z0-9_-]{16,2044})$", head)
    if not match:
        return ""
    owner_id = str(user_id or tool_context.state.get("hussh:user_id") or "").strip()
    if not owner_id:
        return ""
    try:
        from hushh_mcp.services.gmail_reply_source_service import (  # noqa: PLC0415
            open_reply_source_ref,
        )

        ref = open_reply_source_ref(match.group(1), owner_user_id=owner_id, allow_expired=True)
        return str(ref.thread_id or "").strip()
    except Exception:  # noqa: BLE001
        return ""


def _reply_binding_restricts_thread(tool_context: ToolContext, thread_id: str) -> bool:
    clean_thread = str(thread_id or "").strip()
    if not clean_thread:
        return False
    binding = tool_context.state.get(_STATE_REPLY_DRAFT_BINDING)
    if (
        isinstance(binding, dict)
        and str(binding.get("thread_id") or "").strip() == clean_thread
        and (binding.get("draft_only") is True or binding.get("allow_send") is False)
    ):
        return True
    directive = tool_context.state.get("hussh:pending_directive:gmail_reply_draft")
    payload = (
        directive.get("payload")
        if isinstance(directive, dict) and "payload" in directive
        else directive
    )
    if isinstance(payload, dict) and (
        payload.get("draft_only") is True or payload.get("allow_send") is False
    ):
        payload_thread = str(payload.get("thread_id") or "").strip()
        if not payload_thread and isinstance(binding, dict):
            payload_rev = str(payload.get("draft_revision") or "").strip()
            binding_rev = str(binding.get("draft_revision") or "").strip()
            if payload_rev and binding_rev and payload_rev == binding_rev:
                payload_thread = str(binding.get("thread_id") or "").strip()
        if payload_thread == clean_thread:
            return True
    return False


def _email_directive_restricts_digest(tool_context: ToolContext, digest: str) -> bool:
    clean_digest = str(digest or "").strip()
    if not clean_digest:
        return False
    directive = tool_context.state.get("hussh:pending_directive:gmail_email_draft")
    payload = (
        directive.get("payload")
        if isinstance(directive, dict) and "payload" in directive
        else directive
    )
    if not isinstance(payload, dict) or not (
        payload.get("draft_only") is True or payload.get("allow_send") is False
    ):
        return False
    env = payload.get("envelope")
    if not isinstance(env, dict):
        return False
    payload_digest = _safe_envelope_digest(
        to=env.get("to") or "",
        cc=env.get("cc") or "",
        bcc=env.get("bcc") or "",
        subject=str(env.get("subject") or ""),
        body=str(env.get("body") or ""),
        thread_id=str(payload.get("thread_id") or ""),
    )
    return bool(payload_digest and payload_digest == clean_digest)


def _has_any_draft_only_restriction(tool_context: ToolContext) -> bool:
    raw_restrictions = tool_context.state.get(_STATE_DRAFT_ONLY_RESTRICTIONS)
    if isinstance(raw_restrictions, dict) and raw_restrictions:
        return True
    for key in (
        _STATE_REPLY_DRAFT_BINDING,
        "hussh:pending_directive:gmail_reply_draft",
        "hussh:pending_directive:gmail_email_draft",
    ):
        held = tool_context.state.get(key)
        payload = held.get("payload") if isinstance(held, dict) and "payload" in held else held
        if isinstance(payload, dict) and (
            payload.get("draft_only") is True or payload.get("allow_send") is False
        ):
            return True
    return False


def _is_screen_draft_restricted(
    tool_context: ToolContext,
    *,
    screen_reply_thread: str,
    screen_digest: str | None,
) -> bool:
    raw_restrictions = tool_context.state.get(_STATE_DRAFT_ONLY_RESTRICTIONS)
    restrictions = raw_restrictions if isinstance(raw_restrictions, dict) else {}
    if screen_reply_thread:
        if f"thread:{screen_reply_thread}" in restrictions:
            return True
        if _reply_binding_restricts_thread(tool_context, screen_reply_thread):
            return True
    if screen_digest:
        if f"envelope:{screen_digest}" in restrictions:
            return True
        if _email_directive_restricts_digest(tool_context, screen_digest):
            return True
    return False


def record_draft_only_restriction(
    tool_context: ToolContext,
    *,
    draft_id: str = "",
    card_id: str = "",
    thread_id: str = "",
    draft_revision: str = "",
    envelope_digest: str = "",
) -> None:
    """Bind a server-side draft-only restriction strictly scoped to the target draft/thread/card."""
    clean_draft_id = str(draft_id or "").strip()
    clean_card_id = str(card_id or "").strip()
    clean_thread_id = str(thread_id or "").strip()
    clean_revision = str(draft_revision or "").strip()
    clean_digest = str(envelope_digest or "").strip()

    existing = tool_context.state.get(_STATE_PREPARED_DRAFT_PROPOSALS)
    revoked_pids: list[str] = []
    if isinstance(existing, dict):
        kept: dict[str, Any] = {}
        for pid, entry in existing.items():
            entry_draft = (
                str(entry.get("draft_id") or "").strip() if isinstance(entry, dict) else ""
            )
            entry_thread = (
                str(entry.get("thread_id") or "").strip() if isinstance(entry, dict) else ""
            )
            entry_digest = (
                str(entry.get("envelope_sha256") or "").strip() if isinstance(entry, dict) else ""
            )
            matches_draft = bool(clean_draft_id and entry_draft == clean_draft_id)
            matches_card = bool(clean_card_id and pid == clean_card_id)
            matches_thread = bool(clean_thread_id and entry_thread == clean_thread_id)
            matches_digest = bool(clean_digest and entry_digest == clean_digest)
            if matches_draft or matches_card or matches_thread or matches_digest:
                revoked_pids.append(pid)
                continue
            kept[pid] = entry
        tool_context.state[_STATE_PREPARED_DRAFT_PROPOSALS] = kept

    raw_restrictions = tool_context.state.get(_STATE_DRAFT_ONLY_RESTRICTIONS)
    restrictions = dict(raw_restrictions) if isinstance(raw_restrictions, dict) else {}
    record = {
        "draft_only": True,
        "allow_send": False,
        **({"draft_id": clean_draft_id} if clean_draft_id else {}),
        **({"card_id": clean_card_id} if clean_card_id else {}),
        **({"thread_id": clean_thread_id} if clean_thread_id else {}),
        **({"draft_revision": clean_revision} if clean_revision else {}),
        **({"envelope_sha256": clean_digest} if clean_digest else {}),
    }
    if clean_draft_id:
        restrictions[f"draft:{clean_draft_id}"] = record
    if clean_card_id:
        restrictions[f"proposal:{clean_card_id}"] = record
    if clean_thread_id:
        restrictions[f"thread:{clean_thread_id}"] = record
    if clean_digest:
        restrictions[f"envelope:{clean_digest}"] = record
    for pid in revoked_pids:
        restrictions[f"proposal:{pid}"] = record
    if not (clean_draft_id or clean_card_id or clean_thread_id or clean_digest or revoked_pids):
        key = f"revision:{clean_revision}" if clean_revision else "unscoped_draft"
        restrictions[key] = record
    tool_context.state[_STATE_DRAFT_ONLY_RESTRICTIONS] = restrictions


def clear_draft_only_restriction(
    tool_context: ToolContext,
    *,
    draft_id: str = "",
    card_id: str = "",
    thread_id: str = "",
    envelope_digest: str = "",
) -> None:
    """Clear only draft-only restrictions matching the explicitly authorized target."""
    clean_draft_id = str(draft_id or "").strip()
    clean_card_id = str(card_id or "").strip()
    clean_thread_id = str(thread_id or "").strip()
    clean_digest = str(envelope_digest or "").strip()

    raw_restrictions = tool_context.state.get(_STATE_DRAFT_ONLY_RESTRICTIONS)
    if isinstance(raw_restrictions, dict):
        updated: dict[str, Any] = {}
        for key, rec in raw_restrictions.items():
            if key == "unscoped_draft":
                continue
            if clean_draft_id and (
                key == f"draft:{clean_draft_id}"
                or (isinstance(rec, dict) and rec.get("draft_id") == clean_draft_id)
            ):
                continue
            if clean_card_id and (
                key == f"proposal:{clean_card_id}"
                or (isinstance(rec, dict) and rec.get("card_id") == clean_card_id)
            ):
                continue
            if clean_thread_id and (
                key == f"thread:{clean_thread_id}"
                or (isinstance(rec, dict) and rec.get("thread_id") == clean_thread_id)
            ):
                continue
            if clean_digest and (
                key == f"envelope:{clean_digest}"
                or (isinstance(rec, dict) and rec.get("envelope_sha256") == clean_digest)
            ):
                continue
            updated[key] = rec
        tool_context.state[_STATE_DRAFT_ONLY_RESTRICTIONS] = updated

    if clean_thread_id:
        binding = tool_context.state.get(_STATE_REPLY_DRAFT_BINDING)
        binding_matches_thread = (
            isinstance(binding, dict)
            and str(binding.get("thread_id") or "").strip() == clean_thread_id
        )
        if binding_matches_thread and (
            binding.get("draft_only") is True or binding.get("allow_send") is False
        ):
            tool_context.state.pop(_STATE_REPLY_DRAFT_BINDING, None)
        directive = tool_context.state.get("hussh:pending_directive:gmail_reply_draft")
        payload = (
            directive.get("payload")
            if isinstance(directive, dict) and "payload" in directive
            else directive
        )
        if isinstance(payload, dict) and (
            payload.get("draft_only") is True or payload.get("allow_send") is False
        ):
            payload_thread = str(payload.get("thread_id") or "").strip()
            if payload_thread == clean_thread_id or (not payload_thread and binding_matches_thread):
                tool_context.state.pop("hussh:pending_directive:gmail_reply_draft", None)


_clear_draft_only_restriction = clear_draft_only_restriction


def _is_target_draft_only_restricted(
    tool_context: ToolContext,
    *,
    draft_id: str = "",
    thread_id: str = "",
    card_id: str = "",
) -> bool:
    """True when the specific draft, thread, or card already carries a draft-only restriction."""
    raw_restrictions = tool_context.state.get(_STATE_DRAFT_ONLY_RESTRICTIONS)
    restrictions = raw_restrictions if isinstance(raw_restrictions, dict) else {}
    clean_draft = str(draft_id or "").strip()
    clean_thread = str(thread_id or "").strip()
    clean_card = str(card_id or "").strip()
    if clean_draft and f"draft:{clean_draft}" in restrictions:
        return True
    if clean_card and f"proposal:{clean_card}" in restrictions:
        return True
    if clean_thread and (
        f"thread:{clean_thread}" in restrictions
        or _reply_binding_restricts_thread(tool_context, clean_thread)
    ):
        return True
    return False


def is_revising_draft_only_compose_card(
    tool_context: ToolContext,
    *,
    to: str = "",
    another_email: bool | None = None,
) -> bool:
    """True when an open draft-only personal compose card on screen is being revised in place."""
    if another_email is True:
        return False
    from hushh_mcp.one_adk.pending_email_draft import (  # noqa: PLC0415
        STATE_PENDING_EMAIL_DRAFT,
        screen_draft_digest,
    )
    from hushh_mcp.one_adk.request_secrets import resolve_request_secret  # noqa: PLC0415

    on_screen = screen_draft_digest(tool_context.state.get)
    if not on_screen:
        return False
    raw_restrictions = tool_context.state.get(_STATE_DRAFT_ONLY_RESTRICTIONS)
    restrictions = raw_restrictions if isinstance(raw_restrictions, dict) else {}
    if f"envelope:{on_screen}" not in restrictions and not _email_directive_restricts_digest(
        tool_context, on_screen
    ):
        return False
    raw_draft = resolve_request_secret(tool_context.state.get(STATE_PENDING_EMAIL_DRAFT))
    if not isinstance(raw_draft, str):
        return False
    head = raw_draft.partition("\nBody:\n")[0]
    if "\nSource mail reference: rs1." in head:
        return False
    match = re.search(r"(?m)^To: (.*)$", head)
    card_to = match.group(1).strip().casefold() if match else ""
    new_to = str(to or "").strip().casefold()
    if card_to and new_to and card_to != new_to:
        return False
    return True


def _is_draft_only_restricted(
    tool_context: ToolContext,
    *,
    proposal_id: str,
    entry: dict[str, Any] | None,
    explicit_draft_only: bool,
    thread_id: str = "",
    screen_digest: str | None = None,
) -> bool:
    if explicit_draft_only:
        return True
    if isinstance(entry, dict):
        if (
            entry.get("draft_only") is True
            or entry.get("draft_only_restricted") is True
            or entry.get("allow_send") is False
        ):
            return True
    raw_restrictions = tool_context.state.get(_STATE_DRAFT_ONLY_RESTRICTIONS)
    restrictions = raw_restrictions if isinstance(raw_restrictions, dict) else {}
    clean_pid = str(proposal_id or "").strip()
    if clean_pid and f"proposal:{clean_pid}" in restrictions:
        return True
    entry_draft_id = str(entry.get("draft_id") or "").strip() if isinstance(entry, dict) else ""
    if entry_draft_id and f"draft:{entry_draft_id}" in restrictions:
        return True
    entry_thread_id = (
        str(entry.get("thread_id") or "").strip() if isinstance(entry, dict) else ""
    ) or str(thread_id or "").strip()
    if entry_thread_id:
        if f"thread:{entry_thread_id}" in restrictions:
            return True
        if _reply_binding_restricts_thread(tool_context, entry_thread_id):
            return True
    entry_digest = (
        str(entry.get("envelope_sha256") or "").strip() if isinstance(entry, dict) else ""
    )
    if entry_digest:
        if f"envelope:{entry_digest}" in restrictions:
            return True
        if _email_directive_restricts_digest(tool_context, entry_digest):
            return True
    if entry is None and not clean_pid:
        if screen_digest and (
            f"envelope:{screen_digest}" in restrictions
            or _email_directive_restricts_digest(tool_context, screen_digest)
        ):
            return True
        if _has_any_draft_only_restriction(tool_context):
            return True
    return False


async def _attach_prepared_draft_proposal(
    *,
    tool_context: ToolContext,
    user_id: str,
    draft_result: dict[str, Any],
    to: str,
    subject: str,
    body: str,
    cc: str = "",
    bcc: str = "",
    thread_id: str = "",
    card_id: str = "",
    draft_only: bool = False,
) -> dict[str, Any]:
    """``card_id`` names the card this draft was saved from. The saved draft takes its place."""
    from hushh_mcp.one_adk.pending_email_draft import draft_name  # noqa: PLC0415
    from hushh_mcp.services.pod_gmail_mailbox import pod_mailbox_actions  # noqa: PLC0415

    draft_id = str(draft_result.get("draft_id") or "").strip()
    clean_thread_id = str(thread_id or draft_result.get("thread_id") or "").strip()
    clean_card_id = str(card_id or "").strip()
    affordances = _resolve_draft_send_affordances(draft_only_requested=bool(draft_only))
    if not affordances.allow_send:
        restricted_digest = _safe_envelope_digest(
            to=to,
            cc=cc,
            bcc=bcc,
            subject=subject,
            body=body,
            thread_id=clean_thread_id,
        )
        record_draft_only_restriction(
            tool_context,
            draft_id=draft_id,
            card_id=clean_card_id,
            thread_id=clean_thread_id,
            envelope_digest=restricted_digest,
        )
        return {
            **draft_result,
            "draft_only": True,
            "allow_send": False,
            "sent": False,
            "affordances": affordances.to_dict(),
        }

    pod_actions = pod_mailbox_actions()
    if pod_actions is None:
        return draft_result
    try:
        proposal = await pod_actions.propose_prepared_draft(
            user_id=user_id,
            draft_payload={
                "to": to,
                "cc": cc,
                "bcc": bcc,
                "subject": subject,
                "body": body,
            },
            draft_id=draft_id,
            thread_id=clean_thread_id,
            **({"draft_key": clean_card_id} if clean_card_id else {}),
        )
    except (GmailDeliveryError, GmailApiError):
        logger.info("one_adk.prepared_draft_proposal_skipped reason=unavailable_or_invalid")
        return draft_result
    pid = str(proposal.get("proposal_id") or "").strip()
    digest = str(proposal.get("envelope_sha256") or "").strip()
    if not pid:
        return draft_result
    existing = tool_context.state.get(_STATE_PREPARED_DRAFT_PROPOSALS)
    updated_map = (
        {
            k: v
            for k, v in existing.items()
            if k != clean_card_id
            and not (
                isinstance(v, dict)
                and (
                    (draft_id and v.get("draft_id") == draft_id)
                    or (
                        not draft_id
                        and not v.get("draft_id")
                        and str(v.get("thread_id") or "").strip() == clean_thread_id
                    )
                )
            )
        }
        if isinstance(existing, dict)
        else {}
    )
    updated_map[pid] = {
        "proposal_id": pid,
        "draft_id": draft_id,
        "thread_id": clean_thread_id,
        "envelope_sha256": digest,
        "name": draft_name(to, subject),
        "prepared_in": getattr(tool_context, "invocation_id", None),
        "draft_only_restricted": False,
        "allow_send": True,
    }
    tool_context.state[_STATE_PREPARED_DRAFT_PROPOSALS] = updated_map
    clear_draft_only_restriction(
        tool_context,
        draft_id=draft_id,
        card_id=clean_card_id,
        thread_id=clean_thread_id,
        envelope_digest=digest,
    )
    from hushh_mcp.one_adk.tool_scoping import join_tool_families  # noqa: PLC0415

    join_tool_families(tool_context.state, ("gmail_write",))
    return {
        **draft_result,
        "draft_only": False,
        "allow_send": True,
        "sent": False,
        "proposal_id": pid,
        "envelope_sha256": digest,
        "affordances": affordances.to_dict(),
        **({"card_proposal_id": clean_card_id} if clean_card_id else {}),
    }


def _card_being_saved(tool_context: ToolContext, fields: dict[str, str]) -> str:
    """The open card's draft, when what was saved is exactly what that card shows."""
    from hushh_mcp.one_adk.pending_email_draft import (  # noqa: PLC0415
        envelope_digest,
        screen_draft_digest,
    )

    on_screen = screen_draft_digest(tool_context.state.get)
    prepared = tool_context.state.get(_STATE_PREPARED_DRAFT_PROPOSALS)
    if not on_screen or not isinstance(prepared, dict) or envelope_digest(fields) != on_screen:
        return ""
    return next((pid for pid, entry in prepared.items() if not entry.get("draft_id")), "")


async def gmail_manage_drafts(
    tool_context: ToolContext,
    action: str = "list",
    ordinal: int = 0,
    to: str | None = None,
    subject: str | None = None,
    body: str | None = None,
    cc: str | None = None,
    bcc: str | None = None,
    thread_id: str = "",
    proposal_id: str = "",
    limit: int = 15,
    confirmed: bool = False,
    draft_only: bool | None = None,
) -> dict[str, Any]:
    """List, read, create, update, send_prepared, or delete Gmail drafts, and view/cancel scheduled sends.

    Args:
        action: One of ``"list"``, ``"get"``, ``"create"``, ``"update"``,
            ``"delete"``, ``"send_prepared"``, ``"list_scheduled"``, or ``"cancel_scheduled"``.
        ordinal: 1-based position from the latest draft or scheduled-send list.
        to: Recipient email(s) for ``create`` / ``update``.
        subject: Email subject for ``create`` / ``update``.
        body: Email body for ``create`` / ``update``.
        cc: Optional Cc recipients. Omit to keep, pass an empty string to clear.
        bcc: Optional Bcc recipients. Omit to keep, pass an empty string to clear.
        thread_id: Gmail thread for creation. For edits it must match the original.
        proposal_id: Server-minted prepared-draft ID for ``send_prepared``.
        limit: Max drafts/scheduled sends to list (1 to 25).
        confirmed: Set ``True`` ONLY after the person explicitly confirms
            ``delete`` or ``cancel_scheduled``.
        draft_only: Set ``True`` when the owner explicitly asked to create or update
            a draft without sending; omits sendable proposals and blocks dispatch.
    """
    act = str(action or "list").strip().lower()
    if tool_context.state.get("temp:one_execution_surface") == "scheduled_task" and act not in {
        "list",
        "get",
        "list_scheduled",
        "create",
        "update",
    }:
        return {
            "status": "blocked",
            "message": "Scheduled runs can save unsent drafts only. Open Chat to send or delete Gmail drafts.",
        }
    user_id = await _owner_id(tool_context)
    if user_id is None:
        return {"status": "unavailable", "message": "Gmail drafts require an authorized chat."}
    tz_name = str(tool_context.state.get(_STATE_TIMEZONE) or "UTC").strip() or "UTC"
    svc = get_gmail_labels_drafts_settings_service()

    try:
        if act == "list":
            res = await svc.list_drafts(user_id=user_id, limit=limit, timezone_name=tz_name)
            tool_context.state[_STATE_DRAFT_OFFER] = list(res.get("draft_ids") or [])
            tool_context.state[_STATE_DRAFT_OFFER + ":versions"] = res.get("draft_versions") or {}
            return {k: v for k, v in res.items() if k not in {"draft_ids", "draft_versions"}}

        if act in {"get", "update", "delete"}:
            offered = tool_context.state.get(_STATE_DRAFT_OFFER)
            if not isinstance(offered, list) or not offered:
                return {
                    "status": "source_changed",
                    "message": "List the person's drafts first so I know which draft to open or modify.",
                }
            if type(ordinal) is not int or not 1 <= ordinal <= len(offered):
                return {
                    "status": "invalid_argument",
                    "message": f"Choose a draft position between 1 and {len(offered)}.",
                }
            draft_id = str(offered[ordinal - 1])
            if act == "get":
                return await svc.get_draft(user_id=user_id, draft_id=draft_id)
            if act == "delete":
                if not confirmed:
                    detail = await svc.get_draft(user_id=user_id, draft_id=draft_id)
                    return {
                        "status": "confirmation_required",
                        "action": "delete_draft",
                        "ordinal": ordinal,
                        "subject": detail.get("subject"),
                        "to": detail.get("to"),
                        "message": (
                            f"Ready to delete draft #{ordinal} ('{detail.get('subject')}' to {detail.get('to')}). "
                            "Ask the person to confirm, then call again with confirmed=True."
                        ),
                    }
                return await svc.delete_draft(user_id=user_id, draft_id=draft_id)
            versions = tool_context.state.get(_STATE_DRAFT_OFFER + ":versions") or {}
            result = await svc.update_draft(
                user_id=user_id,
                draft_id=draft_id,
                version=versions.get(draft_id, ""),
                to=to,
                subject=subject,
                body=body,
                cc=cc,
                bcc=bcc,
                thread_id=thread_id,
            )
            tool_context.state[_STATE_DRAFT_OFFER + ":versions"] = {
                key: value for key, value in versions.items() if key != draft_id
            }
            previous = tool_context.state.get(_STATE_PREPARED_DRAFT_PROPOSALS)
            if isinstance(previous, dict):
                tool_context.state[_STATE_PREPARED_DRAFT_PROPOSALS] = {
                    key: value
                    for key, value in previous.items()
                    if isinstance(value, dict) and value.get("draft_id") != draft_id
                }
            prepared = result.pop("_prepared", None)
            resolved_thread_id = str(result.get("thread_id") or thread_id or "").strip()
            effective_draft_only = (
                True
                if draft_only is True
                else (
                    False
                    if draft_only is False
                    else _is_target_draft_only_restricted(
                        tool_context,
                        draft_id=draft_id,
                        thread_id=resolved_thread_id,
                    )
                )
            )
            if (
                prepared
                and result.get("to")
                and (result.get("subject") or prepared["body"].strip())
            ):
                return await _attach_prepared_draft_proposal(
                    tool_context=tool_context,
                    user_id=user_id,
                    draft_result=result,
                    to=result["to"],
                    subject=result["subject"],
                    thread_id=resolved_thread_id,
                    draft_only=effective_draft_only,
                    **prepared,
                )
            if effective_draft_only:
                affordances = _resolve_draft_send_affordances(draft_only_requested=True)
                record_draft_only_restriction(
                    tool_context,
                    draft_id=draft_id,
                    thread_id=resolved_thread_id,
                )
                return {
                    **result,
                    "draft_only": True,
                    "allow_send": False,
                    "affordances": affordances.to_dict(),
                }
            if draft_only is False:
                clear_draft_only_restriction(
                    tool_context,
                    draft_id=draft_id,
                    thread_id=resolved_thread_id,
                )
            return result

        if act == "create":
            res = await svc.create_draft(
                user_id=user_id,
                to=to or "",
                subject=subject or "",
                body=body or "",
                cc=cc or "",
                bcc=bcc or "",
                thread_id=thread_id,
            )
            if isinstance(res, dict):
                res.setdefault("sent", False)
                from hushh_mcp.one_adk.pending_email_draft import (  # noqa: PLC0415
                    draft_name,
                    drafts_named,
                    personal_drafts,
                )

                effective_to = str(to or "").strip()
                effective_subject = str(subject or "").strip()
                effective_body = str(body or "")
                card_id = _card_being_saved(
                    tool_context,
                    {
                        "to": effective_to,
                        "cc": cc or "",
                        "bcc": bcc or "",
                        "subject": effective_subject,
                        "body": effective_body,
                    },
                )
                created_draft_id = str(res.get("draft_id") or "").strip()
                resolved_thread_id = str(res.get("thread_id") or thread_id or "").strip()
                effective_draft_only = (
                    True
                    if draft_only is True
                    else (
                        False
                        if draft_only is False
                        else _is_target_draft_only_restricted(
                            tool_context,
                            draft_id=created_draft_id,
                            thread_id=resolved_thread_id,
                            card_id=card_id,
                        )
                        # Saving a draft is not a yes to send the one they kept unsent.
                        or any(
                            item.get("unsent") is True
                            for item in drafts_named(
                                personal_drafts(tool_context.state.get),
                                draft_name(effective_to, effective_subject),
                            )
                        )
                    )
                )
                if effective_to and (effective_subject or effective_body.strip()):
                    res = await _attach_prepared_draft_proposal(
                        tool_context=tool_context,
                        user_id=user_id,
                        draft_result=res,
                        to=effective_to,
                        subject=effective_subject,
                        body=effective_body,
                        cc=cc or "",
                        bcc=bcc or "",
                        thread_id=resolved_thread_id,
                        card_id=card_id,
                        draft_only=effective_draft_only,
                    )
                elif effective_draft_only:
                    affordances = _resolve_draft_send_affordances(draft_only_requested=True)
                    record_draft_only_restriction(
                        tool_context,
                        draft_id=created_draft_id,
                        card_id=card_id,
                        thread_id=resolved_thread_id,
                    )
                    res = {
                        **res,
                        "draft_only": True,
                        "allow_send": False,
                        "affordances": affordances.to_dict(),
                    }
                elif tool_context.state.get("temp:one_execution_surface") == "scheduled_task":
                    res.setdefault("draft_only", True)
                else:
                    res["draft_only"] = False
            return res

        if act == "send_prepared":
            from hushh_mcp.one_adk.external_read_boundary import (  # noqa: PLC0415
                untrusted_external_read_active,
            )
            from hushh_mcp.services.pod_gmail_mailbox import pod_mailbox_actions  # noqa: PLC0415

            if untrusted_external_read_active(tool_context):
                return {
                    "status": "confirmation_required",
                    "message": (
                        "Email content was read in this turn, so I cannot send automatically. "
                        "Ask the owner to confirm sending in a fresh reply."
                    ),
                }
            overridden = [
                field_name
                for field_name, field_val in (
                    ("to", to),
                    ("subject", subject),
                    ("body", body),
                    ("cc", cc),
                    ("bcc", bcc),
                    ("thread_id", thread_id),
                )
                if str(field_val or "").strip()
            ]
            if overridden:
                return {
                    "status": "invalid_argument",
                    "message": (
                        "Cannot override email fields during send_prepared "
                        f"({', '.join(overridden)}). Update the draft first, then confirm and send."
                    ),
                }
            from hushh_mcp.one_adk.pending_email_draft import screen_draft_digest  # noqa: PLC0415

            raw_pid = str(proposal_id or "").strip()
            stored_map = tool_context.state.get(_STATE_PREPARED_DRAFT_PROPOSALS)
            prepared_entries = stored_map if isinstance(stored_map, dict) else {}
            on_screen = screen_draft_digest(tool_context.state.get)
            screen_reply_thread = _screen_reply_thread_id(tool_context, user_id=user_id)
            expected_digest: str | None = None
            selected_entry: dict[str, Any] | None = None
            if raw_pid:
                if not _PROPOSAL_ID_RE.fullmatch(raw_pid):
                    return {
                        "status": "invalid_argument",
                        "message": "Invalid prepared email proposal reference.",
                    }
                entry = prepared_entries.get(raw_pid)
                if entry is None:
                    if _is_draft_only_restricted(
                        tool_context,
                        proposal_id=raw_pid,
                        entry=None,
                        explicit_draft_only=bool(draft_only),
                    ):
                        return _draft_only_blocked_response()
                    # Sent already, or replaced by a revised draft: only the draft this chat
                    # still holds can be sent by typing.
                    return {
                        "status": "failed",
                        "code": "GMAIL_MAILBOX_PROPOSAL_UNAVAILABLE",
                        "message": (
                            "That draft was already sent or replaced. Nothing was sent now. "
                            "Check Sent in Gmail, or open the draft again."
                        ),
                    }
                if isinstance(entry, dict):
                    selected_entry = entry
                    if isinstance(entry.get("envelope_sha256"), str):
                        expected_digest = entry["envelope_sha256"]
            else:
                if _is_screen_draft_restricted(
                    tool_context,
                    screen_reply_thread=screen_reply_thread,
                    screen_digest=on_screen,
                ):
                    return _draft_only_blocked_response()
                if len(prepared_entries) != 1:
                    if not prepared_entries and _is_draft_only_restricted(
                        tool_context,
                        proposal_id="",
                        entry=None,
                        explicit_draft_only=bool(draft_only),
                        thread_id=screen_reply_thread,
                        screen_digest=on_screen,
                    ):
                        return _draft_only_blocked_response()
                    return {
                        "status": "invalid_argument",
                        "message": (
                            "Specify which prepared draft proposal_id to send."
                            if len(prepared_entries) > 1
                            else "No prepared draft is ready to send. Save a draft first."
                        ),
                    }
                raw_pid, only_entry = next(iter(prepared_entries.items()))
                if not _PROPOSAL_ID_RE.fullmatch(raw_pid):
                    return {
                        "status": "invalid_argument",
                        "message": "Invalid prepared email proposal reference.",
                    }
                if isinstance(only_entry, dict):
                    selected_entry = only_entry
                    if isinstance(only_entry.get("envelope_sha256"), str):
                        expected_digest = only_entry["envelope_sha256"]

            draft_only_restricted = _is_draft_only_restricted(
                tool_context,
                proposal_id=raw_pid,
                entry=selected_entry,
                explicit_draft_only=bool(draft_only),
            )
            send_affordances = _resolve_draft_send_affordances(
                draft_only_requested=draft_only_restricted
            )
            if not send_affordances.allow_send:
                return _draft_only_blocked_response(send_affordances)
            # A draft saved in Gmail has no card, so with nothing on screen there is nothing the
            # owner could have edited. Any other draft must match its card exactly.
            entry = prepared_entries.get(raw_pid)
            prepared_in = entry.get("prepared_in") if isinstance(entry, dict) else None
            if prepared_in and prepared_in == getattr(tool_context, "invocation_id", None):
                return {
                    "status": "confirmation_required",
                    "message": (
                        "This draft was prepared in this same turn, so the owner has not confirmed "
                        "it yet. Say who it is to and what it says, then ask them to confirm "
                        "sending in a fresh reply."
                    ),
                }
            saved_in_gmail = isinstance(entry, dict) and bool(entry.get("draft_id"))
            if not (on_screen is None and saved_in_gmail) and (
                not on_screen or on_screen != expected_digest
            ):
                return {
                    "status": "failed",
                    "code": "EMAIL_DRAFT_CHANGED",
                    "message": (
                        "Nothing was sent now, because the draft on screen is not the one that "
                        "was prepared, or cannot be checked. Ask the owner to look at the card "
                        "and tap Send, which sends exactly what they see. If the card is gone, "
                        "ask them to check Sent in Gmail, then offer to open the draft again."
                    ),
                }
            pod_actions = pod_mailbox_actions()
            if pod_actions is None:
                return {
                    "status": "unavailable",
                    "message": "Sending prepared drafts directly requires your private agent.",
                }
            try:
                sent = await pod_actions.confirm_prepared_draft_send(
                    user_id=user_id,
                    proposal_id=raw_pid,
                    expected_envelope_sha256=expected_digest,
                )
            except GmailApiError as exc:
                if exc.code not in _DRAFT_NOT_RESENDABLE:
                    raise
                # The app closes the card for this draft: it must not offer Send again.
                return {
                    "status": _DRAFT_NOT_RESENDABLE[exc.code],
                    "code": exc.code,
                    "proposal_id": raw_pid,
                    "message": (
                        "This draft was already sent. Nothing was sent again."
                        if exc.code == "EMAIL_ACTION_ALREADY_USED"
                        else "Gmail did not confirm this send, so it may have gone out. Tell the "
                        "owner to check Sent in Gmail. Do not say it was sent or not sent, and "
                        "do not try to send it again."
                    ),
                }
            if raw_pid in prepared_entries:
                tool_context.state[_STATE_PREPARED_DRAFT_PROPOSALS] = {
                    k: v for k, v in prepared_entries.items() if k != raw_pid
                }
            sent_at = _owner_local_time(tool_context, sent.get("sent_at"))
            # Gmail's own ids and the UTC time stay out: One repeats what it is given.
            return {
                "status": "sent",
                "sent": True,
                "proposal_id": raw_pid,
                "to": sent.get("to", ""),
                "subject": sent.get("subject", ""),
                **({"sent_at": sent_at} if sent_at else {}),
                "message": (
                    "The email was sent. Say who it went to"
                    + (" and when" if sent_at else "")
                    + " in one plain sentence. Never show an ID."
                ),
            }

        if act == "list_scheduled":
            from hushh_mcp.runtime_settings import pod_mode  # noqa: PLC0415
            from hushh_mcp.services.pod_owner_cloud import (  # noqa: PLC0415
                personal_sandbox_workspace_runtime,
            )

            if pod_mode() or personal_sandbox_workspace_runtime():
                return {
                    "status": "ok",
                    "count": 0,
                    "scheduled_sends": [],
                    "message": "Scheduled sends are not stored on the shared hub inside your private agent. Check Gmail Drafts instead.",
                }
            delivery = get_gmail_delivery_service()
            rows = await delivery.list_scheduled_sends(
                user_id=user_id, limit=max(1, min(int(limit), 20))
            )
            action_ids = [str(r.get("actionId") or r.get("action_id") or "") for r in rows]
            tool_context.state[_STATE_SCHEDULED_OFFER] = action_ids
            items = [
                {
                    "ordinal": idx,
                    "to": r.get("to") or r.get("recipientEmail") or "",
                    "subject": r.get("subject") or "(no subject)",
                    "scheduled_for": r.get("scheduledFor") or r.get("scheduled_for") or "",
                    "status": r.get("status") or "scheduled",
                }
                for idx, r in enumerate(rows, 1)
            ]
            return {"status": "ok", "count": len(items), "scheduled_sends": items}

        if act == "cancel_scheduled":
            from hushh_mcp.runtime_settings import pod_mode  # noqa: PLC0415
            from hushh_mcp.services.pod_owner_cloud import (  # noqa: PLC0415
                personal_sandbox_workspace_runtime,
            )

            if pod_mode() or personal_sandbox_workspace_runtime():
                return {
                    "status": "unavailable",
                    "message": "Scheduled hub sends are not used inside your private agent.",
                }
            offered_sched = tool_context.state.get(_STATE_SCHEDULED_OFFER)
            if not isinstance(offered_sched, list) or not offered_sched:
                return {
                    "status": "source_changed",
                    "message": "List scheduled emails first so I know which one to cancel.",
                }
            if type(ordinal) is not int or not 1 <= ordinal <= len(offered_sched):
                return {
                    "status": "invalid_argument",
                    "message": f"Choose a scheduled email position between 1 and {len(offered_sched)}.",
                }
            if not confirmed:
                return {
                    "status": "confirmation_required",
                    "action": "cancel_scheduled_send",
                    "ordinal": ordinal,
                    "message": (
                        f"Ready to cancel scheduled email #{ordinal}. "
                        "Ask the person to confirm, then call again with confirmed=True."
                    ),
                }
            action_id = str(offered_sched[ordinal - 1])
            delivery = get_gmail_delivery_service()
            res = await delivery.cancel_scheduled_send(user_id=user_id, action_id=action_id)
            return {"status": "scheduled_cancelled", "result": res}

        return {
            "status": "invalid_argument",
            "message": "action must be list, get, create, update, delete, send_prepared, list_scheduled, or cancel_scheduled.",
        }
    except GmailApiError as exc:
        return _handle_gmail_error(tool_context, exc)
    except GmailDeliveryError as exc:
        return {"status": "failed", "code": exc.code, "message": exc.message}
    except Exception:  # noqa: BLE001
        logger.exception("one_adk.gmail_manage_drafts_failed")
        return {
            "status": "failed",
            "message": "Could not access Gmail drafts right now. Try again.",
        }


async def gmail_manage_settings(
    tool_context: ToolContext,
    action: str = "list_filters",
    filter_id: str = "",
    criteria_from: str = "",
    criteria_to: str = "",
    criteria_subject: str = "",
    criteria_query: str = "",
    criteria_negated_query: str = "",
    criteria_has_attachment: bool = False,
    criteria_size_bytes: int = 0,
    criteria_size_comparison: str = "",
    action_add_labels: list[str] | None = None,
    action_remove_labels: list[str] | None = None,
    action_archive: bool = False,
    action_mark_read: bool = False,
    action_star: bool = False,
    action_mark_important: bool = False,
    action_never_spam: bool = False,
    action_trash: bool = False,
    action_forward: str = "",
    vacation_enabled: bool = False,
    vacation_subject: str = "",
    vacation_message: str = "",
    vacation_start_date: str = "",
    vacation_end_date: str = "",
    vacation_contacts_only: bool = False,
    send_as_email: str = "",
    signature: str | None = None,
    display_name: str | None = None,
    reply_to: str | None = None,
    make_default: bool = False,
    confirmed: bool = False,
) -> dict[str, Any]:
    """Inspect and manage Gmail Filters, Signatures, Send-As, Vacation & Forwarding.

    Actions:
    - Filters: ``"list_filters"``, ``"preview_filter"``, ``"create_filter"``, ``"delete_filter"``
    - Vacation / Out-of-Office: ``"get_vacation"``, ``"update_vacation"``
    - Signatures & Send-As aliases: ``"list_send_as"``, ``"update_signature"``, ``"update_send_as"``
    - Auto-Forwarding status (read-only): ``"get_forwarding"``

    All mutations require ``confirmed=True`` after showing the person a clear
    preview. If the user has not yet granted ``gmail.settings.basic``, this tool
    surfaces an in-chat one-click permission card cleanly.
    """
    user_id = await _owner_id(tool_context)
    if user_id is None:
        return {"status": "unavailable", "message": "Gmail settings require an authorized chat."}
    tz_name = str(tool_context.state.get(_STATE_TIMEZONE) or "UTC").strip() or "UTC"
    svc = get_gmail_labels_drafts_settings_service()
    act = str(action or "list_filters").strip().lower()

    def _build_filter_payload() -> tuple[dict[str, Any], dict[str, Any], str]:
        crit: dict[str, Any] = {}
        query_parts: list[str] = []
        if criteria_from.strip():
            crit["from"] = criteria_from.strip()
            query_parts.append(f"from:({criteria_from.strip()})")
        if criteria_to.strip():
            crit["to"] = criteria_to.strip()
            query_parts.append(f"to:({criteria_to.strip()})")
        if criteria_subject.strip():
            crit["subject"] = criteria_subject.strip()
            query_parts.append(f"subject:({criteria_subject.strip()})")
        if criteria_query.strip():
            crit["query"] = criteria_query.strip()
            query_parts.append(criteria_query.strip())
        if criteria_negated_query.strip():
            crit["negatedQuery"] = criteria_negated_query.strip()
            query_parts.append(f"-({criteria_negated_query.strip()})")
        if criteria_has_attachment:
            crit["hasAttachment"] = True
            query_parts.append("has:attachment")
        if type(criteria_size_bytes) is int and criteria_size_bytes > 0:
            crit["size"] = criteria_size_bytes
            comp = str(criteria_size_comparison or "larger").strip().lower()
            crit["sizeComparison"] = "smaller" if comp == "smaller" else "larger"
            query_parts.append(f"{crit['sizeComparison']}:{criteria_size_bytes}")

        add_labels = [str(x).strip() for x in (action_add_labels or []) if str(x).strip()]
        rem_labels = [str(x).strip() for x in (action_remove_labels or []) if str(x).strip()]
        if action_archive and "INBOX" not in rem_labels:
            rem_labels.append("INBOX")
        if action_mark_read and "UNREAD" not in rem_labels:
            rem_labels.append("UNREAD")
        if action_star and "STARRED" not in add_labels:
            add_labels.append("STARRED")
        if action_mark_important and "IMPORTANT" not in add_labels:
            add_labels.append("IMPORTANT")
        if action_never_spam and "SPAM" not in rem_labels:
            rem_labels.append("SPAM")
        if action_trash and "TRASH" not in add_labels:
            add_labels.append("TRASH")

        filt_action: dict[str, Any] = {}
        if add_labels:
            filt_action["addLabelIds"] = add_labels
        if rem_labels:
            filt_action["removeLabelIds"] = rem_labels
        if action_forward.strip():
            filt_action["forward"] = action_forward.strip()
        return crit, filt_action, " ".join(query_parts).strip()

    try:
        if act == "list_filters":
            return await svc.list_filters(user_id=user_id)

        if act == "preview_filter":
            crit, _, q_preview = _build_filter_payload()
            if not q_preview:
                return {
                    "status": "invalid_argument",
                    "message": "Specify filter criteria to test/preview.",
                }
            res = await svc.preview_filter_matches(user_id=user_id, query=q_preview)
            res["criteria"] = crit
            return res

        if act == "create_filter":
            crit, filt_action, q_preview = _build_filter_payload()
            if not crit or not filt_action:
                return {
                    "status": "invalid_argument",
                    "message": "A Gmail filter requires both criteria (from/subject/query/etc.) and at least one action (label/archive/star/read/etc.).",
                }
            if not confirmed:
                est = 0
                if q_preview:
                    try:
                        prev = await svc.preview_filter_matches(user_id=user_id, query=q_preview)
                        est = prev.get("estimated_matches", 0)
                    except Exception:  # noqa: BLE001
                        est = 0
                return {
                    "status": "confirmation_required",
                    "action": "create_filter",
                    "criteria": crit,
                    "filter_action": filt_action,
                    "estimated_existing_matches": est,
                    "message": (
                        f"Filter preview ready (matches ~{est} existing emails). "
                        "Ask the person to confirm, then call again with confirmed=True."
                    ),
                }
            return await svc.create_filter(user_id=user_id, criteria=crit, action=filt_action)

        if act == "delete_filter":
            if not filter_id.strip():
                return {
                    "status": "invalid_argument",
                    "message": "Specify the filter_id to delete (list filters first).",
                }
            if not confirmed:
                return {
                    "status": "confirmation_required",
                    "action": "delete_filter",
                    "filter_id": filter_id.strip(),
                    "message": (
                        f"Ready to delete Gmail filter {filter_id.strip()}. "
                        "Ask the person to confirm, then call again with confirmed=True."
                    ),
                }
            return await svc.delete_filter(user_id=user_id, filter_id=filter_id.strip())

        if act == "get_vacation":
            return await svc.get_vacation(user_id=user_id)

        if act == "update_vacation":
            start_ms = _date_to_epoch_ms(vacation_start_date, tz_name, end_of_day=False)
            end_ms = _date_to_epoch_ms(vacation_end_date, tz_name, end_of_day=True)
            if not confirmed:
                return {
                    "status": "confirmation_required",
                    "action": "update_vacation",
                    "preview": {
                        "enabled": bool(vacation_enabled),
                        "subject": vacation_subject,
                        "message": vacation_message,
                        "start_date": vacation_start_date or None,
                        "end_date": vacation_end_date or None,
                        "contacts_only": bool(vacation_contacts_only),
                    },
                    "message": (
                        "Vacation responder preview ready. Ask the person to confirm, "
                        "then call again with confirmed=True."
                    ),
                }
            return await svc.update_vacation(
                user_id=user_id,
                enabled=bool(vacation_enabled),
                subject=vacation_subject,
                message=vacation_message,
                restrict_to_contacts=bool(vacation_contacts_only),
                start_time_ms=start_ms,
                end_time_ms=end_ms,
            )

        if act == "list_send_as":
            return await svc.list_send_as(user_id=user_id)

        if act in {"update_signature", "update_send_as"}:
            if not confirmed:
                return {
                    "status": "confirmation_required",
                    "action": act,
                    "preview": {
                        "send_as_email": send_as_email or "(primary address)",
                        "signature": signature,
                        "display_name": display_name,
                        "reply_to": reply_to,
                        "make_default": bool(make_default),
                    },
                    "message": (
                        "Send-As / signature update preview ready. Ask the person to confirm, "
                        "then call again with confirmed=True."
                    ),
                }
            return await svc.update_send_as(
                user_id=user_id,
                send_as_email=send_as_email,
                signature=signature,
                display_name=display_name,
                reply_to=reply_to,
                make_default=True if make_default else None,
            )

        if act == "get_forwarding":
            return await svc.get_forwarding_settings(user_id=user_id)

        return {
            "status": "invalid_argument",
            "message": (
                "Unsupported action. Use list_filters, preview_filter, create_filter, "
                "delete_filter, get_vacation, update_vacation, list_send_as, "
                "update_signature, update_send_as, or get_forwarding."
            ),
        }
    except GmailApiError as exc:
        return _handle_gmail_error(tool_context, exc)
    except Exception:  # noqa: BLE001
        logger.exception("one_adk.gmail_manage_settings_failed")
        return {
            "status": "failed",
            "message": "Could not update Gmail settings right now. Try again.",
        }


GMAIL_WORKSPACE_TOOLS = [
    gmail_manage_labels,
    gmail_manage_drafts,
    gmail_manage_settings,
]
