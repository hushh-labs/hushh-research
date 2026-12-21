"""Admission to automatic tracking is narrower than admission to Overview.

The Overview agent decides meaning and consequence. This module checks that an
affirmative decision is backed by a direct, answerable, unambiguous source.
There is no subject or body keyword classifier and no silent promotion of
older findings that lack the model's classification.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from hushh_mcp.services.calendar_email_followup_relevance import quoted_or_signature_regions
from hushh_mcp.services.mail_card_copy import is_automated_sender

if TYPE_CHECKING:
    from hushh_mcp.services.mail_overview_brief import Message


def answerable(address: str | None) -> bool:
    if not address or address.count("@") != 1 or any(c.isspace() for c in address):
        return False
    local, domain = address.casefold().split("@")
    # These are mailbox identities, not words in the message. A notification
    # sender can still carry useful information without being a counterparty.
    base = local.partition("+")[0]
    return bool(
        domain
        and base
        and not is_automated_sender(address)
        and base not in {"alert", "alerts", "calendar-notification", "calendar-notifications"}
        and not base.endswith("[bot]")
    )


def direct_recipient(message: Message) -> str | None:
    """A sent request must be addressed to exactly one other mailbox."""
    if (
        message.direction != "sent"
        or not message.sender_is_owner
        or message.recipients != 1
        or len(message.to_addresses) != 1
        or message.audience is not None
        or message.automated
    ):
        return None
    address = message.to_addresses[0]
    if address.casefold() == (message.from_address or "").casefold() or not answerable(address):
        return None
    return message.to or address


def source_quote(body: str, quote: str, limit: int) -> str:
    """Recover original line wraps so the watch can re-open the exact span.

    The Overview normalizes spaces. Never relax casing, punctuation, uniqueness
    or the evidence budget for a watch. Display-only evidence can stay normalized.
    """
    if quote in body:
        return quote
    compact = " ".join(body.split())
    start = compact.find(quote)
    if start < 0 or compact.count(quote) != 1:
        return quote
    # Map a compact string's character offsets back to the unmodified message.
    offsets = [
        i for i, ch in enumerate(body) if not ch.isspace() or (i > 0 and not body[i - 1].isspace())
    ]
    exact = body[offsets[start] : offsets[start + len(quote) - 1] + 1]
    return exact if len(exact) <= limit else quote


def qualifies(
    raw: dict[str, Any],
    primary: Message,
    quote: str,
    *,
    priority: dict[str, Any],
    members: list[Message],
    total: int,
) -> bool:
    if (
        raw.get("commitment_confidence") != "high"
        or raw.get("status") != "open"
        or raw.get("resolution") is not None
        or priority["level"] not in ("important", "urgent")
        or primary.automated
        or total > len(members)
        or any(m.cut for m in members)
    ):
        return False

    allowed: tuple[str, ...]
    if primary.direction == "sent":
        if not direct_recipient(primary) or raw["kind"] != "follow_up":
            return False
        allowed = ("direct_request", "operational_blocker")
    else:
        if primary.owner_role != "direct" or not answerable(primary.from_address):
            return False
        allowed = (
            ("direct_request", "operational_blocker")
            if raw["kind"] == "reply"
            else ("explicit_promise",)
        )
    if raw.get("commitment") not in allowed:
        return False

    # The tracking endpoint reopens this same email and checks its exact
    # quote. A paraphrase, quoted history or signature can never start a watch.
    if (
        primary.text.count(quote) != 1
        or " ".join(primary.text.split()).count(" ".join(quote.split())) != 1
    ):
        return False
    start = primary.text.index(quote)
    return not any(
        start < right and left < start + len(quote)
        for left, right in quoted_or_signature_regions(primary.text)
    )
