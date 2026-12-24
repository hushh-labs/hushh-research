"""Bounded checks and the result for One's typed-chat Gmail draft tool.

``agent_tree.open_gmail_email_draft`` keeps the model-facing signature and
docstring. This module holds its field limits, resolves recipients under the
app's draft contract and assembles the draft-opened result, so the tool body
stays a short sequence of authority checks.
"""

from __future__ import annotations

import logging
from collections.abc import Sequence
from typing import Any

from hushh_mcp.one_adk.email_draft_choices import CHOICES_TAIL, RecipientPick
from hushh_mcp.one_adk.email_draft_readiness import gmail_send_readiness
from hushh_mcp.one_adk.email_draft_recipients import (
    LOOKUP_UNAVAILABLE,
    MAX_RECIPIENT_FIELD_LENGTH,
    resolve_draft_recipients,
)
from hushh_mcp.one_adk.email_recipient_offer import (
    close_offer,
    draft_names,
    number_choices,
    offers_choices,
    open_offer,
    settled_names,
    take_choices,
    without_addresses,
)
from hushh_mcp.one_adk.mail_instruction import draft_opened_message, needs_draft_addresses
from hushh_mcp.one_adk.person_lookup import (
    PLAIN_REPLY,
    active_connections,
    lookup_people,
    owner_said,
)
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
) -> dict[str, Any]:
    """Add every named person's status to a refusal, which names only the first problem.

    With the chat's ``context`` and the call's ``fields``, every choice also gets a number
    the owner can answer with.
    """
    if envelope.get("status") not in _PERSON_REFUSALS or not names:
        return envelope
    if fields is None or not offers_choices(context):
        people = await lookup_people(user_id, names, directory_names=directory_names)
        views, how = [without_addresses(person) for person in people], ""
    else:
        settled = settled_names(context, user_id)
        rows = await active_connections(user_id)
        waiting = [name for name in names if normalize_spoken_name(name) not in settled]
        people = await lookup_people(user_id, waiting, directory_names=directory_names, rows=rows)
        views, numbered = number_choices(context, user_id, rows or [], people, fields)
        views += [{"name": n, "status": "settled"} for n in names if n not in waiting]
        how = _PICK_BY_NUMBER if numbered else ""
        if numbered:
            message = str(envelope["message"]).removesuffix(CHOICES_TAIL)
            if normalize_spoken_name(str(envelope.get("name") or "")) in numbered:
                message = f"Several people match {envelope['name']}. Ask which one they mean."
            envelope = {k: v for k, v in envelope.items() if k != "choices"} | {"message": message}
    return {
        **envelope,
        "people": views,
        "next_step": (
            "Settle everyone in people at once, numbering any choices. Someone on Hussh but not "
            "connected needs a connection request or an email address from the owner. A source "
            f"in unavailable was not checked, so never say that person is missing. {how}{PLAIN_REPLY}"
        ),
    }


async def resolve_draft(user_id: str, fields: dict[str, str], context: Any) -> dict[str, Any]:
    """The resolved envelope for this chat, or everything One still has to ask about."""
    picks: list[RecipientPick] = []
    numbered = offers_choices(context) and not needs_draft_addresses(context.state.get)
    if numbered and open_offer(context, user_id):
        rows = await active_connections(user_id)
        if rows is None:
            return dict(LOOKUP_UNAVAILABLE)
        fields, picks = take_choices(context, user_id, rows, fields)
    envelope = await draft_envelope(user_id, fields, context.state, picks)
    if envelope.get("status") == "ok":
        if numbered:
            close_offer(context)
        return envelope
    names = draft_names(fields)
    allowed = owner_said(context, names)
    if not numbered:
        return await with_people(user_id, envelope, names, directory_names=allowed)
    return await with_people(
        user_id, envelope, names, directory_names=allowed, context=context, fields=fields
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
    user_id: str, envelope: dict[str, Any], *, prefilled: bool
) -> dict[str, Any]:
    """The draft-opened result: resolved envelope, matched names and send readiness.

    One reads this result for the current turn, and the live card takes its
    recipients and send readiness from it. Durable history keeps neither this
    call's draft fields nor its result: ``external_read_projection`` empties
    the call's arguments and replaces its result with a redaction marker before
    a session is stored. The request text and any Drive file ID remain in the
    pending directive (``hussh:pending_directive:gmail_email_draft``), which is
    stored with the session.
    """
    gmail_send = await gmail_send_readiness(user_id)
    return {
        "status": "draft_opened",
        "prefilled": prefilled,
        "envelope": {key: envelope[key] for key in ("to", "cc", "bcc")},
        "recipients": envelope["recipients"],
        "gmail_send": gmail_send,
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
