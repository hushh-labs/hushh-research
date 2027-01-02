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

from hushh_mcp.services.mail_priority import owner_acts, tier_of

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
_MONEY_PATTERN = re.compile(
    r"(?:(?P<sym>[$€£¥₹])|(?P<iso>\b(?:usd|eur|gbp|inr|cad|aud|jpy|rs\.?))\s*)"
    r"\s*(?P<val>\d{1,3}(?:,\d{3})*(?:\.\d+)?|\d+(?:\.\d+)?)",
    re.I,
)
_TRAILING_MONEY_PATTERN = re.compile(
    r"(?P<val>\d{1,3}(?:,\d{3})*(?:\.\d+)?|\d+(?:\.\d+)?)\s*"
    r"(?P<iso>\b(?:usd|eur|gbp|inr|cad|aud|jpy|dollars?|euros?|pounds?|rupees?)\b)",
    re.I,
)
_NUMBER_TOKEN = re.compile(r"\d+(?:,\d{3})*(?:\.\d+)?")
_CURRENCY_ALIASES = {
    "$": "usd",
    "usd": "usd",
    "dollar": "usd",
    "dollars": "usd",
    "€": "eur",
    "eur": "eur",
    "euro": "eur",
    "euros": "eur",
    "£": "gbp",
    "gbp": "gbp",
    "pound": "gbp",
    "pounds": "gbp",
    "¥": "jpy",
    "jpy": "jpy",
    "₹": "inr",
    "inr": "inr",
    "rs": "inr",
    "rs.": "inr",
    "rupee": "inr",
    "rupees": "inr",
    "cad": "cad",
    "aud": "aud",
}


def _words(text: Any) -> str:
    return " ".join(str(text or "").split()).casefold()


def _quote_of(card: dict[str, Any]) -> str:
    evidence = card.get("evidence")
    first = evidence[0] if isinstance(evidence, list) and evidence else None
    return _words(first.get("quote")) if isinstance(first, dict) else ""


def _due_of(card: dict[str, Any]) -> str:
    due = card.get("due")
    return str(due.get("date") or "") if isinstance(due, dict) else ""


def _mailbox_key(card: dict[str, Any]) -> tuple[str, str]:
    origin = card.get("origin")
    if isinstance(origin, dict):
        return (
            str(origin.get("account") or "").strip(),
            str(origin.get("connection") or "").strip(),
        )
    if origin is None:
        return ("", "")
    return (str(origin).strip(), "")


def _actor_of(card: dict[str, Any]) -> tuple[bool, str, str]:
    obligations = card.get("obligations")
    only_ask = (
        obligations[0]
        if isinstance(obligations, list)
        and len(obligations) == 1
        and isinstance(obligations[0], dict)
        else {}
    )
    actor = str(only_ask.get("actor") or card.get("actor") or "").strip().casefold()
    waiting_on = str(only_ask.get("waiting_on") or card.get("waiting_on") or "").strip().casefold()
    return (owner_acts(card), actor, waiting_on)


def _primary_source_id(card: dict[str, Any]) -> str:
    evidence = card.get("evidence")
    first = evidence[0] if isinstance(evidence, list) and evidence else None
    if isinstance(first, dict) and first.get("source_id"):
        return str(first["source_id"]).strip()
    action = card.get("action")
    if isinstance(action, dict) and action.get("source_id"):
        return str(action["source_id"]).strip()
    return ""


def _obligation_identity(card: dict[str, Any]) -> str:
    explicit = str(card.get("obligation_key") or "").strip()
    if explicit:
        return explicit
    obligations = card.get("obligations")
    if isinstance(obligations, list) and len(obligations) == 1 and isinstance(obligations[0], dict):
        key = str(obligations[0].get("obligation_key") or obligations[0].get("key") or "").strip()
        if key:
            return key
    return ""


def _norm_decimal(raw: Any) -> str:
    cleaned = str(raw or "").replace(",", "").strip()
    if not cleaned:
        return ""
    if "." in cleaned:
        whole, frac = cleaned.split(".", 1)
        frac = frac.rstrip("0")
        return f"{int(whole)}.{frac}" if frac else str(int(whole))
    return str(int(cleaned)) if cleaned.isdigit() else cleaned


def _extract_amounts(text: str) -> tuple[tuple[str, str], ...]:
    if not text:
        return ()
    found: list[tuple[str, str]] = []
    for match in _MONEY_PATTERN.finditer(text):
        raw_cur = (match.group("sym") or match.group("iso") or "").strip().casefold()
        cur = _CURRENCY_ALIASES.get(raw_cur, raw_cur)
        val = _norm_decimal(match.group("val"))
        if val:
            found.append((cur, val))
    for match in _TRAILING_MONEY_PATTERN.finditer(text):
        raw_cur = (match.group("iso") or "").strip().casefold()
        cur = _CURRENCY_ALIASES.get(raw_cur, raw_cur)
        val = _norm_decimal(match.group("val"))
        if val and (cur, val) not in found:
            found.append((cur, val))
    return tuple(sorted(set(found)))


def _card_amounts(card: dict[str, Any]) -> tuple[tuple[str, str], ...]:
    explicit: list[tuple[str, str]] = []
    obligations = card.get("obligations")
    only_ask = (
        obligations[0]
        if isinstance(obligations, list)
        and len(obligations) == 1
        and isinstance(obligations[0], dict)
        else {}
    )
    for holder in (card, only_ask):
        amt = holder.get("amount")
        if amt is not None and amt != "":
            cur = str(holder.get("currency") or "").strip().casefold()
            explicit.append((_CURRENCY_ALIASES.get(cur, cur), _norm_decimal(amt)))
    parts: list[str] = [
        str(card.get("title") or ""),
        str(card.get("reason") or ""),
        str(card.get("summary") or ""),
        _quote_of(card),
        str(only_ask.get("title") or ""),
        str(only_ask.get("reason") or ""),
    ]
    for proof in only_ask.get("evidence") or ():
        if isinstance(proof, dict) and proof.get("quote"):
            parts.append(str(proof["quote"]))
    return tuple(sorted(set([*explicit, *_extract_amounts(" ".join(parts))])))


def _numbers_of(text: str) -> tuple[str, ...]:
    return tuple(_norm_decimal(m.group(0)) for m in _NUMBER_TOKEN.finditer(text or ""))


def _legacy_numbers_of(card: dict[str, Any]) -> tuple[str, ...]:
    obligations = card.get("obligations")
    only_ask = (
        obligations[0]
        if isinstance(obligations, list)
        and len(obligations) == 1
        and isinstance(obligations[0], dict)
        else {}
    )
    text = " ".join(
        [
            str(card.get("title") or ""),
            _quote_of(card),
            str(only_ask.get("title") or ""),
        ]
    )
    return _numbers_of(text)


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
    """Whether two cards that share a verified key still represent the exact same obligation.

    Requires matching mailbox, actor, kind, due date, and amounts. Distinct asks from the same
    message or cards carrying different amounts or obligation identities never merge.
    """
    if (
        a.get("kind") != b.get("kind")
        or _due_of(a) != _due_of(b)
        or _mailbox_key(a) != _mailbox_key(b)
        or _actor_of(a) != _actor_of(b)
    ):
        return False
    # Two distinct asks extracted from the same message share its body digest; keep them separate
    # unless their verified quote is identical.
    src_a, src_b = _primary_source_id(a), _primary_source_id(b)
    if src_a and src_a == src_b and _quote_of(a) != _quote_of(b):
        return False
    # Explicit verified obligation identities must agree when both are present.
    ob_a, ob_b = _obligation_identity(a), _obligation_identity(b)
    if ob_a and ob_b and ob_a != ob_b:
        return False
    # Different currency/monetary amounts never merge.
    amt_a, amt_b = _card_amounts(a), _card_amounts(b)
    if amt_a != amt_b:
        return False
    # Legacy cards without a verified message body digest must also match on all numbers.
    if not (
        isinstance(a.get("_body"), str)
        and a["_body"]
        and isinstance(b.get("_body"), str)
        and b["_body"]
    ):
        if _legacy_numbers_of(a) != _legacy_numbers_of(b):
            return False
    return True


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
    """The cards with every repeat of an ask folded into one, in the order of their first member."""
    return [fold_repeats(group) for group in repeat_groups(cards)]


def repeat_groups(cards: list[dict[str, Any]]) -> list[list[dict[str, Any]]]:
    """The cards of each ask together, in the order of their first member, for ``fold_repeats``.

    Count distinct message identities across the retained open findings of this mailbox.
    A new subject or a later delivery does not reset an open request.
    A card that is merged gains ``repeat_count`` (how many times the ask came, at least two). One that
    is not merged is returned unchanged. The input is never modified. Cards are grouped oldest first,
    so the same set of cards always gives the same groups whatever order they were passed in.
    """
    clusters: list[list[int]] = []
    # Only groups that share a key can hold the same ask, so the rest are never looked at.
    keyed: dict[tuple[str, ...], list[int]] = {}
    for index in sorted(range(len(cards)), key=lambda i: _age_key(cards[i])):
        card = cards[index]
        keys = _keys(card) if _mergeable(card) else set()
        near = sorted({number for key in keys for number in keyed.get(key, ())})
        home = next((n for n in near if _same_ask(cards[clusters[n][0]], card)), len(clusters))
        if home == len(clusters):
            clusters.append([])
        clusters[home].append(index)
        for key in keys:
            if home not in (held := keyed.setdefault(key, [])):
                held.append(home)
    return [[cards[i] for i in sorted(cluster)] for cluster in sorted(clusters, key=min)]


def fold_repeats(cluster: list[dict[str, Any]]) -> dict[str, Any]:
    """One card for a group of repeats, or for the part of it that a caller can still show."""
    if len(cluster) == 1:
        return cluster[0]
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
    """The updates with every repeat of one notice folded into one row, in the order of the first."""
    return [fold_updates(group) for group in update_groups(updates)]


def update_groups(updates: list[dict[str, Any]]) -> list[list[dict[str, Any]]]:
    """The updates of each notice together, in the order of the first, for ``fold_updates``.

    A notice that arrives again (a security alert sent twice, five near-identical "access granted"
    mails) is the same news: same mailbox, same kind, same title and same line, said by the same
    person. The row keeps the oldest one's id, so anything the owner already did to it holds, the
    newest one's message, the strongest priority, signals, and unioned evidence. Two updates whose
    words, numbers, kind, or mailbox differ stay two rows, and the input is never modified.
    """
    groups: dict[tuple[Any, ...], list[dict[str, Any]]] = {}
    order: list[tuple[Any, ...]] = []
    for index, item in enumerate(updates):
        title, line = _words(item.get("title")), _words(item.get("line"))
        mailbox = _mailbox_key(item)
        kind = str(item.get("kind") or "").strip().casefold()
        key: tuple[Any, ...] = (
            (mailbox, kind, _words(item.get("person")), title, line)
            if title and line
            else ("unique", index)
        )
        if key not in groups:
            groups[key] = []
            order.append(key)
        groups[key].append(item)
    return [groups[key] for key in order]


def fold_updates(group: list[dict[str, Any]]) -> dict[str, Any]:
    """One row for a group of repeated updates, or for the part of it that a caller can still show."""
    if len(group) == 1:
        return group[0]
    by_age = sorted(
        group,
        key=lambda item: (str(item.get("on") or ""), str(item.get("id") or "")),
    )
    row = dict(by_age[-1])
    row["id"] = by_age[0]["id"]
    row["repeat_count"] = sum(_count(item) for item in group)
    strongest = min(group, key=tier_of)
    if "priority" in strongest:
        row["priority"] = strongest["priority"]
    evidence: list[dict[str, Any]] = []
    seen: set[tuple[str, str]] = set()
    for item in reversed(by_age):
        for proof in item.get("evidence") or []:
            if not isinstance(proof, dict):
                continue
            identity = (str(proof.get("source_id")), _words(proof.get("quote")))
            if identity not in seen:
                seen.add(identity)
                evidence.append(proof)
    if evidence:
        row["evidence"] = evidence[:MAX_EVIDENCE]
    marks: dict[str, Any] = {}
    for item in group:
        signals = item.get("signals")
        if isinstance(signals, dict):
            for name in ("starred", "important"):
                if signals.get(name):
                    marks[name] = True
    reactions = [
        c["signals"]["reaction"]
        for c in reversed(by_age)
        if isinstance(c.get("signals"), dict) and c["signals"].get("reaction")
    ]
    if reactions:
        marks["reaction"] = reactions[0]
    if marks:
        row["signals"] = marks
    return row
