# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Bound the active memory page of a Pod read without rewriting the device document."""

from __future__ import annotations

import logging
import re
from collections.abc import Callable
from contextlib import suppress

logger = logging.getLogger(__name__)
_MAX_TOKENS = 2_000
_MAX_PAGES = 31  # web MEMORY_V2_MAX_PAGES
_TOPIC = "more-facts"
_LINK = f"[[{_TOPIC}]]"


def _movable_blocks(lines: list[str]) -> list[tuple[int, int]]:
    """Keep continuations together. Preserve prose, fenced examples and headings in place."""
    blocks = []
    at = 0
    fence = ""
    while at < len(lines):
        line = lines[at]
        if fence:
            if re.fullmatch(r" {0,3}" + re.escape(fence) + fence[0] + r"*\s*", line):
                fence = ""
        elif delimiter := re.match(r"^ {0,3}(`{3,}|~{3,})", line):
            fence = delimiter[1]
        elif re.match(r"^[-*+]\s+\S", line):
            start = at
            while at + 1 < len(lines) and re.match(r"^[ \t]+\S", lines[at + 1]):
                if re.match(r"^ {1,3}(?:`{3,}|~{3,})", lines[at + 1]):
                    break
                at += 1
            blocks.append((start, at + 1))
        at += 1
    return [] if fence else blocks


def compact_memory_index(markdown: str, *, count_tokens: Callable[[str], int] | None = None) -> str:
    """Move complete older bullets to a linked notes page, retaining their exact claim text.

    The offline bound charges one unit per UTF-8 byte for byte-based tokenizers.
    A local model tokenizer, when supplied, measures each whole candidate including links.
    """
    from hushh_mcp.one_adk.memory_page_tools import _MARKER_RE
    from hushh_mcp.services.pod_memory_document import MAX_MEMORY_DOCUMENT_CHARS

    def fits(body: str) -> bool:
        count = count_tokens(body) if count_tokens else None
        if type(count) is not int or count <= 0:
            count = len(body.encode("utf-8"))
        return count <= _MAX_TOKENS

    lines = markdown.split("\n")
    pages: dict[str, tuple[int, list[str]]] = {}
    for at, line in enumerate(lines):
        if marker := _MARKER_RE.match(line):
            slug, *fields = [part.strip().lower() for part in marker[1].split("|")]
            if slug in pages:
                return markdown
            pages[slug] = at, fields
    if "memory" not in pages:
        return markdown
    start, fields = pages["memory"]
    if "owner" in fields:
        return markdown

    def end_of(index: int) -> int:
        return next((pos for pos, _ in pages.values() if pos > index), len(lines))

    end = end_of(start)
    body = lines[start + 1 : end]
    if fits("\n".join(body).strip()):
        return markdown
    if _TOPIC in pages:
        destination, fields = pages[_TOPIC]
        folders = [f.partition(":")[2].strip() for f in fields if f.startswith("folder:")]
        if (
            "owner" in fields
            or any(f.startswith("owner:") for f in fields)
            or (folders and folders != ["notes"])
        ):
            return markdown
    elif len(pages) >= _MAX_PAGES:
        return markdown

    blocks = _movable_blocks(body)
    if not blocks:
        return markdown

    def partition(prefix: int) -> tuple[list[str], list[str]]:
        kept, moved = [], []
        cursor = 0
        for first, stop in blocks[:prefix]:
            kept.extend(body[cursor:first])
            moved.extend(body[first:stop])
            cursor = stop
        kept.extend(body[cursor:])
        if _LINK not in "\n".join(kept):
            kept.extend([_LINK, ""])
        return kept, moved

    low, high = 1, len(blocks)
    while low < high:
        middle = (low + high) // 2
        if fits("\n".join(partition(middle)[0]).strip()):
            high = middle
        else:
            low = middle + 1
    kept, moved = partition(low)
    if not fits("\n".join(kept).strip()):
        return markdown
    # Apply slices right to left, even for a topic that precedes the core page.
    if _TOPIC in pages:
        insert_at = end_of(destination)
    else:
        insert_at = len(lines)
        moved = ["", "<!-- PAGE: more-facts | folder: notes -->", "# More facts", "", *moved]
    edits = [(start + 1, end, kept), (insert_at, insert_at, [*moved, ""])]
    for first, stop, replacement in sorted(edits, reverse=True):
        lines[first:stop] = replacement
    result = "\n".join(lines)
    if len(result) > MAX_MEMORY_DOCUMENT_CHARS:
        return markdown
    with suppress(Exception):
        logger.info("one.wiki_compaction outcome=projected moved_blocks_count=%d", low)
    return result
