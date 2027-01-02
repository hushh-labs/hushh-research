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
from hushh_mcp.services.mail_brief_reconcile import Target, source_of, verified_targets
from hushh_mcp.services.pod_mail_accounts import public_account_id

logger = logging.getLogger(__name__)

# How long an answer waits for mail newer than the saved findings.
CHECK_SECONDS = 5.0
# How long an answer waits for a mailbox's first check, which usually outlasts it.
_FIRST_CHECK_SECONDS = 12.0
# One read of mail the saved findings do not cover. Judging it alone can take most of a minute.
_LIVE_SECONDS = 90.0
_VERIFY_SECONDS = 4.0
_CALENDAR_SECONDS = 1.5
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

    @property
    def account_id(self) -> str:
        return "" if self.slot == "default" else self.slot

    @property
    def account_subject(self) -> str:
        return self.subject

    # Empty when this mailbox has nothing to answer from.
    picture: dict[str, Any] = field(default_factory=dict)
    # Mail newer than the saved findings was checked to the end.
    current: bool = False
    needs_reconnect: bool = False
    # The first check of this mailbox is still running. It saves what it finds for the next answer.
    checking: bool = False
    # Newer mail that is not read yet, by sender and subject. None when it could not be listed.
    new: list[dict[str, Any]] | None = None
    more_new: bool = False
    # Credential generation bound when this snapshot was frozen.
    generation: Any = None
    # True once a post-history frame reconciled changed threads (replies, withdrawals, deletions).
    reconciled: bool = True
    # True when live reconciliation failed before settling; stale items cannot pass as complete.
    refresh_failed: bool = False
    # A missing entry in this index cannot supply an action, count or draft.
    targets: dict[str, Target] = field(default_factory=dict)
    release: Callable[[], Awaitable[None]] | None = field(default=None, repr=False)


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
    now = time.time()
    ledger = await state.resolve_store(owner, require_durable=True).load(
        held.gmail_mailbox_id, held.account_subject, state.fingerprint(state.model_identity()), now
    )
    if ledger.threads:
        box.picture = copy.deepcopy(ledger.picture(now))
    return box


@dataclass(frozen=True)
class OpenMail:
    """What one mailbox still has open, by Gmail's own ids."""

    threads: set[str]
    messages: set[str]
    # Whether every follow-up the owner has in this mailbox is among them.
    followups_known: bool


async def open_mail(
    owner: str, held: Any, followups: Iterable[Any] | None, *, all_followups: bool
) -> OpenMail:
    """What Mail and the owner's own follow-ups still list as open in this mailbox. Reads no mail.

    `followups` are what the device sent with this turn, or None when it sent nothing.
    `all_followups` says it has no others, since one it left out can be of any mailbox.
    """
    from hushh_mcp.services.byoc_key_custody import resolve_pod_log_key
    from hushh_mcp.services.mail_source_identity import open_source_id

    now = time.time()
    ledger = await state.resolve_store(owner, require_durable=True).load(
        held.gmail_mailbox_id, held.account_subject, state.fingerprint(state.model_identity()), now
    )
    found = OpenMail(ledger.open_threads(now), set(), True)
    here = [item for item in followups or () if item.connection == held.credential_id]
    known = followups is not None and all_followups
    key = await asyncio.to_thread(resolve_pod_log_key) if here else b""
    for item in here:
        for source, ids in ((item.source, found.messages), (item.thread, found.threads)):
            try:
                opened = open_source_id(source, key=key, owner_user_id=owner)
            except ValueError:
                # An app from before follow-ups named their conversation.
                known = False
                continue
            if opened.account == held.gmail_mailbox_id:
                ids.add(opened.message_id)
    return replace(found, followups_known=known)


def _reaches(box: SavedMailbox, since: float) -> bool:
    cover = box.picture["coverage"]
    start = cover["covered_since"] or time.time() - cover["window_days"] * 86400
    return since >= start


async def _refresh(
    box: SavedMailbox,
    owner: str,
    held: Any,
    check: Callable[[], Awaitable[None]],
    consent_token: str,
    model: Any,
    wait: float,
) -> None:
    from hushh_mcp.services.byoc_key_custody import resolve_pod_log_key
    from hushh_mcp.services.gmail_metadata_reader import GmailMetadataError
    from hushh_mcp.services.mail_overview import OverviewMailReader
    from hushh_mcp.services.pod_gmail_local import PodGmailConnection
    from hushh_mcp.services.pod_mail_followups import BriefSelection, run_mail

    account = public_account_id(held)
    latest: dict[str, Any] = {}

    async def release() -> None:
        await check()
        after = await store.read_login(store.active_mail_account, account)
        if not _same_binding(held, after):
            raise GmailMetadataError("connection_changed")

    async def follow() -> None:
        nonlocal latest
        frames = await run_mail(
            "brief",
            BriefSelection(account=account, connection=held.credential_id, read_now=True),
            owner=owner,
            check=check,
            consent_token=consent_token,
            model_factory=model,
            progressive=True,
        )
        async with aclosing(frames):
            async for frame in frames:
                latest = frame

    task = asyncio.create_task(follow())
    _checks.add(task)
    task.add_done_callback(_checks.discard)
    await asyncio.wait({task}, timeout=wait)
    # Snapshot once. Frames persisting in the background cannot alter this answer.
    frame = copy.deepcopy(latest)
    if task.done():
        if task.cancelled():
            box.refresh_failed = True
        elif (error := task.exception()) is not None:
            if isinstance(error, PermissionError):
                raise error
            box.refresh_failed = True
            logger.info("mail_saved_findings.check_unfinished reason=%s", type(error).__name__[:23])
    scan = frame.get("scan") or {}
    box.reconciled = bool(frame and not scan.get("saved") and not box.refresh_failed)
    box.current = bool(
        box.reconciled and scan.get("complete") and not (frame.get("pending") or {}).get("count")
    )
    box.release = release
    try:
        await release()
        if not box.picture and not task.done():
            box.checking = True
            return
        if box.refresh_failed:
            box.new, box.more_new = None, False
            return
        async with asyncio.timeout(_VERIFY_SECONDS):
            now = time.time()
            ledger = await state.resolve_store(owner, require_durable=True).load(
                box.mailbox_id, box.subject, state.fingerprint(state.model_identity()), now
            )
            # Use cards and signatures from the same durable snapshot. Never
            # validate an old frame using the signature of a newer assessment.
            picture = ledger.picture(now)
            if frame:
                picture.update(coverage=frame["coverage"], pending=frame.get("pending"))
            reader = OverviewMailReader(
                gmail=PodGmailConnection(owner, local_grant=held),
                user_id=owner,
                require_access=release,
                expect_account=box.subject,
            )
            key = await asyncio.to_thread(resolve_pod_log_key)
            targets, partial = await verified_targets(
                reader=reader,
                ledger=ledger,
                picture=picture,
                address=box.address,
                owner=owner,
                key=key,
            )
            picture["coverage"]["unverified"] |= partial
            picture = await _settle(picture, owner, box.address, now, targets)
            box.picture, box.targets = picture, targets
            if targets:
                box.release = reader.require_current
            if not box.current:
                await _list_new(box, owner, held, release)
    except (TimeoutError, GmailMetadataError) as error:
        if isinstance(error, GmailMetadataError) and error.code in {
            "connection_changed",
            "permission_denied",
            "connect_required",
            "reconnect_required",
        }:
            box.picture, box.targets, box.release, box.needs_reconnect = {}, {}, None, True
            box.current, box.reconciled, box.refresh_failed = False, False, True
            return
        if not box.picture:
            box.checking = True  # Checked and saved, and only verifying it again was cut short.
            return
        box.picture["coverage"]["unverified"] = True
    await box.release()


async def _settle(
    picture: dict[str, Any], owner: str, address: str, now: float, targets: dict[str, Target]
) -> dict[str, Any]:
    from hushh_mcp.services import mail_meeting_settlement

    # Only query the calendar for conversations this login can still read.
    picture = {
        **picture,
        "attention": [card for card in picture["attention"] if source_of(card) in targets],
    }
    lookup = mail_meeting_settlement.calendar_lookup(owner, address, fresh=True)
    verified: set[str] = set()

    async def bounded(sender: str, since: Any) -> list[dict[str, Any]]:
        async with asyncio.timeout(_CALENDAR_SECONDS):
            events = await lookup(sender, since)
        verified.add(sender)
        return events

    checked = await mail_meeting_settlement.settle(picture, bounded, now=now)
    if checked is not picture:
        open_ids = {item["id"] for item in checked["attention"]}
        checked["attention"].extend(
            {**card, "_settled": True, "reason": "The meeting is on your calendar."}
            for card in picture["attention"]
            if card["id"] not in open_ids
        )
    # A cap, timeout or changed Calendar grant proves neither "done" nor
    # "needs you". Unrelated requests on the same thread still qualify.
    unchecked = {
        ask.obligation_id
        for ask in mail_meeting_settlement.open_asks(checked)
        if ask.sender not in verified
    }
    if unchecked:
        checked["coverage"]["unverified"] = True
        checked["_unchecked_meetings"] = unchecked
    return checked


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
    wait: float | None = None,
) -> list[SavedMailbox] | None:
    """The mailboxes with their saved findings, or None when those cannot answer.

    A mailbox the Mail page never checked gets that same check here, because a one-off read of a
    busy week cannot finish inside an answer and would be thrown away. See `checking`.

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
        pairs = list(zip(boxes, logins, strict=True))
        opened = [(box, held) for box, held in pairs if box.picture]
        reached = time.time() - state.DEFAULT_WINDOW_DAYS * 86400
        first = [
            (box, held)
            for box, held in pairs
            if not box.picture and not box.needs_reconnect and (since is None or since >= reached)
        ]
        if since is not None and not all(_reaches(box, since) for box, _ in opened):
            return None
        await asyncio.gather(
            *(
                _refresh(
                    box,
                    owner,
                    held,
                    check,
                    consent_token,
                    model_factory,
                    wait
                    if wait is not None
                    else CHECK_SECONDS
                    if box.picture
                    else _FIRST_CHECK_SECONDS,
                )
                for box, held in [*opened, *first]
            )
        )
    except PermissionError:
        raise
    except Exception as exc:  # noqa: BLE001 - without saved findings the mailbox is read live
        logger.warning("mail_saved_findings.unavailable reason=%s", type(exc).__name__[:23])
        return None
    await check()
    usable = any(box.checking or (box.picture and not box.refresh_failed) for box in boxes)
    return list(boxes) if usable else None


async def live_mailboxes(
    owner: str,
    *,
    check: Callable[[], Awaitable[None]],
    consent_token: str,
    model_factory: Callable[[], Any],
    mailboxes: list[Any],
    address: str,
    since: int,
    before: int | None,
    key: bytes,
    threads_by_connection: dict[str, list[str]] | None = None,
    allowed_connections: frozenset[str] | None = None,
) -> list[SavedMailbox]:
    """Verify one short, uncached read using the same evidence rules as a saved one.

    Never extend the owner's background sync preference. Only complete threads
    fit this one-off budget. A partial thread cannot establish an open request.
    """
    from datetime import datetime, timezone
    from functools import partial

    from hushh_mcp.services import mail_overview_brief as brief
    from hushh_mcp.services.gmail_metadata_reader import GmailMetadataError
    from hushh_mcp.services.mail_overview import BRIEF_MAX_MESSAGES, OverviewMailReader
    from hushh_mcp.services.mail_source_identity import seal_source_id
    from hushh_mcp.services.pod_ai_selection import ai_selection_revision
    from hushh_mcp.services.pod_all_mail_reader import require_mailbox_login

    stop = before or int(time.time()) + 1
    revision = ai_selection_revision()
    capacity = asyncio.Semaphore(3)
    unfinished: list[str] = []

    async def one(mailbox: Any) -> SavedMailbox:
        missing = SavedMailbox("", "", "", mailbox.email, mailbox.key)
        if mailbox.gmail is None:
            missing.needs_reconnect = True
            return missing
        async with capacity:
            try:
                async with asyncio.timeout(_LIVE_SECONDS):
                    return await read(mailbox)
            except GmailMetadataError as exc:
                if address and exc.code == "connection_changed":
                    raise
                return missing
            except (TimeoutError, brief.MailOverviewError):
                unfinished.append(mailbox.key)
                return missing

    async def read(mailbox: Any) -> SavedMailbox:
        await check()
        held = await store.read_login(mailbox.gmail._credential)
        # The default slot can change after selection. Verify the observed
        # mailbox before handing work to Gmail and before each release.
        require_mailbox_login(mailbox, held)
        if allowed_connections is not None and (
            not held or held.credential_id not in allowed_connections
        ):
            raise GmailMetadataError("connection_changed")
        if not _readable(held):
            raise GmailMetadataError("reconnect_required")
        box = SavedMailbox(
            held.credential_id,
            held.account_subject,
            held.gmail_mailbox_id,
            held.account_email or mailbox.email,
            mailbox.key,
            generation=getattr(held, "generation", None),
        )

        async def release() -> None:
            await check()
            login = await store.read_login(mailbox.gmail._credential)
            require_mailbox_login(mailbox, login)
            if not _same_binding(held, login) or ai_selection_revision() != revision:
                raise GmailMetadataError("connection_changed")

        def reader() -> OverviewMailReader:
            return OverviewMailReader(
                gmail=mailbox.gmail,
                user_id=owner,
                require_access=release,
                expect_account=box.subject,
            )

        if threads_by_connection is None:
            listing = reader()
            messages = await listing.brief_range(since=since, before=stop, limit=BRIEF_MAX_MESSAGES)
            threads = list(dict.fromkeys(messages.values()))
            omitted = listing.brief_has_more
        else:
            threads = threads_by_connection.get(box.connection, [])
            omitted = False
            if not threads:
                return box
        members = await reader().thread_states(threads) if threads else {}
        ids: list[str] = []
        chosen: dict[str, list[dict[str, Any]]] = {}
        for thread in threads:
            group = members.get(thread)
            if not group or len(ids) + len(group) > BRIEF_MAX_MESSAGES:
                omitted = True
                continue
            ids.extend(member["id"] for member in group)
            chosen[thread] = group
        rows = []
        for position in range(0, len(ids), 6):
            rows.extend(await reader().brief_batch(ids[position : position + 6]))
        now = datetime.now(timezone.utc)
        ledger = state.MailboxLedger(box.mailbox_id, box.subject, "")
        packet = brief.build_packet(rows, now=now)
        omitted |= len(packet.messages) != len(ids)
        settled: list[dict[str, Any]] = []
        if packet.messages:
            await release()
            model = model_factory()
            if model is None:
                raise GmailMetadataError("retryable")
            raw = await brief._run_gene(
                brief.model_prompt(packet), owner, consent_token, model=model
            )
            await release()
            verified = brief.verify_items(
                raw,
                packet,
                owner_user_id=owner,
                account=box.mailbox_id,
                seal=partial(seal_source_id, key=key),
                resolved=settled,
            )
            aliases = {message.thread_id: message.thread for message in packet.messages}
            for thread, group in chosen.items():
                alias = aliases.get(thread)
                if (
                    not alias
                    or alias not in verified["reviewed"]
                    or alias in verified["flagged"]
                    or len(packet.thread(alias)) != len(group)
                ):
                    omitted = True
                    continue
                signature = state.thread_signature(
                    thread, [m["id"] for m in group], state.thread_marks(group)
                )
                ledger.put(
                    thread,
                    signature,
                    now.timestamp(),
                    [
                        card
                        for card in [*verified["attention"], *settled]
                        if card["_thread"] == alias
                    ],
                    [card for card in verified["updates"] if card["_thread"] == alias],
                )
        picture = ledger.picture(now.timestamp())
        verifier = reader()
        targets, incomplete = await verified_targets(
            reader=verifier,
            ledger=ledger,
            picture=picture,
            address=box.address,
            owner=owner,
            key=key,
        )
        picture["coverage"] = {
            "initial_bootstrap_completed": True,
            "unverified": incomplete or omitted,
            "covered_since": since,
            "window_days": max(1, (stop - since + 86399) // 86400),
        }
        box.picture = await _settle(picture, owner, box.address, now.timestamp(), targets)
        box.targets, box.current = targets, True
        box.release = verifier.require_current if targets else release
        await box.release()
        return box

    selected = [
        box for box in mailboxes if not address or box.email.casefold() == address.casefold()
    ]
    boxes = list(await asyncio.gather(*(one(mailbox) for mailbox in selected)))
    boxes = [box for box in boxes if box.picture or not box.connection]
    if not any(box.picture for box in boxes):
        # Gmail answered and the reading did not finish: never say Gmail was down.
        raise GmailMetadataError("internal_error" if unfinished else "retryable")
    return boxes
