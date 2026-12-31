# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Personal Wiki lookup over the owner's one ``memory.md``, in typed chat, voice and scheduled tasks.

A short memory is put in the turn whole. In a long one the model gets the core pages and one
line for each topic page (``memory_for_turn``), and reads the rest with these tools. Pages,
page ids and fact ids are worked out from the text on every call. Nothing is indexed or
stored, so there is no second copy to forget from. The app derives the same fact ids
(``lib/pkm/memory-v3.ts``).
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
import os
import re
import unicodedata
from collections.abc import Callable, Iterable, Mapping
from typing import Any

from google.adk.tools.tool_context import ToolContext

from hushh_mcp.one_adk.memory_telemetry import measure_memory_operation
from hushh_mcp.one_adk.request_secrets import resolve_request_secret
from hushh_mcp.one_adk.state_keys import STATE_USER_ID
from hushh_mcp.one_adk.wiki_recall_tools import (
    WIKI_FUNCTION_DESCRIPTIONS,
    _envelope,
    execute_pod_wiki_tool,
)
from hushh_mcp.services.wiki_memory.contracts import WikiRefused

logger = logging.getLogger(__name__)

_MARKER_RE = re.compile(r"^<!--\s*PAGE:\s*(.+?)\s*-->\s*$")
_MARKER_LINE_RE = re.compile(r"(?m)^<!--[ \t]*PAGE:")
_BULLET_RE = re.compile(r"^\s*[-*+]\s+(\S.*)$")
_LINK_RE = re.compile(r"\[\[([a-z0-9][a-z0-9-]{0,63})\]\]")
_STATE_PKM_CONTEXT = "hussh:pkm_context"

CORE_PAGES = ("memory", "identity", "soul", "style")
#: Hard-private folders always withheld from default prompts and Feed.
HARD_PRIVATE_MEMORY_FOLDERS = frozenset(
    {"health", "financial", "relationships", "career", "identity"}
)
#: Folders withheld fail-closed by default (including `notes`, unless explicitly labeled `standard`).
PRIVATE_MEMORY_FOLDERS = HARD_PRIVATE_MEMORY_FOLDERS | frozenset({"notes"})
#: Exact standalone app turn-context headers (never matching arbitrary text inside a page).
_STRICT_AFTER_MEMORY = re.compile(
    r"(?m)^(?:Recent activity in One today(?:\s*\([^)\r\n]*\):?)?|"
    r"LIVE MIRROR FACTS v1(?:\s*\([^)\r\n]*\))?|"
    r"RECENT UNCONSOLIDATED CHAT TURNS|"
    r"# email_memory\.md)[ \t]*\r?$"
)
#: Deterministic structural markers for sensitive non-credential personal facts.
_SENSITIVE_LINE_PATTERNS: tuple[re.Pattern[str], ...] = (
    # Medical / health history, conditions, medications, allergies
    re.compile(
        r"\b(?:osteoarthritis|stent|bypass|blood\s+thinner|aspirin|cardiolog\w*|"
        r"heart\s+disease|kidney\s+safety|renal|allerg(?:y|ies|ic)|prescription|"
        r"diagnosis|diagnosed|surgery|medication|dosage|blood\s+pressure|insulin|diabetes|"
        r"asthma|chemotherapy|biopsy)\b",
        re.I,
    ),
    # Compensation, equity, deposits, financial spend, banking
    re.compile(
        r"(?:\$\s?\d[\d,]*(?:\.\d{1,2})?(?:\s*[kmb])?|\b(?:salary|annual\s+salary|"
        r"base\s+pay|compensation|equity|vesting|stipend|security\s+deposit|"
        r"billing\s+spend|net\s+worth|bank\s+account|routing\s+number|tax\s+return|"
        r"gross/net\s+spend\w*|cloud\s+spend|infrastructure\s+spend\w*)\b|"
        r"\b\d+(?:\.\d+)?%\s*equity\b)",
        re.I,
    ),
    # Immigration, visa, work authorization, DSO / SEVP
    re.compile(
        r"\b(?:f-?1\b|stem\s+opt|opt\s+ead|sevp|i-?983|h-?1b|o-?1\b|eb-?1a|"
        r"green\s+card|e-?verify|dso\b|visa\s+status|biometrics|unemployment\s+days|"
        r"immigration)\b",
        re.I,
    ),
    # Precise home unit or street address
    re.compile(
        r"(?:\b(?:unit|apt|apartment|suite)\s*#?\s*[a-z0-9-]*\d+[a-z0-9-]*\b|"
        r"\b\d{1,5}\s+[a-z0-9.'-]+\s+(?:lane|ln|street|st|avenue|ave|road|rd|"
        r"boulevard|blvd|drive|dr|court|ct|way|place|pl|parkway|pkwy)\b)",
        re.I,
    ),
    # Direct personal/work email addresses or US phone numbers
    re.compile(
        r"(?:\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}\b|"
        r"\b(?:\+1[-.\s]?)?\(?\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}\b)",
        re.I,
    ),
)
#: About 4,000 tokens. A non-private memory up to this size is given whole.
WHOLE_MEMORY_MAX_CHARS = 16_000
_LINE_SUMMARY_CHARS = 160
_OVERVIEW_NOTE = "Pages not shown in full:"
_PRIVATE_CORE_REDACTION = (
    "- [Private detail held in memory; open with search_wiki or read_wiki_page when relevant]"
)
_PRIVATE_CATEGORY_LABELS: dict[str, str] = {
    "health": "Health record",
    "financial": "Financial record",
    "relationships": "Personal & family record",
    "career": "Career record",
    "identity": "Personal identity & contact record",
}


def _private_category_label(folder: str) -> str:
    """Neutral category label that never leaks a private page's custom title or summary."""
    return _PRIVATE_CATEGORY_LABELS.get(folder.strip().lower(), "Private note")


_REAL_PAGE_MARKER_LINE_RE = re.compile(
    r"^<!--\s*PAGE:\s*[a-z0-9-]+(?:\s*\|[^>\r\n]*)?\s*-->[ \t]*$",
    re.I,
)
_MALFORMED_PAGE_BOUNDARY_RE = re.compile(r"(?m)^[ \t]*<!--[ \t]*page[ \t]*:", re.I)
_STRUCTURAL_CORE_HEADING_RE = re.compile(
    r"^(?:#\s+(?:memory|identity|soul|style)(?:\.md)?|"
    r"##\s+(?:Facts|Preferences|Commitments|Owner Profile|Context & Work|"
    r"Current Goals|Persona|Operating Principles|Voice & Pacing|Formatting & Punctuation))$",
    re.I,
)


def is_sensitive_memory_line(line: str) -> bool:
    """True when a line carries sensitive non-credential personal details
    (including custom headings, HTML comments, and indented/lowercase fake page markers)."""
    text = line.strip()
    if not text or _STRUCTURAL_CORE_HEADING_RE.match(text):
        return False
    return any(pattern.search(text) for pattern in _SENSITIVE_LINE_PATTERNS)


def page_is_private(
    page: Mapping[str, Any],
    page_sensitivity: Mapping[str, str] | None = None,
) -> bool:
    """Fail-closed privacy gate for non-core wiki pages (strict allowlist for 'standard')."""
    slug = str(page.get("slug") or "").strip().lower()
    if slug in CORE_PAGES:
        return False
    folder = str(page.get("folder") or "").strip().lower()
    if folder in HARD_PRIVATE_MEMORY_FOLDERS:
        return True
    if page.get("ambiguous_meta"):
        return True
    body = str(page.get("body") or "")
    if any(is_sensitive_memory_line(line) for line in body.splitlines()):
        return True
    if page_sensitivity is not None:
        page_id = str(page.get("page_id") or "").strip().lower()
        labels = [
            str(val).strip().lower() if isinstance(val, str) else ""
            for k, val in page_sensitivity.items()
            if isinstance(k, str) and k.strip().lower() in (page_id, slug) and val is not None
        ]
        # Strict allowlist & private-wins across aliases: missing, empty, or any non-"standard"
        # label (including uppercase 'PRIVATE' or unknown labels) fails closed to private.
        return not labels or any(label != "standard" for label in labels)
    # Without an explicit map, `notes` still fails closed to private.
    return folder in PRIVATE_MEMORY_FOLDERS


_HARD_PRIVATE_FOLDER_RANK = frozenset(HARD_PRIVATE_MEMORY_FOLDERS)
_VALID_MEMORY_FOLDERS = frozenset(
    {
        "preferences",
        "projects",
        "lifestyle",
        "education",
        "notes",
        "health",
        "financial",
        "relationships",
        "career",
        "identity",
    }
)
_MARKER_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def _folder_privacy_rank(folder: str | None) -> int:
    if not folder:
        return 0
    if folder in _HARD_PRIVATE_FOLDER_RANK:
        return 2
    if folder == "notes" or folder not in _VALID_MEMORY_FOLDERS:
        return 1
    return 0


def _canonical_marker_line(raw_line: str, slug: str) -> tuple[str, bool]:
    """Return a canonical marker line (stripping unknown metadata, duplicate keys, or invalid values) and whether it changed."""
    match = _MARKER_RE.match(raw_line.rstrip("\r\n"))
    if not match:
        return f"<!-- PAGE: {slug} -->\n", True
    parts = [part.strip() for part in match.group(1).split("|") if part.strip()]
    seen_keys: set[str] = set()
    folder: str | None = None
    updated: str | None = None
    owner = False
    dirty = False
    for token in parts[1:]:
        low = token.lower()
        if low == "owner":
            if "owner" in seen_keys:
                dirty = True
            seen_keys.add("owner")
            owner = True
            continue
        if ":" not in token:
            dirty = True
            continue
        k, v = (x.strip() for x in token.split(":", 1))
        kl = k.lower()
        if kl == "folder":
            cand = v.lower()
            if slug in CORE_PAGES or "folder" in seen_keys or cand not in _VALID_MEMORY_FOLDERS:
                dirty = True
            seen_keys.add("folder")
            eff = cand if cand in _VALID_MEMORY_FOLDERS else "notes"
            if slug not in CORE_PAGES and (
                folder is None or _folder_privacy_rank(eff) > _folder_privacy_rank(folder)
            ):
                folder = eff
        elif kl == "updated" and _MARKER_DATE_RE.fullmatch(v):
            if "updated" in seen_keys:
                dirty = True
            seen_keys.add("updated")
            updated = v
        else:
            dirty = True
    if not dirty:
        return raw_line, False
    out_parts = [slug]
    if slug not in CORE_PAGES:
        out_parts.append(f"folder: {folder or 'notes'}")
    if updated:
        out_parts.append(f"updated: {updated}")
    if owner:
        out_parts.append("owner")
    eol = "\r\n" if raw_line.endswith("\r\n") else ("\n" if raw_line.endswith("\n") else "")
    return f"<!-- PAGE: {' | '.join(out_parts)} -->{eol}", True


def _strip_malformed_boundary_tail(section: str) -> tuple[str, bool]:
    """Quarantine any indented or lowercase malformed `<!-- page:` boundary inside a section body
    so hidden private pages can never spill into the preceding page's context or Feed."""
    lines = section.splitlines(keepends=True)
    for idx in range(1, len(lines)):
        if _MALFORMED_PAGE_BOUNDARY_RE.match(lines[idx]):
            return "".join(lines[:idx]), True
    return section, False


def _sanitize_core_section_for_turn(section: str, slug: str) -> tuple[str, bool]:
    """Withhold sensitive lines, unrecognized marker metadata, and malformed embedded page boundaries on core pages."""
    section, truncated = _strip_malformed_boundary_tail(section)
    lines = section.splitlines(keepends=True)
    kept: list[str] = []
    redacted = truncated
    placeholder_emitted = False
    for idx, line in enumerate(lines):
        # Canonicalize line 0 so unrecognized marker fields (e.g., `note: Medication ...` or invalid `updated:`) never leak.
        if idx == 0 and _REAL_PAGE_MARKER_LINE_RE.match(line.rstrip("\r\n")):
            canon_line, changed = _canonical_marker_line(line, slug)
            kept.append(canon_line)
            if changed:
                redacted = True
            continue
        if slug in {"memory", "identity"} and is_sensitive_memory_line(line):
            redacted = True
            if not placeholder_emitted:
                kept.append(_PRIVATE_CORE_REDACTION + "\n")
                placeholder_emitted = True
            continue
        kept.append(line)
    return ("".join(kept) if redacted else section), redacted


def _is_word(ch: str) -> bool:
    return bool(ch) and unicodedata.category(ch)[0] in "LMN"


def _sign(ch: str, before: str, after: str, only_star: bool) -> str:
    """A symbol that can change what a fact says, or a space. ``factKeyOf`` has the same rules."""
    category = unicodedata.category(ch)
    if category == "Pd" or ch == "\u2212":  # A minus, or a grade: "-5" and "A-", not "well-known".
        signed = after.isdecimal() if not _is_word(before) else not _is_word(after)
        return "-" if signed else " "
    if ch in "%\u2030" or (category in {"Sc", "Sm", "So"} and ch not in "|~"):
        return ch
    if ch == "#" and (_is_word(before) or _is_word(after)):
        return ch
    if ch == "*" and only_star and _is_word(before):  # "A*". Two or more are bold or italic.
        return ch
    if ch in ".,:/'" and before.isdecimal() and after.isdecimal():  # 9.5 is not 9-5.
        return ch
    return " "


def _signed(text: str) -> list[str]:
    folded = unicodedata.normalize("NFKC", text).lower()
    only_star = folded.count("*") == 1
    around = f" {folded} "
    return [
        ch if _is_word(ch) else _sign(ch, around[at], around[at + 2], only_star)
        for at, ch in enumerate(folded)
    ]


def _fact_key(text: str, *, signs: bool = True) -> str:
    """Case, spacing and ordinary punctuation never make a second fact. A meaningful symbol does."""
    folded = unicodedata.normalize("NFKC", text).lower()
    plain = " ".join("".join(ch if _is_word(ch) else " " for ch in folded).split())
    if not signs or not plain:
        return plain
    kept = (ch if _is_word(ch) or ch in ".,:/'" else f" {ch} " for ch in _signed(text))
    return " ".join("".join(kept).split())


def symbol_words(text: str) -> set[str]:
    """Each word together with a symbol that changes it: "a+", "c#", "$900", ">20"."""
    found = set()
    for line in text.splitlines():
        if all(ch.isalnum() or ch.isspace() for ch in line):
            continue
        words = "".join(_signed(line)).split()
        for at, word in enumerate(words):
            if any(map(_is_word, word)):
                if not all(map(_is_word, word)):
                    found.add(word)
            elif at + 1 < len(words):  # A symbol that stands alone belongs to the next word.
                found.add(word + words[at + 1])
            elif at:
                found.add(words[at - 1] + word)
    return found


def _short_hash(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:16]


def memory_page_id(slug: str) -> str:
    return f"wpg_{_short_hash(f'memory_page|{slug}')}"


def memory_claim_id(statement: str) -> str:
    return f"wcl_{_short_hash(f'memory_claim|{_fact_key(statement)}')}"


def current_claim_ids(statements: Iterable[str]) -> dict[str, str]:
    """Each id a saved fact is known by, to its id today.

    Ids once ignored symbols, and an older app still sends those. An old id that could
    mean more than one saved fact is left out, so a date or file is never given to the wrong one.
    """
    ids: dict[str, str] = {}
    older: dict[str, set[str]] = {}
    for statement in statements:
        claim_id = memory_claim_id(statement)
        ids[claim_id] = claim_id
        old = f"wcl_{_short_hash(f'memory_claim|{_fact_key(statement, signs=False)}')}"
        older.setdefault(old, set()).add(claim_id)
    return {old: next(iter(now)) for old, now in older.items() if len(now) == 1} | ids


def accepts_pending_page(markdown: str) -> bool:
    """A page the owner took over is never a destination for automation."""
    for line in markdown.splitlines():
        if marker := _MARKER_RE.match(line):
            slug, *fields = (part.strip().lower() for part in marker.group(1).split("|"))
            if slug == "pod-updates":
                folders = [f.partition(":")[2].strip() for f in fields if f.startswith("folder:")]
                return folders == ["notes"] and not any(
                    f == "owner" or f.startswith("owner:") for f in fields
                )
    return True


def with_pending_facts(markdown: str, facts: Iterable[str]) -> str:
    """Project reviewed additions without replacing an existing owner page."""
    if not accepts_pending_page(markdown):
        return markdown
    seen = {
        memory_claim_id(match.group(1))
        for line in markdown.splitlines()
        if (match := _BULLET_RE.match(line))
    }
    bullets = "".join(f"- {fact}\n" for fact in facts if memory_claim_id(fact) not in seen)
    if not bullets:
        return markdown
    offset = 0
    on_updates = False
    for line in markdown.splitlines(keepends=True):
        if marker := _MARKER_RE.match(line):
            if on_updates:
                return markdown[:offset] + bullets + "\n" + markdown[offset:]
            on_updates = marker.group(1).split("|", 1)[0].strip().lower() == "pod-updates"
        offset += len(line)
    heading = "" if on_updates else "<!-- PAGE: pod-updates | folder: notes -->\n# Pod updates\n"
    return markdown + "\n\n" + heading + bullets


def _page(meta: list[str], lines: list[str]) -> dict[str, Any]:
    slug = meta[0].strip().lower()
    values: dict[str, str] = {}
    seen_keys: set[str] = set()
    ambiguous_meta = False
    best_folder: str | None = None
    for part in meta[1:]:
        token = part.strip()
        if not token:
            continue
        low = token.lower()
        if low == "owner":
            if "owner" in seen_keys:
                ambiguous_meta = True
            seen_keys.add("owner")
            continue
        if ":" not in token:
            ambiguous_meta = True
            continue
        key, val = (x.strip() for x in token.split(":", 1))
        kl = key.lower()
        if kl == "folder":
            cand = val.lower()
            if slug in CORE_PAGES or "folder" in seen_keys or cand not in _VALID_MEMORY_FOLDERS:
                ambiguous_meta = True
            seen_keys.add("folder")
            eff = cand if cand in _VALID_MEMORY_FOLDERS else "notes"
            if best_folder is None or _folder_privacy_rank(eff) > _folder_privacy_rank(best_folder):
                best_folder = eff
            values["folder"] = best_folder
        elif kl == "updated":
            if "updated" in seen_keys or not _MARKER_DATE_RE.fullmatch(val):
                ambiguous_meta = True
            seen_keys.add("updated")
            if _MARKER_DATE_RE.fullmatch(val):
                values["updated"] = val
        else:
            ambiguous_meta = True
    body = "\n".join(lines).strip()
    updated = values.get("updated", "")
    heading = next((line[2:].strip() for line in lines if line.startswith("# ")), slug)
    claims: dict[str, dict[str, Any]] = {}
    for line in lines:
        if (match := _BULLET_RE.match(line)) and _fact_key(match.group(1)):
            statement = match.group(1).strip()
            claims.setdefault(
                memory_claim_id(statement),
                {
                    "claim_id": memory_claim_id(statement),
                    "statement": statement,
                    "status": "active",
                    "observed_at": updated,
                },
            )
    text = (line.strip() for line in lines if line.strip() and not line.lstrip().startswith("#"))
    return {
        "page_id": memory_page_id(slug),
        "slug": slug,
        "revision": 1,
        "title": heading[:120],
        "folder": values.get("folder") or ("root" if slug in CORE_PAGES else "notes"),
        "ambiguous_meta": ambiguous_meta,
        "status_as_of": updated,
        "tldr": re.sub(r"^[-*+]\s+", "", next(text, ""))[:280],
        "body": body,
        "claims": list(claims.values()),
        "links": sorted(set(_LINK_RE.findall(body)) - {slug}),
        "source_ids": [],
    }


class MemoryDocumentPages:
    """The pages of one ``memory.md``, in the shape the Personal Wiki tools read."""

    def __init__(
        self,
        markdown: str,
        uploads: Iterable[dict[str, Any]] = (),
        first_saved: Mapping[str, str] | None = None,
    ) -> None:
        self._uploads = tuple(uploads)
        sections: list[tuple[list[str], list[str]]] = []
        quarantined = False
        for line in markdown.replace("\r\n", "\n").split("\n"):
            if match := _MARKER_RE.match(line):
                sections.append((match.group(1).split("|"), []))
                quarantined = False
            elif sections:
                # Quarantine indented/lowercase malformed page markers so hidden private content
                # cannot spill into the preceding page's body (e.g. `feed` -> `  <!-- PAGE: clinic ...`).
                if _MALFORMED_PAGE_BOUNDARY_RE.match(line):
                    quarantined = True
                    continue
                if not quarantined:
                    sections[-1][1].append(line)
        pages = [_page(meta, lines) for meta, lines in sections]
        by_slug = {page["slug"]: page["page_id"] for page in pages}
        for page in pages:
            # The page's date moves with any edit to the page, so it is only the fallback.
            for claim in page["claims"]:
                claim["observed_at"] = (first_saved or {}).get(
                    claim["claim_id"], claim["observed_at"]
                )
            page["links"] = [
                {"target_page_id": by_slug[slug], "relation": "relates_to"}
                for slug in page["links"]
                if slug in by_slug
            ]
        self._pages = {page["page_id"]: page for page in pages}

    @property
    def pages(self) -> list[dict[str, Any]]:
        return list(self._pages.values())

    async def list_tombstones(self) -> list[dict[str, Any]]:
        """A forgotten fact is not in the document at all, so there is nothing to hide."""
        return []

    async def search(
        self, query: str, *, limit: int = 10, folder: str | None = None
    ) -> list[dict[str, Any]]:
        from hushh_mcp.services.pod_memory_document import _extract_all_tokens, _meaningful_tokens

        wanted = set(_meaningful_tokens(query))
        hits = []
        for page in self._pages.values():
            if folder is not None and page["folder"] != folder:
                continue
            title = f"{page['slug'].replace('-', ' ')} {page['title']}"
            in_title = wanted & _extract_all_tokens(title)
            found = wanted & _extract_all_tokens(page["body"]) | in_title
            if not found:
                continue
            lines = [line.strip() for line in page["body"].split("\n") if line.strip()]
            snippet = max(lines, key=lambda line: len(wanted & _extract_all_tokens(line)))
            hits.append(
                {
                    **{
                        key: page[key]
                        for key in ("page_id", "revision", "title", "folder", "status_as_of")
                    },
                    "score": len(found) + len(in_title),
                    "matched_terms": sorted(found),
                    "snippet": snippet[:400],
                }
            )
        return sorted(hits, key=lambda hit: (-hit["score"], hit["title"]))[:limit]

    async def read_page(
        self, page_id: str, *, revision: int | None = None, require_settled: bool = False
    ) -> dict[str, Any]:
        page = self._pages.get(page_id)
        if page is None or revision not in (None, 1):
            raise WikiRefused("WIKI_NOT_FOUND", 404)
        return dict(page)

    async def trace_claim(self, claim_id: str, *, as_of_date: str | None = None) -> dict[str, Any]:
        for page in self._pages.values():
            for claim in page["claims"]:
                if claim["claim_id"] == claim_id:
                    return {
                        "status": "ok",
                        "claim": claim,
                        "page_id": page["page_id"],
                        "title": page["title"],
                        # Where an uploaded file taught One this. Absent for anything else.
                        "sources": [
                            {
                                "kind": "uploaded_document",
                                "name": upload["name"],
                                "compiled_at": upload["compiled_at"],
                            }
                            for upload in self._uploads
                            if claim_id in upload["fact_ids"]
                        ],
                    }
        return {"status": "absent", "claim_id": claim_id}


def memory_for_turn(
    text: str,
    *,
    only_memory: bool = False,
    page_sensitivity: Mapping[str, str] | None = None,
    memory_end: int | None = None,
    already_filtered: bool = False,
) -> str:
    """What the model sees of ``text``, a paged memory with optional turn context after it.

    Private topic pages are withheld before the short-vs-long branch and surfaced only as
    a neutral category label (zero custom title, zero body, zero summary) until opened
    with ``read_wiki_page``. Never trusts embedded overview/excerpt strings inside untrusted
    page content to stop filtering.
    """
    if already_filtered:
        return text
    starts = [
        match.start() for match in re.finditer(r"(?m)^<!--[ \t]*PAGE:[^\r\n]*-->[ \t]*\r?$", text)
    ]
    if not starts:
        if _MALFORMED_PAGE_BOUNDARY_RE.search(text):
            return "Private memory withheld because the paged document markers are malformed."
        return text

    if memory_end is not None:
        candidate_end = max(starts[0], min(memory_end, len(text)))
        if _MARKER_LINE_RE.search(text[candidate_end:]):
            end = len(text)
            has_known_end = True
        else:
            end = candidate_end
            has_known_end = True
    elif only_memory:
        end = len(text)
        has_known_end = True
    else:
        after_match = _STRICT_AFTER_MEMORY.search(text, starts[-1])
        if after_match is not None:
            end = after_match.start()
            has_known_end = True
        else:
            end = len(text)
            has_known_end = False

    # Never infer an end-of-memory boundary from untrusted text inside a private last page
    # when no explicit trusted memory_end offset was supplied (fail closed).
    if not only_memory and memory_end is None and has_known_end:
        last_page_raw = text[starts[-1] : len(text)]
        last_page = next(iter(MemoryDocumentPages(last_page_raw).pages), None)
        if last_page is not None and page_is_private(last_page, page_sensitivity):
            end = len(text)
            has_known_end = False

    is_long = (end - starts[0]) > WHOLE_MEMORY_MAX_CHARS

    raw_preamble = text[: starts[0]]
    preamble_unsafe = bool(raw_preamble.strip()) and (
        bool(re.search(r"<!--\s*page\s*:", raw_preamble, re.I))
        or any(is_sensitive_memory_line(line) for line in raw_preamble.splitlines())
    )
    kept: list[str] = ["" if preamble_unsafe else raw_preamble]
    listed: list[str] = []
    withheld_private = preamble_unsafe
    core_redacted = preamble_unsafe

    for start, stop in zip(starts, [*starts[1:], end], strict=True):
        section = text[start:stop]
        page = next(iter(MemoryDocumentPages(section).pages), None)
        if page is None:
            kept.append(section)
            continue
        if page["slug"] in CORE_PAGES:
            cleaned, did_redact = _sanitize_core_section_for_turn(section, page["slug"])
            core_redacted = core_redacted or did_redact
            kept.append(cleaned)
            continue
        if page_is_private(page, page_sensitivity):
            withheld_private = True
            category = _private_category_label(page["folder"])
            listed.append(f"- {category} (private, open when needed) page_id={page['page_id']}")
            continue
        ends_unknown = stop == end and not has_known_end and not only_memory
        if not is_long or ends_unknown:
            safe_section, did_trunc = _strip_malformed_boundary_tail(section)
            if did_trunc:
                withheld_private = True
                core_redacted = True
            kept.append(safe_section)
            continue
        about = ", ".join(filter(None, (page["folder"], page["status_as_of"])))
        listed.append(
            f"- {page['title']} ({about}) page_id={page['page_id']}: "
            f"{page['tldr'][:_LINE_SUMMARY_CHARS]}"
        )

    if not listed and not core_redacted:
        return text
    if not listed:
        return "".join(kept) + text[end:]
    private_notice = (
        " Private pages are withheld by default; open one with read_wiki_page only when "
        "relevant, and never send private page contents to outbound tools such as web search "
        "without explicit owner permission."
        if withheld_private or core_redacted
        else ""
    )
    overview = (
        f"{_OVERVIEW_NOTE} the owner's memory has more. Before saying something is not saved, "
        f"use search_wiki, or read_wiki_page with the page_id.{private_notice}\n"
        + "\n".join(listed)
    )
    return "".join(kept).rstrip() + f"\n\n{overview}\n\n" + text[end:]


def _supplied_memory(tool_context: ToolContext) -> str:
    """The whole memory the app sent with this turn, or "" when it sent none or only part."""
    from hushh_mcp.one_adk.core_files_tools import _AFTER_MEMORY
    from hushh_mcp.services.pod_memory_document import EXCERPT_NOTE

    text = resolve_request_secret(tool_context.state.get(_STATE_PKM_CONTEXT))
    if not isinstance(text, str) or not _MARKER_LINE_RE.search(text):
        return ""
    if EXCERPT_NOTE in text or _OVERVIEW_NOTE in text:
        return ""
    after = _AFTER_MEMORY.search(text)
    return text[: after.start()] if after else text


def _without_forgotten(supplied: str, stored: str, forgotten: Callable[[str], bool]) -> str:
    """The turn's text without what the owner removed after it was sent.

    A line goes only when the saved copy no longer has it and it matches a recorded removal.
    The first alone would hide a fact saved a moment ago, the second one that only looks alike.
    """
    kept = {_fact_key(line) for line in stored.split("\n")}
    return "\n".join(
        line
        for line in supplied.split("\n")
        if not (key := _fact_key(line))
        or key in kept
        or line.lstrip().startswith(("#", "<!--"))
        or not forgotten(line)
    )


@measure_memory_operation("wiki_recall")
async def _look_up(name: str, args: dict[str, Any], tool_context: ToolContext) -> dict[str, Any]:
    from hushh_mcp.services.pod_memory_document import (
        get_cached_deletion_fence,
        load_memory_deletion_fence,
        read_memory_document,
    )
    from hushh_mcp.services.pod_memory_service import _resolve_log

    owner = str(tool_context.state.get(STATE_USER_ID) or "").strip()
    if not owner:
        return _envelope("unavailable", code="vault_required")
    scheduled = tool_context.state.get("temp:one_execution_surface") == "scheduled_task"
    supplied = "" if scheduled else _supplied_memory(tool_context)
    hushh_id = (os.getenv("HUSSH_ID") or "").strip()
    try:
        # Read again on each call, so a fact forgotten during the conversation is gone from it.
        # It also has what the turn's text cannot say: first-saved days and uploaded file names.
        document = await read_memory_document(
            await asyncio.to_thread(_resolve_log),
            hushh_id=hushh_id,
            owner_user_id=owner,
            background=scheduled,
        )
    except Exception as exc:  # noqa: BLE001 - verify current deletion fence before serving supplied text
        logger.warning("memory_pages.unavailable kind=%s", type(exc).__name__)
        if supplied:
            try:
                fence = await load_memory_deletion_fence(
                    await asyncio.to_thread(_resolve_log),
                    hushh_id=hushh_id,
                    owner_user_id=owner,
                    force=True,
                )
            except Exception:  # noqa: BLE001 - fail closed when deletion fence cannot be verified
                return _envelope("unavailable", code="memory_fence_unreadable")
            if fence.unreadable:
                return _envelope("unavailable", code="memory_fence_unreadable")
            filtered_supplied = (
                await asyncio.to_thread(
                    lambda: "\n".join(
                        line
                        for line in supplied.split("\n")
                        if line.lstrip().startswith(("#", "<!--")) or not fence.matches_text(line)
                    )
                )
                if fence.entries
                else supplied
            )
            return await execute_pod_wiki_tool(MemoryDocumentPages(filtered_supplied), name, args)
        return _envelope("unavailable", code="memory_unavailable")
    stored = document.markdown if document else None
    text = supplied or stored
    if not text:
        return _envelope("absent", code="memory_not_supplied")
    fence = get_cached_deletion_fence(owner_user_id=owner, hushh_id=hushh_id)
    if fence is not None and fence.unreadable:
        return _envelope("unavailable", code="memory_fence_unreadable")
    if supplied and stored is not None:
        if fence is not None and fence.entries:
            text = await asyncio.to_thread(_without_forgotten, supplied, stored, fence.matches_text)
    elif supplied and stored is None and fence is not None and fence.entries:
        # When the sealed copy was cleared (e.g., 422 secret clear), still enforce any
        # deletion fence entries recorded in earlier epochs before that clear.
        prior_entries = tuple(entry for entry in fence.entries if entry.epoch < fence.epoch)
        if prior_entries:
            from dataclasses import replace

            prior_fence = replace(fence, entries=prior_entries)
            text = await asyncio.to_thread(
                lambda: "\n".join(
                    line
                    for line in supplied.split("\n")
                    if line.lstrip().startswith(("#", "<!--")) or not prior_fence.matches_text(line)
                )
            )
    if supplied and document and document.pending_facts:
        text = with_pending_facts(text, document.pending_facts)
    known = (document.uploads, document.first_saved) if document else ()
    return await execute_pod_wiki_tool(MemoryDocumentPages(text, *known), name, args)


async def search_wiki(query: str, tool_context: ToolContext, limit: int = 5) -> dict[str, Any]:
    return await _look_up("search_wiki", {"query": query, "limit": limit}, tool_context)


async def read_wiki_page(page_id: str, tool_context: ToolContext) -> dict[str, Any]:
    return await _look_up("read_wiki_page", {"page_id": page_id}, tool_context)


async def trace_claim(claim_id: str, tool_context: ToolContext) -> dict[str, Any]:
    return await _look_up("trace_claim", {"claim_id": claim_id}, tool_context)


MEMORY_PAGE_TOOLS = (search_wiki, read_wiki_page, trace_claim)
for _tool in MEMORY_PAGE_TOOLS:
    _tool.__doc__ = WIKI_FUNCTION_DESCRIPTIONS[_tool.__name__]


def memory_page_tools() -> list[Any]:
    return list(MEMORY_PAGE_TOOLS)
