"""A mail summary that says each thing once.

The summary model is asked for a lead line and a bullet per request. It tends to write the same need
twice: a sentence, then "Blocker: ..." and "Next step: ..." bullets that repeat it in other words. This
module keeps the lead and drops every bullet whose substance the lead (or an earlier bullet) already
states. A bullet that adds a name, a number, a date or any new word of substance stays. Nothing here reads
a mailbox, calls a model or does I/O.
"""

from __future__ import annotations

import re

_BULLET = re.compile(r"^\s*(?:[-*•–]|\d+[.)])\s+(.*\S)\s*$")
_LABEL = re.compile(
    r"^(?:blockers?|next steps?|requests?|asks?|action|actions|needed|needs|summary|key points?)\s*[:–-]\s*",
    re.IGNORECASE,
)
_WORD = re.compile(r"[a-z0-9][a-z0-9'.,/-]*", re.IGNORECASE)
_STOP = frozenset(
    "about after again also been being both but can could did does doing each for from get gets had has have "
    "her here him his how into its just may more most now off once only other our out over own "
    "she should some such than that the their them then there these they this those through too under "
    "very was were what when where which while who whom why will with would you your".split()
)
# A bullet is a repeat when this much of what it says is already said.
_REPEAT_SHARE = 0.6


def _stem(word: str) -> str:
    word = word.lower().strip(".,/-'")
    for tail in ("ing", "ed", "es", "s"):
        if len(word) > len(tail) + 3 and word.endswith(tail):
            return word[: -len(tail)]
    return word


def _tokens(text: str) -> set[str]:
    found: set[str] = set()
    for match in _WORD.finditer(text):
        raw = match.group(0)
        word = raw.lower().strip(".,/-'")
        if not word:
            continue
        if any(ch.isdigit() for ch in word):
            found.add(word.replace(",", ""))
        elif len(word) >= 3 and word not in _STOP:
            found.add(_stem(word))
    return found


def say_once(text: str) -> str:
    """The summary with every bullet that only repeats the lead (or an earlier bullet) taken out."""
    lines = [line.rstrip() for line in (text or "").strip().splitlines()]
    lead: list[str] = []
    bullets: list[str] = []
    for line in lines:
        if not line.strip():
            continue
        match = _BULLET.match(line)
        if match:
            bullets.append(match.group(1))
        elif bullets:
            # A line after the bullets that is not one: it is more of the lead, kept in order below.
            bullets.append(line.strip())
        else:
            lead.append(line.strip())
    if not lead or not bullets:
        return "\n".join(lines).strip() if not lead else " ".join(lead)

    said = _tokens(" ".join(lead))
    kept: list[str] = []
    for bullet in bullets:
        body = _LABEL.sub("", bullet).strip()
        mine = _tokens(body)
        if (
            not mine
            or not body.isascii()
            or mine
            & {
                "not",
                "never",
                "until",
                "unless",
                "only",
                "without",
                "must",
                "cannot",
                "don't",
                "before",
                "after",
            }
        ):
            if body and body not in kept:
                kept.append(body)
            continue
        fresh = mine - said
        # A new figure or date is new information whatever else the bullet repeats.
        if (
            not any(ch.isdigit() for token in fresh for ch in token)
            and len(fresh) / len(mine) <= 1 - _REPEAT_SHARE
        ):
            continue
        kept.append(body[:1].upper() + body[1:])
        said |= mine
    out = " ".join(lead)
    if kept:
        out += "\n" + "\n".join(f"- {item}" for item in kept)
    return out
