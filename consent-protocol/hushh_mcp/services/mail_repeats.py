"""The same request arriving more than once is one card, with how many times it came.

Pure and import-safe: no I/O, no model. It works on the cards the brief already verified, in code,
so a repeat is never judged by the model and a card can never gain a claim it did not already have.

Two things are done here, both only from what the mail itself carries:

* ``body_digest`` and ``occurrences``: what was asked and which distinct messages stated it. The ask is
  the message's own body, never its subject or the model's wording: the text the sender wrote (or, in a
  forward, the text that was forwarded) with the greeting, the sign-off, the quoted history and every
  "Re:" or "Fwd:" prefix taken off. Amounts and dates are part of that body, so a mail that differs in
  either is a different ask. A card remembers the distinct messages that state its ask; each message is
  one however many ways it can be reached.
* ``merge_repeats``: cards for the same ask in different conversations (a reply that broke its thread,
  a new compose, a forward) become one card. The card keeps the newest message for the draft, the
  oldest card's id so anything the owner already did to it holds, the strongest priority, and a count of
  the distinct messages across all of them (a message two cards both name is counted once).

The result never depends on the order the mail was read in: cards are grouped and folded in a fixed
order, and a count is a set of message identities, not a running total.

When there is doubt, nothing is merged: two asks that share a subject but differ in date, kind or
words stay two cards. Merging is a read-time projection; nothing stored is rewritten.
"""

from __future__ import annotations

import hashlib
import re
from typing import Any, Callable, Iterable

from hushh_mcp.services.mail_priority import tier_of

# A quote shorter than this says too little to tell one ask from another.
MIN_QUOTE_CHARS = 20
# Words a different person can only have copied: long and specific enough that a coincidence is not
# credible. A short quote must come from the same sender.
COPY_QUOTE_CHARS = 60
COPY_QUOTE_WORDS = 8
# The client reads at most this many proofs for one card.
MAX_EVIDENCE = 4
# Not shown and not sent to the model: how a card was grouped and which messages it counted.
PRIVATE_KEYS = ("_sender_key", "_requester", "_body", "_body_long", "_proofs")

_TYPOGRAPHY = str.maketrans(
    {
        "\u2018": "'",
        "\u2019": "'",
        "\u201c": '"',
        "\u201d": '"',
        "\u2013": "-",
        "\u2014": "-",
        "\u00a0": " ",
        "\u200b": "",
    }
)
_FORWARD_MARK = re.compile(
    r"^\s*(?:[-_=]{2,}\s*(?:forwarded|original) message\s*[-_=]{2,}|begin forwarded message:?)\s*$",
    re.I,
)
_HEADER_LINE = re.compile(r"^\s*(?:from|to|cc|bcc|date|sent|subject|reply-to)\s*:", re.I)
_WROTE_LINE = re.compile(r"^\s*on .{8,200} wrote:\s*$", re.I)
_FORWARD_SUBJECT = re.compile(r"^\s*(?:fwd?|fw)\s*:", re.I)
_GREETING = re.compile(
    r"^\s*(?:hi|hello|hey|dear|good (?:morning|afternoon|evening))\b(?:\s+[a-z][a-z.'-]*){0,3}\s*[,:!]\s*",
    re.I,
)
_SIGN_OFF_LINE = re.compile(
    r"^\s*(?:thanks|thank you|many thanks|regards|best regards|kind regards|warm regards|best|cheers|sincerely)\s*[,!.]*\s*$",
    re.I,
)


def _words(text: Any) -> str:
    return " ".join(str(text or "").split()).casefold()


def _quote_of(card: dict[str, Any]) -> str:
    evidence = card.get("evidence")
    first = evidence[0] if isinstance(evidence, list) and evidence else None
    return _words(first.get("quote")) if isinstance(first, dict) else ""


def _due_of(card: dict[str, Any]) -> str:
    due = card.get("due")
    return str(due.get("date") or "") if isinstance(due, dict) else ""


# --- what a message asks, from its own words ----------------------------------------------------


def _clean(lines: list[str]) -> str:
    text = "\n".join(lines).translate(_TYPOGRAPHY)
    kept = [line.strip() for line in text.split("\n") if line.strip()]
    if kept:
        kept[0] = _GREETING.sub("", kept[0], count=1).strip()
        if not kept[0]:
            kept = kept[1:]
    for index, line in enumerate(kept):
        # A bare sign-off and the name lines under it end the message.
        if index and _SIGN_OFF_LINE.match(line) and len(kept) - index <= 4:
            kept = kept[:index]
            break
    return " ".join(" ".join(kept).split()).casefold().strip(" .,;:!-")


def _ask_text(subject: Any, text: Any) -> str:
    """The words a message states as its own, with no greeting, sign-off, quoted history or prefix.

    A forwarded message states what was forwarded, not the note above it; any other message states
    what the sender wrote above the history quoted under it. The subject is never part of it.
    """
    lines = str(text or "").replace("\r", "").split("\n")
    for index, line in enumerate(lines):
        if _FORWARD_MARK.match(line):
            rest = lines[index + 1 :]
            skip = 0
            while skip < len(rest) and (not rest[skip].strip() or _HEADER_LINE.match(rest[skip])):
                skip += 1
            inner: list[str] = []
            for held in rest[skip:]:
                if held.strip().startswith(">") or _WROTE_LINE.match(held):
                    break
                inner.append(held)
            return _clean(inner)
    authored: list[str] = []
    quoted: list[str] = []
    history = False
    for line in lines:
        stripped = line.strip()
        if stripped.startswith(">") or _WROTE_LINE.match(line):
            history = True
        if history:
            if stripped.startswith(">"):
                quoted.append(stripped.lstrip("> \t"))
            continue
        authored.append(line)
    if quoted and _FORWARD_SUBJECT.match(str(subject or "")):
        return _clean(quoted)
    return _clean(authored)


def body_digest(subject: Any, text: Any) -> tuple[str, bool]:
    """A fingerprint of what one message asks, and whether it is long enough that a different person
    could only have copied it. ("", False) when the message says too little to tell one ask from another."""
    body = _ask_text(subject, text)
    if len(body) < MIN_QUOTE_CHARS:
        return "", False
    long = len(body) >= COPY_QUOTE_CHARS and len(body.split()) >= COPY_QUOTE_WORDS
    return hashlib.sha256(body.encode("utf-8")).hexdigest()[:16], long


def _keys(card: dict[str, Any]) -> set[tuple[str, ...]]:
    """What can tie two cards together. A card that carries the fingerprint of its message's own body is
    tied by that alone: the same person with the same body, or (when the body is long enough that
    nobody else would write it) anyone with the same body. A card saved before the fingerprint existed
    is tied by the quote it rests on, as it was. A title or a subject never ties two cards."""
    person = _words(card.get("person"))
    digest = card.get("_body")
    keys: set[tuple[str, ...]] = set()
    if isinstance(digest, str) and digest:
        sender = card.get("_sender_key") or person
        if sender:
            keys.add(("body", sender, digest))
        if card.get("_body_long"):
            keys.add(("copy", digest))
        return keys
    quote = _quote_of(card)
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


def _age_key(card: dict[str, Any]) -> tuple[str, float, str]:
    """Oldest first, the same way every time: the day of the proof, then the moment the card sorts by
    (when it has one), then its id, so two cards from one day never swap places between runs."""
    order = card.get("_sort")
    last = order[-1] if isinstance(order, (list, tuple)) and order else None
    moment = -float(last) if isinstance(last, (int, float)) and not isinstance(last, bool) else 0.0
    return (_newest(card), moment, str(card.get("id") or ""))


def _count(card: dict[str, Any]) -> int:
    value = card.get("repeat_count")
    return value if isinstance(value, int) and value >= 1 else 1


def _proofs_of(card: dict[str, Any]) -> set[str] | None:
    held = card.get("_proofs")
    return {str(item) for item in held} if isinstance(held, list) and held else None


def occurrences(
    *,
    digest: str,
    long: bool,
    primary: Any,
    messages: Iterable[Any],
    carded_threads: set[str],
    identify: Callable[[Any], str],
    sender_of: Callable[[Any], str],
) -> set[str]:
    """The distinct messages that state this card's ask, the message that proves it included.

    ``messages`` are the packet's messages (each with ``message_id``, ``thread``, ``direction``,
    ``subject``, ``text`` and ``is_reaction``). A message counts when its own body is the same body:
    a resend in the same conversation from the same person (or anyone, for a long body), or a copy in
    a conversation that has no card of its own (a forward or a new compose). A copy in a conversation
    that has a card is that card's own message and reaches this one through the merge. Each message is
    one identity, so a message reached two ways is counted once, and the answer does not depend on
    which other conversations were read in the same batch.
    """
    found = {identify(primary)}
    if not digest:
        return found
    sender = sender_of(primary)
    for message in messages:
        if (
            message.message_id == primary.message_id
            or message.is_reaction
            or message.direction != "received"
        ):
            continue
        if body_digest(message.subject, message.text)[0] != digest:
            continue
        copied = long or sender_of(message) == sender
        if message.thread == primary.thread:
            if copied:
                found.add(identify(message))
        elif message.thread not in carded_threads and copied:
            found.add(identify(message))
    return found


def merge_repeats(cards: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The cards with every repeat of an ask folded into one, in the order of their first member.

    Count distinct message identities across the retained open findings of this mailbox.
    A new subject or a later delivery does not reset an open request.
    A card that is merged gains ``repeat_count`` (how many times the ask came, at least two). One that
    is not merged is returned unchanged. The input is never modified. Cards are grouped oldest first,
    so the same set of cards always gives the same groups whatever order they were passed in.
    """
    clusters: list[list[int]] = []
    held: list[set[tuple[str, ...]]] = []
    for index in sorted(range(len(cards)), key=lambda i: _age_key(cards[i])):
        card = cards[index]
        placed = False
        if _mergeable(card):
            keys = _keys(card)
            for number, cluster in enumerate(clusters):
                head = cards[cluster[0]]
                if keys & held[number] and _mergeable(head) and _same_ask(head, card):
                    cluster.append(index)
                    held[number] |= keys
                    placed = True
                    break
            if not placed:
                clusters.append([index])
                held.append(keys)
            continue
        clusters.append([index])
        held.append(set())
    ordered = sorted(clusters, key=min)
    return [
        _fold([cards[i] for i in sorted(cluster)]) if len(cluster) > 1 else cards[cluster[0]]
        for cluster in ordered
    ]


def _fold(cluster: list[dict[str, Any]]) -> dict[str, Any]:
    by_age = sorted(cluster, key=_age_key)  # oldest first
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
    # How many times it came is how many distinct messages state it: a message two cards both name is
    # one. A card saved before messages were remembered can only be added.
    held = [_proofs_of(card) for card in cluster]
    if all(item is not None for item in held):
        distinct: set[str] = set().union(*held)  # type: ignore[arg-type]
        merged["_proofs"] = sorted(distinct)
        if len(distinct) > 1:
            merged["repeat_count"] = len(distinct)
        else:
            merged.pop("repeat_count", None)
    else:
        merged.pop("_proofs", None)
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
