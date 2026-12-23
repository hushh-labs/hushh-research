# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""The sandbox's sealed, read-only copy of the owner's one ``memory.md``.

The owner's unlocked app keeps the original in the vault and sends it with every
chat message. Scheduled tasks run while the vault is locked, so the app also
leaves a copy here after each save. Nothing in the pod edits the document.

One sealed object is replaced in place. A commit-log record per save would keep
every old version of the memory forever and slow down each log replay.

Rules:
1. Bound to both ``hushh_id`` and ``owner_user_id``; any other record yields no text.
2. Reads and writes require the commit log to be open, so erasure closes them.
3. Background reads return no text while ``session_only_lockdown`` is on or
   background work is off, as for Goals.
4. An older save never replaces a newer one, and no save is dated in the future.
5. Credentials and card numbers are masked, never stored and never a reason to
   leave an outdated copy in place.
"""

from __future__ import annotations

import hashlib
import logging
import re
import time
import unicodedata
from dataclasses import dataclass, field
from datetime import UTC, datetime
from functools import cached_property, lru_cache
from typing import Any, Final

logger = logging.getLogger(__name__)

MEMORY_DOCUMENT_KEY: Final = "memory/owner-memory-document.sealed"
MEMORY_DOCUMENT_KIND: Final = "pod_memory_document_v1"
#: The app's own limit for the document (``MEMORY_V2_MAX_CHARS``).
MAX_MEMORY_DOCUMENT_CHARS: Final = 96_000
_CORE_MARKERS: Final = ("<!-- PAGE: memory", "<!-- PAGE: identity", "<!-- PAGE: soul")
_WRITE_ATTEMPTS: Final = 4
_MAX_DELETION_FENCE_ENTRIES: Final = 512
_TOKEN_RE: Final = re.compile(r"[a-z0-9]+")
# Indic case endings join the word ("ঢাকা" becomes "ঢাকায়"), so matching also tries shorter forms.
_INDIC_BLOCK: Final = ("\u0900", "\u0dff")
_MIN_INDIC_STEM_CHARS: Final = 4
_MAX_INDIC_SUFFIX_CHARS: Final = 3
_MARKER_LINE_RE: Final = re.compile(r"^\s*<!--\s*PAGE:.*?-->\s*$")
_HEADING_LINE_RE: Final = re.compile(r"^\s*#{1,6}\s+")
_FENCE_STOPWORDS: Final = frozenset(
    {
        "the",
        "and",
        "for",
        "that",
        "this",
        "from",
        "with",
        "about",
        "into",
        "onto",
        "over",
        "under",
        "your",
        "have",
        "has",
        "had",
        "was",
        "were",
        "are",
        "not",
        "but",
        "all",
        "any",
        "can",
        "will",
        "just",
        "now",
        "very",
        "also",
        "more",
        "most",
        "some",
        "only",
        "than",
        "then",
        "when",
        "where",
        "what",
        "which",
        "while",
        "been",
        "they",
        "them",
        "their",
        "there",
        "here",
        "like",
        "likes",
        "prefer",
        "prefers",
        "preferred",
        "live",
        "lives",
        "work",
        "works",
        "user",
        "owner",
        "note",
        "notes",
        "fact",
        "facts",
        "memory",
        "detail",
        "details",
        "favorite",
        "favourite",
        "name",
        "color",
        "colour",
        "city",
        "address",
        "location",
        "status",
        "hidden",
    }
) | frozenset(
    # Hindi, Bengali and Telugu words too common to identify one fact.
    unicodedata.normalize("NFKC", word)
    for word in (
        "है हैं हूँ हूं था थी थे हो का की के को से में पर और या यह वह मैं मेरा मेरी मेरे मुझे आप आपका "
        "उनका उनकी एक भी नहीं तो ने लिए साथ रहता रहती रहते करता करती करते काम पसंद नाम शहर पता "
        "যে এই সেই আমি আমার আমাকে তার তিনি আপনি আপনার এবং ও বা না হয় হলো ছিল আছে আছেন করি করেন "
        "করে থাকি থাকেন জন্য থেকে সঙ্গে একটি কাজ পছন্দ নাম শহর ঠিকানা "
        "నేను నా నాకు నన్ను మీరు మీ అతను ఆమె మరియు లేదా ఈ ఆ ఒక ఉంది ఉన్నాను ఉన్నారు ఉంటాను ఉంటారు "
        "చేస్తాను చేస్తారు కోసం నుండి తో లో కాదు పని ఇష్టం పేరు నగరం చిరునామా"
    ).split()
)


class MemoryDocumentRefused(ValueError):
    def __init__(self, code: str) -> None:
        self.code = code
        super().__init__(code)


@dataclass(frozen=True)
class DeletionFenceEntry:
    """Hash-only fingerprint of a fact removed from ``memory.md`` (zero plaintext)."""

    epoch: int
    token_hashes: tuple[str, ...]
    value_hashes: tuple[str, ...] = ()
    #: Matching words needed. 0 keeps the English rule, whose common words are listed above.
    min_match: int = 0

    @property
    def needed(self) -> int:
        return self.min_match or (1 if len(self.token_hashes) == 1 else 2)

    def to_record(self) -> dict[str, Any]:
        record: dict[str, Any] = {
            "epoch": self.epoch,
            "tokens": list(self.token_hashes),
        }
        if self.value_hashes:
            record["values"] = list(self.value_hashes)
        if self.min_match:
            record["min_match"] = self.min_match
        return record

    @classmethod
    def from_record(cls, raw: object) -> DeletionFenceEntry | None:
        if not isinstance(raw, dict):
            return None
        epoch = raw.get("epoch")
        tokens = raw.get("tokens")
        values = raw.get("values") or []
        if (
            isinstance(epoch, bool)
            or not isinstance(epoch, int)
            or epoch <= 0
            or not isinstance(tokens, list)
            or not all(isinstance(t, str) and t for t in tokens)
            or not isinstance(values, list)
            or not all(isinstance(v, str) and v for v in values)
        ):
            return None
        if not tokens and not values:
            return None
        raw_min = raw.get("min_match")
        min_match = (
            raw_min
            if isinstance(raw_min, int)
            and not isinstance(raw_min, bool)
            and 0 < raw_min <= len(tokens)
            else 0
        )
        return cls(
            epoch=epoch,
            token_hashes=tuple(tokens),
            value_hashes=tuple(values),
            min_match=min_match,
        )


@dataclass(frozen=True)
class MemoryDeletionFence:
    """Owner-scoped deletion epoch and hashed removed-fact fingerprints."""

    hushh_id: str
    owner_user_id: str
    epoch: int = 0
    entries: tuple[DeletionFenceEntry, ...] = ()

    @cached_property
    def _entries_by_hash(self) -> dict[str, tuple[int, ...]]:
        index: dict[str, list[int]] = {}
        for position, entry in enumerate(self.entries):
            for token_hash in {*entry.token_hashes, *entry.value_hashes}:
                index.setdefault(token_hash, []).append(position)
        return {token_hash: tuple(positions) for token_hash, positions in index.items()}

    def matches_text(self, text: str) -> bool:
        """True when ``text`` carries a deleted fact suppressed by this fence."""
        if not text or not self.entries:
            return False
        text_hashes = _hash_tokens(self.hushh_id, _extract_all_tokens(text))
        by_hash = self._entries_by_hash
        candidates = {i for h in text_hashes for i in by_hash.get(h, ())}
        for entry in (self.entries[i] for i in candidates):
            if entry.value_hashes and all(h in text_hashes for h in entry.value_hashes):
                return True
            if (
                entry.token_hashes
                and sum(1 for h in entry.token_hashes if h in text_hashes) >= entry.needed
            ):
                return True
        return False


_DELETION_FENCE_BY_PAIR: dict[tuple[str, str], MemoryDeletionFence] = {}
_DELETION_FENCE_BY_OWNER: dict[str, MemoryDeletionFence] = {}


def clear_deletion_fence_cache(owner_user_id: str | None = None) -> None:
    if owner_user_id is None:
        _DELETION_FENCE_BY_PAIR.clear()
        _DELETION_FENCE_BY_OWNER.clear()
        return
    _DELETION_FENCE_BY_OWNER.pop(owner_user_id, None)
    for key in [k for k in _DELETION_FENCE_BY_PAIR if k[1] == owner_user_id]:
        _DELETION_FENCE_BY_PAIR.pop(key, None)


def get_cached_deletion_fence(
    *, owner_user_id: str, hushh_id: str | None = None
) -> MemoryDeletionFence | None:
    if not owner_user_id:
        return None
    if hushh_id:
        return _DELETION_FENCE_BY_PAIR.get((hushh_id, owner_user_id))
    return _DELETION_FENCE_BY_OWNER.get(owner_user_id)


def _cache_deletion_fence(fence: MemoryDeletionFence) -> MemoryDeletionFence:
    _DELETION_FENCE_BY_PAIR[(fence.hushh_id, fence.owner_user_id)] = fence
    _DELETION_FENCE_BY_OWNER[fence.owner_user_id] = fence
    return fence


@lru_cache(maxsize=4096)
def _is_word_char(char: str) -> bool:
    # Vowel signs are marks, which ``\w`` leaves out, so it would cut Indic words apart.
    return unicodedata.category(char)[0] in "LMN"


def _words(text: str) -> list[str]:
    """Lowercase words in any script. ASCII text gives the same words as ``_TOKEN_RE``."""
    if text.isascii():
        return _TOKEN_RE.findall(text.lower())
    folded = unicodedata.normalize("NFKC", unicodedata.normalize("NFKC", text).casefold())
    # Zero-width joiners change only how a word is drawn.
    folded = folded.replace("\u200c", "").replace("\u200d", "")
    return "".join(ch if _is_word_char(ch) else " " for ch in folded).split()


def _indic_stems(word: str) -> list[str]:
    if not _INDIC_BLOCK[0] <= word[0] <= _INDIC_BLOCK[1]:
        return []
    shortest = max(_MIN_INDIC_STEM_CHARS, len(word) - _MAX_INDIC_SUFFIX_CHARS)
    return [word[:end] for end in range(shortest, len(word))]


def _extract_all_tokens(text: str) -> set[str]:
    words = set(_words(text))
    if not text.isascii():
        # Fingerprints saved before this rule hold only the ASCII pieces of a word.
        words.update(_TOKEN_RE.findall(text.lower()))
        words.update([stem for word in tuple(words) for stem in _indic_stems(word)])
    return {word for word in words if len(word) >= 2 or word.isdigit()}


def _meaningful_tokens(text: str) -> list[str]:
    seen: list[str] = []
    for tok in _words(text):
        if tok in _FENCE_STOPWORDS:
            continue
        if len(tok) < 3 and not any(ch.isdigit() for ch in tok):
            continue
        if tok not in seen:
            seen.append(tok)
    return seen


def _is_specific_single_token(token: str) -> bool:
    return len(token) >= 4 or any(ch.isdigit() for ch in token)


def _min_match(tokens: list[str]) -> int:
    """Half the words when any is not ASCII: no list covers every language's common words."""
    if len(tokens) < 2 or all(tok.isascii() for tok in tokens):
        return 0
    return max(2, (len(tokens) + 1) // 2)


def _hash_token(hushh_id: str, token: str) -> str:
    return hashlib.sha256(f"{hushh_id}:{token}".encode()).hexdigest()[:16]


def _hash_tokens(hushh_id: str, tokens: set[str] | list[str]) -> set[str]:
    return {_hash_token(hushh_id, tok) for tok in tokens}


def _content_lines(markdown: str | None) -> list[str]:
    if not markdown:
        return []
    lines: list[str] = []
    for raw in markdown.replace("\r\n", "\n").splitlines():
        stripped = raw.strip()
        if not stripped or _MARKER_LINE_RE.match(stripped) or _HEADING_LINE_RE.match(stripped):
            continue
        cleaned = re.sub(r"^[-*+]\s+", "", stripped).strip()
        if cleaned:
            lines.append(cleaned)
    return lines


def _extract_fence_from_record(
    record: dict[str, Any], *, hushh_id: str, owner_user_id: str
) -> MemoryDeletionFence:
    raw_epoch = record.get("deletion_epoch")
    epoch = (
        raw_epoch
        if isinstance(raw_epoch, int) and not isinstance(raw_epoch, bool) and raw_epoch >= 0
        else 0
    )
    raw_entries = record.get("deletion_fence")
    entries: list[DeletionFenceEntry] = []
    if isinstance(raw_entries, list):
        for item in raw_entries:
            parsed = DeletionFenceEntry.from_record(item)
            if parsed is not None:
                entries.append(parsed)
    return MemoryDeletionFence(
        hushh_id=hushh_id,
        owner_user_id=owner_user_id,
        epoch=epoch,
        entries=tuple(entries[-_MAX_DELETION_FENCE_ENTRIES:]),
    )


def _compute_next_deletion_fence(
    *,
    hushh_id: str,
    owner_user_id: str,
    previous_record: dict[str, Any] | None,
    next_markdown: str | None,
) -> MemoryDeletionFence:
    prev_fence = (
        _extract_fence_from_record(previous_record, hushh_id=hushh_id, owner_user_id=owner_user_id)
        if previous_record is not None
        else MemoryDeletionFence(hushh_id=hushh_id, owner_user_id=owner_user_id)
    )
    prev_markdown = previous_record.get("markdown") if previous_record is not None else None
    prev_lines = _content_lines(prev_markdown)
    next_lines = _content_lines(next_markdown)
    next_norm_set = {" ".join(line.lower().split()) for line in next_lines}
    next_line_token_sets = [set(_meaningful_tokens(line)) for line in next_lines]
    next_all_tokens = _extract_all_tokens("\n".join(next_lines))
    next_all_hashes = _hash_tokens(hushh_id, next_all_tokens)

    # Prune prior fence entries whose fact has been explicitly re-added to memory.md.
    retained: list[DeletionFenceEntry] = []
    for entry in prev_fence.entries:
        readded_by_value = bool(entry.value_hashes) and all(
            h in next_all_hashes for h in entry.value_hashes
        )
        readded_by_tokens = bool(entry.token_hashes) and all(
            h in next_all_hashes for h in entry.token_hashes
        )
        if not (readded_by_value or readded_by_tokens):
            retained.append(entry)

    removed_lines: list[str] = []
    if prev_lines:
        if next_markdown is None:
            removed_lines = prev_lines
        else:
            for line in prev_lines:
                norm = " ".join(line.lower().split())
                if norm in next_norm_set:
                    continue
                line_tokens = _meaningful_tokens(line)
                if line_tokens:
                    best_overlap = max(
                        (
                            sum(1 for t in line_tokens if t in other) / len(line_tokens)
                            for other in next_line_token_sets
                        ),
                        default=0.0,
                    )
                    if best_overlap >= 0.75:
                        continue
                removed_lines.append(line)

    cleared_non_empty = next_markdown is None and bool(prev_markdown)
    if not removed_lines and not cleared_non_empty:
        return MemoryDeletionFence(
            hushh_id=hushh_id,
            owner_user_id=owner_user_id,
            epoch=prev_fence.epoch,
            entries=tuple(retained[-_MAX_DELETION_FENCE_ENTRIES:]),
        )

    next_epoch = prev_fence.epoch + 1
    new_entries: list[DeletionFenceEntry] = list(retained)
    for line in removed_lines:
        line_tokens = _meaningful_tokens(line)
        distinctive = [t for t in line_tokens if t not in next_all_tokens]
        value_distinctive: list[str] = []
        if ":" in line:
            _, _, value_part = line.partition(":")
            raw_val = [t for t in _meaningful_tokens(value_part) if t not in next_all_tokens]
            if len(raw_val) >= 2 or (len(raw_val) == 1 and _is_specific_single_token(raw_val[0])):
                value_distinctive = raw_val[:8]
        token_list: list[str] = []
        if len(distinctive) >= 2:
            token_list = distinctive[:12]
        elif len(distinctive) == 1 and _is_specific_single_token(distinctive[0]):
            token_list = distinctive
        if not token_list and not value_distinctive:
            continue
        entry = DeletionFenceEntry(
            epoch=next_epoch,
            token_hashes=tuple(_hash_token(hushh_id, t) for t in token_list),
            value_hashes=tuple(_hash_token(hushh_id, t) for t in value_distinctive),
            min_match=_min_match(token_list),
        )
        new_entries.append(entry)

    return MemoryDeletionFence(
        hushh_id=hushh_id,
        owner_user_id=owner_user_id,
        epoch=next_epoch,
        entries=tuple(new_entries[-_MAX_DELETION_FENCE_ENTRIES:]),
    )


@dataclass(frozen=True)
class MemoryDocument:
    """``markdown`` is None when the owner cleared it or policy blocks this read."""

    markdown: str | None = field(repr=False)
    updated_at: str
    deletion_epoch: int = 0


def _parse_time(value: object) -> datetime:
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        raise MemoryDocumentRefused("MEMORY_DOCUMENT_INVALID") from None
    if parsed.tzinfo is None:
        raise MemoryDocumentRefused("MEMORY_DOCUMENT_INVALID")
    return parsed.astimezone(UTC)


def _admit_markdown(value: object) -> str:
    from hushh_mcp.consent.secret_patterns import find_secret_spans

    if (
        not isinstance(value, str)
        or len(value) > MAX_MEMORY_DOCUMENT_CHARS
        or "\x00" in value
        or not all(marker in value for marker in _CORE_MARKERS)
    ):
        raise MemoryDocumentRefused("MEMORY_DOCUMENT_INVALID")
    kept, cursor = [], 0
    for span in find_secret_spans(value):
        kept += [value[cursor : span.start], "[hidden]"]
        cursor = span.end
    return "".join([*kept, value[cursor:]])


def _require_identity(log: Any, hushh_id: str, owner_user_id: str) -> None:
    if log is None:
        raise MemoryDocumentRefused("MEMORY_DOCUMENT_STORE_UNAVAILABLE")
    if not hushh_id or not owner_user_id or getattr(log, "_owner_id", None) != hushh_id:
        raise MemoryDocumentRefused("MEMORY_DOCUMENT_OWNER_MISMATCH")


def _open(log: Any, raw: bytes, hushh_id: str, owner_user_id: str) -> dict[str, Any] | None:
    """The authenticated record, or None when it is damaged or somebody else's."""
    from hushh_mcp.services.pod_commit_log import PodLogTampered

    try:
        record = log._unseal(raw)
        _parse_time(record.get("updated_at"))
    except (PodLogTampered, MemoryDocumentRefused):
        record = {}
    if (
        record.get("kind") != MEMORY_DOCUMENT_KIND
        or record.get("hushh_id") != hushh_id
        or record.get("owner_user_id") != owner_user_id
        or not (record.get("markdown") is None or isinstance(record.get("markdown"), str))
    ):
        logger.warning("pod_memory_document.unreadable")
        return None
    return record


async def read_memory_document(
    log: Any, *, hushh_id: str, owner_user_id: str, background: bool = False
) -> MemoryDocument | None:
    """The saved copy, or None when this owner's app never left one."""
    _require_identity(log, hushh_id, owner_user_id)
    await log.require_open(force=True)
    raw, _ = await log.object_store.get_with_generation(MEMORY_DOCUMENT_KEY)
    if raw is None:
        return None
    # A damaged copy still means "this owner uses one memory.md": supply no text
    # rather than fall back to memories the owner no longer sees.
    record = _open(log, raw, hushh_id, owner_user_id) or {"markdown": None, "updated_at": ""}
    fence = _cache_deletion_fence(
        _extract_fence_from_record(record, hushh_id=hushh_id, owner_user_id=owner_user_id)
    )
    markdown = record["markdown"]
    if background and markdown is not None:
        from hushh_mcp.services.pod_config import resolve_pod_config

        config = await resolve_pod_config(log, hushh_id=hushh_id)
        if config.session_only_lockdown or not config.background_prep_enabled:
            markdown = None
    await log.require_open(force=True)
    return MemoryDocument(
        markdown=markdown, updated_at=record["updated_at"], deletion_epoch=fence.epoch
    )


async def load_memory_deletion_fence(
    log: Any, *, hushh_id: str, owner_user_id: str, force: bool = False
) -> MemoryDeletionFence:
    """Load and cache the owner's durable encrypted deletion fence across pod restarts."""
    if not force:
        cached = get_cached_deletion_fence(owner_user_id=owner_user_id, hushh_id=hushh_id)
        if cached is not None:
            return cached
    _require_identity(log, hushh_id, owner_user_id)
    await log.require_open(force=True)
    raw, _ = await log.object_store.get_with_generation(MEMORY_DOCUMENT_KEY)
    if raw is None:
        return _cache_deletion_fence(
            MemoryDeletionFence(hushh_id=hushh_id, owner_user_id=owner_user_id)
        )
    record = _open(log, raw, hushh_id, owner_user_id) or {}
    return _cache_deletion_fence(
        _extract_fence_from_record(record, hushh_id=hushh_id, owner_user_id=owner_user_id)
    )


def memory_excerpt(markdown: str, limit: int) -> str:
    """Whole pages up to ``limit`` characters, then the start of the first that did not fit.

    The pages left out are named, so the assistant does not claim nothing is saved.
    """
    if len(markdown) <= limit:
        return markdown
    kept: list[str] = []
    missing: list[str] = []
    room = limit
    for page in re.split(r"(?m)^(?=<!-- PAGE: )", markdown):
        if len(page) <= room:
            kept.append(page)
            room -= len(page)
        else:
            missing.append(page)
    if missing and room > 500:
        kept.append(missing[0][:room].rstrip() + "\n")
    names = [m.group(1) for page in missing if (m := re.match(r"<!-- PAGE: ([\w-]+)", page))]
    return "".join(kept) + f"\n(Pages not supplied in full here: {', '.join(names)})"


async def write_memory_document(
    log: Any,
    *,
    hushh_id: str,
    owner_user_id: str,
    markdown: object,
    updated_at: object,
) -> bool:
    """Replace the copy. ``markdown=None`` clears it. False when a newer one is stored."""
    from hushh_mcp.services.pod_commit_log import PodLogConflict

    _require_identity(log, hushh_id, owner_user_id)
    text = None if markdown is None else _admit_markdown(markdown)
    # A device clock running ahead must not block every later save.
    saved_at = min(_parse_time(updated_at), datetime.now(UTC))
    for _ in range(_WRITE_ATTEMPTS):
        await log.require_open(force=True)
        raw, generation = await log.object_store.get_with_generation(MEMORY_DOCUMENT_KEY)
        current = None if raw is None else _open(log, raw, hushh_id, owner_user_id)
        if current is not None:
            stored_at = _parse_time(current["updated_at"])
            if current["markdown"] == text and stored_at >= saved_at:
                _cache_deletion_fence(
                    _extract_fence_from_record(
                        current, hushh_id=hushh_id, owner_user_id=owner_user_id
                    )
                )
                return True
            if stored_at > saved_at:
                _cache_deletion_fence(
                    _extract_fence_from_record(
                        current, hushh_id=hushh_id, owner_user_id=owner_user_id
                    )
                )
                return False
        next_fence = _compute_next_deletion_fence(
            hushh_id=hushh_id,
            owner_user_id=owner_user_id,
            previous_record=current,
            next_markdown=text,
        )
        sealed = log._seal(
            {
                "kind": MEMORY_DOCUMENT_KIND,
                "hushh_id": hushh_id,
                "owner_user_id": owner_user_id,
                "markdown": text,
                "updated_at": saved_at.isoformat(),
                "recorded_at_ms": int(time.time() * 1000),
                "deletion_epoch": next_fence.epoch,
                "deletion_fence": [entry.to_record() for entry in next_fence.entries],
            }
        )
        if (
            await log.object_store.put_if_generation(MEMORY_DOCUMENT_KEY, sealed, generation)
            is not None
        ):
            _cache_deletion_fence(next_fence)
            return True
    raise PodLogConflict("The memory document kept changing")


__all__ = [
    "DeletionFenceEntry",
    "MAX_MEMORY_DOCUMENT_CHARS",
    "MEMORY_DOCUMENT_KEY",
    "MemoryDeletionFence",
    "MemoryDocument",
    "MemoryDocumentRefused",
    "clear_deletion_fence_cache",
    "get_cached_deletion_fence",
    "load_memory_deletion_fence",
    "memory_excerpt",
    "read_memory_document",
    "write_memory_document",
]
