"""Bounded checks and the result for One's typed-chat Gmail draft tool.

``agent_tree.open_gmail_email_draft`` keeps the model-facing signature and
docstring. This module holds its field limits, resolves recipients under the
app's draft contract and assembles the draft-opened result, so the tool body
stays a short sequence of authority checks.
"""

from __future__ import annotations

import logging
import re
from collections.abc import Sequence
from typing import Any

from hushh_mcp.one_adk.choice_answer import ASK_WITH_BUTTONS, choice_buttons, without_numbers
from hushh_mcp.one_adk.email_draft_choices import CHOICES_TAIL, RecipientPick
from hushh_mcp.one_adk.email_draft_readiness import gmail_send_readiness
from hushh_mcp.one_adk.email_draft_recipients import (
    LOOKUP_UNAVAILABLE,
    MAX_RECIPIENT_FIELD_LENGTH,
    resolve_draft_recipients,
)
from hushh_mcp.one_adk.email_recipient_offer import (
    asked_now,
    close_offer,
    draft_names,
    number_choices,
    offered_source,
    offers_choices,
    open_offer,
    settled_names,
    take_choices,
    taken_addresses,
    use_settled,
    without_addresses,
)
from hushh_mcp.one_adk.event_guests import on_own_event
from hushh_mcp.one_adk.mail_instruction import draft_opened_message, needs_draft_addresses
from hushh_mcp.one_adk.pending_email_draft import STATE_PENDING_EMAIL_DRAFT
from hushh_mcp.one_adk.people_context import reach, settled_people
from hushh_mcp.one_adk.people_offers import note_people, offer_cards
from hushh_mcp.one_adk.person_lookup import (
    PLAIN_REPLY,
    PersonLookup,
    active_connections,
    lookup_people,
)
from hushh_mcp.one_adk.request_secrets import resolve_request_secret
from hushh_mcp.services.spoken_name_resolver import normalize_spoken_name

logger = logging.getLogger(__name__)

_FIELD_LIMITS = {
    "to": MAX_RECIPIENT_FIELD_LENGTH,
    "cc": MAX_RECIPIENT_FIELD_LENGTH,
    "bcc": MAX_RECIPIENT_FIELD_LENGTH,
    "subject": 512,
    "body": 12_000,
    "recipient_names": 512,
    "cc_names": 512,
    "recipient_choices": MAX_RECIPIENT_FIELD_LENGTH,
}
# Refusals about who a name means. The rest are about a malformed field.
_PERSON_REFUSALS = frozenset(
    {
        "recipient_choice_needed",
        "recipient_not_found",
        "recipient_email_unavailable",
        "recipient_lookup_unavailable",
    }
)
_PICK_BY_NUMBER = (
    "Show each choice with its number. When the owner answers, call again with the same fields "
    "and the numbers they took in recipient_choices, comma-separated. That settles it: never "
    "ask for the full address of someone with a number. "
)
_PICK_ON_BUTTON = (
    f"{ASK_WITH_BUTTONS}When the owner answers, call again with the same fields. That settles it: "
    "never ask for the full address of someone on a button. "
)
_DRIVE_FILE_ID_LIMIT = 256
_RECIPIENT_FIELDS = ("to", "cc", "bcc", "recipient_names", "cc_names", "recipient_choices")
_NAME_FIELDS = ("recipient_names", "cc_names", "recipient_choices")
_ADDRESS_REQUIRED = {
    "status": "recipient_address_required",
    "message": (
        "This app can't take names. Look the email up with list_my_connections and call "
        "again with it in to (cc for cc); ask one question only if the name matches "
        "several connections or has no email."
    ),
}


def _on_buttons(
    context: Any, user_id: str, views: list[dict[str, Any]]
) -> tuple[list[dict[str, Any]], dict[str, Any], str]:
    """The people, the buttons for their choices, and how One asks about them."""
    steps = choice_buttons(context, asked_now(context, user_id))
    # Someone found on Hussh is numbered beside the addresses, and is not one of these buttons.
    if not steps or any(view.get("directory_matches") for view in views):
        return views, {}, _PICK_BY_NUMBER
    return [without_numbers(view) for view in views], {"next_steps": steps}, _PICK_ON_BUTTON


def draft_field_refusal(fields: dict[str, Any], drive_file_id: Any) -> dict[str, Any] | None:
    """Refuse an oversized or non-text field before any read or directive."""
    for name, value in fields.items():
        if not isinstance(value, str) or len(value.strip()) > _FIELD_LIMITS[name]:
            return {
                "status": "invalid_draft",
                "message": "Keep the editable mail draft within the supported size and try again.",
            }
    if len(str(drive_file_id or "").strip()) > _DRIVE_FILE_ID_LIMIT:
        return {
            "status": "invalid_file_selection",
            "message": "Choose one Drive file to attach and try again.",
        }
    return None


async def with_people(
    user_id: str,
    envelope: dict[str, Any],
    names: list[str],
    *,
    directory_names: list[str],
    context: Any = None,
    fields: dict[str, str] | None = None,
    look: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Add every named person's status to a refusal, which names only the first problem.

    With the chat's ``context`` and the call's ``fields``, every choice also gets a number
    the owner can answer with. ``look`` holds the rest of ``people_context.reach``.
    """
    look = look or {}
    if envelope.get("status") not in _PERSON_REFUSALS or not names:
        return envelope
    buttons: dict[str, Any] = {}
    if fields is None or not offers_choices(context):
        people = await lookup_people(user_id, names, directory_names=directory_names, **look)
        views, how = [without_addresses(person) for person in people], ""
    else:
        settled = settled_names(context, user_id)
        rows = await active_connections(user_id)
        waiting = [name for name in names if normalize_spoken_name(name) not in settled]
        people = await lookup_people(
            user_id, waiting, directory_names=directory_names, rows=rows, **look
        )
        note_people(context, user_id, people)
        views, numbered = number_choices(context, user_id, rows or [], people, fields)
        views, buttons, how = _on_buttons(context, user_id, views)
        how = how if numbered or buttons else ""
        views += [{"name": n, "status": "settled"} for n in names if n not in waiting]
        if numbered:
            message = str(envelope["message"]).removesuffix(CHOICES_TAIL)
            if normalize_spoken_name(str(envelope.get("name") or "")) in numbered:
                message = f"Several people match {envelope['name']}. Ask which one they mean."
            envelope = {k: v for k, v in envelope.items() if k != "choices"} | {"message": message}
    result = {
        **envelope,
        "people": views,
        **buttons,
        "next_step": (
            f"Cover everyone in people at once{'' if buttons else ', numbering any choices'}. Someone on Hussh but not "
            "connected needs a connection request or an email address from the owner. "
            f"{how}{PLAIN_REPLY}"
        ),
    }
    if context is None:
        return result
    return await offer_cards(context, user_id, result, resume=True)


def _confirmed_addresses(context: Any, user_id: str, rows: list[dict[str, Any]]) -> set[str]:
    """Addresses the owner typed, was already shown in this chat, or has a connection with."""
    from hushh_mcp.agents.calendar.participant_intake import typed_addresses
    from hushh_mcp.agents.calendar.request_scope import (
        _extract_user_content_text,
        current_user_messages,
    )

    turn = str(getattr(context, "invocation_id", "") or "")
    events = getattr(getattr(context, "session", None), "events", None) or []
    # An earlier reply counts because the owner answered after reading it. This turn's own
    # tool results and replies never do.
    texts = [
        _extract_user_content_text(getattr(event, "content", None))
        for event in events
        if str(getattr(event, "invocation_id", "") or "") != turn
    ]
    texts += current_user_messages(context)
    texts.append(str(resolve_request_secret(context.state.get(STATE_PENDING_EMAIL_DRAFT)) or ""))
    confirmed = {address.casefold() for text in texts for address in typed_addresses(text or "")}
    confirmed |= {str(row.get("email") or "").casefold() for row in rows}
    return confirmed | {
        one["email"].casefold() for one in settled_people(context, user_id).values()
    }


def _unconfirmed(fields: dict[str, str], confirmed: set[str]) -> dict[str, tuple[str, str]]:
    """Addresses One supplied by itself, each with a name to ask about and its field."""
    from hushh_mcp.agents.calendar.participant_intake import typed_addresses

    return {
        address: (" ".join(re.findall(r"[^\W\d_]+", address.split("@")[0])) or "this person", role)
        for role in ("to", "cc", "bcc")
        for address in typed_addresses(fields[role])
        if address.casefold() not in confirmed
    }


def _ask_first(
    context: Any,
    user_id: str,
    rows: list[dict[str, Any]],
    fields: dict[str, str],
    found: dict[str, tuple[str, str]],
) -> dict[str, Any]:
    """Offer the addresses One found by itself. The owner takes one before a draft opens."""
    logger.info("one.email_draft.recipients outcome=unconfirmed")
    people = [
        PersonLookup(
            name,
            "address_from_history",
            history=(
                {
                    "name": name,
                    "email": address,
                    "source": offered_source(context, user_id, address),
                },
            ),
        )
        for address, (name, _role) in found.items()
    ]
    roles = {normalize_spoken_name(name): role for name, role in found.values()}
    views, _ = number_choices(context, user_id, rows, people, fields, roles)
    views, buttons, how = _on_buttons(context, user_id, views)
    return {
        "status": "recipient_choice_needed",
        "message": "The owner has not chosen the address found for "
        f"{', '.join(name for name, _role in found.values())}.",
        "people": views,
        **buttons,
        "next_step": f"Ask in one short question whether to use it. {how}{PLAIN_REPLY}",
    }


async def resolve_draft(
    user_id: str, fields: dict[str, str], context: Any, *, own_address: str = ""
) -> dict[str, Any]:
    """The resolved envelope for this chat, or everything One still has to ask about.

    ``own_address`` is the owner's own mailbox, when the server filled it in. It confirms
    that one address and nobody else's.
    """
    picks: list[RecipientPick] = []
    numbered = offers_choices(context) and not needs_draft_addresses(context.state.get)
    if numbered:
        rows: list[dict[str, Any]] = []
        settled = settled_people(context, user_id)
        addressed = any("@" in fields[role] for role in ("to", "cc", "bcc"))
        if open_offer(context, user_id) or settled or addressed:
            read = await active_connections(user_id)
            if read is None and open_offer(context, user_id):
                return dict(LOOKUP_UNAVAILABLE)
            rows = read or []
        if open_offer(context, user_id):
            fields, picks = await take_choices(context, user_id, rows, fields)
        connected = {str(row.get("email") or "").casefold() for row in rows}
        fields = use_settled(fields, settled, connected)
        confirmed = _confirmed_addresses(context, user_id, rows) | {own_address.casefold()}
        # What the owner took just now counts for this draft, and a contact's address only here.
        confirmed |= taken_addresses(context, user_id)
        if addressed and (found := _unconfirmed(fields, confirmed)):
            # The owner named their own event, so its guests need no second question.
            guests = on_own_event(context, user_id, found)
            found = {a: one for a, one in found.items() if a.casefold() not in guests}
            if found:
                return _ask_first(context, user_id, rows, fields, found)
    envelope = await draft_envelope(user_id, fields, context.state, picks)
    if envelope.get("status") == "ok":
        if numbered:
            close_offer(context)
        return envelope
    names = draft_names(fields)
    look = reach(context, user_id, names)
    allowed = look.pop("directory_names")
    if not numbered:
        return await with_people(user_id, envelope, names, directory_names=allowed, look=look)
    return await with_people(
        user_id, envelope, names, directory_names=allowed, context=context, fields=fields, look=look
    )


async def draft_envelope(
    user_id: str, fields: dict[str, str], state: Any, picks: Sequence[RecipientPick] = ()
) -> dict[str, Any]:
    """The resolved envelope, or a refusal whose message names One's next step.

    An app before draft contract 2 shows the call's own To, Cc and Bcc, never the
    envelope, so for it any name or choice ref is refused: one in those fields
    before a lookup, one in to, cc or bcc once it resolves. One then looks the
    address up.
    """
    legacy = needs_draft_addresses(state.get)
    if legacy and any(fields[name].strip() for name in _NAME_FIELDS):
        logger.info("one.email_draft.recipients outcome=legacy_names")
        return dict(_ADDRESS_REQUIRED)
    envelope = await resolve_draft_recipients(
        user_id, **{k: fields[k] for k in _RECIPIENT_FIELDS}, picks=picks
    )
    if legacy and envelope.get("status") == "ok" and envelope.get("recipients"):
        logger.info("one.email_draft.recipients outcome=legacy_names")
        return dict(_ADDRESS_REQUIRED)
    return envelope


async def draft_opened_result(
    user_id: str,
    envelope: dict[str, Any],
    *,
    prefilled: bool,
    draft_only: bool = False,
) -> dict[str, Any]:
    """The draft-opened result: resolved envelope, matched names, affordances, and readiness.

    One reads this result for the current turn, and the live card takes its
    recipients, draft-only affordances, and send readiness from it. Durable history
    keeps neither this call's draft fields nor its result: ``external_read_projection``
    empties the call's arguments and replaces its result with a redaction marker before
    a session is stored. The request text and any Drive file ID remain in the
    pending directive (``hussh:pending_directive:gmail_email_draft``), which is
    stored with the session.
    """
    from hushh_mcp.one_adk.capability_contract import (  # noqa: PLC0415
        SettledExecutionState,
        resolve_card_affordances,
        resolve_tool_capability,
    )

    is_draft_only = bool(draft_only)
    resolved_clarifications: set[str] = set()
    if str(envelope.get("to") or "").strip():
        resolved_clarifications.add("recipient")
    if prefilled:
        resolved_clarifications.add("subject_or_body")
    affordances = resolve_card_affordances(
        resolve_tool_capability("open_gmail_email_draft"),
        SettledExecutionState(
            draft_only_requested=is_draft_only,
            resolved_clarifications=frozenset(resolved_clarifications),
            supports_draft_save=True,
            send_label="Send",
            save_draft_label="Save draft",
        ),
    )
    if not affordances.allow_send and is_draft_only:
        return {
            "status": "draft_opened",
            "prefilled": prefilled,
            "envelope": {key: envelope[key] for key in ("to", "cc", "bcc")},
            "recipients": envelope["recipients"],
            "gmail_send": None,
            "primary_action": "save_draft",
            "draft_only": True,
            "allow_send": False,
            "affordances": affordances.to_dict(),
            "message": (
                "An editable draft is open. It is draft-only: review, edit, or tap "
                "Save draft to save it to Gmail Drafts without sending."
            ),
        }
    gmail_send = await gmail_send_readiness(user_id)
    return {
        "status": "draft_opened",
        "prefilled": prefilled,
        "envelope": {key: envelope[key] for key in ("to", "cc", "bcc")},
        "recipients": envelope["recipients"],
        "gmail_send": gmail_send,
        "draft_only": False,
        "allow_send": affordances.allow_send,
        "affordances": affordances.to_dict(),
        "message": draft_opened_message(gmail_send),
    }


__all__ = [
    "draft_envelope",
    "draft_field_refusal",
    "draft_names",
    "draft_opened_result",
    "resolve_draft",
    "with_people",
]
