"""The same request arriving more than once is one card, with how many times it came.

Pure and import-safe: no I/O, no model. It works on the cards the brief already verified, in code,
so a repeat is never judged by the model and a card can never gain a claim it did not already have.

Two things are done here, both only from what the mail itself carries:

* ``count_occurrences``: how many times the request was stated. The message that proves a card is one.
  A later message in the same conversation from the same person that carries the same words is another
  (a resend). A message in a conversation that has no card of its own and carries those same words is
  another (a forwarded or re-composed copy).
* ``merge_repeats``: cards for the same ask in different conversations (a reply that broke its thread,
  a new compose, a forward) become one card. The card keeps the newest message for the draft, the
  oldest card's id so anything the owner already did to it holds, the strongest priority, and the sum
  of the counts.

When there is doubt, nothing is merged: two asks that share a subject but differ in date, kind or
words stay two cards. Merging is a read-time projection; nothing stored is rewritten.
"""

from __future__ import annotations

from typing import Any, Callable

from hushh_mcp.services.mail_priority import tier_of

# A quote shorter than this says too little to tell one ask from another.
MIN_QUOTE_CHARS = 20
# Words a different person can only have copied: long and specific enough that a coincidence is not
# credible. A short quote must come from the same sender.
COPY_QUOTE_CHARS = 60
COPY_QUOTE_WORDS = 8
# The client reads at most this many proofs for one card.
MAX_EVIDENCE = 4


def _words(text: Any) -> str:
    return " ".join(str(text or "").split()).casefold()


def _quote_of(card: dict[str, Any]) -> str:
    evidence = card.get("evidence")
    first = evidence[0] if isinstance(evidence, list) and evidence else None
    return _words(first.get("quote")) if isinstance(first, dict) else ""


def _due_of(card: dict[str, Any]) -> str:
    due = card.get("due")
    return str(due.get("date") or "") if isinstance(due, dict) else ""


def _keys(card: dict[str, Any]) -> set[tuple[str, ...]]:
    """What can tie two cards together. Each key already means "the same person said the same thing"
    except the copy key, which needs words long enough that nobody else would write them."""
    person = _words(card.get("person"))
    quote = _quote_of(card)
    keys: set[tuple[str, ...]] = set()
    title = _words(card.get("title"))
    if person and title:
        keys.add(("title", person, title))
    if person and len(quote) >= MIN_QUOTE_CHARS:
        keys.add(("quote", person, quote))
    if len(quote) >= COPY_QUOTE_CHARS and len(quote.split()) >= COPY_QUOTE_WORDS:
        keys.add(("copy", quote))
    return keys


def _mergeable(card: dict[str, Any]) -> bool:
    """One request, still open. A card that lists several requests is never merged into another."""
    obligations = card.get("obligations")
    return (
        isinstance(card.get("evidence"), list)
        and bool(card["evidence"])
        and (not isinstance(obligations, list) or len(obligations) <= 1)
    )


def _same_ask(a: dict[str, Any], b: dict[str, Any]) -> bool:
    """Whether two cards that share a key still ask for the same thing: the same kind of request, the
    same stated date (or none on both), and the same mailbox."""
    return (
        a.get("kind") == b.get("kind")
        and _due_of(a) == _due_of(b)
        and str(a.get("origin")) == str(b.get("origin"))
    )


def _newest(card: dict[str, Any]) -> str:
    evidence = card.get("evidence")
    first = evidence[0] if isinstance(evidence, list) and evidence else None
    return str(first.get("on") or "") if isinstance(first, dict) else ""


def _count(card: dict[str, Any]) -> int:
    value = card.get("repeat_count")
    return value if isinstance(value, int) and value >= 1 else 1


def count_occurrences(
    *,
    quote: str,
    primary_id: str,
    primary_thread: str,
    sender: str,
    messages: list[Any],
    carded_threads: set[str],
    claimed: set[str] | None = None,
    words: Callable[[Any], str] = _words,
) -> int:
    """How many times the words of this card's proof were sent, counting the proof itself.

    ``messages`` are the packet's messages (each with ``message_id``, ``thread``, ``direction``,
    ``from_address``/``from_name``, ``is_reaction`` and a normalised ``haystack``). ``carded_threads``
    are the conversations that already have a card, which count themselves through the merge.
    ``claimed`` (shared by the cards of one brief) holds the copies in conversations without a card that
    some card has already counted, so a forward is counted once however many cards later merge.
    """
    needle = words(quote)
    if len(needle) < MIN_QUOTE_CHARS:
        return 1
    copy_proof = len(needle) >= COPY_QUOTE_CHARS and len(needle.split()) >= COPY_QUOTE_WORDS
    found = 1
    for message in messages:
        if (
            message.message_id == primary_id
            or message.is_reaction
            or message.direction != "received"
        ):
            continue
        if needle not in message.haystack:
            continue
        same_sender = words(message.from_address or message.from_name) == sender
        if message.thread == primary_thread:
            # A resend in the same conversation: only the same person repeating themselves.
            if same_sender:
                found += 1
        elif (
            message.thread not in carded_threads
            and (same_sender or copy_proof)
            and (claimed is None or message.message_id not in claimed)
        ):
            # A copy in a conversation that has no card: a forward or a new compose.
            found += 1
            if claimed is not None:
                claimed.add(message.message_id)
    return found


def merge_repeats(cards: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The cards with every repeat of an ask folded into one, in the order of their first member.

    A card that is merged gains ``repeat_count`` (how many times the ask came, at least two). One that
    is not merged is returned unchanged. The input is never modified.
    """
    clusters: list[list[dict[str, Any]]] = []
    held: list[set[tuple[str, ...]]] = []
    for card in cards:
        placed = False
        if _mergeable(card):
            keys = _keys(card)
            for index, cluster in enumerate(clusters):
                if keys & held[index] and _mergeable(cluster[0]) and _same_ask(cluster[0], card):
                    cluster.append(card)
                    held[index] |= keys
                    placed = True
                    break
            if not placed:
                clusters.append([card])
                held.append(keys)
            continue
        clusters.append([card])
        held.append(set())
    return [_fold(cluster) if len(cluster) > 1 else cluster[0] for cluster in clusters]


def _fold(cluster: list[dict[str, Any]]) -> dict[str, Any]:
    by_age = sorted(cluster, key=_newest)  # oldest first; ties keep the input order
    oldest, newest = by_age[0], by_age[-1]
    evidence: list[dict[str, Any]] = []
    seen: set[tuple[str, str]] = set()
    for card in reversed(by_age):  # newest first
        for row in card.get("evidence") or []:
            identity = (str(row.get("source_id")), _words(row.get("quote")))
            if identity not in seen:
                seen.add(identity)
                evidence.append(row)
    merged = dict(newest)
    # What the owner already did to the oldest card (snooze, dismiss, a reminder) is keyed by its id,
    # so the merged card keeps that id even when a newer copy arrives.
    merged["id"] = oldest["id"]
    merged["evidence"] = evidence[:MAX_EVIDENCE]
    strongest = min(cluster, key=tier_of)
    if "priority" in strongest:
        merged["priority"] = strongest["priority"]
    marks: dict[str, Any] = {}
    for card in cluster:
        signals = card.get("signals")
        if isinstance(signals, dict):
            for name in ("starred", "important"):
                if signals.get(name):
                    marks[name] = True
    reactions = [
        c["signals"]["reaction"]
        for c in reversed(by_age)
        if (c.get("signals") or {}).get("reaction")
    ]
    if reactions:
        marks["reaction"] = reactions[0]
    if marks:
        merged["signals"] = marks
    else:
        merged.pop("signals", None)
    sorts = [card["_sort"] for card in cluster if isinstance(card.get("_sort"), (list, tuple))]
    if sorts:
        try:
            merged["_sort"] = min(sorts)
        except TypeError:
            pass
    merged["repeat_count"] = sum(_count(card) for card in cluster)
    return merged


def merge_update_repeats(updates: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The updates with every repeat of one notice folded into one row, in the order of the first.

    A notice that arrives again (a security alert sent twice, five near-identical "access granted"
    mails) is the same news: same title and same line, said by the same person. The row keeps the
    oldest one's id, so anything the owner already did to it holds, and the newest one's message, so a
    thank-you answers the latest. It gains ``repeat_count`` (how many came, at least two). Two updates
    whose words differ at all stay two rows, and the input is never modified.
    """
    groups: dict[tuple[str, str, str], list[dict[str, Any]]] = {}
    order: list[tuple[str, str, str]] = []
    for index, item in enumerate(updates):
        title, line = _words(item.get("title")), _words(item.get("line"))
        key = (_words(item.get("person")), title, line) if title and line else ("", "", str(index))
        if key not in groups:
            groups[key] = []
            order.append(key)
        groups[key].append(item)
    merged: list[dict[str, Any]] = []
    for key in order:
        group = groups[key]
        if len(group) == 1:
            merged.append(group[0])
            continue
        by_age = sorted(group, key=lambda item: str(item.get("on") or ""))
        row = dict(by_age[-1])
        row["id"] = by_age[0]["id"]
        row["repeat_count"] = sum(_count(item) for item in group)
        strongest = min(group, key=tier_of)
        if "priority" in strongest:
            row["priority"] = strongest["priority"]
        merged.append(row)
    return merged
