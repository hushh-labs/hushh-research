"""What the Mail page already found, read for one answer in chat.

Chat runs the Mail page's own check, so both say the same thing and nothing is judged twice. Every
mailbox passes the permission checks of a live read before its saved findings are opened and again
before they are used.
"""

from __future__ import annotations

import asyncio
import copy
import logging
import time
from collections.abc import Awaitable, Callable, Iterable
from contextlib import aclosing
from dataclasses import dataclass, field, replace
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
    # Empty when this mailbox has nothing to answer from. Its findings are not merged yet and hold
    # private marks, so an answer is written from `mail_saved_brief` and never from here.
    picture: dict[str, Any] = field(default_factory=dict)
    # Mail newer than the saved findings was checked to the end.
    current: bool = False
    needs_reconnect: bool = False
    # Newer mail that is not read yet, by sender and subject. None when it could not be listed.
    new: list[dict[str, Any]] | None = None
    more_new: bool = False
    # Credential generation bound when this snapshot was frozen.
    generation: Any = None
    # True once a post-history frame reconciled changed threads (replies, withdrawals, deletions).
    reconciled: bool = True
    # True when live reconciliation failed before settling; stale items cannot pass as complete.
    refresh_failed: bool = False


def _readable(held: Any) -> bool:
    from hushh_mcp.services.pod_gmail_local import _satisfies

    return bool(
        held
        and store.effective_credential_status(held) == store.STATUS_CONNECTED
        and _satisfies(held, "read")
    )


def _same_binding(before: Any, after: Any) -> bool:
    """Confirm access, credential, mailbox, account subject, and generation all stayed intact."""
    if not _readable(after):
        return False
    return (
        getattr(after, "credential_id", None) == getattr(before, "credential_id", None)
        and getattr(after, "account_subject", None) == getattr(before, "account_subject", None)
        and getattr(after, "gmail_mailbox_id", None) == getattr(before, "gmail_mailbox_id", None)
        and getattr(after, "generation", None) == getattr(before, "generation", None)
    )


async def _open(owner: str, held: Any) -> SavedMailbox:
    box = SavedMailbox(
        held.credential_id,
        held.account_subject,
        held.gmail_mailbox_id,
        held.account_email or "",
        held.account_id or "default",
        needs_reconnect=not _readable(held),
        generation=getattr(held, "generation", None),
        reconciled=False,
    )
    if box.needs_reconnect:
        return box
    ledger = await _ledger(owner, held)
    if ledger.threads:
        box.picture = copy.deepcopy(ledger.picture(time.time()))
    return box


async def _ledger(owner: str, held: Any) -> state.MailboxLedger:
    return await state.resolve_store(owner, require_durable=True).load(
        held.gmail_mailbox_id,
        held.account_subject,
        state.fingerprint(state.model_identity()),
        time.time(),
    )


@dataclass(frozen=True)
class OpenMail:
    """What one mailbox still has open, by Gmail's own ids."""

    threads: set[str]
    messages: set[str]
    # Whether every follow-up the owner has in this mailbox is among them.
    followups_known: bool


async def open_mail(
    owner: str, held: Any, followups: Iterable[Any] | None, *, more_followups: bool = False
) -> OpenMail:
    """What Mail and the owner's own follow-ups still list as open in this mailbox. Reads no mail.

    `followups` are what the device sent with this turn, or None when it sent nothing.
    `more_followups` says it has others that it did not send, which can be of any mailbox.
    """
    from hushh_mcp.services.byoc_key_custody import resolve_pod_log_key
    from hushh_mcp.services.mail_source_identity import open_source_id

    found = OpenMail((await _ledger(owner, held)).open_threads(time.time()), set(), True)
    here = [item for item in followups or () if item.connection == held.credential_id]
    # An app from before follow-ups named their conversation also cannot say that it has more.
    known = followups is not None and not more_followups and all(item.thread for item in followups)
    key = await asyncio.to_thread(resolve_pod_log_key) if here else b""
    for item in here:
        for source, ids in ((item.source, found.messages), (item.thread, found.threads)):
            try:
                opened = open_source_id(source, key=key, owner_user_id=owner)
            except ValueError:
                known = False
                continue
            if opened.account == held.gmail_mailbox_id:
                ids.add(opened.message_id)
    return replace(found, followups_known=known)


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
    live_picture: dict[str, Any] | None = None
    live_current = False
    live_reconciled = False
    frozen = False

    async def follow() -> None:
        nonlocal live_picture, live_current, live_reconciled
        frames = await run_mail(
            "brief",
            BriefSelection(
                account=account,
                connection=held.credential_id,
                read_now=True,
            ),
            owner=owner,
            check=check,
            consent_token=consent_token,
            model_factory=model,
            progressive=True,
            unmerged=True,
        )
        async with aclosing(frames):
            async for frame in frames:
                if frozen:
                    # A late background refresh may persist for the next read only;
                    # never mutate the frozen snapshot already returned to this turn.
                    continue
                scan = frame.get("scan") if isinstance(frame.get("scan"), dict) else {}
                waiting = (frame.get("pending") or {}).get("count")
                live_picture = frame
                if not scan.get("saved"):
                    live_reconciled = True
                live_current = bool(scan.get("complete")) and not waiting

    task = asyncio.create_task(follow())
    _checks.add(task)
    task.add_done_callback(_checks.discard)
    await asyncio.wait({task}, timeout=wait)
    # Detach immediately so any late frame from the background task cannot mutate this box.
    frozen = True

    refresh_failed = False
    if task.done():
        if task.cancelled():
            refresh_failed = True
        elif (error := task.exception()) is not None:
            if isinstance(error, PermissionError):
                raise error
            refresh_failed = True
            logger.info("mail_saved_findings.check_unfinished reason=%s", type(error).__name__[:23])

    await check()
    after = await store.read_login(store.active_mail_account, account)
    if not _same_binding(held, after):
        box.picture = {}
        box.current = False
        box.reconciled = False
        box.refresh_failed = True
        box.needs_reconnect = True
        return

    if live_picture is not None:
        box.picture = copy.deepcopy(live_picture)
        box.reconciled = live_reconciled and not refresh_failed
        box.current = live_current and box.reconciled
    else:
        box.picture = copy.deepcopy(box.picture)
        box.reconciled = False
        box.current = False
    box.refresh_failed = refresh_failed
    box.generation = getattr(after, "generation", None)

    if box.refresh_failed:
        # Never invent an empty new-mail list on a failed reconciliation.
        box.new = None
        box.more_new = False
        return
    if not box.current:
        await _list_new(box, owner, after, check)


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
    usable = [box for box in boxes if box.picture and not box.refresh_failed]
    return list(boxes) if usable else None
