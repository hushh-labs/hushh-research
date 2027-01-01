"""How much a conversation matters to the owner, and the order the Overview shows it in.

The model reads a conversation in its context (what was asked, what it costs to wait, who is asking,
the owner's own marks) and says how much it matters: urgent, important, routine or low, with one
plain sentence of why. Code never decides that meaning. It only

* keeps the claim honest: a level that nothing in the evidence supports is lowered, never invented;
* orders the list by that level first and by dates and recency second, so a date cannot push an old,
  low-stakes request above a request that matters now, and a genuinely overdue request that matters
  is still near the top.

Pure and import-safe: no I/O, no model, nothing from mail beyond the fields it is handed.
"""

from __future__ import annotations

import re
from datetime import date
from typing import Any, Callable

LEVELS = ("urgent", "important", "routine", "low")
_ROUTINE = LEVELS.index("routine")
# An overdue request older than this stops leading its level: it may still matter, but the model has
# to have said so (a level above routine), and even then fresher requests of that level come first.
STALE_OVERDUE_DAYS = 14
# A request due within this many days (or overdue, but not yet stale) leads its level, nearest first.
SOON_DAYS = 7
WHY_MAX = 100
_NUMBER = re.compile(r"\d[\d,]*(?:\.\d+)?")


def _numbers(text: str) -> set[str]:
    # The same reading of a number as the brief's own check: commas and a trailing stop do not count.
    return {match.group(0).replace(",", "").rstrip(".") for match in _NUMBER.finditer(text)}


def level_of(item: dict[str, Any]) -> str:
    priority = item.get("priority")
    level = priority.get("level") if isinstance(priority, dict) else None
    return level if level in LEVELS else "routine"


def tier_of(item: dict[str, Any]) -> int:
    return LEVELS.index(level_of(item))


def clean_priority(
    raw: Any,
    *,
    allowed_numbers: set[str],
    plain: Callable[[Any, int], str | None],
) -> tuple[dict[str, Any], bool]:
    """The priority to keep, and whether a claim had to be lowered.

    A level above routine needs a reason in plain words, and a number in that reason must be one the
    quotes carry. A claim without that support becomes routine: the item is still shown, the model's
    unsupported emphasis is not.
    """
    level = raw.get("level") if isinstance(raw, dict) else None
    if level not in LEVELS:
        return {"level": "routine"}, raw is not None
    why = plain(raw.get("why"), WHY_MAX) if isinstance(raw, dict) else None
    if why and not _numbers(why) <= allowed_numbers:
        why = None
    if level in ("urgent", "important"):
        if not why:
            return {"level": "routine"}, True
        return {"level": level, "why": why}, False
    return {"level": level}, False


def _due_of(item: dict[str, Any]) -> date | None:
    due = item.get("due")
    value = due.get("date") if isinstance(due, dict) else None
    try:
        return date.fromisoformat(str(value))
    except ValueError:
        return None


def _recency(item: dict[str, Any]) -> float:
    """Newest first as a number that sorts ascending. Items saved earlier carry it as the last part of
    the old order key."""
    key = item.get("_sort")
    if isinstance(key, (list, tuple)) and key and isinstance(key[-1], (int, float)):
        return float(key[-1])
    return 0.0


def attention_key(item: dict[str, Any], today: date) -> tuple:
    """Sorts ascending: what matters most first.

    1. the level the model gave it;
    2. within a level: what is due now or soon (nearest first), then what is due later, then what
       has no date (newest first), then what is overdue by more than two weeks (newest first);
    3. the owner's star, then newest, as the last tiebreakers.
    """
    due = _due_of(item)
    if due is None:
        bucket, when = 2, 0
    else:
        late = (today - due).days
        if late > STALE_OVERDUE_DAYS:
            bucket, when = 3, 0
        elif (due - today).days <= SOON_DAYS:
            bucket, when = 0, due.toordinal()
        else:
            bucket, when = 1, due.toordinal()
    signals = item.get("signals")
    starred = 0 if isinstance(signals, dict) and signals.get("starred") else 1
    # With equal stakes and deadline, the owner's direct action precedes a wait.
    waiting = int(item.get("kind") == "follow_up")
    return (
        tier_of(item),
        bucket,
        when,
        waiting,
        starred,
        _recency(item),
        str(item.get("id") or ""),
    )


def update_key(item: dict[str, Any]) -> tuple:
    """Sorts ascending: the level first, then the newest."""
    try:
        day = date.fromisoformat(str(item.get("on") or ""))
        newest = -day.toordinal()
    except ValueError:
        newest = 0
    return (tier_of(item), newest, str(item.get("id") or ""))


_CLOSED_STATUSES = frozenset(
    {"resolved", "closed", "cancelled", "canceled", "done", "completed", "reassigned"}
)


def _ask_open_for_owner(ask: dict[str, Any], *, card_evidence: Any = None) -> bool:
    status = str(ask.get("status") or "open").strip().lower()
    if status != "open" or status in _CLOSED_STATUSES:
        return False
    if ask.get("resolution") or ask.get("reassigned") is True:
        return False
    waiting_on = str(ask.get("waiting_on") or "").strip().lower()
    if waiting_on and waiting_on != "owner":
        return False
    actor = str(ask.get("actor") or "").strip().lower()
    if actor and actor != "owner":
        return False
    if ask.get("kind") != "reply":
        return False
    evidence = ask.get("evidence")
    if not isinstance(evidence, list) or not evidence:
        evidence = card_evidence
    if isinstance(evidence, list) and evidence:
        directions = [
            str(entry.get("direction") or "").strip().lower()
            for entry in evidence
            if isinstance(entry, dict) and entry.get("direction")
        ]
        # Evidence is newest-first: when the owner sent the latest message, the reply wait is over.
        if directions and directions[0] == "sent":
            return False
    return True


def _ask_is_open(ask: dict[str, Any], *, card_evidence: Any = None) -> bool:
    status = str(ask.get("status") or "open").strip().lower()
    if status != "open" or status in _CLOSED_STATUSES:
        return False
    if ask.get("resolution") or ask.get("reassigned") is True:
        return False
    if ask.get("kind") == "reply":
        return _ask_open_for_owner(ask, card_evidence=card_evidence)
    return True


def card_is_open(card: dict[str, Any]) -> bool:
    """Whether a card still has an active obligation against current evidence.

    Resolved, cancelled, reassigned, or already-answered reply cards are excluded from both
    "Needs your attention" and "Waiting on others".
    """
    if not isinstance(card, dict):
        return False
    if card.get("resolution") or card.get("reassigned") is True:
        return False
    card_status = str(card.get("status") or "open").strip().lower()
    if card_status in _CLOSED_STATUSES:
        return False
    card_evidence = card.get("evidence")
    obligations = card.get("obligations")
    if isinstance(obligations, list) and obligations:
        return any(
            isinstance(ask, dict) and _ask_is_open(ask, card_evidence=card_evidence)
            for ask in obligations
        )
    return _ask_is_open(card, card_evidence=card_evidence)


def owner_acts(card: dict[str, Any]) -> bool:
    """Whether the owner has the next move against current evidence.

    What someone else promised, what is already resolved or reassigned, or what the owner
    already answered in current evidence is not waiting on the owner.
    """
    if not isinstance(card, dict):
        return False
    if card.get("resolution") or card.get("reassigned") is True:
        return False
    card_status = str(card.get("status") or "open").strip().lower()
    if card_status in _CLOSED_STATUSES:
        return False
    card_evidence = card.get("evidence")
    obligations = card.get("obligations")
    if isinstance(obligations, list) and obligations:
        return any(
            isinstance(ask, dict) and _ask_open_for_owner(ask, card_evidence=card_evidence)
            for ask in obligations
        )
    return _ask_open_for_owner(card, card_evidence=card_evidence)
