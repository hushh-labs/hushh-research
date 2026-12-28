"""The files of an email that waits for its chosen time, sealed in the owner's own storage.

``mail_attachment_staging`` holds a file in memory for a send that happens now. An email sent later
must outlive a restart, so when the owner schedules it the agent writes that email's files as one
object beside its log, sealed with the log key. The key and the storage are the owner's own.

* One object per scheduled email, under a random name, written once and never changed.
* It names its owner, its own place and every file, so it opens only for the email it was kept for.
* It is deleted when the email was sent, cancelled or can no longer go out. If the agent stopped
  before it could, the object is swept the next time files are kept. Its name carries the day after
  which nothing can need it, so the sweep opens nothing.

Refusals are authored codes only: never a file name, never a byte.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import logging
import re
import secrets
import time
from collections.abc import Sequence
from typing import Any

from hushh_mcp.services.mail_attachment_staging import AttachmentRefused, attachment_staging
from hushh_mcp.services.pod_object_version import ABSENT

logger = logging.getLogger(__name__)

PREFIX = "mail/scheduled-files"
_KIND = "mail_scheduled_files_v1"
_KEY = re.compile(rf"^{PREFIX}/(\d{{1,8}})-[a-f0-9]{{32}}\.bin$")
_DAY_S = 86400
# A message carries at most 3 MB of files, which base64 makes a third larger.
_MAX_OBJECT_BYTES = 5 * 1024 * 1024
_SWEEP_PAGES = 5


async def keep(log: Any, *, owner: str, refs: Sequence[dict[str, Any]], until: int) -> str:
    """Seal exactly the reviewed files until ``until`` (epoch seconds) and return where they are."""
    staging = attachment_staging()
    kept = [
        {**meta.public(), "content": base64.b64encode(content).decode("ascii")}
        for meta, (_, _, content) in zip(
            staging.check(owner=owner, refs=refs), staging.take(owner=owner, refs=refs), strict=True
        )
    ]
    await _sweep(log)
    key = f"{PREFIX}/{until // _DAY_S + 1}-{secrets.token_hex(16)}.bin"
    try:
        await log.require_open()
        blob = log._seal({"kind": _KIND, "owner": owner, "key": key, "files": kept})
        written = await log.object_store.put_if_generation(key, blob, ABSENT)
    except Exception as error:  # noqa: BLE001 - storage says nothing the owner can act on
        logger.warning("scheduled_mail_files_not_kept reason=%s", type(error).__name__)
        # The answer may be lost and the object there.
        await drop(log, key)
        written = None
    if written is None:
        raise AttachmentRefused("GMAIL_ATTACHMENT_NOT_KEPT", 409)
    return key


async def take(
    log: Any, *, owner: str, key: str, refs: Sequence[dict[str, Any]]
) -> list[tuple[str, str, bytes]]:
    """(name, mime, bytes) for exactly the approved files, or a refusal. Never a part of them."""
    try:
        if not _KEY.fullmatch(key):
            raise ValueError("key")
        await log.require_open()
        blob, _ = await log.object_store.get_bounded_with_generation(
            key, max_bytes=_MAX_OBJECT_BYTES
        )
    except Exception as error:  # noqa: BLE001 - nothing was sent, whatever storage said
        logger.warning("scheduled_mail_files_unreadable reason=%s", type(error).__name__)
        raise AttachmentRefused("GMAIL_ATTACHMENT_EXPIRED", 409) from None
    if blob is None:
        raise AttachmentRefused("GMAIL_ATTACHMENT_EXPIRED", 409)
    try:
        held = log._unseal(blob)
        if (held["kind"], held["owner"], held["key"]) != (_KIND, owner, key):
            raise ValueError("binding")
        files = []
        for ref, item in zip(refs, held["files"], strict=True):
            content = base64.b64decode(item["content"], validate=True)
            if (
                any(ref[name] != item[name] for name in ("id", "size", "sha256"))
                or len(content) != item["size"]
                or hashlib.sha256(content).hexdigest() != item["sha256"]
            ):
                raise ValueError("content")
            files.append((str(item["name"]), str(item["mime"]), content))
    except (RuntimeError, ValueError, KeyError, TypeError, binascii.Error):
        raise AttachmentRefused("GMAIL_ATTACHMENT_CHANGED", 409) from None
    return files


async def drop(log: Any, key: str | None) -> None:
    """Delete one email's files. A failure is left to the sweep and never changes the outcome."""
    if not key or not _KEY.fullmatch(key):
        return
    try:
        await log.object_store.delete(key)
    except Exception as error:  # noqa: BLE001
        logger.warning("scheduled_mail_files_not_dropped reason=%s", type(error).__name__)


async def _sweep(log: Any) -> None:
    """Delete what a stopped agent left behind."""
    list_page = getattr(log.object_store, "list_page", None)
    if not callable(list_page):  # The single-machine test store cannot list.
        return
    today, cursor = int(time.time()) // _DAY_S, ""
    try:
        for _ in range(_SWEEP_PAGES):
            names, cursor = await list_page(PREFIX, cursor, 100)
            for name in names:
                found = _KEY.fullmatch(name)
                if found and int(found[1]) <= today:
                    await drop(log, name)
            if not cursor:
                return
    except Exception as error:  # noqa: BLE001 - tidying up never stops an email being scheduled
        logger.warning("scheduled_mail_files_not_swept reason=%s", type(error).__name__)


__all__ = ["PREFIX", "drop", "keep", "take"]
