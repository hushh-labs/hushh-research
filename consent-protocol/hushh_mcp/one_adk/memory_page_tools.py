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
#: About 4,000 tokens. A memory up to this size is given whole, as before.
WHOLE_MEMORY_MAX_CHARS = 16_000
_LINE_SUMMARY_CHARS = 160
_OVERVIEW_NOTE = "Pages not shown in full:"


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
    fields = dict(part.split(":", 1) for part in meta[1:] if ":" in part)
    values = {key.strip().lower(): value.strip() for key, value in fields.items()}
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
        "folder": values.get("folder") or "root",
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
        for line in markdown.replace("\r\n", "\n").split("\n"):
            if match := _MARKER_RE.match(line):
                sections.append((match.group(1).split("|"), []))
            elif sections:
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


def memory_for_turn(text: str, *, only_memory: bool = False) -> str:
    """What the model sees of ``text``, a paged memory with any turn context after it.

    Long memories keep the core pages and list the topic pages by id. The last page is
    listed only when it is known where the memory ends, so turn context is never hidden.
    """
    from hushh_mcp.one_adk.core_files_tools import _AFTER_MEMORY
    from hushh_mcp.services.pod_memory_document import EXCERPT_NOTE

    if len(text) <= WHOLE_MEMORY_MAX_CHARS or EXCERPT_NOTE in text or _OVERVIEW_NOTE in text:
        return text
    starts = [match.start() for match in re.finditer(r"(?m)^<!--[ \t]*PAGE:[^\n]*-->[ \t]*$", text)]
    if not starts:
        return text
    tail = None if only_memory else _AFTER_MEMORY.search(text, starts[-1])
    end = tail.start() if tail else len(text)
    if end - starts[0] <= WHOLE_MEMORY_MAX_CHARS:
        return text
    kept, listed = [text[: starts[0]]], []
    for start, stop in zip(starts, [*starts[1:], end], strict=True):
        section = text[start:stop]
        page = next(iter(MemoryDocumentPages(section).pages), None)
        ends_unknown = stop == end and tail is None and not only_memory
        if page is None or page["slug"] in CORE_PAGES or ends_unknown:
            kept.append(section)
            continue
        about = ", ".join(filter(None, (page["folder"], page["status_as_of"])))
        listed.append(
            f"- {page['title']} ({about}) page_id={page['page_id']}: "
            f"{page['tldr'][:_LINE_SUMMARY_CHARS]}"
        )
    if not listed:
        return text
    overview = (
        f"{_OVERVIEW_NOTE} the owner's memory has more. Before saying something is not saved, "
        "use search_wiki, or read_wiki_page with the page_id.\n" + "\n".join(listed)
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
    except Exception as exc:  # noqa: BLE001 - the conversation continues without the lookup
        logger.warning("memory_pages.unavailable kind=%s", type(exc).__name__)
        if supplied:
            return await execute_pod_wiki_tool(MemoryDocumentPages(supplied), name, args)
        return _envelope("unavailable", code="memory_unavailable")
    stored = document.markdown if document else None
    text = supplied or stored
    if not text:
        return _envelope("absent", code="memory_not_supplied")
    # An empty copy proves nothing: the app also clears it when a save is refused.
    if supplied and stored:
        fence = get_cached_deletion_fence(owner_user_id=owner, hushh_id=hushh_id)
        if fence is not None and not fence.unreadable:
            text = await asyncio.to_thread(_without_forgotten, supplied, stored, fence.matches_text)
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
