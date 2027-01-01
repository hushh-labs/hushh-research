# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""The sandbox's sealed projection of the owner's one ``memory.md``.

The owner's unlocked app keeps the original in the vault and sends it with every
chat message. Scheduled tasks run while the vault is locked, so the app also
leaves a copy here after each save. Approved reviews travel alongside the original
until a device reflects their claims in its own copy.

One sealed object is replaced in place. A commit-log record per save would keep
every old version of the memory forever and slow down each log replay.

Rules:
1. Bound to both ``hushh_id`` and ``owner_user_id``; any other record yields no text.
2. Reads and writes require the commit log to be open, so erasure closes them.
3. Background reads return no text while ``session_only_lockdown`` is on or
   background work is off, as for Goals.
4. An older save never replaces a newer one, and no save is dated in the future.
5. Credentials and card numbers are masked in device copies or refused on write.
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import logging
import os
import re
import time
import unicodedata
from collections import Counter
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field, replace
from datetime import UTC, date, datetime
from functools import cached_property, lru_cache
from typing import Any, Final

from hushh_mcp.one_adk.memory_telemetry import measure_memory_operation, record_memory_event

logger = logging.getLogger(__name__)

MEMORY_DOCUMENT_KEY: Final = "memory/owner-memory-document.sealed"
MEMORY_DOCUMENT_KIND: Final = "pod_memory_document_v1"
#: A second copy of what was deleted, so a damaged document does not forget it.
MEMORY_DELETIONS_KEY: Final = "memory/owner-memory-deletions.sealed"
MEMORY_DELETIONS_KIND: Final = "pod_memory_deletions_v1"
#: The app's own limit for the document (``MEMORY_V2_MAX_CHARS``).
MAX_MEMORY_DOCUMENT_CHARS: Final = 96_000
#: Files the memory was compiled from. The app sends names, never the files.
MAX_UPLOADS: Final = 200
MAX_UPLOAD_NAME_CHARS: Final = 120
MAX_UPLOAD_FACT_IDS: Final = 4_000
MAX_FIRST_SAVED: Final = 10_000
_REQUIRED_PAGES: Final = frozenset({"memory", "identity", "soul"})
_WRITE_ATTEMPTS: Final = 4
# Far above real use. A full list hides everything it would check; it never drops a deletion.
_MAX_DELETION_FENCE_ENTRIES: Final = 20_000
# Releases before this one read keyed fingerprints as "nothing was deleted". Turn this on only
# when no pod can run or roll back to one of them. Turning it off again is safe.
_WRITE_KEYED_FINGERPRINTS: Final[bool] = False
_TOKEN_RE: Final = re.compile(r"[a-z0-9]+")
# Indic case endings join the word ("ঢাকা" becomes "ঢাকায়"), so matching also tries shorter forms.
_INDIC_BLOCK: Final = ("\u0900", "\u0dff")
_MIN_INDIC_STEM_CHARS: Final = 4
_MAX_INDIC_SUFFIX_CHARS: Final = 3
#: Chinese, Japanese, Thai, Lao, Myanmar and Khmer put no spaces between words.
_UNSPACED_RE: Final = re.compile(
    "[\u0e00-\u0eff\u1000-\u109f\u1780-\u17ff\u3040-\u30ff\u3400-\u9fff]+"
)
_MARKER_LINE_RE: Final = re.compile(r"^\s*<!--\s*PAGE:(.*?)-->\s*$")
_HEADING_LINE_RE: Final = re.compile(r"^\s*#{1,6}\s+")
#: How One writes, picked from a fixed list in Settings. Choosing another value deletes no fact:
#: "Language: English" becoming "Language: Hindi" must not hide "I speak English at work".
_STYLE_PAGE_RE: Final = re.compile(r"^\s*<!--\s*PAGE:\s*(?:soul|style)\b")
_STYLE_SETTING_RE: Final = re.compile(
    r"^(?:tone: (?:direct|warm|casual|formal|executive)"
    r"|(?:response )?length: (?:short|balanced|detailed)"
    r"|(?:avoid|no) em dashes: (?:yes|no|true|false|on|off)"
    r"|language: (?:automatic|english|spanish|french|german|italian|portuguese|dutch|hindi"
    r"|chinese|japanese|korean|arabic))$"
)
#: Too common to identify a deleted fact, but they do say what a corrected one was about.
_TOPIC_WORDS: Final = frozenset(
    "like likes prefer prefers preferred live lives work works favorite favourite name color "
    "colour city address location status".split()
)
_FENCE_STOPWORDS: Final = (
    _TOPIC_WORDS
    | frozenset(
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
            "user",
            "owner",
            "note",
            "notes",
            "fact",
            "facts",
            "memory",
            "detail",
            "details",
            "hidden",
        }
    )
    | frozenset(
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
    #: What a corrected fact was about. Its old value is hidden only next to one of these.
    about_hashes: tuple[str, ...] = ()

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
        if self.about_hashes:
            record["about"] = list(self.about_hashes)
        return record

    def keyed(self, key: bytes) -> DeletionFenceEntry:
        return replace(
            self,
            token_hashes=tuple(_keyed(key, self.token_hashes)),
            value_hashes=tuple(_keyed(key, self.value_hashes)),
            about_hashes=tuple(_keyed(key, self.about_hashes)),
        )

    @classmethod
    def from_record(cls, raw: object) -> DeletionFenceEntry | None:
        if not isinstance(raw, dict):
            return None
        epoch = raw.get("epoch")
        tokens = raw.get("tokens")
        values = raw.get("values") or []
        about = raw.get("about") or []
        if (
            isinstance(epoch, bool)
            or not isinstance(epoch, int)
            or epoch <= 0
            or not isinstance(tokens, list)
            or not all(isinstance(t, str) and t for t in tokens)
            or not isinstance(values, list)
            or not all(isinstance(v, str) and v for v in values)
            or not isinstance(about, list)
            or not all(isinstance(a, str) and a for a in about)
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
            about_hashes=tuple(about),
        )


@dataclass(frozen=True)
class MemoryDeletionFence:
    """Owner-scoped deletion epoch and hashed removed-fact fingerprints."""

    hushh_id: str
    owner_user_id: str
    epoch: int = 0
    entries: tuple[DeletionFenceEntry, ...] = ()
    #: What was deleted is not fully known, so everything this would check is hidden.
    unreadable: bool = False
    #: The owner's app has left a memory.md here, so older memories are not used.
    has_document: bool = False
    #: Checks keyed fingerprints. Derived from the pod's sealing key, never stored.
    key: bytes = field(default=b"", repr=False)

    @cached_property
    def key_ids(self) -> set[str]:
        """The keys these fingerprints were made with. Empty text stands for none."""
        return {
            fingerprint.rpartition(":")[0]
            for entry in self.entries
            for fingerprint in (*entry.token_hashes, *entry.value_hashes, *entry.about_hashes)
        }

    @cached_property
    def _entries_by_hash(self) -> dict[str, tuple[int, ...]]:
        index: dict[str, list[int]] = {}
        for position, entry in enumerate(self.entries):
            for token_hash in {*entry.token_hashes, *entry.value_hashes}:
                index.setdefault(token_hash, []).append(position)
        return {token_hash: tuple(positions) for token_hash, positions in index.items()}

    def matches_text(self, text: str) -> bool:
        """True when ``text`` carries a deleted fact suppressed by this fence."""
        if self.unreadable:
            return bool(text)
        if not text or not self.entries:
            return False
        from hushh_mcp.one_adk.memory_page_tools import symbol_words

        text_hashes = _hash_tokens(self.hushh_id, _extract_all_tokens(text) | symbol_words(text))
        if self.key_ids - {""}:
            text_hashes.update(_keyed(self.key, text_hashes))
        by_hash = self._entries_by_hash
        candidates = {i for h in text_hashes for i in by_hash.get(h, ())}
        for entry in (self.entries[i] for i in candidates):
            if entry.about_hashes and text_hashes.isdisjoint(entry.about_hashes):
                continue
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
    held = _DELETION_FENCE_BY_PAIR.get((fence.hushh_id, fence.owner_user_id))
    if held and not (held.unreadable or fence.unreadable):
        if (fence.epoch, fence.has_document) < (held.epoch, held.has_document):
            return held  # A slow read finished after a newer save.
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


def _pairs(word: str) -> list[str]:
    """Overlapping pairs for text without spaces, which would otherwise be one long word."""
    parts = _UNSPACED_RE.sub(lambda run: f" {run.group()} ", word).split()
    return [
        pair
        for part in parts
        for pair in (
            [part[at : at + 2] for at in range(len(part) - 1)]
            if len(part) > 2 and _UNSPACED_RE.match(part)
            else [part]
        )
    ]


def _stem(word: str) -> str:
    """Peanut and peanuts, allergy and allergic. English endings only, never a synonym."""
    if len(word) < 4 or not (word.isascii() and word.isalpha()):
        return word
    stem = word
    if stem.endswith("s") and not stem.endswith(("ss", "us", "is")):
        stem = stem[:-1]
    if stem.endswith("ie") and len(stem) > 3:
        stem = stem[:-2] + "y"
    elif stem.endswith(("xe", "she", "che", "sse", "zze")):
        stem = stem[:-1]
    # The shortest stem each ending may leave keeps "party" apart from "part".
    for ending, shortest in (("ing", 4), ("ic", 6), ("y", 6), ("e", 5)):
        if stem.endswith(ending) and len(stem) - len(ending) >= shortest:
            stem = stem[: -len(ending)]
            break
    # "Evening" and "news" are not "even" and "new".
    return word if stem in _FENCE_STOPWORDS or stem in ("even", "new") else stem


def _indic_stems(word: str) -> list[str]:
    if not _INDIC_BLOCK[0] <= word[0] <= _INDIC_BLOCK[1]:
        return []
    shortest = max(_MIN_INDIC_STEM_CHARS, len(word) - _MAX_INDIC_SUFFIX_CHARS)
    return [word[:end] for end in range(shortest, len(word))]


def _written_tokens(text: str) -> set[str]:
    words = set(_words(text))
    if not text.isascii():
        # Fingerprints saved before this rule hold only the ASCII pieces of a word.
        words.update(_TOKEN_RE.findall(text.lower()))
        words.update([stem for word in tuple(words) for stem in _indic_stems(word)])
    return {word for word in words if len(word) >= 2 or word.isdigit() or word == "i"}


def _extract_all_tokens(text: str) -> set[str]:
    """The words as written, and without their endings."""
    words = _written_tokens(text)
    if not text.isascii():
        words.update([pair for word in tuple(words) for pair in _pairs(word)])
    words.update([_stem(word) for word in words])
    return {word for word in words if len(word) >= 2 or word.isdigit() or word == "i"}


def _meaningful_tokens(text: str, *, as_written: bool = False) -> list[str]:
    seen: list[str] = []
    for tok in (part for word in _words(text) for part in ([word] if as_written else _pairs(word))):
        if tok in _FENCE_STOPWORDS:
            continue
        if len(tok) < 3 and not any(ch.isdigit() for ch in tok) and not _is_pair(tok):
            continue
        tok = tok if as_written else _stem(tok)
        if tok not in seen:
            seen.append(tok)
    return seen


def _is_pair(token: str) -> bool:
    return len(token) == 2 and _UNSPACED_RE.fullmatch(token) is not None


def _is_specific_single_token(token: str) -> bool:
    return len(token) >= 4 or any(ch.isdigit() for ch in token) or _is_pair(token)


def _min_match(tokens: list[str]) -> int:
    """Half the words when any is not ASCII: no list covers every language's common words."""
    if len(tokens) < 2 or all(tok.isascii() for tok in tokens):
        return 0
    return max(2, (len(tokens) + 1) // 2)


def _hash_token(hushh_id: str, token: str) -> str:
    return hashlib.sha256(f"{hushh_id}:{token}".encode()).hexdigest()[:16]


def _hash_tokens(hushh_id: str, tokens: set[str] | list[str]) -> set[str]:
    return {_hash_token(hushh_id, tok) for tok in tokens}


def _key_id(key: bytes) -> str:
    return hmac.digest(key, b"key-id", "sha256").hex()[:8]


def _keyed(key: bytes, hashes: Iterable[str]) -> list[str]:
    """The same fingerprints, useless for guessing words without ``key``.

    Made from the plain fingerprint, so saved ones are converted without their words. The
    key's id comes first: under another key they would match nothing, as if nothing was deleted.
    """
    key_id = _key_id(key)
    return [
        h if ":" in h else f"{key_id}:{hmac.digest(key, h.encode(), 'sha256').hex()[:16]}"
        for h in hashes
    ]


_FEED_PAGE_RE: Final = re.compile(r"^\s*<!--\s*PAGE:\s*feed\s*(?:\||-->)", re.I)


def _content_lines(markdown: str | None, *, exclude_feed: bool = False) -> list[str]:
    if not markdown:
        return []
    lines: list[str] = []
    in_feed = False
    for raw in markdown.replace("\r\n", "\n").splitlines():
        stripped = raw.strip()
        if not stripped:
            continue
        if _MARKER_LINE_RE.match(stripped):
            in_feed = bool(exclude_feed and _FEED_PAGE_RE.match(stripped))
            continue
        if in_feed or _HEADING_LINE_RE.match(stripped):
            continue
        cleaned = re.sub(r"^[-*+]\s+", "", stripped).strip()
        if cleaned:
            lines.append(cleaned)
    return lines


def strip_fenced_feed_lines(markdown: str | None, fence: MemoryDeletionFence) -> str | None:
    """Strip any bullets on `# Feed` matching an active deletion fence."""
    if not markdown or not fence.entries or fence.unreadable:
        return markdown
    lines = markdown.replace("\r\n", "\n").splitlines()
    out: list[str] = []
    in_feed = False
    changed = False
    for raw in lines:
        stripped = raw.strip()
        if _MARKER_LINE_RE.match(stripped):
            in_feed = bool(_FEED_PAGE_RE.match(stripped))
            out.append(raw)
            continue
        if (
            in_feed
            and stripped
            and not _HEADING_LINE_RE.match(stripped)
            and fence.matches_text(stripped)
        ):
            changed = True
            continue
        out.append(raw)
    return "\n".join(out) if changed else markdown


def validate_restore_against_fence(markdown: str, fence: MemoryDeletionFence) -> str:
    """Strip any lines in a restored snapshot that match the active deletion fence."""
    if not markdown or not fence.entries or fence.unreadable:
        return markdown
    out: list[str] = []
    for raw in markdown.replace("\r\n", "\n").splitlines():
        stripped = raw.strip()
        if (
            stripped
            and not _MARKER_LINE_RE.match(stripped)
            and not _HEADING_LINE_RE.match(stripped)
            and fence.matches_text(stripped)
        ):
            continue
        out.append(raw)
    return "\n".join(out)


def scrub_memory_revisions(
    revisions: Iterable[Mapping[str, Any]],
    fence: MemoryDeletionFence,
) -> list[dict[str, Any]]:
    """Scrub forgotten lines across all saved `_revisions` snapshots (up to 20)."""
    cleaned: list[dict[str, Any]] = []
    for entry in revisions:
        if not isinstance(entry, Mapping):
            continue
        md = entry.get("markdown")
        if not isinstance(md, str):
            continue
        scrubbed_md = (
            validate_restore_against_fence(md, fence)
            if fence.entries and not fence.unreadable
            else md
        )
        cleaned.append({**dict(entry), "markdown": scrubbed_md})
    return cleaned


def _extract_fence_from_record(
    record: dict[str, Any], *, hushh_id: str, owner_user_id: str, key: bytes = b""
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
    fence = MemoryDeletionFence(
        hushh_id=hushh_id,
        owner_user_id=owner_user_id,
        epoch=epoch,
        entries=tuple(entries),
        unreadable=record.get("deletion_fence_unreadable") is True,
        key=key,
    )
    # Fingerprints made with a key this pod does not have cannot be checked.
    checkable = {"", _key_id(key)} if key else {""}
    return fence if fence.key_ids <= checkable else replace(fence, unreadable=True)


def _style_settings(markdown: str | None) -> set[str]:
    """Writing settings on the soul and style pages that no other page also states."""
    settings: set[str] = set()
    elsewhere: set[str] = set()
    on_style_page = False
    for raw in (markdown or "").splitlines():
        if _MARKER_LINE_RE.match(raw):
            on_style_page = _STYLE_PAGE_RE.match(raw) is not None
            continue
        norms = {_norm(line) for line in _content_lines(raw)}
        if on_style_page:
            settings |= {norm for norm in norms if _STYLE_SETTING_RE.match(norm)}
        else:
            elsewhere |= norms
    return settings - elsewhere


def _norm(line: str) -> str:
    return " ".join(line.lower().split())


def _label(line: str) -> str:
    label, colon, _ = line.replace("\uff1a", ":").partition(":")
    return _norm(label) if colon else ""


def _lines_by_word(lines: list[str]) -> dict[str, set[int]]:
    found: dict[str, set[int]] = {}
    for at, line in enumerate(lines):
        for word in _extract_all_tokens(line):
            found.setdefault(word, set()).add(at)
    return found


def _lines_with(words: Iterable[str], by_word: dict[str, set[int]]) -> set[int]:
    """The lines that hold every one of ``words``."""
    lines = [by_word.get(word, set()) for word in words]
    return set.intersection(*lines) if lines else set()


def _old_and_about(
    line: str,
    next_lines: list[str],
    said_before: dict[str, set[int]],
    said: dict[str, set[int]],
    added: set[int],
) -> tuple[list[str], list[str]] | None:
    """What a corrected line no longer says and what it was about. None when it was deleted."""
    tokens = _meaningful_tokens(line)
    words = list(dict.fromkeys([*tokens, *(w for w in _words(line) if w in _TOPIC_WORDS)]))
    shared = Counter(at for word in words for at in said.get(word, ()))
    label = _label(line)
    versions = [at for at, count in shared.items() if count == len(words)]
    versions += [
        at
        for at in added
        if shared[at] * 2 >= len(words) > 0 or (label and label == _label(next_lines[at]))
    ]
    if not versions:
        return None
    best = max(versions, key=lambda at: shared[at])
    old = [word for word in tokens if best not in said.get(word, ())]
    about = [word for word in words if word not in old]
    # A label in a language with no list of label words is all common words.
    about = about or [word for word in _words(line) if _stem(word) not in old]
    # When what stayed fits other facts too, this may be a deletion beside an unrelated new fact.
    if old and any(len(_lines_with(about, lines)) != 1 for lines in (said_before, said)):
        return None
    # "Likes tea" is also "I like tea".
    return old, about + [word[:-1] for word in about if word in ("likes", "lives", "works")]


def _compute_next_deletion_fence(
    *,
    hushh_id: str,
    owner_user_id: str,
    previous_record: dict[str, Any] | None,
    next_markdown: str | None,
    prev_fence: MemoryDeletionFence | None = None,
) -> MemoryDeletionFence:
    from hushh_mcp.one_adk.memory_page_tools import symbol_words

    prev_fence = prev_fence or _extract_fence_from_record(
        previous_record or {}, hushh_id=hushh_id, owner_user_id=owner_user_id
    )
    prev_markdown = previous_record.get("markdown") if previous_record is not None else None
    prev_lines = _content_lines(prev_markdown, exclude_feed=True)
    if next_markdown is None and previous_record:
        # A device clearing its memory also retires reviews it never downloaded.
        prev_lines.extend(previous_record.get("pending_facts", ()))
    next_lines = _content_lines(next_markdown, exclude_feed=True)
    prev_norms = {_norm(line) for line in prev_lines}
    next_norms = {_norm(line) for line in next_lines}
    unfenced = next_norms | _style_settings(prev_markdown)
    added = {at for at, line in enumerate(next_lines) if _norm(line) not in prev_norms}
    #: Which lines say each word, before and after, and the latter by fingerprint.
    said_before, said = _lines_by_word(prev_lines), _lines_by_word(next_lines)
    written = _written_tokens("\n".join(next_lines))
    symbols: dict[str, set[int]] = {}
    for at, line in enumerate(next_lines):
        for word in symbol_words(line):
            symbols.setdefault(word, set()).add(at)
    said_hashes = {
        _hash_token(hushh_id, word): ats for word, ats in [*said.items(), *symbols.items()]
    }
    if prev_fence.key_ids - {""}:
        keyed = _keyed(prev_fence.key, said_hashes)
        said_hashes |= dict(zip(keyed, said_hashes.values(), strict=True))

    def readded(entry: DeletionFenceEntry) -> bool:
        about = Counter(at for h in entry.about_hashes for at in said_hashes.get(h, ()))
        return any(
            about[at] * 2 >= len(entry.about_hashes)
            for hashes in (entry.value_hashes, entry.token_hashes)
            for at in _lines_with(hashes, said_hashes)
        )

    next_epoch = prev_fence.epoch + 1

    def fingerprint(
        tokens: list[str], values: list[str], min_match: int, about: list[str]
    ) -> DeletionFenceEntry:
        hashed = [tuple(_hash_token(hushh_id, t) for t in part) for part in (tokens, values, about)]
        return DeletionFenceEntry(next_epoch, hashed[0], hashed[1], min_match, hashed[2])

    # A fact the owner put back in memory.md is no longer deleted.
    entries = [entry for entry in prev_fence.entries if not readded(entry)]
    changed = next_markdown is None and bool(prev_markdown)
    for line in prev_lines:
        if _norm(line) in unfenced:
            continue
        # "A+" corrected to "A-" has no other word that changed. Hidden only next to its subject.
        for word in sorted(symbol_words(line) - symbols.keys()):
            own = _meaningful_tokens(word)
            subject = [token for token in _meaningful_tokens(line) if token not in own]
            entries.append(fingerprint([word], [], 1, subject[:12]))
            changed = True
        correction = _old_and_about(line, next_lines, said_before, said, added)
        if correction is not None:
            old, about = correction
            if not old:
                continue
            # One each, so a value the owner goes back to is shown again on its own.
            # "Health: asthma" is also "I have asthma". Only a value of one word that is specific
            # enough: rewording a sentence must not hide its verbs wherever the owner says "I".
            value = _meaningful_tokens(line.replace("\uff1a", ":").partition(":")[2])
            owner = ["i"] if len(old) == 1 and old == value and len(old[0]) >= 4 else []
            entries += [fingerprint([word], [], 1, about[:12] + owner) for word in old]
        changed = True
        # As written, like the release before this one, which knows no word endings. Then without.
        for as_written, known in ((True, written), (False, said)):
            line_tokens = _meaningful_tokens(line, as_written=as_written)
            distinctive = [t for t in line_tokens if t not in known]
            value_distinctive: list[str] = []
            _, colon, value_part = line.replace("\uff1a", ":").partition(":")
            if colon:
                raw_val = _meaningful_tokens(value_part, as_written=as_written)
                raw_val = [t for t in raw_val if t not in known]
                if len(raw_val) >= 2 or (
                    len(raw_val) == 1 and _is_specific_single_token(raw_val[0])
                ):
                    value_distinctive = raw_val[:8]
            token_list: list[str] = []
            if len(distinctive) >= 2:
                token_list = distinctive[:12]
            elif len(distinctive) == 1 and _is_specific_single_token(distinctive[0]):
                token_list = distinctive
            subject: list[str] = []
            if correction is not None and len(token_list) < 2 and len(value_distinctive) < 2:
                # One corrected word alone would hide every sentence that uses it.
                subject = correction[1][:12]
            if token_list or value_distinctive:
                entries.append(
                    fingerprint(token_list, value_distinctive, _min_match(token_list), subject)
                )
            elif correction is None and len(line_tokens) >= 2:
                # Other facts still use these words, so only all of them together are hidden.
                entries.append(fingerprint(line_tokens[:12], [], len(line_tokens[:12]), []))

    if _WRITE_KEYED_FINGERPRINTS and prev_fence.key:
        entries = [entry.keyed(prev_fence.key) for entry in entries]
    # Deleting the same fact again adds nothing.
    entries = list({replace(entry, epoch=0): entry for entry in entries}.values())
    full = len(entries) > _MAX_DELETION_FENCE_ENTRIES
    if full:
        logger.error("pod_memory_document.deletions_full")
    return replace(
        prev_fence,
        epoch=next_epoch if changed else prev_fence.epoch,
        entries=prev_fence.entries if full else tuple(entries),
        unreadable=prev_fence.unreadable or full,
        has_document=True,
    )


def _only_deletes(prev_markdown: str | None, next_markdown: str | None) -> bool:
    """True only when this save took a line out and wrote nothing new.

    Nothing was added, and a line is gone that no remaining line repeats. The cost: a
    deletion saved together with any new or changed line leaves no receipt.
    Words are compared, not meaning: tidying away "Enjoys tea" beside "Likes tea" counts.
    """
    # A cleared copy is the app replacing a page it could not send, not a deletion.
    if next_markdown is None:
        return False

    from hushh_mcp.one_adk.memory_page_tools import symbol_words

    def words(line: str) -> set[str]:
        stems = {_stem(part) for word in _words(line) for part in _pairs(word)} - {"and"}
        return stems | symbol_words(line)

    before, after = (
        _content_lines(prev_markdown, exclude_feed=True),
        _content_lines(next_markdown, exclude_feed=True),
    )
    before_norms, after_norms = {_norm(line) for line in before}, {_norm(line) for line in after}
    if after_norms - before_norms:
        return False
    stated = [words(line) for line in after]
    return any(_norm(line) not in after_norms and words(line) not in stated for line in before)


@dataclass(frozen=True)
class MemoryDocument:
    """``markdown`` is None when the owner cleared it or policy blocks this read."""

    markdown: str | None = field(repr=False)
    updated_at: str
    deletion_epoch: int = 0
    pending_facts: tuple[str, ...] = field(default=(), repr=False)
    #: ``{"name", "compiled_at", "fact_ids"}`` for each uploaded file a saved fact came from.
    uploads: tuple[dict[str, Any], ...] = field(default=(), repr=False)
    #: The day each saved fact was first saved, by fact id. A page's own date moves with any edit.
    first_saved: dict[str, str] = field(default_factory=dict, repr=False)
    #: Separate versioned sensitivity map keyed by page slug or id (None when legacy client never sent it).
    page_sensitivity: dict[str, str] | None = field(default=None, repr=False)
    background_review_allowed: bool = False


def _parse_time(value: object) -> datetime:
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        raise MemoryDocumentRefused("MEMORY_DOCUMENT_INVALID") from None
    if parsed.tzinfo is None:
        raise MemoryDocumentRefused("MEMORY_DOCUMENT_INVALID")
    return parsed.astimezone(UTC)


_SECRET_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----", re.I),
    re.compile(r"\bsk-[A-Za-z0-9_-]{16,}\b"),
    re.compile(r"\bgh[pousr]_[A-Za-z0-9]{20,}\b"),
    re.compile(r"\bAIza[0-9A-Za-z_-]{30,}\b"),
    re.compile(r"\bAKIA[0-9A-Z]{16}\b"),
)


def contains_memory_credential(text: str) -> bool:
    from hushh_mcp.consent.secret_patterns import find_secret_spans

    return any(pattern.search(text) for pattern in _SECRET_PATTERNS) or any(
        span.kind in _CREDENTIAL_KINDS for span in find_secret_spans(text)
    )


_CREDENTIAL_KINDS = frozenset({"credential", "card_number", "card_security_code"})


def _admit_markdown(value: object) -> str:
    from hushh_mcp.consent.secret_patterns import find_secret_spans

    if not isinstance(value, str) or len(value) > MAX_MEMORY_DOCUMENT_CHARS or "\x00" in value:
        raise MemoryDocumentRefused("MEMORY_DOCUMENT_INVALID")
    from hushh_mcp.one_adk.memory_page_tools import _MARKER_RE

    slugs = [
        marker.group(1).partition("|")[0].strip().lower()
        for line in value.split("\n")
        if (marker := _MARKER_RE.match(line))
    ]
    if not _REQUIRED_PAGES.issubset(slugs) or len(set(slugs)) != len(slugs):
        raise MemoryDocumentRefused("MEMORY_DOCUMENT_INVALID")
    kept, cursor = [], 0
    for span in find_secret_spans(value):
        if span.kind not in _CREDENTIAL_KINDS:
            continue
        kept += [value[cursor : span.start], "[hidden]"]
        cursor = span.end
    clean = "".join([*kept, value[cursor:]])
    if any(pattern.search(clean) for pattern in _SECRET_PATTERNS):
        raise MemoryDocumentRefused("MEMORY_DOCUMENT_CREDENTIAL")
    return clean


def _provenance_for(text: str | None, given: object) -> dict[str, Any]:
    """What is known about the facts still in ``text``. It goes with the fact it describes."""
    given = given if isinstance(given, dict) else {}
    uploads, first_saved = given.get("uploads"), given.get("first_saved")
    if text is None or not (uploads or first_saved):
        return {}
    from hushh_mcp.one_adk.memory_page_tools import MemoryDocumentPages, current_claim_ids

    saved = current_claim_ids(
        c["statement"] for page in MemoryDocumentPages(text).pages for c in page["claims"]
    )
    days = first_saved or {}
    kept = {
        "uploads": _uploads_for(saved, uploads),
        "first_saved": {
            saved[fact_id]: day
            # An id made today wins over an older one for the same fact.
            for fact_id, day in sorted(days.items(), key=lambda item: saved.get(item[0]) == item[0])
            if fact_id in saved and _is_day(day)
        },
    }
    return {name: value for name, value in kept.items() if value}


def _is_day(value: object) -> bool:
    try:
        return isinstance(value, str) and date.fromisoformat(value).isoformat() == value
    except ValueError:
        return False


def _uploads_for(saved: dict[str, str], uploads: object) -> list[dict[str, Any]]:
    """File names for facts still saved. Once a file's last fact is gone, so is its name."""
    if not isinstance(uploads, list) or not uploads:
        return []
    kept = []
    for upload in uploads[:MAX_UPLOADS]:
        try:
            compiled_at = _upload_time(upload["compiled_at"])
            fact_ids = sorted({saved[i] for i in upload["fact_ids"] if i in saved})
            # One plain line: a name cannot carry layout or instructions on lines of their own.
            shown = "".join(c if c.isprintable() else " " for c in str(upload["name"]))
        except (KeyError, TypeError, MemoryDocumentRefused):
            continue
        name = " ".join(shown.split())[:MAX_UPLOAD_NAME_CHARS]
        if contains_memory_credential(name):
            name = "Uploaded file"
        if name and fact_ids:
            kept.append({"name": name, "compiled_at": compiled_at, "fact_ids": fact_ids})
    return kept


def _upload_time(value: object) -> str:
    """UTC. Files added before times were kept have only their date."""
    if isinstance(value, str) and _is_day(value):
        return value
    return _parse_time(value).isoformat(timespec="seconds").replace("+00:00", "Z")


def _style_page(markdown: str | None) -> str | None:
    """None means this writer omitted style. An explicit empty page can clear it."""
    body: list[str] | None = None
    for line in (markdown or "").replace("\r\n", "\n").split("\n"):
        if line.startswith("<!--") and (marker := _MARKER_LINE_RE.fullmatch(line)):
            if body is not None:
                break
            slug = marker.group(1).partition("|")[0]
            if slug.strip().lower() == "style":
                body = []
        elif body is not None:
            body.append(line)
    return None if body is None else "\n".join(body)


def _require_identity(log: Any, hushh_id: str, owner_user_id: str) -> None:
    if log is None:
        raise MemoryDocumentRefused("MEMORY_DOCUMENT_STORE_UNAVAILABLE")
    if not hushh_id or not owner_user_id or getattr(log, "_owner_id", None) != hushh_id:
        raise MemoryDocumentRefused("MEMORY_DOCUMENT_OWNER_MISMATCH")


def _open(
    log: Any, raw: bytes, hushh_id: str, owner_user_id: str, kind: str = MEMORY_DOCUMENT_KIND
) -> dict[str, Any] | None:
    """The authenticated record, or None when it is damaged or somebody else's."""
    from hushh_mcp.services.pod_commit_log import PodLogTampered

    try:
        record: dict[str, Any] = log._unseal(raw)
        _parse_time(record.get("updated_at"))
    except (PodLogTampered, MemoryDocumentRefused):
        record = {}
    if (
        record.get("kind") != kind
        or record.get("hushh_id") != hushh_id
        or record.get("owner_user_id") != owner_user_id
        or not (record.get("markdown") is None or isinstance(record.get("markdown"), str))
    ):
        logger.warning("pod_memory_document.unreadable")
        return None
    return record


async def _stored_fence(
    log: Any,
    raw: bytes | None,
    record: dict[str, Any] | None,
    *,
    hushh_id: str,
    owner_user_id: str,
) -> MemoryDeletionFence:
    """What this owner deleted, from the second copy when the document cannot be opened."""
    from hushh_mcp.services.pod_commit_log import PodLogTampered

    ids: dict[str, Any] = {
        "hushh_id": hushh_id,
        "owner_user_id": owner_user_id,
        "key": log.memory_fence_subkey,
    }
    if raw is not None and record is None:
        try:
            foreign = log._unseal(raw).get("owner_user_id") not in (None, owner_user_id)
        except PodLogTampered:
            foreign = False
        if not foreign:  # Another owner's intact document means this one saved nothing yet.
            copy, _ = await log.object_store.get_with_generation(MEMORY_DELETIONS_KEY)
            record = copy and _open(log, copy, hushh_id, owner_user_id, MEMORY_DELETIONS_KIND)
            if not record:
                return MemoryDeletionFence(**ids, unreadable=True, has_document=True)
    return replace(_extract_fence_from_record(record or {}, **ids), has_document=raw is not None)


def _remaining_facts(
    markdown: str | None, pending: Iterable[str], fence: MemoryDeletionFence
) -> tuple[str, ...]:
    """Only an incorporated claim or owner deletion retires a pending write."""
    if not markdown or not pending or fence.unreadable:
        return ()
    from hushh_mcp.one_adk.memory_page_tools import MemoryDocumentPages, memory_claim_id

    seen = {c["claim_id"] for p in MemoryDocumentPages(markdown).pages for c in p["claims"]}
    kept = []
    for fact in pending:
        key = memory_claim_id(fact)
        if key in seen or fence.matches_text(fact) or contains_memory_credential(fact):
            continue
        kept.append(fact)
        seen.add(key)
    return tuple(kept)


async def append_reviewed_memory_fact(
    log: Any, *, hushh_id: str, owner_user_id: str, fact: str, scheduled: bool = False
) -> str | None:
    """Commit an admitted review to the same sealed object, without moving the device clock.

    None means this Pod has no document. A cleared, foreign or unreadable copy
    must never divert a review into a second store.
    """
    started = time.perf_counter()
    outcome = "failed"
    try:
        claim, outcome = await _append_reviewed_fact(
            log, hushh_id=hushh_id, owner_user_id=owner_user_id, fact=fact, scheduled=scheduled
        )
        return claim
    except MemoryDocumentRefused:
        outcome = "refused"
        raise
    finally:
        record_memory_event(
            "memory_autowriter",
            outcome,
            int(outcome == "accepted"),
            round((time.perf_counter() - started) * 1000),
        )


async def _append_reviewed_fact(
    log: Any, *, hushh_id: str, owner_user_id: str, fact: str, scheduled: bool
) -> tuple[str | None, str]:
    from hushh_mcp.one_adk.memory_page_tools import accepts_pending_page, memory_claim_id
    from hushh_mcp.services.pod_commit_log import PodLogConflict
    from hushh_mcp.services.pod_config import resolve_pod_config

    _require_identity(log, hushh_id, owner_user_id)
    fact = fact.strip()
    if (
        not fact
        or len(fact) > 1024
        or len(fact.encode("utf-16-le")) > 2048  # The Web client counts UTF-16 units.
        or len(fact.splitlines()) != 1
        or "\x00" in fact
        or "<!--" in fact
        or "-->" in fact
        or fact.startswith(("#", ">", "~~~", "```", "- ", "* ", "+ "))
        or contains_memory_credential(fact)
        or memory_claim_id(fact) == memory_claim_id("")
    ):
        raise MemoryDocumentRefused("MEMORY_FACT_INVALID")
    for _ in range(_WRITE_ATTEMPTS):
        await log.require_open(force=True)
        raw, generation = await log.object_store.get_with_generation(MEMORY_DOCUMENT_KEY)
        if raw is None:
            return None, "absent"
        record = _open(log, raw, hushh_id, owner_user_id)
        if (
            not record
            or not record["markdown"]
            or record.get("accept_pending") is not True
            or not accepts_pending_page(record["markdown"])
        ):
            raise MemoryDocumentRefused("MEMORY_DOCUMENT_UNAVAILABLE")
        fence = await _stored_fence(
            log, raw, record, hushh_id=hushh_id, owner_user_id=owner_user_id
        )
        if fence.unreadable or fence.matches_text(fact):
            raise MemoryDocumentRefused("MEMORY_FACT_FENCED")
        pending = _remaining_facts(
            record["markdown"], [*record.get("pending_facts", ()), fact], fence
        )
        if len(pending) > 128:
            raise MemoryDocumentRefused("MEMORY_FACT_CAPACITY")
        config = await resolve_pod_config(log, hushh_id=hushh_id)
        if (
            config.session_only_lockdown
            or not config.background_prep_enabled
            or (scheduled and not config.memory_review_on_close)
        ):
            raise MemoryDocumentRefused("MEMORY_BACKGROUND_DISABLED")
        await log.require_open(force=True)
        if pending == tuple(record.get("pending_facts", ())):
            # Recheck the generation after the permission reads. A concurrent edit
            # or opt-out must make even an idempotent acknowledgement retry.
            _, latest = await log.object_store.get_with_generation(MEMORY_DOCUMENT_KEY)
            if latest != generation:
                continue
            await log.require_open(force=True)
            return memory_claim_id(fact), "unchanged"
        sealed = log._seal({**record, "pending_facts": list(pending)})
        if (
            await log.object_store.put_if_generation(MEMORY_DOCUMENT_KEY, sealed, generation)
            is not None
        ):
            await log.require_open(force=True)
            return memory_claim_id(fact), "accepted"
    raise PodLogConflict("The memory document kept changing")


async def read_memory_document(
    log: Any, *, hushh_id: str, owner_user_id: str, background: bool = False
) -> MemoryDocument | None:
    """The saved copy, or None when this owner's app never left one."""
    _require_identity(log, hushh_id, owner_user_id)
    await log.require_open(force=True)
    raw, _ = await log.object_store.get_with_generation(MEMORY_DOCUMENT_KEY)
    # A damaged copy still means "this owner uses one memory.md": supply no text
    # rather than fall back to memories the owner no longer sees.
    opened = None if raw is None else _open(log, raw, hushh_id, owner_user_id)
    fence = _cache_deletion_fence(
        await _stored_fence(log, raw, opened, hushh_id=hushh_id, owner_user_id=owner_user_id)
    )
    if raw is None:
        return None
    record = opened or {"markdown": None, "updated_at": ""}
    markdown = record["markdown"]
    accepts = record.get("accept_pending") is True
    accepted = accepts and bool(record.get("pending_facts"))
    review_allowed = False
    if (background or accepted) and markdown is not None:
        from hushh_mcp.services.pod_config import resolve_pod_config

        config = await resolve_pod_config(log, hushh_id=hushh_id)
        if config.session_only_lockdown or not config.background_prep_enabled:
            accepted = False
            if background:
                markdown = None
        elif background and accepts and config.memory_review_on_close:
            review_allowed = True
    if markdown:
        from hushh_mcp.services.pod_memory_compaction import compact_memory_index

        markdown = await asyncio.to_thread(compact_memory_index, markdown)
    pending: tuple[str, ...] = ()
    if (accepted or review_allowed) and markdown:
        from hushh_mcp.one_adk.memory_page_tools import accepts_pending_page

        if not accepts_pending_page(markdown) or fence.unreadable:
            review_allowed = False
        elif accepted:
            pending = _remaining_facts(markdown, record.get("pending_facts", ()), fence)
    if markdown and pending:
        from hushh_mcp.one_adk.memory_page_tools import with_pending_facts

        markdown = with_pending_facts(markdown, pending)
    known = _provenance_for(markdown, record.get("provenance"))
    raw_sensitivity = record.get("page_sensitivity")
    page_sensitivity: dict[str, str] | None = (
        {
            str(k): str(v)
            for k, v in raw_sensitivity.items()
            if isinstance(k, str) and isinstance(v, str)
        }
        if isinstance(raw_sensitivity, dict)
        else None
    )
    await log.require_open(force=True)
    return MemoryDocument(
        markdown=markdown,
        updated_at=record["updated_at"],
        deletion_epoch=fence.epoch,
        pending_facts=pending,
        background_review_allowed=review_allowed and bool(markdown),
        uploads=tuple(known.get("uploads", ())),
        first_saved=known.get("first_saved", {}),
        page_sensitivity=page_sensitivity,
    )


async def load_memory_deletion_fence(
    log: Any, *, hushh_id: str, owner_user_id: str, force: bool = False
) -> MemoryDeletionFence:
    """Load and cache the owner's durable encrypted deletion fence across pod restarts."""
    if not force:
        cached = get_cached_deletion_fence(owner_user_id=owner_user_id, hushh_id=hushh_id)
        if cached is not None and not cached.unreadable:
            return cached
    _require_identity(log, hushh_id, owner_user_id)
    await log.require_open(force=True)
    raw, _ = await log.object_store.get_with_generation(MEMORY_DOCUMENT_KEY)
    record = None if raw is None else _open(log, raw, hushh_id, owner_user_id)
    return _cache_deletion_fence(
        await _stored_fence(log, raw, record, hushh_id=hushh_id, owner_user_id=owner_user_id)
    )


async def current_deletion_fence(
    owner_user_id: str, *, hushh_id: str = "", log: Any = None
) -> MemoryDeletionFence | None:
    """The deletions every reader of older text must obey.

    None when this process serves no single owner. A failed read hides everything it
    would check, and the next call reads again.
    """
    hushh_id = hushh_id or (os.environ.get("HUSSH_ID") or "").strip()
    cached = get_cached_deletion_fence(owner_user_id=owner_user_id, hushh_id=hushh_id or None)
    if (cached is not None and not cached.unreadable) or not (owner_user_id and hushh_id):
        return cached
    try:
        if log is None:
            from hushh_mcp.services.pod_memory_service import _resolve_log

            log = await asyncio.to_thread(_resolve_log)
        if log is None:  # Nothing is kept here, so nothing was deleted.
            return cached or _cache_deletion_fence(MemoryDeletionFence(hushh_id, owner_user_id))
        return await load_memory_deletion_fence(log, hushh_id=hushh_id, owner_user_id=owner_user_id)
    except Exception:  # noqa: BLE001 - not knowing what was deleted must not bring it back
        logger.warning("pod_memory_document.deletions_unavailable")
        return _cache_deletion_fence(
            MemoryDeletionFence(hushh_id=hushh_id, owner_user_id=owner_user_id, unreadable=True)
        )


async def has_memory_document(owner_user_id: str, *, hushh_id: str = "", log: Any = None) -> bool:
    """True when this pod holds the owner's one memory.md, or cannot tell."""
    fence = await current_deletion_fence(owner_user_id, hushh_id=hushh_id, log=log)
    return fence is not None and (fence.has_document or fence.unreadable)


async def read_memory_page_sensitivity(
    owner_user_id: str, *, hushh_id: str = "", log: Any = None
) -> dict[str, str] | None:
    """Read the sealed page-sensitivity map for this owner's memory.md, or None if unavailable."""
    owner = str(owner_user_id or "").strip()
    resolved_hushh_id = str(hushh_id or os.environ.get("HUSSH_ID") or "").strip()
    if not (owner and resolved_hushh_id):
        return None
    try:
        if log is None:
            from hushh_mcp.services.pod_memory_service import _resolve_log

            log = await asyncio.to_thread(_resolve_log)
        if log is None:
            return None
        document = await read_memory_document(log, hushh_id=resolved_hushh_id, owner_user_id=owner)
    except Exception:  # noqa: BLE001 - fail closed (empty map hides all non-core pages)
        return {}
    if document is None or document.page_sensitivity is None:
        return None
    return dict(document.page_sensitivity)


#: How a shortened copy is told from the whole document.
EXCERPT_NOTE: Final = "(Pages not supplied in full here:"


def memory_excerpt(
    markdown: str,
    limit: int,
    *,
    page_sensitivity: Mapping[str, str] | None = None,
) -> str:
    """Whole non-private pages up to ``limit`` characters, filtering private pages first.

    The pages left out are named, so the assistant does not claim nothing is saved.
    """
    from hushh_mcp.one_adk.memory_page_tools import memory_for_turn

    filtered = memory_for_turn(markdown, only_memory=True, page_sensitivity=page_sensitivity)
    if len(filtered) <= limit:
        return filtered
    kept: list[str] = []
    missing: list[str] = []
    room = limit
    for page in re.split(r"(?m)^(?=<!-- PAGE: )", filtered):
        if len(page) <= room:
            kept.append(page)
            room -= len(page)
        else:
            missing.append(page)
    if missing and room > 500:
        kept.append(missing[0][:room].rstrip() + "\n")
    names = [m.group(1) for page in missing if (m := re.match(r"<!-- PAGE: ([\w-]+)", page))]
    return (
        "".join(kept) + f"\n{EXCERPT_NOTE} {', '.join(names)}. "
        "Use search_wiki when the answer may be on one of them.)"
    )


@measure_memory_operation("memory_autowriter")
async def write_memory_document(
    log: Any,
    *,
    hushh_id: str,
    owner_user_id: str,
    markdown: object,
    updated_at: object,
    provenance: dict[str, Any] | None = None,
    accept_pending: bool | None = None,
    page_sensitivity: Mapping[str, str] | None = None,
    revisions: Iterable[Mapping[str, Any]] | None = None,
) -> bool:
    """Replace the copy. ``markdown=None`` clears it. False when a newer one is stored.

    ``provenance=None`` keeps what is stored about the facts still in the text.
    """
    from hushh_mcp.services.pod_commit_log import PodLogConflict
    from hushh_mcp.services.pod_owner_receipts import new_receipt, start_receipt

    _require_identity(log, hushh_id, owner_user_id)
    text = None if markdown is None else _admit_markdown(markdown)
    # A device clock running ahead must not block every later save.
    saved_at = min(_parse_time(updated_at), datetime.now(UTC))
    for _ in range(_WRITE_ATTEMPTS):
        await log.require_open(force=True)
        raw, generation = await log.object_store.get_with_generation(MEMORY_DOCUMENT_KEY)
        current = None if raw is None else _open(log, raw, hushh_id, owner_user_id)
        fence = await _stored_fence(
            log, raw, current, hushh_id=hushh_id, owner_user_id=owner_user_id
        )
        accepted = (current or {}).get("accept_pending") is True
        next_accept = bool(text) and (accepted if accept_pending is None else accept_pending)
        stored_known = (current or {}).get("provenance") or {}
        next_known = _provenance_for(text, stored_known if provenance is None else provenance)
        stored_sensitivity = (current or {}).get("page_sensitivity")
        next_sensitivity: dict[str, str] | None = (
            stored_sensitivity
            if page_sensitivity is None
            else {
                str(k): str(v)
                for k, v in page_sensitivity.items()
                if isinstance(k, str) and isinstance(v, str)
            }
        )
        if current is not None:
            stored_at = _parse_time(current["updated_at"])
            if stored_at > saved_at and accept_pending is not None:
                # A late opt-out may only narrow permission. Never replace newer
                # content or re-enable background capture from a stale client.
                if accepted and accept_pending is False:
                    await log.require_open(force=True)
                    held = log._seal({**current, "accept_pending": False})
                    if (
                        await log.object_store.put_if_generation(
                            MEMORY_DOCUMENT_KEY, held, generation
                        )
                        is None
                    ):
                        continue
                    await log.require_open(force=True)
                _cache_deletion_fence(fence)
                return False
            if current["markdown"] == text and (
                stored_at > saved_at
                or (
                    stored_at == saved_at
                    and next_known == stored_known
                    and next_accept == accepted
                    and next_sensitivity == stored_sensitivity
                )
            ):
                _cache_deletion_fence(fence)
                # A retry after a lost answer. One already kept or stored is not added again.
                if kept := current.get("deletion_receipt"):
                    start_receipt(kept)
                return True
            if stored_at > saved_at:
                _cache_deletion_fence(fence)
                return False
            # A legacy three-page replacement cannot express a style edit. Refuse
            # before either sealed write and recheck the current copy on CAS retry.
            if (
                text is not None
                and _style_page(text) is None
                and _content_lines(_style_page(current["markdown"]))
            ):
                raise MemoryDocumentRefused("MEMORY_DOCUMENT_STYLE_REQUIRED")
        next_fence = await asyncio.to_thread(
            _compute_next_deletion_fence,
            hushh_id=hushh_id,
            owner_user_id=owner_user_id,
            previous_record=current,
            next_markdown=text,
            prev_fence=fence,
        )
        effective_text = (
            await asyncio.to_thread(strip_fenced_feed_lines, text, next_fence)
            if text is not None and next_fence.entries and not next_fence.unreadable
            else text
        )
        deleted = await asyncio.to_thread(
            _only_deletes, (current or {}).get("markdown"), effective_text
        )
        receipt = new_receipt("memory_deleted") if deleted else None
        record = {
            "kind": MEMORY_DOCUMENT_KIND,
            "hushh_id": hushh_id,
            "owner_user_id": owner_user_id,
            "markdown": effective_text,
            "updated_at": saved_at.isoformat(),
            "recorded_at_ms": int(time.time() * 1000),
            "deletion_epoch": next_fence.epoch,
            "deletion_fence": [entry.to_record() for entry in next_fence.entries],
            "deletion_fence_unreadable": next_fence.unreadable,
            "deletion_receipt": receipt or (current or {}).get("deletion_receipt"),
        }
        # Added to the document alone, so the second copy never holds a file name or revision text.
        document = record.copy()
        if next_known:
            document["provenance"] = next_known
        if next_accept:
            document["accept_pending"] = True
        if isinstance(next_sensitivity, dict):
            document["page_sensitivity"] = next_sensitivity
        raw_revisions = (current or {}).get("revisions") if revisions is None else revisions
        if isinstance(raw_revisions, Iterable) and not isinstance(raw_revisions, (str, bytes)):
            scrubbed_revisions = await asyncio.to_thread(
                scrub_memory_revisions, raw_revisions, next_fence
            )
            if scrubbed_revisions:
                document["revisions"] = scrubbed_revisions[:20]
        if pending := _remaining_facts(
            effective_text, (current or {}).get("pending_facts", ()), next_fence
        ):
            document["pending_facts"] = list(pending)
        # Before the document, so a stop in between leaves this copy ahead, never behind.
        # Conditional, so a late save cannot bring it back after an erasure.
        _, copy_generation = await log.object_store.get_with_generation(MEMORY_DELETIONS_KEY)
        await log.require_open(force=True)
        copy = log._seal({**record, "kind": MEMORY_DELETIONS_KIND, "markdown": None})
        if (
            await log.object_store.put_if_generation(MEMORY_DELETIONS_KEY, copy, copy_generation)
            is None
        ):
            continue
        sealed = log._seal(document)
        if (
            await log.object_store.put_if_generation(MEMORY_DOCUMENT_KEY, sealed, generation)
            is not None
        ):
            _cache_deletion_fence(next_fence)
            if receipt is not None:
                # Not awaited: the caller still has summaries of this memory to stop.
                start_receipt(receipt)
            return True
    raise PodLogConflict("The memory document kept changing")


__all__ = [
    "DeletionFenceEntry",
    "MAX_FIRST_SAVED",
    "MAX_MEMORY_DOCUMENT_CHARS",
    "MAX_UPLOADS",
    "MAX_UPLOAD_FACT_IDS",
    "MAX_UPLOAD_NAME_CHARS",
    "MEMORY_DELETIONS_KEY",
    "MEMORY_DOCUMENT_KEY",
    "MemoryDeletionFence",
    "MemoryDocument",
    "MemoryDocumentRefused",
    "append_reviewed_memory_fact",
    "contains_memory_credential",
    "clear_deletion_fence_cache",
    "current_deletion_fence",
    "get_cached_deletion_fence",
    "has_memory_document",
    "load_memory_deletion_fence",
    "memory_excerpt",
    "read_memory_document",
    "read_memory_page_sensitivity",
    "scrub_memory_revisions",
    "strip_fenced_feed_lines",
    "validate_restore_against_fence",
    "write_memory_document",
]
