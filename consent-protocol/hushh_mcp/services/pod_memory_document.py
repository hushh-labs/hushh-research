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

import logging
import re
import time
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any, Final

logger = logging.getLogger(__name__)

MEMORY_DOCUMENT_KEY: Final = "memory/owner-memory-document.sealed"
MEMORY_DOCUMENT_KIND: Final = "pod_memory_document_v1"
#: The app's own limit for the document (``MEMORY_V2_MAX_CHARS``).
MAX_MEMORY_DOCUMENT_CHARS: Final = 96_000
_CORE_MARKERS: Final = ("<!-- PAGE: memory", "<!-- PAGE: identity", "<!-- PAGE: soul")
_WRITE_ATTEMPTS: Final = 4


class MemoryDocumentRefused(ValueError):
    def __init__(self, code: str) -> None:
        self.code = code
        super().__init__(code)


@dataclass(frozen=True)
class MemoryDocument:
    """``markdown`` is None when the owner cleared it or policy blocks this read."""

    markdown: str | None = field(repr=False)
    updated_at: str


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
    markdown = record["markdown"]
    if background and markdown is not None:
        from hushh_mcp.services.pod_config import resolve_pod_config

        config = await resolve_pod_config(log, hushh_id=hushh_id)
        if config.session_only_lockdown or not config.background_prep_enabled:
            markdown = None
    await log.require_open(force=True)
    return MemoryDocument(markdown=markdown, updated_at=record["updated_at"])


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
                return True
            if stored_at > saved_at:
                return False
        sealed = log._seal(
            {
                "kind": MEMORY_DOCUMENT_KIND,
                "hushh_id": hushh_id,
                "owner_user_id": owner_user_id,
                "markdown": text,
                "updated_at": saved_at.isoformat(),
                "recorded_at_ms": int(time.time() * 1000),
            }
        )
        if (
            await log.object_store.put_if_generation(MEMORY_DOCUMENT_KEY, sealed, generation)
            is not None
        ):
            return True
    raise PodLogConflict("The memory document kept changing")


__all__ = [
    "MAX_MEMORY_DOCUMENT_CHARS",
    "MEMORY_DOCUMENT_KEY",
    "MemoryDocument",
    "MemoryDocumentRefused",
    "memory_excerpt",
    "read_memory_document",
    "write_memory_document",
]
