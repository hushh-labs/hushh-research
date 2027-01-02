"""Reviewed Gmail mailbox actions and To-do follow-ups for One's typed chat.

The Calendar proposal pattern (``hushh_mcp/agents/calendar/tools.py``) applied
to Gmail. The tool resolves the exact messages and returns a confirmation
directive; Gmail changes only when the owner presses the card's control. Gmail
credentials stay inside ``GmailReceiptsService``; message IDs stay server-side.
"""

from __future__ import annotations

import logging
from collections.abc import Awaitable, Callable
from typing import Any
from uuid import uuid4

from google.adk.tools.tool_context import ToolContext

from hushh_mcp.one_adk.email_review_contract import SUMMARY_MAX
from hushh_mcp.one_adk.state_keys import STATE_GMAIL_TODO_REVIEW
from hushh_mcp.services.email_delegated_read import current_mail_read_offer
from hushh_mcp.services.gmail_mailbox_actions import (
    LABEL_ACTIONS,
    MAILBOX_ACTIONS,
    get_gmail_mailbox_actions,
)
from hushh_mcp.services.gmail_metadata_reader import GmailMetadataError, GmailMetadataReader
from hushh_mcp.services.gmail_receipts_service import GmailApiError, get_gmail_receipts_service

logger = logging.getLogger(__name__)

_STATE_USER_ID = "hussh:user_id"
_STATE_CONVERSATION_ID = "hussh:conversation_id"
_STATE_EXECUTION_SURFACE = "temp:one_execution_surface"
_STATE_MAIL_READ_OFFER = "hussh:mail_read_offer"
# The app drains this key into the review card. Subjects and senders travel
# only here, to the owner's card, and are never returned to the tool-bearing
# model: untrusted mail text must not steer One's next tool call.
_STATE_PENDING_DIRECTIVE = "hussh:pending_directive:gmail_mailbox"
# The emails the owner was asked about before they leave Trash.
_STATE_RESTORE_REVIEW = "hussh:mail_restore_review"
_SPARED = "-is:starred -is:important"
# The most emails one change may touch, and the longest list a chat shows them in.
_MAX_CHANGED = 25
_MAX_POSITION = 50
_UNAVAILABLE = "I couldn't reach Gmail just now. Try again in a moment."
# Card and voice copy per action: (verb for the confirm control, summary phrase).
_ACTION_COPY: dict[str, tuple[str, str]] = {
    "archive": ("Archive", "Archive"),
    "add_label": ("Add label", "Add the label “{label}” to"),
    "remove_label": ("Remove label", "Remove the label “{label}” from"),
    "mark_read": ("Mark as read", "Mark as read"),
    "mark_unread": ("Mark as unread", "Mark as unread"),
    "trash": ("Move to Trash", "Move to Trash"),
}
_READ_ERRORS = {
    "connect_required": "Connect Mail in Connections first.",
    "reconnect_required": "Reconnect Mail in Connections to continue.",
    "connection_changed": "Your Mail connection changed. Please try again.",
    "label_not_found": "I couldn't find a Gmail label with that name.",
    "invalid_argument": "Describe which emails to change with a sender, subject, words or dates.",
    "source_changed": (
        "At least one of those emails has already left the inbox, so nothing was prepared. Search "
        "again to see which are still there."
    ),
    "response_too_large": "That selection is too large. Try a narrower description.",
}


_NOT_WHOLE = (
    "I couldn’t get every email in that conversation, so nothing was prepared. Try again, or "
    "change it in Gmail."
)


def _todo_title(value: Any) -> str:
    """Keep a visible Gmail follow-up title short and inert."""

    subject = " ".join(str(value or "").split())
    if not subject:
        subject = "Email follow-up"
    return (f"Follow up: {subject}").encode("utf-8")[:240].decode("utf-8", errors="ignore")


def _todo_read_error(error: GmailApiError) -> dict[str, Any]:
    if error.code == "GMAIL_NOT_CONNECTED":
        return {"status": "connect_required", "message": _READ_ERRORS["connect_required"]}
    if error.code in {"GMAIL_READ_PERMISSION_REQUIRED", "GMAIL_REAUTH_REQUIRED"}:
        return {"status": "reconnect_required", "message": _READ_ERRORS["reconnect_required"]}
    logger.warning("one_adk_gmail_todo_propose_failed code=%s", error.code)
    return {"status": "failed", "message": _UNAVAILABLE}


def _connection_directive(tool_context: ToolContext) -> dict[str, Any]:
    message = "Allow One to organize your Gmail before I can change your mailbox."
    directive = {
        "kind": "action",
        "delegateAgentId": "agent_email",
        "payload": {
            "type": "gmail.connect",
            "purpose": "modify",
            "summary": message,
            "confirmLabel": "Allow Gmail changes",
        },
    }
    tool_context.state[_STATE_PENDING_DIRECTIVE] = directive
    return {
        "status": "connection_required",
        "message": message,
        "next_step": "The app is showing a Gmail permission control. Ask the person to approve it.",
    }


def _summary(action: str, label: str, preview: dict[str, Any], note: str = "") -> tuple[str, str]:
    verb, phrase = _ACTION_COPY[action]
    items = preview.get("untrusted_external_content") or []
    count = len(items)
    noun = "email" if count == 1 else f"{count} emails"
    subject = str(items[0].get("subject") or "") if count == 1 else ""
    target = f"“{subject}”" if subject else noun
    more = " (the first matches only)" if preview.get("truncated") else ""
    summary = f"{phrase.format(label=label)} {target}{more}?{note}"
    if len(summary) > SUMMARY_MAX:
        # The card lists the email itself, so a long subject is not needed here as well.
        summary = (
            f"{phrase.format(label=label)} {'this email' if count == 1 else noun}{more}?{note}"
        )
    return summary, verb


def _resolve_offered_message_ids(
    tool_context: ToolContext,
    *,
    user_id: str,
    ordinals: list[int] | None,
    max_items: int,
) -> tuple[tuple[str, ...] | None, str | None, str | None, dict[str, Any] | None]:
    """Resolve 1-based positions from server-minted ``STATE_MAIL_READ_OFFER``.

    Returns ``(message_ids, account, mailbox, error_response)``. Never accepts
    model-supplied provider IDs.
    """
    if not ordinals:
        return None, None, None, None
    if not isinstance(ordinals, list):
        return (
            None,
            None,
            None,
            {
                "status": "invalid_argument",
                "message": "Choose email positions from the list shown in this chat.",
            },
        )
    clean_ordinals: list[int] = []
    for value in ordinals:
        if type(value) is not int or not 1 <= value <= _MAX_POSITION:
            return (
                None,
                None,
                None,
                {
                    "status": "invalid_argument",
                    "message": "Choose email positions from the list shown in this chat.",
                },
            )
        if value not in clean_ordinals:
            clean_ordinals.append(value)
    if len(clean_ordinals) > max_items:
        return (
            None,
            None,
            None,
            {
                "status": "invalid_argument",
                "message": f"Choose up to {max_items} emails at a time. Nothing was prepared.",
            },
        )

    conversation_id = str(tool_context.state.get(_STATE_CONVERSATION_ID) or "").strip() or "chat"
    offer = current_mail_read_offer(
        tool_context.state.get(_STATE_MAIL_READ_OFFER),
        owner_id=user_id,
        conversation_id=conversation_id,
    )
    if offer is None:
        return (
            None,
            None,
            None,
            {
                "status": "source_changed",
                "message": "That email list expired. Search for those emails again first.",
            },
        )
    resolved: list[str] = []
    for ordinal in clean_ordinals:
        msg_id = offer.message_id_at(ordinal)
        if not msg_id:
            return (
                None,
                None,
                None,
                {
                    "status": "invalid_argument",
                    "message": (
                        f"Only {len(offer.message_ids)} email(s) were shown. "
                        "Choose positions from that list."
                    ),
                },
            )
        if offer.account_id_at(ordinal) not in {None, "default"}:
            return (
                None,
                None,
                None,
                {
                    "status": "invalid_argument",
                    "message": (
                        f"Email {ordinal} is in another connected mailbox. Only email in the main "
                        "mailbox can be changed or added to To-dos from chat. Nothing was changed. Say which emails "
                        "those are, and offer to change the rest."
                    ),
                },
            )
        if msg_id not in resolved:
            resolved.append(msg_id)
    return tuple(resolved), offer.account, offer.mailbox, None


async def _whole_conversations(
    tool_context: ToolContext,
    *,
    user_id: str,
    ordinals: list[int],
    account: str | None,
    within: str = "",
    require_access: Callable[[], Awaitable[None]],
) -> tuple[tuple[str, ...], dict[str, Any] | None]:
    """Every email in the conversations the owner chose, or why the change cannot cover them all.

    ``within`` leaves out the ones without that label, which the change would not touch.
    """
    offer = current_mail_read_offer(
        tool_context.state.get(_STATE_MAIL_READ_OFFER),
        owner_id=user_id,
        conversation_id=str(tool_context.state.get(_STATE_CONVERSATION_ID) or "").strip() or "chat",
    )
    if offer is None:
        return (), {
            "status": "source_changed",
            "message": "That email list expired. Search for those emails again first.",
        }
    chosen = {message: n for n in ordinals if (message := offer.message_id_at(n))}
    # Some lists do not say which conversation an email is in.
    known = {i: tid for i, n in chosen.items() if (tid := offer.thread_id_at(n))}
    try:
        reader = GmailMetadataReader(
            gmail=get_gmail_receipts_service(),
            user_id=user_id,
            require_access=require_access,
            expect_account=account,
        )
        labels = await reader.whole_conversations(list(chosen), known)
    except GmailApiError as exc:
        return (), _todo_read_error(exc)
    except GmailMetadataError as exc:
        if exc.code in {"connect_required", "reconnect_required", "connection_changed"}:
            return (), {"status": exc.code, "message": _READ_ERRORS[exc.code]}
        logger.warning("one_adk_gmail_conversation_read_failed code=%s", exc.code)
        return (), {"status": "failed", "message": _NOT_WHOLE}
    except Exception:  # noqa: BLE001 - the model is told something failed, not why internally
        logger.exception("one_adk_gmail_conversation_read_failed reason=unexpected")
        return (), {"status": "failed", "message": _NOT_WHOLE}
    found = tuple(i for i, held in labels.items() if not within or within in held)
    if not found:
        place = "your Inbox" if within == "INBOX" else "Trash"
        return (), {
            "status": "no_match",
            "message": f"Nothing in that conversation is in {place}.",
        }
    if len(found) > _MAX_CHANGED:
        return (), {
            "status": "too_many",
            "message": (
                f"That is {len(found)} emails, and up to {_MAX_CHANGED} can be changed at a time "
                "here. Nothing was prepared. Change the whole conversation in Gmail."
            ),
        }
    return found, None


def _ask_to_restore(
    tool_context: ToolContext, message_ids: tuple[str, ...], account: str | None, confirmed: bool
) -> dict[str, Any] | None:
    """What to ask before these emails leave Trash, or None once the owner agreed to exactly them.

    A yes is good for one restore, for the emails that were asked about, in a later message than
    the question. A conversation that gained or lost an email since then is asked about again.
    """
    review = {"message_ids": sorted(message_ids), "account": account}
    asked = tool_context.state.get(_STATE_RESTORE_REVIEW)
    turn = getattr(tool_context, "invocation_id", None)
    same = isinstance(asked, dict) and all(asked.get(key) == review[key] for key in review)
    if confirmed is True and same and not (turn and asked.get("turn") == turn):
        tool_context.state[_STATE_RESTORE_REVIEW] = None
        return None
    if not same:
        tool_context.state[_STATE_RESTORE_REVIEW] = {**review, "turn": turn}
    changed = "These are not the emails they were asked about. " if asked and not same else ""
    return {
        "status": "confirmation_required",
        "action": "untrash",
        "count": len(message_ids),
        "message": (
            f"Nothing was recovered yet. {changed}Ready to recover {len(message_ids)} email(s) "
            "from Trash. Ask the person to confirm, then call again with confirmed=True after "
            "they reply."
        ),
    }


_FRIENDLY_ACTION_MAP: dict[str, tuple[str, str]] = {
    "star": ("add_label", "STARRED"),
    "unstar": ("remove_label", "STARRED"),
    "mark_important": ("add_label", "IMPORTANT"),
    "unmark_important": ("remove_label", "IMPORTANT"),
    "unarchive": ("add_label", "INBOX"),
    "move_to_inbox": ("add_label", "INBOX"),
    "mark_spam": ("add_label", "SPAM"),
    "not_spam": ("remove_label", "SPAM"),
}


async def propose_gmail_mailbox_change(
    tool_context: ToolContext,
    action: str,
    query: str = "",
    mailbox: str = "inbox",
    limit: int = 10,
    label: str = "",
    ordinals: list[int] | None = None,
    scope: str = "message",
    confirmed: bool = False,
    newest: bool = False,
) -> dict[str, Any]:
    """Prepare a Gmail mailbox change for the owner's review. Nothing changes until they confirm.

    action is one of archive, unarchive, move_to_inbox, add_label, remove_label,
    mark_read, mark_unread, star, unstar, mark_important, unmark_important,
    mark_spam, not_spam, trash (Gmail's recoverable Trash), or untrash (recover
    messages from Trash — requires confirmed=True after asking).
    Use ``ordinals`` (e.g. ``[1, 3]``) when the owner refers to emails by
    position from the list already shown in this chat — the server resolves the
    exact offered message IDs without re-searching. Set ``scope="thread"`` to
    apply the label/change across every message in the selected thread(s).
    Otherwise pass ``query`` built from the person's description (sender, subject,
    words, unread, dates). Set newest=True only when they ask for their newest or
    latest emails. A trash with neither leaves out starred, important
    and still open mail. mailbox is
    inbox, sent or anywhere. limit is how many matching emails, 1 to 25. label is
    the label name for add_label and remove_label only.
    """
    if getattr(tool_context, "tool_confirmation", None) is not None:
        from hushh_mcp.one_adk.scheduled_action_approval import (
            execute_resumed_scheduled_pod_action,
        )

        return await execute_resumed_scheduled_pod_action(
            tool_context, tool_name="propose_gmail_mailbox_change"
        )
    from hushh_mcp.one_adk.email_specialist_context import STATE_MAIL_CHOICES
    from hushh_mcp.one_adk.request_secrets import resolve_request_secret
    from hushh_mcp.one_adk.workspace_mcp_tools import _owner
    from hushh_mcp.services.mail_saved_brief import has_every_followup, owner_choices

    user_id = await _owner(tool_context, "gmail")
    if user_id is None:
        return {"status": "unavailable", "message": "Mailbox changes require an authorized chat."}

    async def require_access() -> None:
        if await _owner(tool_context, "gmail") != user_id:
            raise PermissionError("Mail owner authority is unavailable")

    whole = str(scope or "message").strip().lower()
    if whole not in {"message", "thread"}:
        return {"status": "invalid_argument", "message": "scope is message or thread."}
    if whole == "thread" and not ordinals:
        return {
            "status": "invalid_argument",
            "message": (
                "Nothing was prepared. Search for the conversation first, then pass its position "
                "in ordinals."
            ),
        }

    raw_action = str(action or "").strip().lower()
    raw_label = str(label or "").strip()

    # Recovering from Trash uses Gmail's dedicated /messages/{id}/untrash endpoint.
    if raw_action == "untrash":
        from hushh_mcp.one_adk.scheduled_action_approval import is_scheduled_action_surface

        if is_scheduled_action_surface(tool_context):
            return {
                "status": "unavailable",
                "message": "Recovering emails from Trash requires an interactive chat session.",
            }
        offered_ids, offered_account, _, ordinal_error = _resolve_offered_message_ids(
            tool_context, user_id=user_id, ordinals=ordinals, max_items=_MAX_CHANGED
        )
        if ordinal_error is not None:
            return ordinal_error
        if not offered_ids:
            return {
                "status": "invalid_argument",
                "message": "Search Trash first (e.g. query='in:trash') and pass ordinals=[...] to recover from Trash.",
            }
        if whole == "thread" and ordinals:
            offered_ids, whole_error = await _whole_conversations(
                tool_context,
                user_id=user_id,
                ordinals=ordinals,
                account=offered_account,
                within="TRASH",
                require_access=require_access,
            )
            if whole_error is not None:
                return whole_error
        if (
            ask := _ask_to_restore(tool_context, offered_ids, offered_account, confirmed)
        ) is not None:
            return ask
        try:
            outcome = await get_gmail_mailbox_actions().untrash(
                user_id=user_id, message_ids=offered_ids, account=offered_account or ""
            )
        except GmailApiError as exc:
            if exc.code == "GMAIL_MODIFY_PERMISSION_REQUIRED":
                return _connection_directive(tool_context)
            if exc.code in {"GMAIL_NOT_CONNECTED", "GMAIL_REAUTH_REQUIRED"}:
                return _todo_read_error(exc)
            return {"status": "failed", "message": exc.message}
        count, total = outcome["count"], outcome["total"]
        if outcome["status"] == "executed":
            return {"status": "untrashed", "count": count}
        if outcome["status"] == "partially_executed":
            message = (
                f"Recovered {count} of {total} emails from Trash. Gmail refused the other "
                f"{total - count}, which were not changed. Offer to try again."
            )
        else:
            message = (
                f"Gmail confirmed {count} of {total} emails recovered from Trash. The others may or "
                "may not have been. Ask the person to check Trash in Gmail before trying again."
            )
        return {**outcome, "message": message}

    if raw_action in _FRIENDLY_ACTION_MAP:
        resolved_action, resolved_label = _FRIENDLY_ACTION_MAP[raw_action]
    else:
        resolved_action, resolved_label = raw_action, raw_label

    if resolved_action == "remove_label" and resolved_label.upper() == "INBOX":
        resolved_action, resolved_label = "archive", ""
    if resolved_action == "archive":
        from hushh_mcp.one_adk.turn_dispatch import archive_matches, current_plan

        plan = current_plan(tool_context)
        offer = current_mail_read_offer(
            tool_context.state.get(_STATE_MAIL_READ_OFFER),
            owner_id=user_id,
            conversation_id=str(tool_context.state.get(_STATE_CONVERSATION_ID) or "").strip()
            or "chat",
        )
        scoped = bool(ordinals or query.strip())
        if plan and plan.get("unavailable") is True:
            # A failed planner cannot supply a quote. Keep an explicit search
            # or bind the selected positions to the list seen before planning.
            if ordinals:
                scoped = (
                    isinstance(ordinals, list)
                    and len(ordinals) <= 25
                    and archive_matches(
                        {"shown": plan.get("archive_shown", []), "archive_ordinals": ordinals},
                        offer,
                        ordinals,
                        query,
                    )
                )
        elif plan:
            scoped = (
                scoped
                and plan.get("scoped") is True
                and archive_matches(plan, offer, ordinals, query)
            )
        if not scoped:
            return {
                "status": "input_required",
                "reason_code": "archive_scope_required",
                "message": "Which emails should I archive? Choose messages or specify a sender, subject or date range.",
            }
    if resolved_action not in MAILBOX_ACTIONS:
        return {"status": "invalid_action", "message": "Choose one mailbox change."}
    if (resolved_action in LABEL_ACTIONS) != bool(resolved_label):
        return {"status": "invalid_label", "message": "Name the label for a label change only."}

    offered_ids, offered_account, offered_mailbox, ordinal_error = _resolve_offered_message_ids(
        tool_context,
        user_id=user_id,
        ordinals=ordinals,
        max_items=_MAX_CHANGED,
    )
    if ordinal_error is not None:
        return ordinal_error

    # A number that cannot be read as asked is never swapped for another one.
    if offered_ids is None and (type(limit) is not int or not 1 <= limit <= _MAX_CHANGED):
        return {"status": "invalid_argument", "message": "Choose between 1 and 25 emails."}

    if whole == "thread" and ordinals:
        offered_ids, whole_error = await _whole_conversations(
            tool_context,
            user_id=user_id,
            ordinals=ordinals,
            account=offered_account,
            # An archive touches the Inbox only, so the owner's own replies are not part of it.
            within="INBOX" if resolved_action == "archive" else "",
            require_access=require_access,
        )
        if whole_error is not None:
            return whole_error

    # A Trash that names no emails must never take the ones that matter most.
    spare = (
        resolved_action == "trash"
        and offered_ids is None
        and not str(query or "").strip()
        and newest is not True
    )
    try:
        await require_access()
        propose_kwargs: dict[str, Any] = {
            "user_id": user_id,
            "action": resolved_action,
            "query": str(query or ""),
            "mailbox": offered_mailbox or str(mailbox or "inbox"),
            "limit": limit if offered_ids is None else len(offered_ids),
            "label": resolved_label,
            "require_access": require_access,
        }
        if offered_ids is not None:
            propose_kwargs["message_ids"] = offered_ids
            propose_kwargs["expect_account"] = offered_account
        elif spare:
            choices = owner_choices(
                resolve_request_secret(tool_context.state.get(STATE_MAIL_CHOICES))
            )
            propose_kwargs.update(
                query=_SPARED,
                spare=True,
                followups=choices.followups if choices else None,
                all_followups=has_every_followup(choices),
            )
        proposal = await get_gmail_mailbox_actions().propose(**propose_kwargs)
    except GmailApiError as exc:
        if exc.code == "GMAIL_MODIFY_PERMISSION_REQUIRED":
            return _connection_directive(tool_context)
        if exc.code in {"GMAIL_NOT_CONNECTED", "GMAIL_REAUTH_REQUIRED"}:
            return _todo_read_error(exc)
        logger.warning("one_adk_gmail_mailbox_propose_failed code=%s", exc.code)
        return {"status": "failed", "message": _UNAVAILABLE}
    except GmailMetadataError as exc:
        return {"status": exc.code, "message": _READ_ERRORS.get(exc.code, _UNAVAILABLE)}
    except Exception:  # noqa: BLE001 - the model is told something failed, not why internally
        logger.exception("one_adk_gmail_mailbox_propose_failed reason=unexpected")
        return {"status": "failed", "message": _UNAVAILABLE}
    if proposal["status"] == "followups_unchecked":
        return {
            "status": "followups_unchecked",
            "message": (
                "I couldn’t check all your follow-ups, so I didn’t pick any emails for Trash."
                " Name a sender or a topic."
            ),
        }
    preview = proposal["preview"]
    if proposal["status"] == "no_match":
        return {
            "status": "no_match",
            "message": (
                "Every recent email is starred, important or still open in Mail, so nothing was"
                " prepared. Name a sender or a topic to clean up older ones."
                if spare
                else "No emails matched that description, so nothing was prepared."
            ),
        }
    if whole == "thread" and len(preview["untrusted_external_content"]) < len(offered_ids or ()):
        # The card cannot list them all, and it may only change what it lists.
        return {"status": "failed", "message": _NOT_WHOLE}
    note = ""
    if spare:
        note = " Emails that are starred, important or listed as open in Mail are left out."
    summary, confirm_label = _summary(resolved_action, resolved_label, preview, note)
    messages = [
        {
            "subject": item.get("subject"),
            "sender": item.get("sender"),
            "receivedAt": item.get("received_at"),
        }
        for item in preview["untrusted_external_content"]
    ]
    directive = {
        "kind": "action",
        "delegateAgentId": "agent_email",
        "payload": {
            "type": "gmail.execute_mailbox_proposal",
            "proposalId": proposal["proposal_id"],
            "action": resolved_action,
            "label": resolved_label or None,
            "summary": summary,
            "confirmLabel": confirm_label,
            "expiresAt": proposal["expires_at"],
            "messages": messages,
            "truncated": bool(preview.get("truncated")),
        },
    }
    from hushh_mcp.one_adk.scheduled_action_approval import (
        is_scheduled_action_surface,
        park_scheduled_pod_action,
    )

    if is_scheduled_action_surface(tool_context):
        return await park_scheduled_pod_action(
            tool_context,
            tool_name="propose_gmail_mailbox_change",
            raw_arguments={
                "action": action,
                "query": query,
                "mailbox": mailbox,
                "limit": limit,
                "label": label,
            },
            proposal_id=proposal["proposal_id"],
            connector_id="gmail",
            connector_label="Gmail",
            tool_label=confirm_label,
            expires_at=proposal["expires_at"],
            display_arguments={
                "summary": summary,
                "action": resolved_action,
                "label": resolved_label,
                "matchedEmails": len(messages),
                "messages": messages,
            },
        )
    tool_context.state[_STATE_PENDING_DIRECTIVE] = directive
    return {
        "status": "confirmation_required",
        "action": action,
        "count": len(messages),
        "first_matches_only": bool(preview.get("truncated")),
        **({"left_out": "starred, important and still open emails"} if spare else {}),
        "message": (
            "The app is showing the exact emails for the owner's confirmation. "
            "Nothing changes in Gmail until they press the confirmation control."
        ),
    }


async def propose_gmail_todo(
    tool_context: ToolContext,
    query: str = "",
    mailbox: str = "inbox",
    limit: int = 10,
    ordinals: list[int] | None = None,
) -> dict[str, Any]:
    """Prepare selected Gmail follow-ups for the owner's To-do list.

    Use only when the owner explicitly asks to add named email follow-ups to
    their list. Use ``ordinals`` (e.g. ``[2]``) when referring to emails shown
    earlier in this chat; otherwise pass ``query`` built from the owner's
    description (leave empty only for their newest mail). No Gmail message is
    changed, and an email's received time is never treated as a due date.
    """

    from hushh_mcp.one_adk.workspace_mcp_tools import _owner

    user_id = await _owner(tool_context, "gmail")
    if user_id is None:
        return {"status": "unavailable", "message": "Gmail follow-ups require an authorized chat."}

    offered_ids, offered_account, offered_mailbox, ordinal_error = _resolve_offered_message_ids(
        tool_context,
        user_id=user_id,
        ordinals=ordinals,
        max_items=10,
    )
    if ordinal_error is not None:
        return ordinal_error

    async def require_access() -> None:
        if await _owner(tool_context, "gmail") != user_id:
            raise PermissionError("Mail owner authority is unavailable")

    if offered_ids is None and (type(limit) is not int or not 1 <= limit <= 10):
        return {"status": "invalid_argument", "message": "Choose between 1 and 10 emails."}
    bounded_limit = limit if offered_ids is None else 10
    normalized_mailbox = str(mailbox or "inbox")
    normalized_query = str(query or "")
    operation = "search_inbox" if normalized_query.strip() else "list_recent"
    arguments: dict[str, Any] = {"mailbox": normalized_mailbox, "limit": bounded_limit}
    if operation == "search_inbox":
        arguments["query"] = normalized_query
    try:
        if offered_ids is not None:
            reader = GmailMetadataReader(
                gmail=get_gmail_receipts_service(),
                user_id=user_id,
                require_access=require_access,
                expect_account=offered_account,
            )
            targets = await reader.resolve_targets_by_ids(
                offered_ids,
                mailbox=offered_mailbox or "anywhere",
            )
            preview = targets.preview
        else:
            reader = GmailMetadataReader(
                gmail=get_gmail_receipts_service(),
                user_id=user_id,
                require_access=require_access,
            )
            preview = await reader.read(operation, arguments)
        await require_access()
    except GmailApiError as exc:
        return _todo_read_error(exc)
    except GmailMetadataError as exc:
        return {"status": exc.code, "message": _READ_ERRORS.get(exc.code, _UNAVAILABLE)}
    except PermissionError:
        raise
    except Exception:  # noqa: BLE001 - provider errors never enter the chat transcript
        logger.exception("one_adk_gmail_todo_propose_failed reason=unexpected")
        return {"status": "failed", "message": _UNAVAILABLE}

    messages = list(preview.get("untrusted_external_content") or [])
    if not messages:
        return {"status": "no_match", "message": "No emails matched that description."}

    proposal_id = f"gmail_todo_{uuid4().hex}"
    visible_messages = [
        {
            "subject": item.get("subject"),
            "sender": item.get("sender"),
            "receivedAt": item.get("received_at"),
        }
        for item in messages
    ]
    todos = [
        {"id": f"{proposal_id}:{index}", "title": _todo_title(item.get("subject"))}
        for index, item in enumerate(messages, start=1)
    ]
    noun = "this email" if len(todos) == 1 else f"these {len(todos)} emails"
    more = " (the first matches only)" if preview.get("truncated") else ""
    directive = {
        "kind": "action",
        "delegateAgentId": "agent_email",
        "payload": {
            "type": "gmail.create_todos",
            "proposalId": proposal_id,
            "summary": f"Add follow-ups for {noun}{more} to your To-do list?",
            "confirmLabel": "Add to To-do list",
            "messages": visible_messages,
            "todos": todos,
            "truncated": bool(preview.get("truncated")),
        },
    }
    tool_context.state[STATE_GMAIL_TODO_REVIEW] = directive
    return {
        "status": "confirmation_required",
        "count": len(todos),
        "first_matches_only": bool(preview.get("truncated")),
        "message": "Follow-ups are prepared. The owner must confirm before any tasks are saved.",
    }


GMAIL_MAILBOX_TOOLS = [propose_gmail_mailbox_change, propose_gmail_todo]
