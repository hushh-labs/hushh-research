"""Progressive, resumable synchronization of one private mailbox for Overview and Follow-ups.

Nothing here counts messages or days. The first run reads the whole mailbox, newest first, one Gmail
page at a time, and keeps its place: after a page is fully assessed and saved, the next run carries
on from the following page, however it was interrupted (a cut connection, a restart, a rate limit).
Once the mailbox has been read, every later run asks Gmail only what changed since the saved
`historyId` (`users.history.list`) and looks at only those conversations.

A conversation is told apart by the exact messages in it. One that was assessed and has not changed
is skipped before any message body is fetched, so a repeat check, a burst of new mail and a
reply to an old conversation all cost only what actually changed. The model is asked about a
conversation only when it is new or its messages changed.

What was found is kept in `pod_mail_sync_state` (sealed, per mailbox). The checkpoint moves forward
only inside the same write that saves the findings it covers, so a crash can repeat a page but can
never skip one. Gmail answering 404 for the saved position (it keeps history for a limited time)
sends the run back over mail since its last complete point, less a day; the saved conversations make
that cheap.

Code owns authorization, source verification, signatures and storage. The model reads a few
conversations at a time and decides what needs the owner; its findings reach the owner only when
each quote is found in the message it names.
"""

import asyncio
import logging
import time
from collections import OrderedDict
from datetime import datetime, timezone
from functools import partial
from typing import Any, AsyncIterator

from hushh_mcp.services import mail_overview_brief as brief
from hushh_mcp.services.gmail_metadata_reader import GmailMetadataError
from hushh_mcp.services.mail_overview import (
    BRIEF_SCAN_QUERY,
    MailHistoryExpired,
    MailOverviewError,
)
from hushh_mcp.services.mail_source_identity import seal_source_id
from hushh_mcp.services.pod_ai_selection import ai_selection_revision
from hushh_mcp.services.pod_mail_sync_state import (
    MailboxLedger,
    VolatileStore,
    fingerprint,
    model_identity,
    thread_signature,
)

_logger = logging.getLogger(__name__)

# One request does this much work, saves it, and says where it stopped. The app asks again at
# once, so a long first scan is a series of short requests that any replica of the pod can resume.
SCAN_BUDGET_SECONDS = 35.0
# A newly connected mailbox is read for this many days back, newest first. Mail older than that is
# old by the time it is connected: it is not read, and nothing is asked about it. From then on only
# what changes is read, and what was found stays until its conversation changes.
FIRST_SCAN_DAYS = 21
# A model call reads at most this many messages: what fits in one prompt, not a limit on mail.
MODEL_BATCH_MESSAGES = 12
# A conversation is read as its first message and its newest ones. Its signature still covers
# every message in it.
THREAD_CONTEXT_MESSAGES = 8
FETCH_CHUNK = 6
THREAD_STATE_CHUNK = 50
_SAVE_INTERVAL_SECONDS = 2.0
_DAY_SECONDS = 86400

# A model call that fails once is tried again before the run gives up, so one dropped call
# never costs the owner the conversations already read or the ones still to come.
_MODEL_ATTEMPTS = 3
_MODEL_RETRY_PAUSE_SECONDS = 0.6

_MAX_LOCKS = 64
_locks: "OrderedDict[tuple[str, str], asyncio.Lock]" = OrderedDict()


def _lock(owner: str, credential: str) -> asyncio.Lock:
    """One run per mailbox at a time in this process; a second waits and finds the work done."""
    held = _locks.get((owner, credential))
    if held is None:
        held = _locks[(owner, credential)] = asyncio.Lock()
    _locks.move_to_end((owner, credential))
    while len(_locks) > _MAX_LOCKS:
        oldest = next(iter(_locks))
        if _locks[oldest].locked():
            break
        del _locks[oldest]
    return held


async def _assess_once(prompt, owner, consent, model):
    for attempt in range(1, _MODEL_ATTEMPTS + 1):
        try:
            return await brief._run_gene(prompt, owner, consent, model=model)
        except MailOverviewError as exc:
            if exc.code != "BRIEF_UNAVAILABLE" or attempt == _MODEL_ATTEMPTS:
                raise
            await asyncio.sleep(_MODEL_RETRY_PAUSE_SECONDS * attempt)


def _context(members: list[dict]) -> list[str]:
    """The messages the model reads for one conversation: the first, then the newest."""
    ids = [member["id"] for member in members]
    if len(ids) <= THREAD_CONTEXT_MESSAGES:
        return ids
    return [ids[0], *ids[-(THREAD_CONTEXT_MESSAGES - 1) :]]


def _chunks(items: list, size: int):
    for start in range(0, len(items), size):
        yield items[start : start + size]


class _Run:
    def __init__(
        self,
        new_reader,
        check,
        owner,
        account,
        credential,
        subject,
        key,
        consent,
        model_factory,
        store,
        clock,
        wall,
        budget,
    ):
        self.new_reader, self.check = new_reader, check
        self.owner, self.account = owner, account
        self.credential, self.subject = credential, subject
        self.consent, self.model_factory, self.store = consent, model_factory, store
        self.seal = partial(seal_source_id, key=key)
        self.clock, self.wall = clock, wall
        self.deadline = clock() + budget
        self.revision = ai_selection_revision()
        self.started = datetime.now(timezone.utc)
        self.model: Any = None
        self.ledger: MailboxLedger
        self.paused = False
        self.gap = False
        self.persisted = True
        self.saved_at = 0.0
        self.mode = "first"
        # What the run did, for one line in the log and for tests. Counts only.
        self.gmail_calls = self.model_calls = self.assessed = self.reused = self.dropped = 0

    # -- plumbing ------------------------------------------------------------------------------

    def _out_of_time(self) -> bool:
        return self.clock() >= self.deadline

    def _require_selection(self) -> None:
        if ai_selection_revision() != self.revision:
            raise GmailMetadataError("source_changed")

    async def _read(self, call):
        """One provider read, tried again once after the grant is confirmed if Gmail was busy."""
        for attempt in (0, 1):
            reader = self.new_reader()
            try:
                return await call(reader)
            except GmailMetadataError as exc:
                if exc.code != "retryable" or attempt:
                    raise
                await self.check()
            finally:
                self.gmail_calls += int(getattr(reader, "api_calls", 0) or 0)

    async def _save(self, *, force: bool = False) -> None:
        if not self.ledger.dirty or ai_selection_revision() != self.revision:
            return
        now = self.wall()
        if not force and now - self.saved_at < _SAVE_INTERVAL_SECONDS:
            return
        try:
            self.persisted = bool(await self.store.save(self.ledger))
        except Exception:
            self.persisted = False
        if not self.persisted:
            # Progress stays in this run; the next one resumes from what was last written. Nothing
            # that is open was dropped to make it fit.
            _logger.warning("private_mail_sync not_stored")
        self.saved_at = now

    def _frame(self, *, complete: bool, saved: bool = False) -> dict[str, Any]:
        attention, updates, unverified = self.ledger.view(self.wall())
        scan = self.ledger.scan
        return {
            "account": self.account,
            "generated_at": self.started.isoformat(),
            "coverage": {
                "messages": len(self.ledger.threads),
                # 0: no window. The whole mailbox is read.
                "window_days": 0,
                "may_be_partial": not complete,
            },
            "scan": {
                "checked": scan["seen"],
                "total": scan["total"],
                "complete": complete,
                "paused": self.paused,
                "saved": saved,
                "stored": self.persisted,
                "mode": self.mode,
            },
            "attention": attention,
            "updates": updates,
            "incomplete": sorted(unverified),
        }

    # -- deciding what needs the model ---------------------------------------------------------

    def _stale(self, states: dict[str, list[dict] | None]) -> list[tuple]:
        """Conversations that are new or changed. A gone one is forgotten; an unchanged one is skipped."""
        now = self.wall()
        stale = []
        for thread, members in states.items():
            if not members:
                self.ledger.drop(thread)
                self.dropped += 1
                continue
            signature = thread_signature(thread, [member["id"] for member in members])
            if self.ledger.fresh(thread, signature, now):
                self.reused += 1
                continue
            stale.append((thread, members, signature))
        return stale

    async def _assess(self, stale: list[tuple]) -> AsyncIterator[None]:
        batch: list[tuple] = []
        size = 0
        for thread, members, signature in stale:
            context = _context(members)
            if batch and size + len(context) > MODEL_BATCH_MESSAGES:
                async for _ in self._batch(batch):
                    yield
                batch, size = [], 0
                if self._out_of_time():
                    self.paused = True
                    return
            batch.append((thread, context, signature))
            size += len(context)
        if batch:
            async for _ in self._batch(batch):
                yield

    async def _batch(self, batch: list[tuple]) -> AsyncIterator[None]:
        owner_of = {message: thread for thread, context, _ in batch for message in context}
        order = list(owner_of)
        rows: list[dict] = []
        for chunk in _chunks(order, FETCH_CHUNK):
            got = await self._read(lambda reader, ids=chunk: reader.brief_batch(ids))
            if any(owner_of.get(row["message_id"]) != row["thread_id"] for row in got):
                raise GmailMetadataError("source_changed")
            rows.extend(got)
        packet = brief.build_packet(rows, now=self.started, limit=None)
        await self.check()
        self._require_selection()
        verified: dict[str, Any] = {
            "attention": [],
            "updates": [],
            "flagged": set(),
            "incomplete": [],
        }
        if packet.messages:
            if self.model is None:
                self.model = self.model_factory()
                if self.model is None:
                    raise MailOverviewError(
                        "PRIVATE_MAIL_MODEL_UNAVAILABLE", "Mail analysis unavailable.", 503
                    )
            raw = await _assess_once(
                brief.model_prompt(packet), self.owner, self.consent, self.model
            )
            self.model_calls += 1
            verified = brief.verify_items(
                raw,
                packet,
                owner_user_id=self.owner,
                account=self.credential,
                seal=self.seal,
            )
        await self.check()
        self._require_selection()

        thread_of = {message.thread: message.thread_id for message in packet.messages}
        found: dict[str, tuple[list, list]] = {thread: ([], []) for thread, _, _ in batch}
        for slot, section in ((0, "attention"), (1, "updates")):
            for item in verified[section]:
                thread = thread_of.get(item.get("_thread"))
                if thread in found:
                    found[thread][slot].append(item)
        # A rejection that names no conversation cannot be told apart: every conversation in this
        # call is looked at again later, and what did verify is still shown.
        everyone = None in verified["flagged"]
        flagged = {thread_of.get(alias) for alias in verified["flagged"] if alias is not None}
        sections = tuple(verified["incomplete"]) or ("attention",)
        now = self.wall()
        for thread, _, signature in batch:
            attention, updates = found[thread]
            self.ledger.put(
                thread,
                signature,
                now,
                attention,
                updates,
                unverified=sections if everyone or thread in flagged else (),
            )
            self.assessed += 1
        yield

    # -- the first scan ------------------------------------------------------------------------

    async def _page(self) -> dict[str, Any]:
        scan = self.ledger.scan
        query = BRIEF_SCAN_QUERY
        if scan["after"]:
            query += f" after:{scan['after']}"
        if scan["before"]:
            query += f" before:{scan['before']}"
        token, baseline = scan["page"], scan["baseline"] is None
        try:
            return await self._read(
                lambda reader: reader.scan_page(
                    query=query, page_token=token, with_baseline=baseline
                )
            )
        except GmailMetadataError as exc:
            # Gmail stops honouring an old page token. Carry on by date from the oldest message
            # reached; the page's conversations that are already saved are skipped.
            if exc.code != "retryable" or not token or not scan["oldest"]:
                raise
            self.ledger.settle_scan(page=None, before=int(scan["oldest"]) + 1)
            return await self._page()

    async def _first_scan(self) -> AsyncIterator[None]:
        ledger = self.ledger
        if not ledger.scan["started"]:
            ledger.settle_scan(started=self.wall())
        if ledger.scan["after"] is None:
            ledger.settle_scan(after=int(ledger.scan["started"] - FIRST_SCAN_DAYS * _DAY_SECONDS))
        while ledger.scan["state"] == "first":
            if self._out_of_time():
                self.paused = True
                return
            page = await self._page()
            if ledger.scan["baseline"] is None and page["baseline"]:
                ledger.settle_scan(baseline=page["baseline"], total=page["total"])
            states = {thread: info["members"] for thread, info in page["threads"].items()}
            async for _ in self._assess(self._stale(states)):
                yield
            if self.paused:
                await self._save()
                return
            reached = [
                member["at"]
                for members in states.values()
                for member in members or []
                if member["at"]
            ]
            changes: dict[str, Any] = {"seen": ledger.scan["seen"] + len(states)}
            if reached:
                changes["oldest"] = min(
                    reached + ([ledger.scan["oldest"]] if ledger.scan["oldest"] else [])
                )
            if page["next"]:
                changes["page"] = page["next"]
                ledger.settle_scan(**changes)
            else:
                # Everything up to the baseline has been read. Later runs read only changes.
                ledger.settle_scan(**changes, state="ready", page=None, before=None, after=None)
                # The position is the baseline read when the scan began, so the time it stands for
                # is when the scan began. A scan that took days must not claim the day it ended.
                ledger.settle_history(
                    id=ledger.scan["baseline"],
                    at=ledger.scan["started"],
                    start=None,
                    page=None,
                    target=None,
                )
            await self._save(force=not page["next"])
            yield

    # -- changes since the saved position ------------------------------------------------------

    async def _follow_history(self) -> AsyncIterator[None]:
        ledger = self.ledger
        start = ledger.history["id"]
        if not start:
            async for _ in self._open_gap():
                yield
            return
        self.mode = "update"
        page = ledger.history["page"] if ledger.history["start"] == start else None
        while True:
            if self._out_of_time():
                self.paused = True
                return
            try:
                result = await self._read(
                    lambda reader, token=page: reader.history_page(start=start, page_token=token)
                )
            except MailHistoryExpired:
                async for _ in self._open_gap():
                    yield
                return
            except GmailMetadataError as exc:
                # A saved page token Gmail no longer honours: read this history again from its start.
                if exc.code != "retryable" or not page:
                    raise
                page = None
                ledger.settle_history(start=None, page=None, target=None)
                continue
            for chunk in _chunks(result["threads"], THREAD_STATE_CHUNK):
                states = await self._read(lambda reader, ids=chunk: reader.thread_states(ids))
                async for _ in self._assess(self._stale(states)):
                    yield
                if self.paused:
                    await self._save()
                    return
            target = max(int(result["history_id"]), int(ledger.history["target"] or 0))
            if result["next"]:
                page = result["next"]
                ledger.settle_history(start=start, page=page, target=str(target))
                await self._save()
                yield
                continue
            # The position moves only now, after every page of it was assessed and saved with it.
            ledger.settle_history(
                id=str(target), at=self.wall(), start=None, page=None, target=None
            )
            await self._save(force=True)
            return

    async def _open_gap(self) -> AsyncIterator[None]:
        """Gmail no longer holds the saved position: read mail since the last complete point.

        Everything the owner can see (an open action, a current update, a finding waiting to be
        verified) is looked at first, since any of it may have been answered, changed or deleted
        while the position was lost, and a change with no new message does not appear in a listing.
        """
        ledger = self.ledger
        anchor = float(ledger.history["at"] or ledger.scan["started"] or 0)
        for chunk in _chunks(ledger.shown_threads(self.wall()), THREAD_STATE_CHUNK):
            states = await self._read(lambda reader, ids=chunk: reader.thread_states(ids))
            async for _ in self._assess(self._stale(states)):
                yield
            if self.paused:
                await self._save()
                return
        ledger.reset_scan(after=anchor - _DAY_SECONDS if anchor else None)
        ledger.settle_history(id=None, start=None, page=None, target=None)
        self.gap = True
        self.mode = "first"
        await self._save(force=True)

    async def _retry_unverified(self) -> AsyncIterator[None]:
        """A finding that could not be verified is looked at again once its pause is over."""
        for chunk in _chunks(self.ledger.due_again(self.wall()), THREAD_STATE_CHUNK):
            states = await self._read(lambda reader, ids=chunk: reader.thread_states(ids))
            async for _ in self._assess(self._stale(states)):
                yield
            if self.paused:
                await self._save()
                return

    async def _finish_rescan(self) -> AsyncIterator[None]:
        """After a new model or new rules read the window again, what the owner can see that the
        window did not reach is looked at too, so an open action older than the window is assessed
        again under the new rules instead of being dropped."""
        ledger = self.ledger
        for chunk in _chunks(ledger.stale_shown(self.wall()), THREAD_STATE_CHUNK):
            states = await self._read(lambda reader, ids=chunk: reader.thread_states(ids))
            async for _ in self._assess(self._stale(states)):
                yield
            if self.paused:
                await self._save()
                return
        ledger.finish_rescan()
        await self._save(force=True)

    async def _steps(self) -> AsyncIterator[None]:
        # A first scan, a read of what changed, and at most one gap recovery between them.
        for _ in range(3):
            if self.ledger.scan["state"] == "first":
                async for _ in self._first_scan():
                    yield
                if self.paused:
                    return
            if self.ledger.invalidated_at and self.ledger.scan["state"] == "ready":
                async for _ in self._finish_rescan():
                    yield
                if self.paused:
                    return
            self.gap = False
            async for _ in self._follow_history():
                yield
            if self.paused or not self.gap:
                if not self.paused:
                    async for _ in self._retry_unverified():
                        yield
                return

    async def frames(self) -> AsyncIterator[dict[str, Any]]:
        async with _lock(self.owner, self.credential):
            signature = fingerprint(model_identity())
            try:
                self.ledger = await self.store.load(
                    self.credential, self.subject, signature, self.wall()
                )
            except Exception:
                # Durable storage that cannot be read costs this run its saved picture, not the check.
                _logger.warning("private_mail_sync load_failed")
                self.store = _volatile
                self.ledger = await _volatile.load(
                    self.credential, self.subject, signature, self.wall()
                )
            self.mode = "first" if self.ledger.scan["state"] == "first" else "update"
            complete = False
            try:
                if self.ledger.threads:
                    # What was found before is shown at once, from any device, before Gmail is asked.
                    yield self._frame(complete=False, saved=True)
                async for _ in self._steps():
                    yield self._frame(complete=False)
                complete = not self.paused and self.ledger.scan["state"] == "ready"
                # A run that ended before the mailbox was up to date asks to be run again.
                self.paused = self.paused or not complete
                await self._save(force=True)
                yield self._frame(complete=complete)
            finally:
                await self._save(force=True)
                _logger.info(
                    "private_mail_sync mode=%s threads=%d assessed=%d reused=%d dropped=%d "
                    "model_calls=%d gmail_calls=%d complete=%s paused=%s",
                    self.mode,
                    len(self.ledger.threads),
                    self.assessed,
                    self.reused,
                    self.dropped,
                    self.model_calls,
                    self.gmail_calls,
                    complete,
                    self.paused,
                )


async def brief_batches(
    new_reader,
    check,
    owner,
    account,
    credential,
    key,
    consent,
    model_factory,
    *,
    subject=None,
    store=None,
    clock=time.monotonic,
    wall=time.time,
    budget=SCAN_BUDGET_SECONDS,
):
    """Frames of what needs the owner in one mailbox, each a full and verified picture.

    The first frame, when anything was saved, is that saved picture and nothing has been asked of
    Gmail yet. Later frames follow each model call. The last has `scan.complete` true when the
    mailbox is up to date, or `scan.paused` true when the run's time was used and the caller should
    ask again to carry on.
    """
    run = _Run(
        new_reader,
        check,
        owner,
        account,
        credential,
        subject or credential,
        key,
        consent,
        model_factory,
        store if store is not None else _volatile,
        clock,
        wall,
        budget,
    )
    async for frame in run.frames():
        yield frame


_volatile = VolatileStore()


def forget_assessments() -> None:
    """Drop everything this runtime remembers without a durable store. For tests and sign-out."""
    _volatile._ledgers.clear()
