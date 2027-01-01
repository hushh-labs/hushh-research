"""What the Mail page already found, read for one answer in chat.

Chat runs the Mail page's own check, so both say the same thing and nothing is judged twice. Every
mailbox passes the permission checks of a live read before its saved findings are opened and again
before they are used.
"""

from __future__ import annotations

import asyncio
import logging
import time
from collections.abc import Awaitable, Callable
from contextlib import aclosing
from dataclasses import dataclass, field
from typing import Any

from hushh_mcp.services import pod_connector_credentials as store
from hushh_mcp.services import pod_mail_sync_state as state
from hushh_mcp.services.pod_mail_accounts import public_account_id

logger = logging.getLogger(__name__)

# How long an answer waits for mail newer than the saved findings.
CHECK_SECONDS = 10.0
# A check that outlasts its answer still finishes and saves, so its AI calls are not wasted.
_checks: set[asyncio.Task[None]] = set()


@dataclass
class SavedMailbox:
    connection: str
    subject: str
    mailbox_id: str
    address: str
    # The name an offer uses for this mailbox: "default", or its account id.
    slot: str
    # Empty when this mailbox has nothing to answer from.
    picture: dict[str, Any] = field(default_factory=dict)
    # Mail newer than the saved findings was checked to the end.
    current: bool = False
    needs_reconnect: bool = False
    # Newer mail that is not read yet, by sender and subject. None when it could not be listed.
    new: list[dict[str, Any]] | None = None
    more_new: bool = False


def _readable(held: Any) -> bool:
    from hushh_mcp.services.pod_gmail_local import _satisfies

    return bool(
        held
        and store.effective_credential_status(held) == store.STATUS_CONNECTED
        and _satisfies(held, "read")
    )


async def _open(owner: str, held: Any) -> SavedMailbox:
    box = SavedMailbox(
        held.credential_id,
        held.account_subject,
        held.gmail_mailbox_id,
        held.account_email or "",
        held.account_id or "default",
        needs_reconnect=not _readable(held),
    )
    if box.needs_reconnect:
        return box
    ledger = await _ledger(owner, held)
    if ledger.threads:
        box.picture = ledger.picture(time.time())
    return box


async def _ledger(owner: str, held: Any) -> state.MailboxLedger:
    return await state.resolve_store(owner, require_durable=True).load(
        held.gmail_mailbox_id,
        held.account_subject,
        state.fingerprint(state.model_identity()),
        time.time(),
    )


async def open_conversations(owner: str) -> set[str]:
    """Gmail ids of the conversations Mail still lists something open in. Reads no mail."""
    found: set[str] = set()
    for held in await store.read_login(store.mail_account_credentials):
        ledger = await _ledger(owner, held)
        found.update(thread for thread, entry in ledger.threads.items() if entry[2])
    return found


def _reaches(box: SavedMailbox, since: float) -> bool:
    cover = box.picture["coverage"]
    start = cover["covered_since"] or time.time() - cover["window_days"] * 86400
    return since >= start - 86400


async def _refresh(
    box: SavedMailbox,
    owner: str,
    held: Any,
    check: Callable[[], Awaitable[None]],
    consent_token: str,
    model: Any,
    wait: float,
) -> None:
    from hushh_mcp.services.pod_mail_followups import BriefSelection, run_mail

    account = public_account_id(held)

    async def follow() -> None:
        frames = await run_mail(
            "brief",
            BriefSelection(account=account, connection=held.credential_id),
            owner=owner,
            check=check,
            consent_token=consent_token,
            model_factory=model,
            progressive=True,
        )
        async with aclosing(frames):
            async for frame in frames:
                box.picture = frame
                waiting = (frame.get("pending") or {}).get("count")
                box.current = frame["scan"]["complete"] and not waiting

    task = asyncio.create_task(follow())
    _checks.add(task)
    task.add_done_callback(_checks.discard)
    await asyncio.wait({task}, timeout=wait)
    if task.done() and (error := task.exception()):
        # What is saved is still true. The answer says that newer mail is missing.
        logger.info("mail_saved_findings.check_unfinished reason=%s", type(error).__name__[:23])
    after = await store.read_login(store.active_mail_account, account)
    if not _readable(after) or after.credential_id != held.credential_id:
        box.picture, box.needs_reconnect = {}, True
        return
    await _name_conversations(box, owner, after)
    if not box.current:
        await _list_new(box, owner, after, check)


async def _name_conversations(box: SavedMailbox, owner: str, held: Any) -> None:
    """A checked picture is also what the app gets, so it does not say which conversation is which."""
    saved = (await _ledger(owner, held)).picture(time.time())["attention"]
    talks = {card["id"]: card["conversation"] for card in saved}
    box.picture = {
        **box.picture,
        "attention": [
            {**card, "conversation": talks[card["id"]]} if card.get("id") in talks else card
            for card in box.picture["attention"]
        ],
    }


async def _list_new(box: SavedMailbox, owner: str, held: Any, check: Any) -> None:
    """What came in after the saved findings, so the answer can show it and not only admit it."""
    from hushh_mcp.services.byoc_key_custody import resolve_pod_log_key
    from hushh_mcp.services.mail_source_identity import open_source_id
    from hushh_mcp.services.pod_mail_new import new_mail

    waiting = (box.picture.get("pending") or {}).get("conversations") or ()
    key = await asyncio.to_thread(resolve_pod_log_key) if waiting else b""
    listed = await new_mail(
        owner,
        held,
        check,
        moment=box.picture.get("last_synced_at"),
        waiting=[
            open_source_id(item["source"], key=key, owner_user_id=owner).message_id
            for item in waiting
        ],
    )
    if listed is not None:
        box.new, box.more_new = listed


async def saved_mailboxes(
    owner: str,
    *,
    check: Callable[[], Awaitable[None]],
    consent_token: str,
    model_factory: Callable[[], Any],
    address: str = "",
    since: float | None = None,
    wait: float = CHECK_SECONDS,
) -> list[SavedMailbox] | None:
    """The mailboxes with their saved findings, or None when those cannot answer.

    `address` asks for one mailbox. `since` is how far back the answer must reach. `wait` is
    how long the answer may be held for newer mail.
    """
    await check()
    logins = [
        held
        for held in await store.read_login(store.mail_account_credentials)
        if not address or (held.account_email or "").casefold() == address.casefold()
    ]
    try:
        boxes = await asyncio.gather(*(_open(owner, held) for held in logins))
        opened = [(box, held) for box, held in zip(boxes, logins, strict=True) if box.picture]
        if since is not None and not all(_reaches(box, since) for box, _ in opened):
            return None
        await asyncio.gather(
            *(
                _refresh(box, owner, held, check, consent_token, model_factory, wait)
                for box, held in opened
            )
        )
    except PermissionError:
        raise
    except Exception as exc:  # noqa: BLE001 - without saved findings the mailbox is read live
        logger.warning("mail_saved_findings.unavailable reason=%s", type(exc).__name__[:23])
        return None
    await check()
    return list(boxes) if any(box.picture for box in boxes) else None
