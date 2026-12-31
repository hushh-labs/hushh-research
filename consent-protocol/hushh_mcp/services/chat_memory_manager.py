"""Stateless LTM preparation with model-boundary page deltas; the unlocked owner app commits it."""

from __future__ import annotations

import json
import logging
import re
import unicodedata
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    PrivateAttr,
    field_validator,
    model_serializer,
    model_validator,
)

from hushh_mcp.hushh_adk.manifest import ManifestLoader
from hushh_mcp.hushh_adk.single_turn import build_single_turn_agent, run_single_turn

logger = logging.getLogger(__name__)

MAX_MEMORY_CHARS = 96_000
MAX_SOURCE_CHARS = 192_000
_MAX_V2_PAGES = 31
_CORE_PAGES: tuple[str, ...] = ("memory", "identity", "soul", "style")
_CORE_TITLES: dict[str, str] = {
    "memory": "# memory.md\n\n## Facts\n\n## Preferences\n\n## Commitments",
    "identity": "# identity.md\n\n## Owner Profile\n\n## Context & Work\n\n## Current Goals",
    "soul": "# soul.md\n\n## Persona\n\n## Operating Principles",
    "style": "# style.md\n\n## Voice & Pacing\n\n## Formatting & Punctuation",
}
_VALID_FOLDERS = frozenset(
    {
        "identity",
        "career",
        "education",
        "financial",
        "health",
        "projects",
        "relationships",
        "preferences",
        "lifestyle",
        "notes",
    }
)
_MARKER_RE = re.compile(r"^<!--\s*PAGE:\s*(.+?)\s*-->\s*$")
_SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


class MemoryMessage(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str = Field(min_length=1, max_length=256)
    conversationId: str = Field(min_length=1, max_length=256)
    role: Literal["user", "assistant"]
    content: str = Field(min_length=1, max_length=MAX_SOURCE_CHARS)

    @field_validator("content")
    @classmethod
    def require_source(cls, value: str) -> str:
        # Blank messages contain no memory; preserve indentation in valid Markdown.
        if not value.strip():
            raise ValueError("Memory source message is blank")
        return value


class RewriteMemoryRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    user_id: str = Field(min_length=1, max_length=256)
    current_markdown: str = Field(max_length=MAX_MEMORY_CHARS)
    messages: list[MemoryMessage] = Field(min_length=1, max_length=2048)
    max_tokens: int = Field(default=24_000, ge=256, le=24_000)
    # v1 (default) keeps the existing single-document contract for every current
    # caller, including Private Pods. v2 is the paged one.memory.md.v2 document
    # used by the Hussh-managed hub chat.
    format: Literal["v1", "v2"] = "v1"
    # chat: ambient consolidation; edit: an explicit owner instruction from the
    # Edit memory box; import: an owner-supplied .md file to merge; feed: the app
    # asks for the Feed page alone, rebuilt from what the document already holds.
    mode: Literal["chat", "edit", "import", "feed"] = "chat"

    @model_validator(mode="after")
    def bounded_source(self):
        if sum(len(message.content) for message in self.messages) > MAX_SOURCE_CHARS:
            raise ValueError("Incremental memory source exceeds batch budget")
        if len({(m.conversationId, m.id) for m in self.messages}) != len(self.messages):
            raise ValueError("Duplicate source identity")
        return self


class RewriteMemoryResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")
    markdown: str = Field(min_length=1, max_length=MAX_MEMORY_CHARS)

    @field_validator("markdown")
    @classmethod
    def require_document(cls, value: str) -> str:
        # Reject an unusable replacement without stripping meaningful Markdown indentation.
        if not value.strip():
            raise ValueError("Memory rewrite returned no document")
        return value


class MemoryOwnerRequest(BaseModel):
    """The owner's own words asking to change or remove something on one page."""

    model_config = ConfigDict(extra="forbid")
    page: str = Field(min_length=1, max_length=64)
    action: Literal["correct", "remove"]
    quote: str = Field(min_length=1, max_length=2_000)
    # Enforce target count in a validator (not JSON Schema `maxItems`) so Vertex AI
    # constrained decoding never hits state-explosion `400 INVALID_ARGUMENT` on nested arrays.
    targets: list[str] = Field(default_factory=list)

    @field_validator("targets")
    @classmethod
    def _cap_targets(cls, value: list[str]) -> list[str]:
        if len(value) > 32:
            raise ValueError("Memory owner request targets exceed limit")
        return value

    @model_serializer(mode="wrap")
    def _serialize(self, handler):
        data = handler(self)
        if not data.get("targets"):
            data.pop("targets", None)
        return data


class MemoryPendingConflict(BaseModel):
    """Unconfirmed replacement or same-slot conflict staged for explicit owner confirmation."""

    model_config = ConfigDict(extra="forbid")
    id: str = Field(min_length=1, max_length=128)
    page: str = Field(min_length=1, max_length=64)
    existing: str = Field(min_length=1, max_length=2_000)
    proposed: str = Field(min_length=1, max_length=2_000)
    base_revision_hash: str = Field(min_length=1, max_length=64)
    base_updated: str | None = None
    question: str = Field(min_length=1, max_length=2_400)


class PendingClarificationRequired(Exception):
    """Raised when an unconfirmed replacement/conflict needs owner confirmation and caller supplied no pending collector."""

    def __init__(self, conflicts: list[MemoryPendingConflict], safe_markdown: str) -> None:
        self.conflicts = conflicts
        self.safe_markdown = safe_markdown
        super().__init__(f"pending_clarification:{conflicts[0].page if conflicts else 'memory'}")


class RewritePagedMemoryResponse(RewriteMemoryResponse):
    # The app checks each quote against the real messages before it lets a
    # hand-edited page change or a page disappear. Enforce count in a validator
    # rather than JSON Schema `maxItems` for Vertex AI Helium grammar compatibility.
    owner_requests: list[MemoryOwnerRequest] = Field(default_factory=list)
    pending_conflicts: list[MemoryPendingConflict] = Field(default_factory=list)
    pending_overflow_count: int = 0
    # Internal observability attributes (excluded from wire JSON / model_dump).
    _delta_applied: bool = PrivateAttr(default=False)
    _model_output_chars: int = PrivateAttr(default=0)
    _delta_ops_count: int = PrivateAttr(default=0)

    @model_serializer(mode="wrap")
    def _serialize(self, handler):
        data = handler(self)
        if not data.get("pending_conflicts"):
            data.pop("pending_conflicts", None)
        if not data.get("pending_overflow_count"):
            data.pop("pending_overflow_count", None)
        return data

    @field_validator("owner_requests")
    @classmethod
    def _cap_owner_requests(cls, value: list[MemoryOwnerRequest]) -> list[MemoryOwnerRequest]:
        if len(value) > 60:
            raise ValueError("Memory rewrite owner_requests exceed limit")
        return value

    @property
    def delta_applied(self) -> bool:
        return self._delta_applied

    @property
    def model_output_chars(self) -> int:
        return self._model_output_chars or len(self.markdown)

    @property
    def delta_ops_count(self) -> int:
        return self._delta_ops_count


class MemoryLineReplacement(BaseModel):
    """Exact in-place replacement of one bullet/line inside an existing page."""

    model_config = ConfigDict(extra="forbid")
    old: str = Field(min_length=1, max_length=2_000)
    new: str = Field(min_length=1, max_length=2_000)


class MemoryPageDeltaOp(BaseModel):
    """One page-scoped delta op at the model boundary; omitted pages stay byte-for-byte intact."""

    model_config = ConfigDict(extra="forbid")
    op: Literal["patch", "upsert", "remove", "move"]
    slug: str = Field(min_length=1, max_length=64)
    target_slug: str = Field(default="", max_length=64)
    folder: str = Field(default="", max_length=32)
    body: str = Field(default="", max_length=MAX_MEMORY_CHARS)
    add_lines: list[str] = Field(default_factory=list, max_length=64)
    replace_lines: list[MemoryLineReplacement] = Field(default_factory=list, max_length=32)
    remove_lines: list[str] = Field(default_factory=list, max_length=32)
    section_heading: str = Field(default="", max_length=120)


class DeltaPagedMemoryOutput(BaseModel):
    """Model-boundary delta response reconstructed into a full v2 document by the host."""

    model_config = ConfigDict(extra="forbid")
    page_ops: list[MemoryPageDeltaOp] = Field(default_factory=list, max_length=32)
    owner_requests: list[MemoryOwnerRequest] = Field(default_factory=list, max_length=60)


class _DeltaLineReplacementWire(BaseModel):
    old: str
    new: str


class _DeltaPageOpWire(BaseModel):
    op: Literal["patch", "upsert", "remove", "move"]
    slug: str
    target_slug: str = ""
    folder: str = ""
    body: str = ""
    add_lines: list[str] = Field(default_factory=list)
    replace_lines: list[_DeltaLineReplacementWire] = Field(default_factory=list)
    remove_lines: list[str] = Field(default_factory=list)
    section_heading: str = ""


class _DeltaOwnerRequestWire(BaseModel):
    page: str
    action: Literal["correct", "remove"]
    quote: str
    targets: list[str] = Field(default_factory=list)


class _DeltaPagedMemoryModelSchema(BaseModel):
    """Vertex/Azure-compatible structured output schema (zero anyOf/null, required keys)."""

    page_ops: list[_DeltaPageOpWire]
    owner_requests: list[_DeltaOwnerRequestWire]


def _norm_apostrophes(text: str) -> str:
    return (
        text.replace("\u2019", "'")
        .replace("\u2018", "'")
        .replace("\u201c", '"')
        .replace("\u201d", '"')
        .replace("\u2013", " ")
        .replace("\u2014", " ")
        .replace("\u2026", " ")
    )


_DELETE_INTENT_RE = re.compile(
    r"\b(?:forget|remove|delete|erase|wipe|purge|reset|stop\s+remembering|"
    r"(?:do\s+not|don(?:'|\s)?t)\s+(?:remember|keep|retain|preserve)|"
    r"(?:no\s+longer|don(?:'|\s)?t|do\s+not)\s+need\s+to\s+keep|take\s+off|"
    r"drop(?:\s+[\w'-]+){0,3}\s+(?:fact|facts|note|notes|memory|memories|preference|preferences|page|pages|detail|details)|"
    r"clear(?:\s+[\w'-]+){0,4}\s+(?:memory|memories|page|pages|fact|facts|note|notes|preference|preferences|profile|history|detail|details|everything|from\s+(?:my\s+|your\s+)?(?:memory|memories|profile|wiki|notes)))\b",
    re.I,
)
_NEGATED_DELETE_RE = re.compile(
    r"\b(?:do\s+not|don'?t|never|not\s+to)\s+(?:ever\s+)?"
    r"(?:delete|remove|forget|erase|wipe|purge|drop|clear)\b",
    re.I,
)
_NEGATED_KEEP_RE = re.compile(
    r"\b(?:do\s+not|don'?t|never|no\s+longer\s+need(?:s)?\s+to|"
    r"don'?t\s+need\s+to|do\s+not\s+need\s+to)\s+(?:ever\s+)?(?:keep|retain|preserve)\b",
    re.I,
)
_KEEP_ONLY_RE = re.compile(
    r"^\s*(?:please\s+)?(?:keep|preserve|retain|don'?t\s+touch|do\s+not\s+touch)\b",
    re.I,
)
_GLOBAL_CLEAR_ALL_RE = re.compile(
    r"\b(?:forget|delete|remove|erase|clear|wipe)\s+"
    r"(?:everything(?=$|[.!?,;]|\s+(?:about\s+me|(?:in|from)\s+(?:my|your)\s+memory|you\s+know\s+about\s+me)\b)|"
    r"my\s+(?:entire|whole|full)\s+memory|"
    r"all\s+(?:of\s+)?(?:my\s+|the\s+)?(?:saved\s+)?(?:memory|memories|profile|wiki)|"
    r"all\s+(?:facts|notes|pages|details|data|information)\s+"
    r"(?:about\s+me|(?:in|from)\s+(?:my\s+|your\s+)?memory))\b",
    re.I,
)
_QUOTE_STOPWORDS = frozenset(
    {
        "the",
        "and",
        "for",
        "that",
        "this",
        "with",
        "from",
        "have",
        "what",
        "when",
        "where",
        "please",
        "keep",
        "save",
        "all",
        "my",
        "your",
        "about",
        "into",
        "only",
    }
)
_ALLOWED_DELTA_LOG_REASONS = frozenset(
    {
        "invalid_base_document",
        "invalid_slug",
        "duplicate_or_chained_op",
        "patch_missing_page",
        "upsert_empty_body",
        "embedded_page_marker",
        "replace_target_missing",
        "ambiguous_replace_target",
        "remove_target_missing",
        "cannot_move_core_page",
        "invalid_move_target",
        "move_target_collision",
        "move_source_missing",
        "too_many_pages",
        "rebuilt_too_large",
        "rebuilt_unparseable",
        "schema_validation_error",
        "protected_by_keep_clause",
    }
)


class DeltaReconstructionError(ValueError):
    """Raised when a model delta cannot be reconstructed safely onto the exact base document."""

    def __init__(self, reason_code: str) -> None:
        code = reason_code.split(":", 1)[0]
        self.reason_code = (
            code if code in _ALLOWED_DELTA_LOG_REASONS else "delta_reconstruction_error"
        )
        super().__init__(reason_code)


class UnauthorizedDeltaOperationError(DeltaReconstructionError):
    """Raised when a destructive delta lacks verified direct-owner evidence (never falls back)."""


@dataclass
class _V2Page:
    slug: str
    folder: str | None
    updated: str | None
    owner: bool
    body: str
    raw_section: str | None = None
    start_offset: int = 0
    end_offset: int = 0
    dirty: bool = False


def _clean_page_body(body: str) -> str:
    """Match frontend cleanBody(): strip stray markers and close any open code fence."""
    lines = [
        line
        for line in body.replace("\r\n", "\n").replace("\r", "\n").split("\n")
        if not re.match(r"^<!--\s*PAGE:", line)
    ]
    fence: tuple[str, int] | None = None
    for line in lines:
        delim = re.match(r"^ {0,3}(`{3,}|~{3,})(.*)$", line)
        if not delim:
            continue
        marker = delim.group(1)[0]
        size = len(delim.group(1))
        if fence is None:
            fence = (marker, size)
        elif marker == fence[0] and size >= fence[1] and not delim.group(2).strip():
            fence = None
    if fence is not None:
        lines.append(fence[0] * fence[1])
    return "\n".join(lines).strip()


def _parse_v2_pages(markdown: str) -> list[_V2Page] | None:
    if not markdown or not markdown.strip():
        return None
    pages: list[_V2Page] = []
    seen: set[str] = set()
    markers: list[tuple[int, int, str, str | None, str | None, bool]] = []
    cursor = 0
    for raw_line in markdown.splitlines(keepends=True):
        line_no_eol = raw_line.rstrip("\r\n")
        match = _MARKER_RE.match(line_no_eol)
        if match:
            parts = [p.strip() for p in match.group(1).split("|") if p.strip()]
            slug = (parts.pop(0) if parts else "").lower()
            if not _SLUG_RE.fullmatch(slug) or slug in seen:
                return None
            seen.add(slug)
            folder: str | None = None
            updated: str | None = None
            owner = False
            seen_keys: set[str] = set()
            for part in parts:
                if part.lower() == "owner":
                    if "owner" in seen_keys:
                        return None
                    seen_keys.add("owner")
                    owner = True
                    continue
                kv = re.match(r"^([a-z]+)\s*:\s*(.+)$", part, re.I)
                if not kv:
                    return None
                k, v = kv.group(1).lower(), kv.group(2).strip()
                if k == "folder":
                    if slug in _CORE_PAGES or "folder" in seen_keys:
                        return None
                    seen_keys.add("folder")
                    fv = v.lower()
                    folder = fv if fv in _VALID_FOLDERS else "notes"
                elif k == "updated":
                    if "updated" in seen_keys or not _DATE_RE.fullmatch(v):
                        return None
                    seen_keys.add("updated")
                    updated = v
                else:
                    return None
            if slug in _CORE_PAGES:
                folder = None
            elif folder is None:
                folder = "notes"
            markers.append((cursor, cursor + len(raw_line), slug, folder, updated, owner))
        elif not markers and line_no_eol.strip():
            return None
        cursor += len(raw_line)

    if not markers:
        return None

    for idx, (start, body_start, slug, folder, updated, owner) in enumerate(markers):
        end = markers[idx + 1][0] if idx + 1 < len(markers) else len(markdown)
        raw_section = markdown[start:end]
        body = markdown[body_start:end].replace("\r\n", "\n").replace("\r", "\n").strip()
        pages.append(
            _V2Page(
                slug=slug,
                folder=folder,
                updated=updated,
                owner=owner,
                body=body,
                raw_section=raw_section,
                start_offset=start,
                end_offset=end,
                dirty=False,
            )
        )
    return pages


def is_valid_v2_base(markdown: str) -> bool:
    """True when ``markdown`` is an intact paged v2 document containing all 4 core pages."""
    pages = _parse_v2_pages(markdown)
    if not pages:
        return False
    slugs = {page.slug for page in pages}
    return set(_CORE_PAGES).issubset(slugs)


def _format_dirty_section(page: _V2Page, eol: str) -> str:
    parts = [page.slug]
    if page.slug not in _CORE_PAGES:
        parts.append(f"folder: {page.folder or 'notes'}")
    if page.updated:
        parts.append(f"updated: {page.updated}")
    if page.owner:
        parts.append("owner")
    marker = f"<!-- PAGE: {' | '.join(parts)} -->"
    body = _clean_page_body(page.body).replace("\n", eol)
    return f"{marker}{eol}{body}"


def _serialize_v2_pages(pages: list[_V2Page], *, base_markdown: str = "") -> str:
    """Splice dirty/new pages while preserving untouched pages byte-for-byte (CRLF, indents, order)."""
    eol = "\r\n" if "\r\n" in base_markdown else "\n"
    sep = eol + eol
    chunks: list[str] = []
    for idx, page in enumerate(pages):
        is_last = idx == len(pages) - 1
        if not page.dirty and page.raw_section is not None:
            raw = page.raw_section
            if not is_last and not raw.endswith(("\n", "\r")):
                chunks.append(raw + sep)
            else:
                chunks.append(raw)
        else:
            rendered = _format_dirty_section(page, eol)
            chunks.append(rendered + (eol if is_last else sep))
    return "".join(chunks)


def _norm_bullet(line: str) -> str:
    return re.sub(r"^\s*[-*+]\s+", "", line.strip()).strip().lower()


def _format_bullet(line: str) -> str:
    stripped = line.strip()
    if not stripped:
        return ""
    if stripped.startswith(("#", "- ", "* ", "+ ")):
        return stripped
    return f"- {stripped}"


def _assert_no_embedded_page_marker(values: list[str], slug: str) -> None:
    for item in values:
        if re.search(r"<!--\s*PAGE:", item, re.I):
            raise DeltaReconstructionError(f"embedded_page_marker:{slug}")


_PURE_ADDITION_RE = re.compile(
    r"^\s*(?:please\s+)?(?:add|save|remember|note|record|put|include|append)\b",
    re.I,
)
_EXPLICIT_REPLACEMENT_IN_ADD_RE = re.compile(
    r"\b(?:instead\s+of|rather\s+than|replace|not\s+(?:anymore|longer)|no\s+longer|forget|delete|remove|drop|erase)\b",
    re.I,
)
_REMOVAL_STOP_PHRASE_RE = re.compile(
    r"\b(?:no\s+longer|not\s+anymore|anymore|not\s+[a-z0-9]+|stop\s+remembering|don(?:'|\s)?t\s+[a-z]+\b.*?\banymore)\b",
    re.I,
)


def _is_pure_addition_request(quote: str) -> bool:
    norm = _norm_apostrophes(quote).strip()
    return bool(_PURE_ADDITION_RE.search(norm)) and not bool(
        _EXPLICIT_REPLACEMENT_IN_ADD_RE.search(norm)
    )


def _stem_word(tok: str) -> str:
    if len(tok) <= 3:
        return tok
    if tok.endswith("ies") and len(tok) > 4:
        return tok[:-3] + "y"
    if tok.endswith("es") and len(tok) > 4 and re.search(r"(?:s|x|z|ch|sh)es$", tok):
        return tok[:-2]
    if tok.endswith("s") and not tok.endswith("ss"):
        return tok[:-1]
    return tok


def _meaningful_words(text: str) -> set[str]:
    return {
        _stem_word(tok)
        for tok in re.findall(r"[a-z0-9]{3,}", text.lower())
        if tok not in _QUOTE_STOPWORDS
    }


def _has_affirmative_delete_intent(text: str) -> bool:
    """True only when text expresses affirmative deletion/forgetting, never negated ('do not delete')."""
    if not text:
        return False
    # Strip negated delete clauses ("do not delete", "never forget", etc.) before testing affirmative intent.
    cleaned = _NEGATED_DELETE_RE.sub(" ", _norm_apostrophes(text))
    return bool(_DELETE_INTENT_RE.search(cleaned))


def _quote_is_negated_in_message(quote_norm: str, msg_norm: str) -> bool:
    """True when every occurrence of quote_norm in msg_norm is immediately preceded by a negation."""
    start = 0
    found = False
    while True:
        idx = msg_norm.find(quote_norm, start)
        if idx < 0:
            break
        found = True
        prefix = msg_norm[max(0, idx - 24) : idx]
        window = prefix + quote_norm
        if not _NEGATED_DELETE_RE.search(window):
            return False
        start = idx + 1
    return found


_KEEP_CLAUSE_RE = re.compile(
    r"\b(?:keep|preserve|retain|leave\s+alone|"
    r"(?:do\s+not|don'?t|never|not\s+to)\s+(?:ever\s+)?(?:delete|remove|forget|erase|wipe|purge|drop|clear|touch|change|edit))\s+"
    r"(?:all\s+|my\s+|the\s+)?([a-z0-9][a-z0-9\s-]{1,40})",
    re.I,
)
_AFFIRMATIVE_DELETE_CLAUSE_RE = re.compile(
    r"(?<!\bnot\s)(?<!\bnever\s)\b(?:forget|remove|delete|erase|wipe|purge|clear|drop|stop\s+remembering|"
    r"(?:do\s+not|don'?t)\s+(?:remember|keep|retain|preserve)|"
    r"(?:no\s+longer|don'?t|do\s+not)\s+need\s+to\s+keep)\s+"
    r"(?:anything\s+about\s+)?(?:all\s+|my\s+|the\s+)?([a-z0-9][a-z0-9\s-]{1,40})",
    re.I,
)


def _word_set_protected_by_keep_clause(messages: list[str], target_words: set[str]) -> bool:
    if not target_words:
        return False
    protected = False
    affirmed = False
    for raw in messages:
        msg = " ".join(_norm_apostrophes(raw).lower().split())
        for_keep = _NEGATED_KEEP_RE.sub(" ", msg)
        for m in _KEEP_CLAUSE_RE.finditer(for_keep):
            clause = re.split(r"[,;.]|\b(?:and|but)\b", m.group(1), maxsplit=1)[0]
            if _meaningful_words(clause) & target_words:
                protected = True
        stripped = _NEGATED_DELETE_RE.sub(" ", msg)
        for m in _AFFIRMATIVE_DELETE_CLAUSE_RE.finditer(stripped):
            clause = re.split(r"[,;.]|\b(?:keep|preserve|retain|but)\b", m.group(1), maxsplit=1)[0]
            if _meaningful_words(clause) & target_words:
                affirmed = True
    return protected and not affirmed


def _target_protected_by_keep_clause(
    messages: list[str] | None, slug: str, page_body: str = ""
) -> bool:
    """True when the owner explicitly asked to keep / not delete this page or any removed line."""
    if not messages:
        return False
    for line in page_body.splitlines():
        stripped = line.strip()
        if stripped and not stripped.startswith("#"):
            if _word_set_protected_by_keep_clause(messages, _meaningful_words(stripped)):
                return True
    slug_words = _meaningful_words(slug.replace("-", " "))
    if _word_set_protected_by_keep_clause(messages, slug_words):
        return True
    return _word_set_protected_by_keep_clause(messages, slug_words | _meaningful_words(page_body))


def _page_scoped_as_locator(messages: list[str], slug: str) -> bool:
    raw_words = {
        tok
        for tok in re.findall(r"[a-z0-9]{3,}", slug.replace("-", " ").lower())
        if tok not in _QUOTE_STOPWORDS
    }
    raw_words |= _meaningful_words(slug.replace("-", " "))
    if not raw_words:
        return False
    joined = "|".join(re.escape(w) for w in sorted(raw_words))
    pat = re.compile(
        rf"\b(?:forget|delete|remove|erase|drop|clear)\s+"
        rf"(?!all\b|everything\b|my\s+(?:entire|whole|full)\b)"
        rf"[^,.;?!]{{1,60}}?\s+(?:from|on|in|under|inside)\s+(?:my\s+|the\s+)?(?:{joined})\b",
        re.I,
    )
    return any(pat.search(_norm_apostrophes(m)) for m in messages)


@dataclass
class _VerifiedOwnerRequests:
    actions: dict[str, set[str]]
    targets: dict[str, set[str]]
    has_explicit_targets: set[str]
    quotes: dict[str, list[str]]

    def get(self, slug: str, default: set[str] | None = None) -> set[str]:
        return self.actions.get(slug, set() if default is None else default)

    def __contains__(self, slug: str) -> bool:
        return slug in self.actions


def _has_non_latin_letters(text: str) -> bool:
    """True only for actual non-Latin alphabetic letters (never emoji or curly punctuation like `🙂` / `’`)."""
    return any(ord(ch) > 0x024F and unicodedata.category(ch).startswith("L") for ch in text)


def _verified_owner_request_pages(
    owner_requests: list[MemoryOwnerRequest],
    owner_messages: list[str] | None,
    mode: Literal["chat", "edit", "import"],
    by_slug: dict[str, _V2Page] | None = None,
) -> _VerifiedOwnerRequests:
    """Strict server-side check matching direct owner quotes (>=4 chars, affirmative intent, target proof)."""
    actions: dict[str, set[str]] = {}
    targets: dict[str, set[str]] = {}
    has_explicit_targets: set[str] = set()
    quotes: dict[str, list[str]] = {}
    if mode == "import" or not owner_requests:
        return _VerifiedOwnerRequests(actions, targets, has_explicit_targets, quotes)
    normalized_msgs = [
        " ".join(_norm_apostrophes(msg).lower().split())
        for msg in (owner_messages or [])
        if msg.strip()
    ]
    for req in owner_requests:
        quote_norm = " ".join(_norm_apostrophes(req.quote).lower().split())
        has_non_latin = _has_non_latin_letters(quote_norm)
        explicit = [
            _canonical_statement_key(t)
            for t in (req.targets or [])
            if t.strip() and _canonical_statement_key(t)
        ]
        exact_full_msg = bool(owner_messages) and any(msg == quote_norm for msg in normalized_msgs)
        short_exact_correct = (
            req.action == "correct" and bool(explicit) and exact_full_msg and len(quote_norm) >= 2
        )
        if not short_exact_correct and (
            len(quote_norm) < 4 or (not _meaningful_words(quote_norm) and not has_non_latin)
        ):
            continue
        if _KEEP_ONLY_RE.match(quote_norm) and not _has_affirmative_delete_intent(quote_norm):
            continue
        if _NEGATED_DELETE_RE.search(quote_norm) and not _has_affirmative_delete_intent(quote_norm):
            continue
        if _is_pure_addition_request(quote_norm):
            continue
        if req.action == "remove" and not (
            _has_affirmative_delete_intent(quote_norm) or _REMOVAL_STOP_PHRASE_RE.search(quote_norm)
        ):
            continue
        slug = req.page.strip().lower()
        if owner_messages is not None:
            matching_msgs = [msg for msg in normalized_msgs if quote_norm in msg]
            if not matching_msgs:
                continue
            if all(_quote_is_negated_in_message(quote_norm, msg) for msg in matching_msgs):
                continue
            # Truncated quote defense: if ALL matching owner messages are pure additions
            # (e.g. "Add pottery to hobbies" truncated to "pottery to hobbies"), reject completely.
            if all(_is_pure_addition_request(msg) for msg in matching_msgs):
                continue
            if not explicit and _word_set_protected_by_keep_clause(
                owner_messages, _meaningful_words(slug.replace("-", " "))
            ):
                continue
            if req.action == "correct" and all(
                (
                    _KEEP_ONLY_RE.match(msg)
                    or _NEGATED_DELETE_RE.search(msg)
                    or _is_pure_addition_request(msg)
                )
                and not _has_affirmative_delete_intent(msg)
                for msg in matching_msgs
            ):
                continue
        # Cross-page subject wall runs ALWAYS (even when explicit `targets` are supplied):
        # e.g., quote "Delete trips" targeting page "hobbies" with targets ["Plays chess"] is rejected.
        if (
            by_slug is not None
            and slug in by_slug
            and owner_messages is not None
            and slug != "memory"
        ):
            target_words = _meaningful_words(slug.replace("-", " ")) | _meaningful_words(
                by_slug[slug].body
            )
            quote_and_msgs = quote_norm + " " + " ".join(normalized_msgs)
            clear_all = bool(
                _GLOBAL_CLEAR_ALL_RE.search(_NEGATED_DELETE_RE.sub(" ", quote_and_msgs))
            )
            quote_words = _meaningful_words(quote_norm)
            if not clear_all and quote_words and not (quote_words & target_words):
                other_page_words: set[str] = set()
                for other_slug, other_page in by_slug.items():
                    if other_slug != slug and other_slug not in _CORE_PAGES:
                        other_page_words |= _meaningful_words(other_slug.replace("-", " "))
                        other_page_words |= _meaningful_words(other_page.body)
                if quote_words & other_page_words:
                    continue
        actions.setdefault(slug, set()).add(req.action)
        quotes.setdefault(slug, []).append(req.quote)
        if explicit:
            has_explicit_targets.add(slug)
            tset = targets.setdefault(slug, set())
            for item in explicit:
                if owner_messages is None or not _word_set_protected_by_keep_clause(
                    owner_messages, _meaningful_words(item)
                ):
                    tset.add(item)
    return _VerifiedOwnerRequests(actions, targets, has_explicit_targets, quotes)


def _owner_mentions_target(
    owner_messages: list[str] | None,
    slug: str,
    removed_lines: list[str],
    *,
    added_lines: list[str] | None = None,
    allow_edit_without_delete_verb: bool = False,
) -> bool:
    if not owner_messages:
        return False
    if _target_protected_by_keep_clause(owner_messages, slug, "\n".join(removed_lines)):
        return False
    combined = " ".join(_norm_apostrophes(m) for m in owner_messages).lower()
    cleaned_clauses = _KEEP_CLAUSE_RE.sub(
        " ",
        _NEGATED_KEEP_RE.sub(" forget ", _NEGATED_DELETE_RE.sub(" ", combined)),
    )
    if _GLOBAL_CLEAR_ALL_RE.search(cleaned_clauses):
        return True
    has_correction = bool(
        re.search(
            r"\b(?:instead|actually|changed|moved|now|not|anymore|no\s+longer|update|correct|replace|change|edit|fix|rename|switch|swap|rewrite|shorten|trim)\b",
            cleaned_clauses,
            re.I,
        )
    )
    if removed_lines and not _has_affirmative_delete_intent(combined) and not has_correction:
        return False
    owner_words = _meaningful_words(cleaned_clauses)
    if not owner_words:
        return False
    if not removed_lines:
        added_words: set[str] = set()
        for line in added_lines or []:
            added_words |= _meaningful_words(line)
        return bool(owner_words & added_words)
    clauses = _destructive_clauses_of(owner_messages)
    active_text = " ".join(clauses) if clauses else cleaned_clauses
    slug_words = _meaningful_words(slug.replace("-", " "))
    locator_scoped = _page_scoped_as_locator(owner_messages, slug)
    scoped_words = _meaningful_words(active_text) - (slug_words if locator_scoped else set())
    # Require EVERY removed line to be targeted by the destructive clause (not unrelated sentences).
    non_empty_removed = [
        line for line in removed_lines if line.strip() and not line.lstrip().startswith("#")
    ]
    if non_empty_removed and all(
        (not _meaningful_words(line)) or bool(_meaningful_words(line) & scoped_words)
        for line in non_empty_removed
    ):
        return True
    return _is_whole_page_removal_authorized(owner_messages, slug)


def _apply_patch_to_body(body: str, op: MemoryPageDeltaOp) -> str:
    _assert_no_embedded_page_marker(
        [
            *(op.add_lines or []),
            *(op.remove_lines or []),
            *(r.old for r in (op.replace_lines or [])),
            *(r.new for r in (op.replace_lines or [])),
            op.section_heading or "",
        ],
        op.slug,
    )
    lines = body.replace("\r\n", "\n").split("\n")

    # 1. Remove requested lines: EVERY requested line MUST match an existing line.
    #    Match by symbol-preserving canonical key so Forget retires every duplicate copy of the same fact
    #    (while keeping distinct symbol facts like C vs C++ separate).
    if op.remove_lines:
        remove_targets = {
            _canonical_statement_key(item)
            for item in op.remove_lines
            if item.strip() and _canonical_statement_key(item)
        }
        if remove_targets:
            matched_targets: set[str] = set()
            kept: list[str] = []
            skip_indent = False
            for line in lines:
                stripped = line.strip()
                canon = (
                    _canonical_statement_key(stripped)
                    if stripped and not stripped.startswith("#")
                    else ""
                )
                if canon and canon in remove_targets:
                    matched_targets.add(canon)
                    skip_indent = True
                    continue
                if skip_indent and re.match(r"^[ \t]+\S", line):
                    continue
                skip_indent = False
                kept.append(line)
            if len(matched_targets) < len(remove_targets):
                raise DeltaReconstructionError(f"remove_target_missing:{op.slug}")
            lines = kept

    # 2. In-place replacements: lines sharing the same symbol-preserving canonical key are ONE fact.
    #    Write the replacement ONCE at the first matching copy and retire all duplicate copies.
    if op.replace_lines:
        for repl in op.replace_lines:
            old_clean = repl.old.strip()
            old_key = _canonical_statement_key(old_clean)
            new_formatted = _format_bullet(repl.new)
            if not new_formatted or not old_key:
                continue
            canon_hits = [
                idx
                for idx, line in enumerate(lines)
                if line.strip()
                and not line.lstrip().startswith("#")
                and _canonical_statement_key(line) == old_key
            ]
            if not canon_hits:
                raise DeltaReconstructionError(f"replace_target_missing:{op.slug}")
            first_hit = canon_hits[0]
            retire_hits = set(canon_hits[1:])
            lines[first_hit] = new_formatted
            if retire_hits:
                lines = [line for idx, line in enumerate(lines) if idx not in retire_hits]

    # 3. Additions (deduplicated against existing lines, placed under section_heading if provided)
    if op.add_lines:
        existing_norms = {
            _norm_bullet(line)
            for line in lines
            if line.strip() and not line.lstrip().startswith("#")
        }
        to_add: list[str] = []
        for raw in op.add_lines:
            formatted = _format_bullet(raw)
            norm = _norm_bullet(formatted)
            if formatted and norm and norm not in existing_norms:
                existing_norms.add(norm)
                to_add.append(formatted)
        if to_add:
            heading = (op.section_heading or "").strip()
            inserted = False
            if heading:
                target_norm = heading.lstrip("# ").strip().lower()
                for idx, line in enumerate(lines):
                    if (
                        line.lstrip().startswith("#")
                        and line.lstrip("# ").strip().lower() == target_norm
                    ):
                        insert_at = idx + 1
                        while insert_at < len(lines) and not lines[insert_at].lstrip().startswith(
                            "#"
                        ):
                            insert_at += 1
                        while insert_at > idx + 1 and not lines[insert_at - 1].strip():
                            insert_at -= 1
                        lines[insert_at:insert_at] = to_add
                        inserted = True
                        break
            if not inserted:
                if lines and lines[-1].strip():
                    lines.append("")
                if heading and heading.startswith("#"):
                    lines.append(heading)
                lines.extend(to_add)

    return _clean_page_body("\n".join(lines))


def _body_bullet_norms(body: str) -> set[str]:
    return {
        _norm_bullet(line)
        for line in body.splitlines()
        if line.strip() and not line.lstrip().startswith("#")
    }


_HYPERNYM_ALLOWLIST = frozenset(
    {
        "job",
        "work",
        "employer",
        "career",
        "role",
        "flower",
        "address",
        "city",
        "home",
        "location",
        "game",
        "hobby",
        "sport",
        "food",
        "meat",
        "diet",
        "gym",
        "pet",
        "car",
        "age",
        "birthday",
        "name",
    }
)
_DISJOINT_TOPIC_WORDS = frozenset(
    {
        "trip",
        "travel",
        "flight",
        "vacation",
        "recipe",
        "cooking",
        "gardening",
        "podcast",
        "book",
        "movie",
        "music",
        "finance",
        "health",
        "medical",
        "project",
        "shopping",
    }
)
_GENERIC_PAIR_VERBS = frozenset(
    {
        "speak",
        "play",
        "like",
        "love",
        "enjoy",
        "use",
        "own",
        "has",
        "have",
        "make",
        "take",
        "see",
        "go",
        "read",
        "watch",
        "buy",
        "sell",
        "want",
        "need",
        "know",
        "think",
        "feel",
        "keep",
        "hold",
        "drive",
        "train",
    }
)
_STATE_TRANSITION_PAIRS: tuple[tuple[re.Pattern[str], re.Pattern[str]], ...] = (
    (
        re.compile(r"\b(?:broke\s+up|split\s+up|divorced|separated)\b", re.I),
        re.compile(r"\b(?:single|unmarried|divorced|separated|no\s+longer\s+dating)\b", re.I),
    ),
)
# Strictly single-valued direct slots ONLY (no birthplace/born, no speculative car-sale/diet/relationship).
_UPDATE_FACET_GROUPS: tuple[frozenset[str], ...] = (
    frozenset(
        {
            "live",
            "living",
            "moved",
            "moving",
            "resident",
            "residence",
            "city",
            "town",
            "apartment",
            "home",
            "address",
            "relocation",
            "relocated",
        }
    ),
    frozenset(
        {"work", "working", "job", "employer", "company", "role", "title", "employed", "career"}
    ),
    frozenset({"age", "aged", "year", "turned"}),
)
# Pending-only conflict slots: NEVER auto-replace, ONLY detect contradictory side-by-side appends.
_PENDING_CONFLICT_ONLY_GROUPS: tuple[frozenset[str], ...] = (
    frozenset(
        {
            "vegetarian",
            "vegan",
            "pescatarian",
            "chicken",
            "meat",
            "beef",
            "pork",
            "carnivore",
            "diet",
        }
    ),
    frozenset(
        {"dating", "single", "married", "divorced", "spouse", "partner", "boyfriend", "girlfriend"}
    ),
)


def _fnv1a64_hex(text: str) -> str:
    """Canonical cross-language 64-bit FNV-1a over UTF-8 bytes (matches TypeScript & Memory Core)."""
    h = 0xCBF29CE484222325
    for b in text.encode("utf-8"):
        h ^= b
        h = (h * 0x100000001B3) & 0xFFFFFFFFFFFFFFFF
    return f"{h:016x}"


def _statement_revision_hash(slug: str, statement: str) -> str:
    """Canonical statement revision hash bound to (page slug, exact trimmed statement line)."""
    return f"s1:{_fnv1a64_hex(f'{slug.strip().lower()}\n{statement.strip()}')}"


def _page_content_hash(body: str) -> str:
    return _fnv1a64_hex(_clean_page_body(body).replace("\r\n", "\n").strip())


def _is_stmt_word_ch(ch: str) -> bool:
    return bool(ch) and unicodedata.category(ch)[0] in "LMN"


def _stmt_sign_ch(ch: str, before: str, after: str, only_star: bool) -> str:
    category = unicodedata.category(ch)
    if category == "Pd" or ch == "\u2212":
        signed = after.isdecimal() if not _is_stmt_word_ch(before) else not _is_stmt_word_ch(after)
        return "-" if signed else " "
    if ch in "%\u2030" or (category in {"Sc", "Sm", "So"} and ch not in "|~"):
        return ch
    if ch == "#" and (_is_stmt_word_ch(before) or _is_stmt_word_ch(after)):
        return ch
    if ch == "*" and only_star and _is_stmt_word_ch(before):
        return ch
    if ch in ".,:/'" and before.isdecimal() and after.isdecimal():
        return ch
    return " "


def _canonical_statement_key(line: str) -> str:
    """Symbol-preserving canonical statement key (exact parity with `factKeyOf`, so `Uses C` != `Uses C++`)."""
    raw = re.sub(r"^\s*(?:[-*+]|\d+\.)\s+", "", _norm_apostrophes(line.strip())).strip()
    folded = unicodedata.normalize("NFKC", raw).lower()
    plain = " ".join("".join(ch if _is_stmt_word_ch(ch) else " " for ch in folded).split())
    if not plain:
        return ""
    only_star = folded.count("*") == 1
    around = f" {folded} "
    signed = [
        ch if _is_stmt_word_ch(ch) else _stmt_sign_ch(ch, around[at], around[at + 2], only_star)
        for at, ch in enumerate(folded)
    ]
    kept = (ch if _is_stmt_word_ch(ch) or ch in ".,:/'" else f" {ch} " for ch in signed)
    return " ".join("".join(kept).split())


def _body_canonical_map(body: str) -> dict[str, str]:
    out: dict[str, str] = {}
    for line in body.splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith(("#", "<!--", "```", "~~~")):
            continue
        k = _canonical_statement_key(stripped)
        if k and k not in out:
            out[k] = stripped
    return out


def _body_canonical_counts(body: str) -> dict[str, int]:
    counts: dict[str, int] = {}
    for line in body.splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith(("#", "<!--", "```", "~~~")):
            continue
        k = _canonical_statement_key(stripped)
        if k:
            counts[k] = counts.get(k, 0) + 1
    return counts


def _body_canonical_keys(body: str) -> set[str]:
    return set(_body_canonical_map(body).keys())


def _grounding_tokens(text: str) -> set[str]:
    out = _meaningful_words(text)
    out |= set(re.findall(r"\b\d+\b", text))
    for tok in re.findall(r"[^\W\d_]{3,}", text.lower(), re.UNICODE):
        if tok not in _QUOTE_STOPWORDS:
            out.add(_stem_word(tok))
    return out


def _facets_of(text: str) -> set[int]:
    toks = _grounding_tokens(text)
    return {i for i, grp in enumerate(_UPDATE_FACET_GROUPS) if toks & grp}


def _append_conflict_facets_of(text: str) -> set[int]:
    toks = _grounding_tokens(text)
    out = _facets_of(text)
    for i, grp in enumerate(_PENDING_CONFLICT_ONLY_GROUPS):
        if toks & grp:
            out.add(len(_UPDATE_FACET_GROUPS) + i)
    return out


def _grounded_distinct_additions(scope_msgs: list[str], added_lines: list[str]) -> list[str]:
    """Script NEVER counts as evidence: a new line is grounded ONLY by shared words/numbers
    after normalizing curly quotes, dashes, ellipsis, and emoji away (or explicit state transition)."""
    combined_owner = " ".join(_norm_apostrophes(m) for m in scope_msgs)
    cleaned_owner = _KEEP_CLAUSE_RE.sub(
        " ", _NEGATED_KEEP_RE.sub(" forget ", _NEGATED_DELETE_RE.sub(" ", combined_owner))
    )
    owner_toks = _grounding_tokens(cleaned_owner)
    seen: set[str] = set()
    out: list[str] = []
    for added in added_lines:
        key = _canonical_statement_key(added)
        if not key or key in seen:
            continue
        seen.add(key)
        is_grounded = bool(_grounding_tokens(_norm_apostrophes(added)) & owner_toks) or any(
            o_re.search(combined_owner) and a_re.search(added)
            for o_re, a_re in _STATE_TRANSITION_PAIRS
        )
        if is_grounded:
            out.append(added)
    return out


def _is_compatible_replacement(
    removed_line: str,
    added_line: str,
) -> bool:
    rem_words = _meaningful_words(removed_line) - _GENERIC_PAIR_VERBS
    add_words = _meaningful_words(added_line) - _GENERIC_PAIR_VERBS
    if rem_words & add_words:
        return True
    rem_facets = _facets_of(removed_line)
    if rem_facets and (rem_facets & _facets_of(added_line)):
        return True
    return False


def _match_grounded_replacements_with_pairs(
    scope_msgs: list[str],
    added_lines: list[str],
    removed_list: list[str],
    explicit_targets: set[str] | None,
) -> tuple[list[str], list[str], set[str], dict[str, str]]:
    grounded_added = _grounded_distinct_additions(scope_msgs, added_lines)

    explicit_canon = (
        {_canonical_statement_key(t) for t in explicit_targets}
        if explicit_targets is not None
        else None
    )
    used_added: set[int] = set()
    matched_keys: set[str] = set()
    matched_pairs: dict[str, str] = {}
    unpaired: list[str] = []
    for rem in removed_list:
        rem_key = _canonical_statement_key(rem)
        if (
            explicit_canon is not None
            and rem_key not in explicit_canon
            and _norm_bullet(rem) not in explicit_targets
        ) or _word_set_protected_by_keep_clause(scope_msgs, _meaningful_words(rem)):
            unpaired.append(rem)
            continue
        matched_idx = -1
        for idx, cand in enumerate(grounded_added):
            if idx in used_added:
                continue
            if _is_compatible_replacement(rem, cand):
                matched_idx = idx
                break
        if matched_idx >= 0:
            used_added.add(matched_idx)
            matched_cand = grounded_added[matched_idx]
            matched_keys.add(_canonical_statement_key(matched_cand))
            matched_pairs[rem_key] = matched_cand
        else:
            unpaired.append(rem)
    unused_added = [cand for idx, cand in enumerate(grounded_added) if idx not in used_added]
    return unpaired, unused_added, matched_keys, matched_pairs


def _match_grounded_replacements(
    scope_msgs: list[str],
    added_lines: list[str],
    removed_list: list[str],
    explicit_targets: set[str] | None,
) -> tuple[list[str], list[str], set[str]]:
    unpaired, unused_added, matched_keys, _ = _match_grounded_replacements_with_pairs(
        scope_msgs, added_lines, removed_list, explicit_targets
    )
    return unpaired, unused_added, matched_keys


def _unpaired_grounded_replacements(
    scope_msgs: list[str],
    added_lines: list[str],
    removed_list: list[str],
    explicit_targets: set[str] | None,
) -> list[str]:
    return _match_grounded_replacements(scope_msgs, added_lines, removed_list, explicit_targets)[0]


def _destructive_clauses_of(messages: list[str]) -> list[str]:
    clauses: list[str] = []
    for raw in messages:
        cleaned = _KEEP_CLAUSE_RE.sub(
            " ",
            _NEGATED_KEEP_RE.sub(" forget ", _NEGATED_DELETE_RE.sub(" ", _norm_apostrophes(raw))),
        )
        for sent in re.split(r"[.!?;]+", cleaned):
            s = sent.strip()
            if not s:
                continue
            parts = [
                p.strip() for p in re.split(r"(?:,|\b(?:and|but)\b)", s, flags=re.I) if p.strip()
            ]
            if len(parts) > 1 and any(_has_affirmative_delete_intent(p) for p in parts):
                for p in parts:
                    if _has_affirmative_delete_intent(p) or _REMOVAL_STOP_PHRASE_RE.search(p):
                        clauses.append(p)
            elif (
                _has_affirmative_delete_intent(s)
                or _REMOVAL_STOP_PHRASE_RE.search(s)
                or re.search(
                    r"\b(?:instead|actually|changed|moved|now|not|anymore|no\s+longer|update|correct|replace|change|edit|fix|rename|switch|swap|rewrite|shorten|trim)\b",
                    s,
                    re.I,
                )
            ):
                clauses.append(s)
    return clauses


def _is_whole_page_removal_authorized(owner_messages: list[str], slug: str) -> bool:
    combined = " ".join(_norm_apostrophes(m) for m in owner_messages).lower()
    cleaned = _KEEP_CLAUSE_RE.sub(
        " ", _NEGATED_KEEP_RE.sub(" forget ", _NEGATED_DELETE_RE.sub(" ", combined))
    )
    if _GLOBAL_CLEAR_ALL_RE.search(cleaned):
        return True
    if slug == "memory":
        return False
    slug_words = _meaningful_words(slug.replace("-", " "))
    raw_slug_words = (
        {
            tok
            for tok in re.findall(r"[a-z0-9]{3,}", slug.replace("-", " ").lower())
            if tok not in _QUOTE_STOPWORDS
        }
        | slug_words
        | {slug.lower(), slug.replace("-", " ").lower()}
    )
    if not raw_slug_words:
        return False
    if _word_set_protected_by_keep_clause(owner_messages, slug_words):
        return False
    if _page_scoped_as_locator(owner_messages, slug):
        return False
    joined = "|".join(re.escape(w) for w in sorted(raw_slug_words, key=len, reverse=True))
    whole_re = re.compile(
        rf"\b(?:forget|delete|remove|erase|clear|wipe|drop|reset)\s+"
        rf"(?:(?:everything|anything)\s+(?:about|in|on)\s+|all\s+(?:of\s+)?(?:my\s+|the\s+)?)?"
        rf"(?:my\s+|the\s+)?(?:entire\s+|whole\s+|full\s+)?(?:saved\s+)?"
        rf"(?:{joined})(?:\s+(?:page|notes?|section|list|facts?|items?|entries))?"
        rf"(?=\s*(?:$|[,.;?!]|\b(?:from|in|of|now|please|too|completely|forever|entirely|altogether|but|and)\b))",
        re.I,
    )
    return any(
        whole_re.search(
            _KEEP_CLAUSE_RE.sub(
                " ",
                _NEGATED_KEEP_RE.sub(" forget ", _NEGATED_DELETE_RE.sub(" ", _norm_apostrophes(m))),
            )
        )
        for m in owner_messages
    )


def _unverified_removed_statements(
    existing: _V2Page,
    removed_list: list[str],
    *,
    owner_messages: list[str] | None,
    verified: _VerifiedOwnerRequests,
    by_slug: dict[str, _V2Page] | None = None,
    added_lines: list[str] | None = None,
    is_pure_remove: bool = False,
) -> list[str]:
    """Return any removed statement NOT authorized by owner scope.

    Invariants:
    - Explicit `targets` can ONLY narrow permission, never expand beyond owner scope.
    - Verified `correct` updates require a real grounded replacement (never pure deletion).
    - Deletions bind strictly to destructive clauses; a page mention never grants whole-page authority.
    """
    slug = existing.slug
    if not removed_list or slug == "feed" or owner_messages is None:
        return []
    scope_msgs = owner_messages if owner_messages else (verified.quotes.get(slug) or [])
    if scope_msgs and all(_is_pure_addition_request(m) for m in scope_msgs):
        return list(removed_list)
    page_actions = verified.get(slug, set())
    is_correct_only = "correct" in page_actions and "remove" not in page_actions
    has_delete_or_stop = any(
        _has_affirmative_delete_intent(m)
        or bool(_REMOVAL_STOP_PHRASE_RE.search(_norm_apostrophes(m)))
        for m in scope_msgs
    )
    # Any replacement with new additions (`is_correct_only` or non-delete/non-stop) requires a distinct,
    # owner-grounded, directly compatible 1-to-1 replacement; unconfirmed pairs (including cross-script
    # messages sharing no words/numbers) remain unpaired so the caller stages them cleanly in Pending.
    if (is_correct_only and not is_pure_remove and bool(added_lines or [])) or (
        (is_correct_only or not has_delete_or_stop)
        and not any(_has_affirmative_delete_intent(m) for m in scope_msgs)
    ):
        explicit_set = (
            verified.targets.get(slug, set()) if slug in verified.has_explicit_targets else None
        )
        if not is_pure_remove and (added_lines or []):
            unpaired = _unpaired_grounded_replacements(
                scope_msgs, added_lines or [], removed_list, explicit_set
            )
            if not unpaired:
                return []
            if is_correct_only or not has_delete_or_stop:
                return unpaired
        elif not has_delete_or_stop:
            return list(removed_list)

    combined = " ".join(_norm_apostrophes(m) for m in scope_msgs).lower()
    cleaned = _KEEP_CLAUSE_RE.sub(
        " ", _NEGATED_KEEP_RE.sub(" forget ", _NEGATED_DELETE_RE.sub(" ", combined))
    )
    has_intent = (
        _has_affirmative_delete_intent(combined)
        or bool(_REMOVAL_STOP_PHRASE_RE.search(combined))
        or bool(
            re.search(
                r"\b(?:instead|actually|changed|moved|now|not|anymore|no\s+longer|update|correct|replace|change|edit|fix|rename|switch|swap|rewrite|shorten|trim)\b",
                cleaned,
                re.I,
            )
        )
    )
    if not has_intent:
        return list(removed_list)
    # A pure deletion (zero distinct new statements) NEVER succeeds without explicit delete or stop intent
    # (e.g., "I speak Hindi now" or "I'm 31, not 30" can never delete an existing statement without a replacement).
    if not (added_lines or []) and not has_delete_or_stop:
        return list(removed_list)

    whole_page = _is_whole_page_removal_authorized(scope_msgs, slug)
    has_explicit = slug in verified.has_explicit_targets
    explicit_allowed = {
        _canonical_statement_key(t)
        for t in verified.targets.get(slug, set())
        if _canonical_statement_key(t)
    }
    slug_words = _meaningful_words(slug.replace("-", " "))
    clauses = _destructive_clauses_of(scope_msgs)
    active_text = " ".join(clauses) if clauses else cleaned
    locator_scoped = _page_scoped_as_locator(scope_msgs, slug)
    owner_words = _meaningful_words(active_text) - (slug_words if locator_scoped else set())

    existing_lines = [
        line.strip()
        for line in existing.body.splitlines()
        if line.strip() and not line.lstrip().startswith("#")
    ]
    match_owner_words = owner_words if has_delete_or_stop else (owner_words - _GENERIC_PAIR_VERBS)
    direct_matches = {
        _canonical_statement_key(line)
        for line in existing_lines
        if _canonical_statement_key(line)
        and (
            (
                _meaningful_words(line)
                if has_delete_or_stop
                else (_meaningful_words(line) - _GENERIC_PAIR_VERBS)
            )
            & match_owner_words
        )
    }

    if whole_page and not has_explicit:
        return [
            line
            for line in removed_list
            if _word_set_protected_by_keep_clause(scope_msgs, _meaningful_words(line))
        ]
    if whole_page and has_explicit:
        return [
            line
            for line in removed_list
            if _canonical_statement_key(line) not in explicit_allowed
            or _word_set_protected_by_keep_clause(scope_msgs, _meaningful_words(line))
        ]
    if direct_matches:
        allowed = (explicit_allowed & direct_matches) if has_explicit else direct_matches
        return [
            line
            for line in removed_list
            if _canonical_statement_key(line) not in allowed
            or _word_set_protected_by_keep_clause(scope_msgs, _meaningful_words(line))
        ]
    if is_correct_only and not (added_lines or []) and not direct_matches:
        return list(removed_list)
    if owner_words:
        if by_slug is not None:
            other_words: set[str] = set()
            for other_slug, other_page in by_slug.items():
                if other_slug != slug and other_slug not in _CORE_PAGES:
                    other_words |= _meaningful_words(other_slug.replace("-", " "))
                    other_words |= _meaningful_words(other_page.body)
            if owner_words & other_words:
                return list(removed_list)
        before_words = slug_words | _meaningful_words(existing.body)
        if any(tok in _DISJOINT_TOPIC_WORDS and tok not in before_words for tok in owner_words):
            return list(removed_list)
        has_hypernym = bool(owner_words & _HYPERNYM_ALLOWLIST)
        if (
            len(owner_words) == 1 and not (owner_words & (before_words | _HYPERNYM_ALLOWLIST))
        ) or not has_hypernym:
            return list(removed_list)
    if has_explicit:
        if is_correct_only and not (added_lines or []):
            return list(removed_list)
        if not has_delete_or_stop and not (added_lines or []):
            return list(removed_list)
        return [
            line
            for line in removed_list
            if _canonical_statement_key(line) not in explicit_allowed
            or _word_set_protected_by_keep_clause(scope_msgs, _meaningful_words(line))
        ]
    return list(removed_list)


def _statement_covered_in_lines(statement: str, after_token_sets: list[set[str]]) -> bool:
    own = _meaningful_words(statement)
    if not own:
        return True
    return any(len(own & other) / len(own) >= 0.5 for other in after_token_sets)


def _validate_full_rewrite_authority(
    current_markdown: str,
    proposed_markdown: str,
    *,
    mode: Literal["chat", "edit"],
    owner_messages: list[str],
    owner_requests: list[MemoryOwnerRequest],
) -> None:
    """Enforce per-statement & whole-page authority on the full-rewrite path at ANY message length.

    Compares genuinely lost statements (allowing cross-page moves and non-destructive in-place
    rewordings with >= 50% semantic token coverage) without ever using message length as a bypass.
    """
    before_pages = _parse_v2_pages(current_markdown)
    after_pages = _parse_v2_pages(proposed_markdown)
    if not before_pages or not after_pages:
        return
    by_slug = {p.slug: p for p in before_pages}
    after_by_slug = {p.slug: p for p in after_pages}
    all_after_norms: set[str] = set()
    all_after_token_sets: list[set[str]] = []
    for p in after_pages:
        if p.slug != "feed":
            norms = _body_canonical_keys(p.body)
            all_after_norms |= norms
            all_after_token_sets.extend(_meaningful_words(n) for n in norms if _meaningful_words(n))
    verified = _verified_owner_request_pages(owner_requests, owner_messages, mode, by_slug)
    has_delete = any(_has_affirmative_delete_intent(m) for m in owner_messages)
    all_pure_add = bool(owner_messages) and all(
        _is_pure_addition_request(m) for m in owner_messages
    )

    for before in before_pages:
        if before.slug == "feed":
            continue
        after = after_by_slug.get(before.slug)
        if after is None:
            removed = [
                line.strip()
                for line in before.body.splitlines()
                if line.strip() and not line.lstrip().startswith("#")
            ]
            if not removed:
                continue
            # Allow moving a non-owner page's facts onto other pages during bulk chat merge ONLY if zero facts are lost.
            if (
                mode == "chat"
                and not before.owner
                and before.slug not in verified
                and all(
                    _canonical_statement_key(line) in all_after_norms
                    or _statement_covered_in_lines(line, all_after_token_sets)
                    for line in removed
                )
            ):
                continue
            if _target_protected_by_keep_clause(owner_messages, before.slug, before.body):
                raise UnauthorizedDeltaOperationError(f"protected_by_keep_clause:{before.slug}")
            if _unverified_removed_statements(
                before,
                removed,
                owner_messages=owner_messages,
                verified=verified,
                by_slug=by_slug,
                is_pure_remove=True,
            ):
                raise UnauthorizedDeltaOperationError(f"unverified_statement_removal:{before.slug}")
            continue

        before_canon = _body_canonical_keys(before.body)
        after_canon = _body_canonical_keys(after.body)
        dropped_on_page = before_canon - after_canon
        if not dropped_on_page:
            continue
        added_on_page = list(after_canon - before_canon)
        strict_exact = mode == "edit" or before.owner or all_pure_add
        # In chat mode on non-owner pages, allow facts moved intact to another page or non-destructively
        # reworded/enriched with >= 50% semantic token coverage, while ALWAYS enforcing keep-clause
        # and per-statement authority on every genuinely lost fact regardless of message length.
        effective_dropped = (
            list(dropped_on_page)
            if strict_exact
            else [
                line
                for line in dropped_on_page
                if line not in all_after_norms
                and not _statement_covered_in_lines(line, all_after_token_sets)
            ]
        )
        if not effective_dropped:
            continue
        if _target_protected_by_keep_clause(
            owner_messages, before.slug, "\n".join(effective_dropped)
        ):
            raise UnauthorizedDeltaOperationError(f"protected_by_keep_clause:{before.slug}")
        if (
            strict_exact
            or before.slug in verified
            or has_delete
            or _page_scoped_as_locator(owner_messages, before.slug)
        ):
            if _unverified_removed_statements(
                before,
                effective_dropped,
                owner_messages=owner_messages,
                verified=verified,
                by_slug=by_slug,
                added_lines=added_on_page,
                is_pure_remove=(not added_on_page),
            ):
                raise UnauthorizedDeltaOperationError(f"unverified_statement_removal:{before.slug}")


def _check_op_authority(
    op: MemoryPageDeltaOp,
    existing: _V2Page | None,
    *,
    mode: Literal["chat", "edit", "import"],
    verified: _VerifiedOwnerRequests,
    owner_messages: list[str] | None,
    by_slug: dict[str, _V2Page] | None = None,
    staged_conflicts_out: list[MemoryPendingConflict] | None = None,
    partial_op_out: list[MemoryPageDeltaOp] | None = None,
    pending_overflow_out: list[int] | None = None,
) -> str | None:
    """Return a refusal reason when an op lacks authority, or None if authorized.

    Validates the ACTUAL reconstructed final body (preventing sequential chained replace_lines
    bypass). When an unconfirmed replacement pair or same-slot append conflict has a genuinely
    new owner-grounded statement, stages it in ``staged_conflicts_out`` (using canonical cross-language
    statement revision hash ``s1:...`` and exact ``replace_lines`` / line-position pairing) and emits
    any remaining verified edits from a mixed op into ``partial_op_out`` so clear replacements still
    commit while uncertain pairs ask cleanly.
    """
    slug = op.slug.strip().lower()
    if existing is not None:
        affected_lines = existing.body
        removed_list: list[str] = []
        added_list: list[str] = []
        before_map = _body_canonical_map(existing.body)
        before_counts = _body_canonical_counts(existing.body)
        after_map: dict[str, str] = dict(before_map)
        after_counts: dict[str, int] = dict(before_counts)
        before_order = list(before_map.keys())
        after_order: list[str] = list(before_order)
        is_pure_remove = False
        actual_after_body = existing.body
        if op.op == "patch" and (op.remove_lines or op.replace_lines or op.add_lines):
            # Validate the ACTUAL post-patch body (matching execution sequentially!).
            try:
                actual_after_body = _apply_patch_to_body(existing.body, op)
                after_map = _body_canonical_map(actual_after_body)
                after_counts = _body_canonical_counts(actual_after_body)
            except DeltaReconstructionError:
                # Preflight sequential simulation when a target is missing so unauthorized ops refuse
                # BEFORE structural fallback triggers.
                sim_map = dict(before_map)
                for line in op.remove_lines or []:
                    sim_map.pop(_canonical_statement_key(line), None)
                for rep in op.replace_lines or []:
                    old_k = _canonical_statement_key(rep.old)
                    if old_k in sim_map:
                        sim_map.pop(old_k, None)
                        new_s = rep.new.strip()
                        if new_s and not new_s.startswith(("#", "<!--", "```", "~~~")):
                            new_k = _canonical_statement_key(new_s)
                            if new_k:
                                sim_map[new_k] = new_s
                for a in op.add_lines or []:
                    a_s = a.strip()
                    if a_s and not a_s.startswith(("#", "<!--", "```", "~~~")):
                        ak = _canonical_statement_key(a_s)
                        if ak:
                            sim_map[ak] = a_s
                after_map = sim_map
                after_counts = {k: 1 for k in sim_map}
            after_order = list(after_map.keys())
            before_canon = set(before_map.keys())
            removed_list = [
                k for k in before_order if after_counts.get(k, 0) < before_counts.get(k, 0)
            ]
            added_list = [k for k in after_order if k not in before_canon]
            is_pure_remove = not added_list
            affected_lines = "\n".join(removed_list)
        elif op.op in ("upsert", "move") and op.body and op.body.strip():
            actual_after_body = _clean_page_body(op.body)
            after_map = _body_canonical_map(actual_after_body)
            after_counts = _body_canonical_counts(actual_after_body)
            after_order = list(after_map.keys())
            before_canon = set(before_map.keys())
            removed_list = [
                k for k in before_order if after_counts.get(k, 0) < before_counts.get(k, 0)
            ]
            added_list = [k for k in after_order if k not in before_canon]
            is_pure_remove = not added_list
            affected_lines = "\n".join(removed_list)
        elif op.op == "remove":
            removed_list = [
                line
                for line in existing.body.splitlines()
                if line.strip() and not line.lstrip().startswith("#")
            ]
            after_map = {}
            after_counts = {}
            after_order = []
            is_pure_remove = True
        if _target_protected_by_keep_clause(owner_messages, slug, affected_lines):
            if op.op in ("remove", "move") or removed_list:
                return f"protected_by_keep_clause:{slug}"

        removed_set_early = set(removed_list)
        kept_keys = [
            k for k in before_order if k not in removed_set_early and after_counts.get(k, 0) > 0
        ]
        before_pos = {k: idx for idx, k in enumerate(before_order)}
        after_pos = {k: idx for idx, k in enumerate(after_order)}
        explicit_replace_pair: dict[str, str] = {}
        if op.op == "patch" and op.replace_lines:
            for repl in op.replace_lines:
                old_k = _canonical_statement_key(repl.old)
                new_k = _canonical_statement_key(repl.new)
                if old_k and new_k and new_k in after_map:
                    explicit_replace_pair[old_k] = new_k

        def _make_conflict(existing_raw: str, cand_raw: str) -> MemoryPendingConflict:
            rev_hash = _statement_revision_hash(slug, existing_raw)
            cid = f"{slug}:{rev_hash[3:15]}:{_fnv1a64_hex(f'{existing_raw}->{cand_raw}')[:8]}"
            return MemoryPendingConflict(
                id=cid,
                page=slug,
                existing=existing_raw,
                proposed=cand_raw,
                base_revision_hash=rev_hash,
                base_updated=existing.updated,
                question=f'Replace "{existing_raw.lstrip("-*+ ")}" with "{cand_raw.lstrip("-*+ ")}" on {slug}?',
            )

        def _emit_safe_partial_op(
            staged_old_keys: set[str],
            staged_new_keys: set[str],
            matched_pairs: dict[str, str],
        ) -> None:
            if partial_op_out is None:
                return
            if op.op == "patch":
                kept_replaces = [
                    repl
                    for repl in (op.replace_lines or [])
                    if _canonical_statement_key(repl.old) not in staged_old_keys
                    and _canonical_statement_key(repl.new) not in staged_new_keys
                ]
                kept_adds = [
                    line
                    for line in (op.add_lines or [])
                    if _canonical_statement_key(line) not in staged_new_keys
                ]
                kept_removes = [
                    line
                    for line in (op.remove_lines or [])
                    if _canonical_statement_key(line) not in staged_old_keys
                ]
                if kept_replaces or kept_adds or kept_removes:
                    partial_op_out.append(
                        MemoryPageDeltaOp(
                            op="patch",
                            slug=op.slug,
                            folder=op.folder,
                            add_lines=kept_adds,
                            replace_lines=kept_replaces,
                            remove_lines=kept_removes,
                            section_heading=op.section_heading,
                        )
                    )
            elif op.op == "upsert" and op.body and op.body.strip():
                # Rebuild strictly from ORIGINAL `existing.body` + ONLY approved edits!
                added_lines_raw = [after_map[k] for k in added_list if k in after_map]
                grounded_add_keys = {
                    _canonical_statement_key(line)
                    for line in _grounded_distinct_additions(owner_messages or [], added_lines_raw)
                }
                matched_add_keys = {_canonical_statement_key(v) for v in matched_pairs.values()}
                handled_removed: set[str] = set()
                out_lines: list[str] = []
                removed_set = set(removed_list)
                for orig_line in existing.body.splitlines():
                    k = _canonical_statement_key(orig_line)
                    if k and k in removed_set and k not in staged_old_keys:
                        if k not in handled_removed:
                            handled_removed.add(k)
                            repl_line = matched_pairs.get(k)
                            if repl_line:
                                out_lines.append(_format_bullet(repl_line))
                        continue
                    out_lines.append(orig_line)
                surviving_keys: set[str] = set()
                surviving_facets: set[int] = set()
                for line in out_lines:
                    k = _canonical_statement_key(line)
                    if k:
                        surviving_keys.add(k)
                        surviving_facets |= _append_conflict_facets_of(line)
                for raw_add in added_lines_raw:
                    k = _canonical_statement_key(raw_add)
                    if (
                        not k
                        or k in surviving_keys
                        or k in matched_add_keys
                        or k in staged_new_keys
                        or k not in grounded_add_keys
                    ):
                        continue
                    if _append_conflict_facets_of(raw_add) & surviving_facets:
                        continue
                    surviving_keys.add(k)
                    out_lines.append(_format_bullet(raw_add))
                safe_body = _clean_page_body("\n".join(out_lines))
                if safe_body != _clean_page_body(existing.body):
                    partial_op_out.append(
                        MemoryPageDeltaOp(
                            op="upsert",
                            slug=op.slug,
                            folder=op.folder,
                            body=safe_body,
                        )
                    )

        # Compute verified 1-to-1 replacements FIRST so lines already consumed as clean replacements
        # (e.g. "Lives in Rome -> Lives in Paris" beside "Works from home") never false-conflict as appends.
        explicit_set_early = (
            verified.targets.get(slug, set()) if slug in verified.has_explicit_targets else None
        )
        pre_matched_added_keys: set[str] = set()
        pre_matched_pairs: dict[str, str] = {}
        if (
            removed_list
            and added_list
            and slug != "feed"
            and mode != "import"
            and owner_messages is not None
        ):
            _, _, pre_matched_added_keys, pre_matched_pairs = (
                _match_grounded_replacements_with_pairs(
                    owner_messages,
                    [after_map.get(k, k) for k in added_list],
                    removed_list,
                    explicit_set_early,
                )
            )

        existing_staged_count = len(staged_conflicts_out) if staged_conflicts_out is not None else 0
        # Detect conflicting additions against KEPT statements (excluding already-matched replacements).
        append_staged_new_keys: set[str] = set()
        append_conflicts: list[MemoryPendingConflict] = []
        append_overflow = 0
        seen_append_targets: set[str] = set()
        if (
            added_list
            and kept_keys
            and slug != "feed"
            and mode != "import"
            and owner_messages is not None
        ):
            for cand_k in added_list:
                if cand_k in pre_matched_added_keys:
                    continue
                cand_raw = after_map.get(cand_k, cand_k)
                cand_facets = _append_conflict_facets_of(cand_raw)
                if not cand_facets:
                    continue
                for kept_k in kept_keys:
                    kept_raw = before_map[kept_k]
                    if cand_facets & _append_conflict_facets_of(kept_raw):
                        append_staged_new_keys.add(cand_k)
                        if kept_k not in seen_append_targets:
                            seen_append_targets.add(kept_k)
                            if existing_staged_count + len(append_conflicts) < 24:
                                append_conflicts.append(_make_conflict(kept_raw, cand_raw))
                            else:
                                append_overflow += 1
                        break

        if removed_list and slug != "feed" and mode != "import" and owner_messages is not None:
            unverified = _unverified_removed_statements(
                existing,
                removed_list,
                owner_messages=owner_messages,
                verified=verified,
                by_slug=by_slug,
                added_lines=[after_map.get(k, k) for k in added_list],
                is_pure_remove=is_pure_remove,
            )
            if unverified:
                # Stage unconfirmed replacement pairs into Pending instead of losing the proposal or
                # silently dropping an unrelated fact. Overflow past 24 never touches active memory.
                page_actions = verified.get(slug, set())
                is_correct_only = "correct" in page_actions and "remove" not in page_actions
                all_pure_add = bool(owner_messages) and all(
                    _is_pure_addition_request(m) for m in owner_messages
                )
                if is_correct_only and not is_pure_remove and not all_pure_add:
                    explicit_set = (
                        verified.targets.get(slug, set())
                        if slug in verified.has_explicit_targets
                        else None
                    )
                    _, _, matched_added_keys, matched_pairs = (
                        _match_grounded_replacements_with_pairs(
                            owner_messages,
                            [after_map.get(k, k) for k in added_list],
                            removed_list,
                            explicit_set,
                        )
                    )
                    kept_facet_union: set[int] = set()
                    for kk in kept_keys:
                        kept_facet_union |= _facets_of(before_map[kk])
                    eligible_grounded = [
                        after_map[k]
                        for k in added_list
                        if k not in matched_added_keys
                        and k not in append_staged_new_keys
                        and k not in before_map
                        and not (_facets_of(after_map[k]) & kept_facet_union)
                    ]
                    explicit_canon = (
                        {_canonical_statement_key(t) for t in explicit_set}
                        if explicit_set is not None
                        else None
                    )
                    pairable = [
                        r
                        for r in unverified
                        if (explicit_canon is None or _canonical_statement_key(r) in explicit_canon)
                        and not _word_set_protected_by_keep_clause(
                            owner_messages, _meaningful_words(r)
                        )
                    ]
                    if (
                        pairable
                        and len(pairable) == len(unverified)
                        and len(eligible_grounded) >= len(pairable)
                    ):
                        used_elig: set[int] = set()
                        staged_old_keys: set[str] = set()
                        staged_new_keys: set[str] = set(append_staged_new_keys)
                        seen_pending_targets: set[str] = {
                            _canonical_statement_key(c.existing) for c in append_conflicts
                        }
                        paired_conflicts: list[MemoryPendingConflict] = list(append_conflicts)
                        page_overflow = append_overflow
                        for rem_k in pairable:
                            canon_rem = _canonical_statement_key(rem_k)
                            if canon_rem in seen_pending_targets:
                                continue
                            existing_raw = before_map.get(canon_rem, rem_k)
                            chosen_idx = -1
                            mapped_new_k = explicit_replace_pair.get(canon_rem)
                            if mapped_new_k:
                                for idx, cand in enumerate(eligible_grounded):
                                    if (
                                        idx not in used_elig
                                        and _canonical_statement_key(cand) == mapped_new_k
                                    ):
                                        chosen_idx = idx
                                        break
                            if chosen_idx < 0 and canon_rem in before_pos:
                                target_pos = before_pos[canon_rem]
                                for idx, cand in enumerate(eligible_grounded):
                                    if (
                                        idx not in used_elig
                                        and after_pos.get(_canonical_statement_key(cand))
                                        == target_pos
                                    ):
                                        chosen_idx = idx
                                        break
                            if chosen_idx < 0:
                                for idx in range(len(eligible_grounded)):
                                    if idx not in used_elig:
                                        chosen_idx = idx
                                        break
                            if chosen_idx >= 0:
                                used_elig.add(chosen_idx)
                                seen_pending_targets.add(canon_rem)
                                cand_raw = eligible_grounded[chosen_idx]
                                # ALWAYS withhold EVERY unconfirmed pair (including overflow past 24)
                                # from active memory; cap ONLY the surfaced Pending presentation list.
                                staged_old_keys.add(canon_rem)
                                staged_new_keys.add(_canonical_statement_key(cand_raw))
                                if existing_staged_count + len(paired_conflicts) < 24:
                                    paired_conflicts.append(_make_conflict(existing_raw, cand_raw))
                                else:
                                    page_overflow += 1
                        if staged_conflicts_out is not None:
                            staged_conflicts_out.extend(paired_conflicts)
                        if page_overflow > 0 and pending_overflow_out is not None:
                            pending_overflow_out.append(page_overflow)
                        _emit_safe_partial_op(staged_old_keys, staged_new_keys, matched_pairs)
                        return f"pending_clarification:{slug}"
                if op.op == "remove" and slug not in verified:
                    return f"unverified_page_remove:{slug}"
                return f"unverified_statement_removal:{slug}"

        if append_conflicts or append_overflow > 0:
            if staged_conflicts_out is not None:
                staged_conflicts_out.extend(append_conflicts)
            if append_overflow > 0 and pending_overflow_out is not None:
                pending_overflow_out.append(append_overflow)
            _emit_safe_partial_op(set(), append_staged_new_keys, pre_matched_pairs)
            return f"pending_clarification:{slug}"

        # General guard (Rule 2): an ungrounded or target-paired new line accompanying a `correct` request
        # may NEVER pass silently as a plain addition beside an untouched target; ask via Pending or withhold it.
        page_actions_late = verified.get(slug, set())
        is_correct_only_late = "correct" in page_actions_late and "remove" not in page_actions_late
        all_pure_add_late = bool(owner_messages) and all(
            _is_pure_addition_request(m) for m in owner_messages
        )
        if (
            added_list
            and not removed_list
            and slug != "feed"
            and mode != "import"
            and owner_messages is not None
            and is_correct_only_late
            and not all_pure_add_late
        ):
            grounded_late_keys = {
                _canonical_statement_key(line)
                for line in _grounded_distinct_additions(
                    owner_messages, [after_map.get(k, k) for k in added_list]
                )
            }
            explicit_canon_late = (
                {_canonical_statement_key(t) for t in explicit_set_early}
                if explicit_set_early is not None
                else set()
            )
            correct_staged_new: set[str] = set()
            correct_conflicts: list[MemoryPendingConflict] = []
            correct_overflow = 0
            seen_correct_targets: set[str] = set()
            for cand_k in added_list:
                cand_raw = after_map.get(cand_k, cand_k)
                is_grounded_late = cand_k in grounded_late_keys
                target_k = next(
                    (
                        bk
                        for bk in before_order
                        if bk in explicit_canon_late
                        and bk not in seen_correct_targets
                        and not _word_set_protected_by_keep_clause(
                            owner_messages, _meaningful_words(before_map[bk])
                        )
                        and (
                            not is_grounded_late
                            or _is_compatible_replacement(before_map[bk], cand_raw)
                            or bool(
                                _append_conflict_facets_of(cand_raw)
                                & _append_conflict_facets_of(before_map[bk])
                            )
                        )
                    ),
                    None,
                )
                if is_grounded_late and target_k is None:
                    continue
                correct_staged_new.add(cand_k)
                if target_k is not None:
                    seen_correct_targets.add(target_k)
                    if existing_staged_count + len(correct_conflicts) < 24:
                        correct_conflicts.append(_make_conflict(before_map[target_k], cand_raw))
                    else:
                        correct_overflow += 1
            if correct_staged_new:
                if staged_conflicts_out is not None:
                    staged_conflicts_out.extend(correct_conflicts)
                if correct_overflow > 0 and pending_overflow_out is not None:
                    pending_overflow_out.append(correct_overflow)
                _emit_safe_partial_op(set(), correct_staged_new, pre_matched_pairs)
                return f"pending_clarification:{slug}"

        # Rule 1 duplicate retirement on approved `upsert`: retire any surviving duplicate copies of removed keys.
        if (
            op.op == "upsert"
            and removed_list
            and slug != "feed"
            and mode != "import"
            and any(after_counts.get(k, 0) > 0 for k in removed_list)
        ):
            _emit_safe_partial_op(set(), set(), pre_matched_pairs)

    if op.op == "remove":
        if existing is None:
            return None
        if mode == "import":
            return f"import_cannot_remove:{slug}"
        if slug != "feed":
            if mode != "edit":
                if "remove" not in verified.get(slug, set()):
                    return f"unverified_page_remove:{slug}"
                if owner_messages is not None and not _owner_mentions_target(
                    owner_messages, slug, existing.body.splitlines()
                ):
                    return f"unverified_page_remove:{slug}"
            elif owner_messages is not None and "remove" not in verified.get(slug, set()):
                if not _owner_mentions_target(owner_messages, slug, existing.body.splitlines()):
                    return f"unverified_page_remove:{slug}"
        return None

    if op.op == "move":
        if existing is not None and existing.owner and mode != "edit" and slug not in verified:
            return f"unverified_owner_move:{slug}"
        return None

    if op.op == "patch" and existing is not None:
        if op.remove_lines or op.replace_lines:
            if mode == "import":
                return f"import_cannot_remove:{slug}"
            if existing.owner and mode != "edit":
                if slug not in verified:
                    return f"unverified_owner_patch:{slug}"
                if (
                    op.remove_lines
                    and "remove" not in verified.get(slug, set())
                    and not any(
                        _REMOVAL_STOP_PHRASE_RE.search(_norm_apostrophes(m))
                        for m in (owner_messages or [])
                    )
                ):
                    return f"unverified_owner_patch:{slug}"
            elif slug != "feed":
                existing_norms = _body_bullet_norms(existing.body)
                removed = [
                    *(op.remove_lines or []),
                    *(
                        r.old
                        for r in (op.replace_lines or [])
                        if _norm_bullet(r.old) in existing_norms
                    ),
                ]
                added = [
                    r.new
                    for r in (op.replace_lines or [])
                    if r.new.strip() and _norm_bullet(r.old) in existing_norms
                ]
                if (
                    removed
                    and owner_messages is not None
                    and slug not in verified
                    and not _owner_mentions_target(
                        owner_messages,
                        slug,
                        removed,
                        added_lines=added,
                        allow_edit_without_delete_verb=(mode == "edit" and not op.remove_lines),
                    )
                ):
                    return f"unverified_fact_removal:{slug}"
        return None

    if op.op == "upsert" and existing is not None and op.body and op.body.strip():
        cleaned = _clean_page_body(op.body)
        dropped = _body_bullet_norms(existing.body) - _body_bullet_norms(cleaned)
        added = _body_bullet_norms(cleaned) - _body_bullet_norms(existing.body)
        if dropped:
            if mode == "import":
                return f"import_cannot_remove:{slug}"
            if existing.owner and mode != "edit" and slug not in verified:
                return f"unverified_owner_upsert:{slug}"
            if slug != "feed" and owner_messages is not None:
                if slug not in verified and not _owner_mentions_target(
                    owner_messages,
                    slug,
                    list(dropped),
                    added_lines=list(added),
                    allow_edit_without_delete_verb=(mode == "edit"),
                ):
                    return f"unverified_fact_removal:{slug}"
    return None


def apply_v2_page_deltas(
    current_markdown: str,
    delta: DeltaPagedMemoryOutput,
    *,
    mode: Literal["chat", "edit", "import"] = "chat",
    owner_messages: list[str] | None = None,
    skip_unauthorized: bool = False,
    pending_conflicts_out: list[MemoryPendingConflict] | None = None,
    pending_overflow_out: list[int] | None = None,
) -> str:
    """Deterministically reconstruct a full v2 document from ``current_markdown`` + model deltas.

    Untouched pages stay byte-for-byte identical via preserved raw slices (CRLF, indentation,
    and page order intact). Preflights authority checks on the actual final body before
    structural checks. Unconfirmed replacement pairs or same-slot conflicts with owner-grounded
    additions are staged in ``pending_conflicts_out`` (or raise ``PendingClarificationRequired``
    when no collector was supplied) instead of losing the proposal or coexisting conflicting facts.
    """
    base_pages = _parse_v2_pages(current_markdown)
    if not base_pages or not set(_CORE_PAGES).issubset({p.slug for p in base_pages}):
        raise DeltaReconstructionError("invalid_base_document")

    if not delta.page_ops:
        return current_markdown

    pages = [
        _V2Page(
            p.slug,
            p.folder,
            p.updated,
            p.owner,
            p.body,
            p.raw_section,
            p.start_offset,
            p.end_offset,
            False,
        )
        for p in base_pages
    ]
    by_slug = {p.slug: p for p in pages}
    verified = _verified_owner_request_pages(delta.owner_requests, owner_messages, mode, by_slug)

    # Preflight authority checks BEFORE structural collision checks so an unauthorized
    # destructive op cannot trigger a structural fallback into an unrestricted full rewrite.
    authorized_ops: list[MemoryPageDeltaOp] = []
    refused_reasons: list[str] = []
    staged_conflicts: list[MemoryPendingConflict] = []
    staged_overflow: list[int] = []
    for op in delta.page_ops:
        slug = op.slug.strip().lower()
        partial_ops: list[MemoryPageDeltaOp] = []
        refusal = _check_op_authority(
            op,
            by_slug.get(slug),
            mode=mode,
            verified=verified,
            owner_messages=owner_messages,
            by_slug=by_slug,
            staged_conflicts_out=staged_conflicts,
            partial_op_out=partial_ops,
            pending_overflow_out=staged_overflow,
        )
        if refusal is not None:
            if refusal.startswith("pending_clarification:"):
                if partial_ops:
                    authorized_ops.extend(partial_ops)
                continue
            refused_reasons.append(refusal)
            if not skip_unauthorized:
                raise UnauthorizedDeltaOperationError(refusal)
            continue
        authorized_ops.extend(partial_ops if partial_ops else [op])

    if staged_conflicts and pending_conflicts_out is not None:
        pending_conflicts_out.extend(staged_conflicts)
    if staged_overflow and pending_overflow_out is not None:
        pending_overflow_out.extend(staged_overflow)

    if not authorized_ops:
        if staged_conflicts or staged_overflow:
            if pending_conflicts_out is None:
                raise PendingClarificationRequired(staged_conflicts, current_markdown)
            return current_markdown
        if refused_reasons:
            raise UnauthorizedDeltaOperationError(refused_reasons[0])
        return current_markdown

    touched_slugs: set[str] = set()
    move_destinations: set[str] = set()

    for op in authorized_ops:
        slug = op.slug.strip().lower()
        if not _SLUG_RE.fullmatch(slug):
            raise DeltaReconstructionError(f"invalid_slug:{slug}")
        if slug in touched_slugs or slug in move_destinations:
            raise DeltaReconstructionError(f"duplicate_or_chained_op:{slug}")
        touched_slugs.add(slug)

        valid_folder = (
            op.folder.strip().lower()
            if isinstance(op.folder, str) and op.folder.strip().lower() in _VALID_FOLDERS
            else None
        )

        if op.op == "patch":
            target = by_slug.get(slug)
            if target is None:
                if not op.add_lines or op.remove_lines or op.replace_lines:
                    raise DeltaReconstructionError(f"patch_missing_page:{slug}")
                title = f"# {slug.replace('-', ' ').capitalize()}"
                new_body = _apply_patch_to_body(title, op)
                new_page = _V2Page(
                    slug=slug,
                    folder=None if slug in _CORE_PAGES else (valid_folder or "notes"),
                    updated=None,
                    owner=False,
                    body=new_body,
                    dirty=True,
                )
                pages.append(new_page)
                by_slug[slug] = new_page
            else:
                updated_body = _apply_patch_to_body(target.body, op)
                if updated_body != target.body:
                    target.body = updated_body
                    target.dirty = True
                if slug not in _CORE_PAGES and mode == "edit" and valid_folder is not None:
                    if target.folder != valid_folder:
                        target.folder = valid_folder
                        target.dirty = True

        elif op.op == "upsert":
            if not op.body or not op.body.strip():
                raise DeltaReconstructionError(f"upsert_empty_body:{slug}")
            if re.search(r"<!--\s*PAGE:", op.body, re.I):
                raise DeltaReconstructionError(f"embedded_page_marker:{slug}")
            cleaned = _clean_page_body(op.body)
            existing = by_slug.get(slug)
            if existing is not None:
                if cleaned != existing.body:
                    existing.body = cleaned
                    existing.dirty = True
                if slug not in _CORE_PAGES and mode == "edit" and valid_folder is not None:
                    if existing.folder != valid_folder:
                        existing.folder = valid_folder
                        existing.dirty = True
            else:
                new_page = _V2Page(
                    slug=slug,
                    folder=None if slug in _CORE_PAGES else (valid_folder or "notes"),
                    updated=None,
                    owner=False,
                    body=cleaned,
                    dirty=True,
                )
                pages.append(new_page)
                by_slug[slug] = new_page

        elif op.op == "remove":
            existing = by_slug.get(slug)
            if existing is None:
                continue
            if slug in _CORE_PAGES:
                existing.body = _CORE_TITLES[slug]
                existing.dirty = True
            else:
                pages = [p for p in pages if p.slug != slug]
                by_slug.pop(slug, None)

        elif op.op == "move":
            if slug in _CORE_PAGES:
                raise DeltaReconstructionError(f"cannot_move_core_page:{slug}")
            target_slug = (op.target_slug or "").strip().lower()
            if (
                not _SLUG_RE.fullmatch(target_slug)
                or target_slug == slug
                or target_slug in _CORE_PAGES
            ):
                raise DeltaReconstructionError(f"invalid_move_target:{target_slug}")
            if (
                target_slug in by_slug
                or target_slug in touched_slugs
                or target_slug in move_destinations
            ):
                raise DeltaReconstructionError(f"move_target_collision:{target_slug}")
            source = by_slug.get(slug)
            if source is None:
                raise DeltaReconstructionError(f"move_source_missing:{slug}")
            if op.body and re.search(r"<!--\s*PAGE:", op.body, re.I):
                raise DeltaReconstructionError(f"embedded_page_marker:{target_slug}")
            moved_body = _clean_page_body(op.body) if (op.body and op.body.strip()) else source.body
            dest = _V2Page(
                slug=target_slug,
                folder=valid_folder or source.folder or "notes",
                updated=None,
                owner=source.owner,
                body=moved_body,
                dirty=True,
            )
            move_destinations.add(target_slug)
            pages = [dest if p.slug == slug else p for p in pages]
            by_slug.pop(slug, None)
            by_slug[target_slug] = dest

    if len(pages) > _MAX_V2_PAGES:
        raise DeltaReconstructionError("too_many_pages")

    rebuilt = _serialize_v2_pages(pages, base_markdown=current_markdown)
    if len(rebuilt) > MAX_MEMORY_CHARS:
        raise DeltaReconstructionError("rebuilt_too_large")
    # Contract reparse proof before returning reconstructed whole document.
    reparsed = _parse_v2_pages(rebuilt)
    if not reparsed or not set(_CORE_PAGES).issubset({p.slug for p in reparsed}):
        raise DeltaReconstructionError("rebuilt_unparseable")
    return rebuilt


async def rewrite_chat_memory(
    body: RewriteMemoryRequest,
    *,
    model: Any = None,
    delta_mode: bool | None = None,
):
    manifest = ManifestLoader.load(
        str(Path(__file__).parents[1] / "agents/chat_memory_manager/agent.yaml")
    )
    incoming_chars = sum(len(m.content) for m in body.messages)
    # Use model-boundary delta mode whenever the incremental batch is smaller than ~45% of
    # the existing document (or <= 2,500 chars). Dense bulk merges replacing most of a small
    # base document use full consolidation to avoid cross-page omissions under low thinking.
    delta_beneficial = incoming_chars <= max(2_500, int(len(body.current_markdown) * 0.45))
    use_delta = (
        body.format == "v2"
        and body.mode in ("chat", "edit", "import")
        and is_valid_v2_base(body.current_markdown)
        and (delta_mode is True or (delta_mode is None and delta_beneficial))
    )

    if use_delta:
        delta_agent = build_single_turn_agent(
            manifest, output_schema=_DeltaPagedMemoryModelSchema, model=model
        )
        delta_payload: dict[str, Any] = {
            "current_markdown": body.current_markdown,
            "new_messages": [m.model_dump() for m in body.messages],
            "target_tokens": min(body.max_tokens, 16_000),
            "format": "v2",
            "mode": body.mode,
            "delta_mode": True,
        }
        raw_delta = await run_single_turn(
            delta_agent,
            user_id=body.user_id,
            consent_token="owner-chat-memory-preparation",  # noqa: S106 - not an access credential
            prompt_parts=json.dumps(delta_payload, ensure_ascii=False),
            timeout_seconds=90,
        )
        owner_texts = [m.content for m in body.messages if m.role == "user"]
        raw_delta_dict = raw_delta.model_dump() if isinstance(raw_delta, BaseModel) else raw_delta
        try:
            validated_delta = DeltaPagedMemoryOutput.model_validate(raw_delta_dict)
            pending_conflicts: list[MemoryPendingConflict] = []
            pending_overflow: list[int] = []
            rebuilt = apply_v2_page_deltas(
                body.current_markdown,
                validated_delta,
                mode=body.mode,
                owner_messages=owner_texts,
                skip_unauthorized=True,
                pending_conflicts_out=pending_conflicts,
                pending_overflow_out=pending_overflow,
            )
            response = RewritePagedMemoryResponse(
                markdown=rebuilt,
                owner_requests=validated_delta.owner_requests,
                pending_conflicts=pending_conflicts,
                pending_overflow_count=sum(pending_overflow),
            )
            response._delta_applied = True
            response._model_output_chars = len(
                json.dumps(
                    validated_delta.model_dump(exclude_defaults=True),
                    ensure_ascii=False,
                )
            )
            response._delta_ops_count = len(validated_delta.page_ops)
            return response
        except UnauthorizedDeltaOperationError:
            # Never silently report no-op success (which would advance the checkpoint) and
            # never fall through to an unrestricted full rewrite when all ops were refused.
            logger.warning("chat_memory_manager.unauthorized_delta_blocked")
            raise
        except DeltaReconstructionError as exc:
            logger.warning("chat_memory_manager.delta_fallback reason=%s", exc.reason_code)
            # Fall through cleanly to full-document rewrite once on structural mismatch.
        except ValueError:
            # Never log raw Pydantic ValidationError strings (may echo user input excerpts).
            logger.warning("chat_memory_manager.delta_fallback reason=schema_validation_error")

    schema = RewritePagedMemoryResponse if body.format == "v2" else RewriteMemoryResponse
    agent = build_single_turn_agent(manifest, output_schema=schema, model=model)
    payload: dict[str, Any] = {
        "current_markdown": body.current_markdown,
        "new_messages": [m.model_dump() for m in body.messages],
        "target_tokens": min(body.max_tokens, 16_000),
    }
    if body.format == "v2":
        payload["format"] = "v2"
        payload["mode"] = body.mode
    result = await run_single_turn(
        agent,
        user_id=body.user_id,
        consent_token="owner-chat-memory-preparation",  # noqa: S106 - not an access credential
        prompt_parts=json.dumps(payload, ensure_ascii=False),
        timeout_seconds=90,
    )
    validated = schema.model_validate(result)
    if isinstance(validated, RewritePagedMemoryResponse):
        if body.mode in ("chat", "edit") and is_valid_v2_base(body.current_markdown):
            owner_texts = [m.content for m in body.messages if m.role == "user"]
            _validate_full_rewrite_authority(
                body.current_markdown,
                validated.markdown,
                mode=body.mode,
                owner_messages=owner_texts,
                owner_requests=validated.owner_requests,
            )
        validated._model_output_chars = len(json.dumps(validated.model_dump(), ensure_ascii=False))
    return validated
