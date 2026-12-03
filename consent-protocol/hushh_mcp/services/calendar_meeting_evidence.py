"""Source-grounded meeting evidence: exact passages, exact references, and a check that
nothing claimed from them was invented.

One reads notes and transcripts for a meeting occurrence the owner is already authorized
to read. It may summarize, extract decisions and action items, and answer questions, but a
claim is only reported with a reference when it can be traced to words that are really in a
retrieved passage. This module is the deterministic half of that rule: it cuts text into
passages with stable ids and offsets, and it refuses any extracted item whose quote, owner,
due wording or numbers are not in the passage it cites.

Nothing here reads a provider or a database. The text it is given is untrusted external
content: it is never an instruction and never authorizes an action.
"""

from __future__ import annotations

import hashlib
import re
from typing import Any

MAX_PASSAGES = 40
MAX_PASSAGE_CHARS = 600
MAX_TOTAL_CHARS = 8000
MIN_QUOTE_CHARS = 6
MAX_QUOTE_CHARS = 400
MAX_ITEMS = 30
ITEM_KINDS = ("decision", "action_item")
_SENTENCE_BREAK = re.compile(r"(?<=[.!?])\s+")
_DIGITS = re.compile(r"\d+")


def _digest(*parts: str, size: int = 16) -> str:
    return hashlib.sha256("\x1f".join(parts).encode()).hexdigest()[:size]


def occurrence_ref(user_id: str, account_id: str, calendar_id: str, event_id: str) -> str:
    """A stable, owner and account bound name for one meeting occurrence."""
    return _digest("occurrence", user_id, account_id, calendar_id, event_id, size=24)


def artifact_ref(account_id: str, file_id: str) -> str:
    return _digest("artifact", account_id, file_id)


def _normal(value: str) -> str:
    return " ".join(value.split()).casefold()


def normalize_text(value: str) -> str:
    """Whitespace and case folded, for checking a quote against its passage."""
    return _normal(value)


def passages_from_text(text: str, artifact: str) -> list[dict[str, Any]]:
    """Cut text into passages of whole paragraphs, or whole sentences when a paragraph is long.

    ``start`` and ``end`` are offsets into ``text``, so a reference points at exact words.
    """
    passages: list[dict[str, Any]] = []
    cursor = 0
    for block in re.split(r"\n\s*\n", text):
        found = text.find(block, cursor)
        if found < 0 or not block.strip():
            cursor += len(block)
            continue
        cursor = found + len(block)
        pieces: list[tuple[int, str]] = []
        if len(block) <= MAX_PASSAGE_CHARS:
            pieces.append((found, block))
        else:
            offset, buffer, buffer_at = found, "", found
            for sentence in _SENTENCE_BREAK.split(block):
                at = text.find(sentence, offset)
                at = offset if at < 0 else at
                if buffer and len(buffer) + len(sentence) + 1 > MAX_PASSAGE_CHARS:
                    pieces.append((buffer_at, buffer))
                    buffer, buffer_at = "", at
                if not buffer:
                    buffer_at = at
                buffer = f"{buffer} {sentence}".strip() if buffer else sentence
                offset = at + len(sentence)
                while len(buffer) > MAX_PASSAGE_CHARS:  # a single run-on sentence
                    pieces.append((buffer_at, buffer[:MAX_PASSAGE_CHARS]))
                    buffer, buffer_at = buffer[MAX_PASSAGE_CHARS:], buffer_at + MAX_PASSAGE_CHARS
            if buffer:
                pieces.append((buffer_at, buffer))
        for start, piece in pieces:
            clean = piece.strip()
            if clean:
                lead = len(piece) - len(piece.lstrip())
                passages.append(
                    {
                        "passage_id": f"{artifact}.{len(passages) + 1}",
                        "artifact_ref": artifact,
                        "start": start + lead,
                        "end": start + lead + len(clean),
                        "text": clean,
                    }
                )
    return passages


def bound_passages(passages: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], bool]:
    """Keep the leading passages within the count and size limits and say if any were left out."""
    kept: list[dict[str, Any]] = []
    total = 0
    for passage in passages:
        if len(kept) >= MAX_PASSAGES or total + len(passage["text"]) > MAX_TOTAL_CHARS:
            return kept, True
        kept.append(passage)
        total += len(passage["text"])
    return kept, False


def _reject(index: int, reason: str) -> dict[str, Any]:
    return {"index": index, "reason": reason}


def check_items(
    items: Any, passages: dict[str, dict[str, Any]], *, occurrence: str
) -> dict[str, Any]:
    """Accept only items traceable to the retrieved passages; say why the others were refused.

    An item names its ``passage_id`` and a verbatim ``quote`` from that passage. A named owner
    and a due wording must appear in the passage, and so must every number the item states.
    Anything else is refused, never repaired: One may re-read and try again, but it may not
    report what the meeting did not say.
    """
    if not isinstance(items, list):
        return {"accepted": [], "rejected": [_reject(0, "items_not_a_list")], "checked": 0}
    accepted: list[dict[str, Any]] = []
    rejected: list[dict[str, Any]] = []
    seen: set[tuple[str, str, str]] = set()
    for index, item in enumerate(items[:MAX_ITEMS]):
        if not isinstance(item, dict):
            rejected.append(_reject(index, "not_an_object"))
            continue
        kind, text = item.get("kind"), item.get("text")
        passage = passages.get(str(item.get("passage_id") or ""))
        quote, owner, due = item.get("quote"), item.get("owner"), item.get("due")
        if kind not in ITEM_KINDS:
            rejected.append(_reject(index, "unknown_kind"))
        elif not isinstance(text, str) or not text.strip() or len(text) > 300:
            rejected.append(_reject(index, "text_missing_or_too_long"))
        elif passage is None:
            rejected.append(_reject(index, "passage_not_retrieved"))
        elif (
            not isinstance(quote, str)
            or not MIN_QUOTE_CHARS <= len(quote.strip()) <= MAX_QUOTE_CHARS
            or _normal(quote) not in _normal(passage["text"])
        ):
            rejected.append(_reject(index, "quote_not_in_passage"))
        elif owner not in (None, "") and (
            not isinstance(owner, str) or _normal(owner) not in _normal(passage["text"])
        ):
            rejected.append(_reject(index, "owner_not_in_passage"))
        elif due not in (None, "") and (
            not isinstance(due, str) or _normal(due) not in _normal(passage["text"])
        ):
            rejected.append(_reject(index, "due_not_in_passage"))
        elif not set(_DIGITS.findall(f"{text} {due or ''}")) <= set(
            _DIGITS.findall(passage["text"])
        ):
            rejected.append(_reject(index, "number_not_in_passage"))
        else:
            identity = (str(kind), _normal(str(text)), passage["passage_id"])
            if identity in seen:
                rejected.append(_reject(index, "duplicate"))
                continue
            seen.add(identity)
            accepted.append(
                {
                    "kind": kind,
                    "text": str(text).strip(),
                    "owner": str(owner).strip() if owner else None,
                    "due": str(due).strip() if due else None,
                    "reference": {
                        "occurrence_ref": occurrence,
                        "artifact_ref": passage["artifact_ref"],
                        "passage_id": passage["passage_id"],
                        "start": passage["start"],
                        "end": passage["end"],
                    },
                    "quote": str(quote).strip(),
                }
            )
    if len(items) > MAX_ITEMS:
        rejected.append(_reject(MAX_ITEMS, "too_many_items"))
    return {"accepted": accepted, "rejected": rejected, "checked": min(len(items), MAX_ITEMS)}
