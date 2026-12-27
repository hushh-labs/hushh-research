"""What the rules already read in each receipt email, so no email is opened twice.

Opening one email costs 60 of the 6,000 units a minute Gmail allows an owner. A year of receipts
does not fit in one question, so what was read is kept, and the next question goes on from there.

It is a rebuildable cache in the pod's own object store: sealed with the pod's log key, bound to
the owner and the mailbox, and dropped when the mailbox is disconnected. It holds what a row of the
sum shows (shop, sender, subject, amount, time), order numbers and Gmail's ids, never body text.
Gmail is still asked which emails exist, so a deleted one is not counted from here.
"""

from __future__ import annotations

import hashlib
import logging
import time
from functools import lru_cache
from pathlib import Path
from typing import Any

from hushh_mcp.services.pod_mail_sync_state import (
    _MAX_MAILBOXES,
    MAX_OBJECT_BYTES,
    READINGS_KEY,
    SealedStore,
    resolve_store,
)

_logger = logging.getLogger(__name__)

# The code that decides what one email says.
_RULES = (
    "operons/mail/*.py",
    "services/drive_document_processor.py",
    "services/gmail_live_receipts_service.py",
    "services/gmail_receipt_amounts.py",
    "services/gmail_receipt_documents.py",
    "services/mail_receipt_forms.py",
    "services/mail_receipt_month.py",
)
# A year is the furthest anyone may ask, and a little room for the calendar.
_KEEP_SECONDS = 400 * 86400

# By Gmail id, what mail_receipt_month._look says of the email.
Held = dict[str, list[Any]]
_volatile: dict[str, dict[str, Any]] = {}


@lru_cache(maxsize=1)
def rules() -> str:
    """Changes with the code that reads an email, so an old reading is never used by new rules."""
    code = hashlib.sha256()
    for name in _RULES:
        for path in sorted(Path(__file__).parents[1].glob(name)):
            code.update(path.read_bytes())
    return code.hexdigest()[:16]


class _Store(SealedStore):
    key = READINGS_KEY


def _store(owner: str) -> _Store | None:
    durable = resolve_store(owner)
    if not isinstance(durable, SealedStore):
        return None
    return _Store(durable._log, owner=owner, hushh_id=durable._hushh_id)


def _of(mailboxes: dict[str, Any], mailbox: str) -> Held:
    entry = mailboxes.get(mailbox)
    if not isinstance(entry, dict) or entry.get("rules") != rules():
        return {}
    return dict(entry["read"])


async def load(owner: str, mailbox: str) -> Held:
    """Never raises: without the cache the emails are read again."""
    try:
        store = _store(owner)
        return _of((await store._read())[0] if store else _volatile, mailbox)
    except Exception:
        _logger.warning("pod.mail_receipts_cache_unreadable")
        return {}


async def add(owner: str, mailbox: str, found: Held) -> None:
    """Keep what was just read beside what another request kept meanwhile."""
    oldest = time.time() - _KEEP_SECONDS
    try:
        store = _store(owner)
        for _ in range(4):
            mailboxes, generation = await store._read() if store else (_volatile, None)
            read = {k: v for k, v in (_of(mailboxes, mailbox) | found).items() if v[0] >= oldest}
            mailboxes.pop(mailbox, None)  # The one just used goes last, so it is dropped last.
            mailboxes[mailbox] = {"rules": rules(), "read": read}
            for stale in list(mailboxes)[:-_MAX_MAILBOXES]:
                del mailboxes[stale]
            if store is None:
                return
            blob = store._seal(mailboxes)
            if len(blob) > MAX_OBJECT_BYTES:
                _logger.warning("pod.mail_receipts_cache_full")
                return
            if await store._log._store.put_if_generation(store.key, blob, generation) is not None:
                await store._log.require_open()
                return
    except Exception:
        _logger.warning("pod.mail_receipts_cache_not_kept")


async def forget(owner: str, mailbox: str) -> None:
    _volatile.pop(mailbox, None)
    if store := _store(owner):
        await store.forget(mailbox)
