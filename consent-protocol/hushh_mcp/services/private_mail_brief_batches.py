"""Progressive, resumable synchronization of one private mailbox for Overview and Follow-ups.

The first run reads the initial window, newest first, one Gmail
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
uses a bounded recovery scan and records any interval outside the mailbox window.

Code owns authorization, source verification, signatures and storage. The model reads a few
conversations at a time and decides what needs the owner; its findings reach the owner only when
each quote is found in the message it names.

A conversation is recorded as having nothing for the owner only when the model said so about it.
One the model did not decide about (a short answer, a cut-off answer, a call that failed) is asked
about again, with the earlier messages it asked for when it said it needed them, and is otherwise
kept as not yet verified, never as empty.
"""

import asyncio
import copy
import json
import logging
import time
from collections import OrderedDict
from contextlib import aclosing
from datetime import datetime, timezone
from functools import partial
from typing import Any, AsyncIterator, Callable

import anyio

from hushh_mcp.runtime_providers.dependency_health import (
    AI_CREDIT_EXHAUSTED,
    is_resource_exhausted,
)
from hushh_mcp.services import mail_group_read, mail_related, mail_rules
from hushh_mcp.services import mail_overview_brief as brief
from hushh_mcp.services.gmail_metadata_reader import GmailMetadataError
from hushh_mcp.services.mail_ai_policy import (
    MAX_FIRST_REQUESTS,
    mail_one_request_enabled,
    mail_section_requests_enabled,
)
from hushh_mcp.services.mail_group_policy import reading_order
from hushh_mcp.services.mail_overview import (
    BRIEF_SCAN_QUERY,
    BRIEF_TEXT_BYTES_NEWEST,
    MailHistoryExpired,
    MailOverviewError,
)
from hushh_mcp.services.mail_priority import owner_acts
from hushh_mcp.services.mail_source_identity import seal_source_id
from hushh_mcp.services.pod_ai_selection import ai_selection_revision
from hushh_mcp.services.pod_mail_sync_state import (
    MailboxLedger,
    VolatileStore,
    ensure_window,
    fingerprint,
    model_identity,
    thread_marks,
    thread_signature,
)

_logger = logging.getLogger(__name__)


def _contributions(rows: list[dict]) -> dict[str, dict[str, list[Any]]]:
    """What one read of each conversation says about who the owner writes to and hears from.

    address -> [messages the owner sent to them, messages they sent the owner, last day]. A reaction is
    not something anyone wrote to anyone, and an address is only ever counted, never kept with a name.
    """
    out: dict[str, dict[str, list[Any]]] = {}
    for row in rows:
        thread = row.get("thread_id")
        if not isinstance(thread, str) or row.get("reaction") is not None:
            continue
        day = str(row.get("received_at") or "")[:10] or None
        people = out.setdefault(thread, {})
        if row.get("direction") == "sent":
            addresses = [(a, 0) for a in row.get("to_addresses") or []]
        else:
            address = row.get("from_address")
            addresses = [(address, 1)] if address else []
        for address, slot in addresses:
            held = people.setdefault(str(address), [0, 0, None])
            held[slot] += 1
            if day and (held[2] is None or day > held[2]):
                held[2] = day
    return out


# One request does this much work, saves it, and says where it stopped. The app asks again at
# once, so a long first scan is a series of short requests that any replica of the pod can resume.
SCAN_BUDGET_SECONDS = 35.0
# A newly connected mailbox is read for the default window (`DEFAULT_WINDOW_DAYS`) back, newest first;
# a mailbox that already has a window keeps it. Mail older than that is old by the time it is
# connected: it is not read, and nothing is asked about it. From then on only what changes is read,
# and what was found stays until its conversation changes.
# A model call reads at most this many messages: what fits in one prompt, not a limit on mail.
MODEL_BATCH_MESSAGES = 16
# A conversation longer than this is read in part: its first message, its newest ones, the owner's
# own messages and the answers to them. The model is told how many it was not shown. Its
# signature still covers every message in it.
THREAD_CONTEXT_MESSAGES = 12
NEWEST_ALWAYS = 6
# When the model says it cannot decide without the messages it was not shown, it is given up to this
# many of the conversation, once.
FULL_THREAD_MESSAGES = 30
# A conversation the model did not decide about is asked about again this many times in one run.
_COVERAGE_ATTEMPTS = 2
# A call that timed out is split in half this many times in one run before the scan gives up.
_MAX_HALVINGS = 3
# The first batch of a mailbox with nothing to show yet is this small, so its answer comes first.
FIRST_BATCH_MESSAGES = 6
# Batches asked at the same time. Each is its own model call and its own few Gmail reads; the next
# starts as soon as one ends, and what each finds is saved as soon as it is known. Lower this if the
# provider's rate limit is met: a run that meets it halves its own share and waits longer.
PARALLEL_BATCHES = 6
FETCH_CHUNK = 6
# Gmail reads of up to FETCH_CHUNK messages at the same time, across all batches of a run.
PARALLEL_FETCHES = 4
THREAD_STATE_CHUNK = 50
# While the first batch is being decided, the state of the rest is read this many conversations at a
# time, so each next batch can start as soon as it is full.
LATER_STATE_CHUNK = 16
# Emails read at a time to see which ones rules can settle: as many as Gmail is asked for at once.
SIFT_MESSAGES = PARALLEL_FETCHES * FETCH_CHUNK
_SAVE_INTERVAL_SECONDS = 2.0
# How long a run whose screen went away may take to stop and save what was already decided.
_CLOSING_SECONDS = 10.0
_DAY_SECONDS = 86400

# A model call that fails once is tried again before the run gives up, so one dropped call
# never costs the owner the conversations already read or the ones still to come.
_MODEL_ATTEMPTS = 3
_MODEL_RETRY_PAUSE_SECONDS = 0.6
_RATE_LIMIT_PAUSE_SECONDS = 3.0

# One request for many conversations (see `brief.run_group_gene` for its answer cap). A typical email
# costs about 100 tokens of answer (a verdict for every conversation, an item with quotes for some), so
# this many emails leaves twice that and room to think.
GROUP_MESSAGES = 150
# With one request for each section the same mail goes to all three, so it is never split between them.
# An answer that holds one section needs less room for each email, so more emails fit.
SECTION_MESSAGES = 400
# After a group read, no automatic one for half an hour, and for an hour after one that failed.
_READ_PAUSE_SECONDS = 1800
_FAILED_PAUSE_SECONDS = 3600
# While the answer is awaited the stream says it is alive this often, so no proxy drops it.
# How many of the waiting conversations are named, so the owner can open them.
PENDING_LISTED = 100
_HEARTBEAT_SECONDS = 10.0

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


# Gmail reads one mailbox's checks may make in a minute. Gmail allowed about 1,400 when measured and
# counts opening and sending against the same limit, so the rest is left for the owner.
_READS_A_MINUTE = 900
# After Gmail refuses a check for reading too fast, half of what it had read, for this long. That fits
# Google projects with a lower limit too: 6,000 units a minute is 150 conversations.
_SLOWER_SECONDS = 600.0
_FEWEST_READS_A_MINUTE = 75
# By owner: when reads were made and how many, and the lower limit with when it ends. Counts only.
_recent_reads: dict[str, list[tuple[float, int]]] = {}
_slower: dict[str, tuple[int, float]] = {}


def _reads_in_last_minute(owner: str) -> int:
    since = time.monotonic() - 60
    for one in [one for one, reads in _recent_reads.items() if reads[-1][0] <= since]:
        del _recent_reads[one]
    return sum(count for at, count in _recent_reads.get(owner, []) if at > since)


def _has_room(owner: str) -> bool:
    limit, until = _slower.get(owner, (0, 0.0))
    if time.monotonic() >= until:
        _slower.pop(owner, None)
        limit = _READS_A_MINUTE
    return _reads_in_last_minute(owner) < limit


def _note_reads(owner: str, count: int, *, refused: bool) -> None:
    since = time.monotonic() - 60
    if count:
        kept = [read for read in _recent_reads.get(owner, []) if read[0] > since]
        _recent_reads[owner] = [*kept, (time.monotonic(), count)]
    if refused:
        half = max(_FEWEST_READS_A_MINUTE, _reads_in_last_minute(owner) // 2)
        _slower[owner] = (half, time.monotonic() + _SLOWER_SECONDS)


# A first scan that used its time in the middle of a Gmail page leaves that page here, so the request the
# app asks for at once carries on from it instead of listing and reading the same page again. It holds
# only conversation ids, times and the owner's marks (no text), is used once, and is dropped after a
# minute. Changes that arrive meanwhile are not lost: the history read after the scan starts from the
# position taken when the scan began.
_PAGE_MEMO_SECONDS = 60.0
_PAGE_MEMO_MAX = 8
_page_memo: "OrderedDict[tuple, tuple[float, dict[str, Any]]]" = OrderedDict()


def _keep_page(key: tuple, page: dict[str, Any]) -> None:
    _page_memo[key] = (time.monotonic(), page)
    _page_memo.move_to_end(key)
    while len(_page_memo) > _PAGE_MEMO_MAX:
        _page_memo.popitem(last=False)


def _take_page(key: tuple, *, needs_baseline: bool) -> dict[str, Any] | None:
    held = _page_memo.pop(key, None)
    if held is None or time.monotonic() - held[0] > _PAGE_MEMO_SECONDS:
        return None
    page = held[1]
    return None if needs_baseline and not page.get("baseline") else page


async def _together(calls: list) -> list:
    """Run these together. The first failure stops the rest and is raised as itself."""
    if len(calls) == 1:
        return [await calls[0]]
    try:
        async with asyncio.TaskGroup() as group:
            tasks = [group.create_task(call) for call in calls]
    except BaseExceptionGroup as failure:
        raise failure.exceptions[0] from None
    return [task.result() for task in tasks]


def _context(members: list[dict]) -> tuple[list[str], list[str]]:
    """The messages the model reads for one conversation, and the ones it is not shown.

    A short conversation is read whole. A long one is read as its first message (what began it),
    its newest messages (where it stands), and the owner's own messages with the answer to each
    (what was already done about it), so a request settled in the middle is not mistaken for open.
    """
    ids = [member["id"] for member in members]
    if len(ids) <= THREAD_CONTEXT_MESSAGES:
        return ids, []
    chosen = {0, *range(len(ids) - NEWEST_ALWAYS, len(ids))}
    for index in reversed([i for i, member in enumerate(members) if member.get("sent")]):
        for candidate in (index, index + 1):
            if candidate < len(ids) and len(chosen) < THREAD_CONTEXT_MESSAGES:
                chosen.add(candidate)
    for index in range(len(ids) - 1, -1, -1):
        if len(chosen) >= THREAD_CONTEXT_MESSAGES:
            break
        chosen.add(index)
    return [ids[i] for i in sorted(chosen)], [ids[i] for i in range(len(ids)) if i not in chosen]


def _chunks(items: list, size: int):
    for start in range(0, len(items), size):
        yield items[start : start + size]


def _entry(stale: tuple) -> tuple:
    """One conversation to read: its id, the messages read, its signature, the others, all of them."""
    thread, members, signature = stale
    context, rest = _context(members)
    return thread, context, signature, rest, members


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
        window_days,
        extend_since,
        history_days,
        history_since,
        notification_slot,
        read_now=False,
        background=False,
        history_zone=None,
    ):
        self.history_zone = history_zone
        self.background = background
        self.new_reader, self.check = new_reader, check
        self.owner, self.account = owner, account
        self.credential, self.subject = credential, subject
        self.legacy_window_choice = window_days
        self.extend_since = extend_since
        self.history_days, self.history_since = history_days, history_since
        self.notification_slot = notification_slot
        self.delivery: dict[str, Any] | None = None
        self.offered: set[str] = set()
        self.replayed: set[str] = set()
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
        self.settled = 0
        # The emails of conversations that wait for the model, already read when the rules looked.
        self._bodies: dict[str, list[dict]] = {}
        # What the last read of each conversation found out about why a finding could not be
        # verified, and who it was between. Both are handed to the ledger when the conversation is
        # saved and are never shown.
        self._why: dict[str, tuple[str, ...]] = {}
        self._contacts: dict[str, dict[str, list[Any]]] = {}
        # What each conversation names (salted hashes) and the links its last read established.
        self._anchors: dict[str, list[str]] = {}
        # The batches being decided now. `frames` stops them when the run ends for any reason.
        self._running: list[asyncio.Task] = []
        # What each of them was asked about, and which of them the ledger already holds.
        self._asked: list[list[tuple]] = []
        self._kept: set[int] = set()
        # The next conversations of the page, while their state is still being read.
        self._arriving: asyncio.Task | None = None
        # Verified findings of conversations whose batch is not finished: shown, saved only with it.
        self._early: dict[str, tuple[list, list, list]] = {}
        self._news = asyncio.Event()
        self.at_once = PARALLEL_BATCHES
        self._fetching = asyncio.Semaphore(PARALLEL_FETCHES)
        # Which batch of this pass each conversation was saved with, and how many batches were saved
        # when it was read: together, who was read without knowing what the other said.
        self._batches_kept = 0
        self._saved_as: dict[str, int] = {}
        self._knew: dict[str, int] = {}
        # What one run found out about how its model calls related to other conversations.
        self.related_offered = self.related_linked = 0
        self.one_request = mail_one_request_enabled()
        self.by_section = self.one_request and mail_section_requests_enabled()
        self.read_now = read_now
        # Conversations listed by this run and not read yet, and the group read in progress.
        self._collected: dict[str, list[dict]] = {}
        self._reading: asyncio.Task | None = None
        self.usage = {"in": 0, "out": 0}

    # -- plumbing ------------------------------------------------------------------------------

    def _out_of_time(self) -> bool:
        return self.clock() >= self.deadline

    def _require_selection(self) -> None:
        if ai_selection_revision() != self.revision:
            raise GmailMetadataError("source_changed")

    async def _read(self, call):
        """One provider read, tried again once after the grant is confirmed if Gmail was busy.

        It waits for room in the mailbox's minute, but never past the time this run has.
        """
        for attempt in (0, 1):
            while not _has_room(self.owner) and not self._out_of_time():
                await asyncio.sleep(0.5)
            reader = self.new_reader()
            refused = False
            try:
                return await call(reader)
            except GmailMetadataError as exc:
                refused = bool(getattr(reader, "rate_limited", False))
                if exc.code != "retryable" or attempt:
                    raise
                await self.check()
            finally:
                calls = int(getattr(reader, "api_calls", 0) or 0)
                self.gmail_calls += calls
                _note_reads(self.owner, calls, refused=refused)

    async def _save(self, *, force: bool = False) -> None:
        if not self.ledger.dirty or ai_selection_revision() != self.revision:
            return
        now = self.wall()
        if not force and now - self.saved_at < _SAVE_INTERVAL_SECONDS:
            return
        try:
            await self.check()
            self.persisted = bool(await self.store.save(self.ledger))
        except Exception:
            self.persisted = False
        if not self.persisted:
            # Progress stays in this run; the next one resumes from what was last written. Nothing
            # that is open was dropped to make it fit.
            _logger.warning("private_mail_sync not_stored")
        self.saved_at = now

    def _frame(self, *, complete: bool, saved: bool = False) -> dict[str, Any]:
        now = self.wall()
        ledger = self.ledger
        if self._early:
            ledger = copy.copy(ledger)
            ledger.threads = dict(ledger.threads)
            for thread, (cards, news, dates) in self._early.items():
                ledger.put(thread, "", now, cards, news, reminders=dates)
        attention, updates, unverified = ledger.view(now)
        scan = self.ledger.scan
        pending: dict[str, Any] = {}
        if self.one_request and scan["state"] == "ready" and self._reading is None:
            after = self.ledger.read_after
            pending = {
                "pending": {
                    "count": sum(entry[2] for entry in self.ledger.waiting.values()),
                    "next_at": datetime.fromtimestamp(after, timezone.utc).isoformat()
                    if after > now
                    else None,
                    "failed": self.ledger.first_read and after > now,
                    # Which ones, so the owner can open them. Those read first come first.
                    "conversations": [
                        {
                            "source": self.seal(
                                owner_user_id=self.owner,
                                account=self.credential,
                                message_id=thread,
                            ),
                            "emails": self.ledger.waiting[thread][2],
                        }
                        for thread in reading_order(self.ledger.waiting)[:PENDING_LISTED]
                    ],
                }
            }
        return {
            **pending,
            "account": self.account,
            "generated_at": self.started.isoformat(),
            "coverage": self.ledger.coverage(
                complete=complete and self.persisted, unverified=bool(unverified)
            ),
            "last_synced_at": int(self.ledger.history["at"]) or None,
            "scan": {
                "checked": scan["seen"],
                # Gmail counts the whole mailbox, not the window that is read, so a total here would
                # promise far more than the check will ever reach.
                "total": None,
                "complete": complete,
                "paused": self.paused,
                "saved": saved,
                "stored": self.persisted,
                "mode": self.mode,
            },
            **(
                {"window": {"days": self.ledger.window_days(), "needed": False}}
                if self.legacy_window_choice is not None
                else {}
            ),
            "attention": attention,
            "updates": updates,
            "reminders": ledger.reminders_view(now),
            # Reminders a later message closed (a delivery that arrived, a request withdrawn), so a
            # reminder the owner set for one is lifted instead of ringing for something that is over.
            "closed": ledger.closed_reminders(now),
            "incomplete": sorted(unverified),
            # Whether what could not be verified is still being looked at again, so the screen can say
            # "checking again" while there are attempts left and only then "could not be verified".
            "verification": self.ledger.verification(now),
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
            signature = thread_signature(
                thread, [member["id"] for member in members], thread_marks(members)
            )
            if self.ledger.fresh(thread, signature, now):
                self.reused += 1
                continue
            stale.append((thread, members, signature))
        return stale

    def _packed(
        self,
        entries: list[tuple],
        first: int = MODEL_BATCH_MESSAGES,
        size: int = MODEL_BATCH_MESSAGES,
    ) -> list[list[tuple]]:
        """These conversations in groups of about `size` emails, the first group of about `first`."""
        batches: list[list[tuple]] = []
        batch: list[tuple] = []
        held, limit = 0, first
        for entry in entries:
            count = len(entry[1])
            if batch and held + count > limit:
                batches.append(batch)
                batch, held, limit = [], 0, size
            batch.append(entry)
            held += count
        if batch:
            batches.append(batch)
        return batches

    async def _assess(
        self, stale: list[tuple], page: dict[str, Any] | None = None
    ) -> AsyncIterator[None]:
        """Decide about these conversations, then about the rest of the page as its state is read."""
        if self.one_request and self.ledger.read_after > self.wall():
            # Too soon to ask the AI again: they wait, and are counted as not read.
            self._hold(stale)
            return
        self._batches_kept, self._saved_as, self._knew = 0, {}, {}
        self._bodies = {}
        async for _ in self._decide_all([], self._sift(page or {}, stale)):
            yield
        missed = self._missed()
        again = [_entry(row) for row in stale if row[0] in missed]
        async for _ in self._decide_all(self._packed(again)):
            yield

    async def _sift(
        self, page: dict[str, Any], stale: list[tuple]
    ) -> AsyncIterator[tuple[list[tuple], dict, list[list[tuple]]]]:
        """Read conversations and let rules settle what they can; the rest is packed for the model.

        Yields what rules settled, what they found, and the batches that are ready to be asked about.
        """
        done, left = 0, []
        # With nothing to show yet, the first question is small and is asked as soon as there is one.
        hurry = not self.ledger.threads and (
            bool(page.get("later")) or len(self._packed([_entry(row) for row in stale])) > 1
        )
        size = FIRST_BATCH_MESSAGES if hurry else SIFT_MESSAGES
        while True:
            if done < len(stale):
                if done and self._out_of_time():
                    self.paused = True
                    return
                group = self._packed([_entry(row) for row in stale[done:]], size, SIFT_MESSAGES)[0]
                done, size = done + len(group), SIFT_MESSAGES
                settled, found = await self._settle(group)
                left += [entry for entry in group if entry[0] not in found]
                first = FIRST_BATCH_MESSAGES if hurry else MODEL_BATCH_MESSAGES
                *ready, last = self._packed(left, first) or [[]]
                if hurry and last and not ready:
                    ready, last = [last], []
                hurry, left = hurry and not ready, last
                yield settled, found, ready
            elif page.get("later"):
                chunk = page["later"][:LATER_STATE_CHUNK]
                try:
                    states = await self._read(lambda reader, ids=chunk: reader.thread_states(ids))
                except GmailMetadataError as exc:
                    if exc.code != "retryable":
                        raise
                    # Gmail stayed busy: what was found is kept and the next run goes on from here.
                    self.paused = True
                    break
                page["later"] = page["later"][LATER_STATE_CHUNK:]
                page["threads"].update(
                    {thread: {"members": held} for thread, held in states.items()}
                )
                stale.extend(self._stale(states))
            else:
                break
        if left:
            yield [], {}, [left]

    async def _settle(
        self, group: list[tuple]
    ) -> tuple[list[tuple], dict[str, tuple[list, list, list, list, list]]]:
        """Read these conversations and settle by rule the ones that need no model (see mail_rules)."""
        rows = await self._fetch_batch(group)
        now, contacts = self.wall(), self.ledger.contacts()
        threads = {thread for thread, *_ in group}
        asked = [f["anchors"] for f in self.ledger.findings(threads, now) if f["target_kind"]]
        found: dict[str, tuple[list, list, list, list, list]] = {}
        for thread, context, _, rest, _ in group:
            held = [row for row in rows if row["thread_id"] == thread]
            self._bodies[thread] = held
            if rest or len(held) != len(context):
                continue
            packet = brief.build_packet(held, now=self.started, limit=None, contacts=contacts)
            raw = mail_rules.settle(packet)
            if raw is None:
                continue
            # What names the same order or file as something still open may change it: the model reads both.
            named = set(mail_related.anchors_of(held, self.credential))
            if any(named & anchors for anchors in asked):
                continue
            verified = brief.verify_items(
                raw, packet, owner_user_id=self.owner, account=self.credential, seal=self.seal
            )
            if verified["rejected"]:
                continue
            found[thread] = (
                [],
                verified["updates"],
                verified["reminders"],
                [],
                verified.get("closings", []),
            )
            del self._bodies[thread]
        self._knew.update(dict.fromkeys(found, self._batches_kept))
        ruled = [row for row in rows if row["thread_id"] in found]
        self._contacts.update(_contributions(ruled))
        self._remember_relations(ruled, found)
        self.settled += len(found)
        return [entry for entry in group if entry[0] in found], found

    async def _decide_all(
        self, batches: list[list[tuple]], rest: AsyncIterator | None = None
    ) -> AsyncIterator[None]:
        """Up to `at_once` batches at a time, each saved as soon as it is decided.

        `rest` brings more of them, and what rules settled, while there is room for more.
        """
        tasks = self._running = []
        kept: set[int] = set()
        self._asked, self._kept = batches, kept
        more = True

        while True:
            if (
                rest is not None
                and more
                and self._arriving is None
                and len(batches) - len(tasks) < self.at_once
            ):
                self._arriving = asyncio.ensure_future(anext(rest, None))
            if any(task.done() and task.exception() for task in tasks):
                await self._fail()
            if self._arriving is not None and self._arriving.done():
                if self._arriving.exception():
                    await self._fail()
                found = self._arriving.result()
                self._arriving = None
                if found is None:
                    rest = None
                    continue
                settled, decided, asking = found
                batches.extend(asking)
                if settled:
                    await self._keep(settled, (decided, {}))
                    yield
                continue
            while more and len(tasks) < len(batches) and self._active() < self.at_once:
                if tasks and self._out_of_time():
                    self.paused, more = True, False
                else:
                    tasks.append(asyncio.create_task(self._decide_batch(batches[len(tasks)])))
            ready = [i for i, task in enumerate(tasks) if task.done() and i not in kept]
            if ready:
                await self._keep(batches[ready[0]], tasks[ready[0]].result())
                kept.add(ready[0])
                yield
                await self._save()
                continue
            if self._news.is_set():
                self._news.clear()
                self._require_selection()
                yield
                continue
            waiting = [task for task in tasks if not task.done()]
            if self._arriving is not None:
                waiting.append(self._arriving)
            if not waiting:
                return
            news = asyncio.create_task(self._news.wait())
            try:
                await asyncio.wait([*waiting, news], return_when=asyncio.FIRST_COMPLETED)
            finally:
                news.cancel()

    def _active(self) -> int:
        return sum(not task.done() for task in self._running)

    async def _fail(self) -> None:
        """Stop the rest and raise the first failure, keeping what other batches had decided."""
        ended = [*self._running, *([self._arriving] if self._arriving is not None else [])]
        failure = next(exc for task in ended if task.done() and (exc := task.exception()))
        await self._stop_and_keep()
        raise failure

    async def _stop_and_keep(self) -> None:
        """Stop the batches still being decided. What the others had already decided is kept, if the
        grant still allows it, so the next run does not ask about it again."""
        decided = [
            (batch, task)
            for i, (batch, task) in enumerate(zip(self._asked, self._running, strict=False))
            if i not in self._kept and task.done() and not task.cancelled() and not task.exception()
        ]
        await self._stop()
        try:
            for batch, task in decided:
                await self._keep(batch, task.result())
        except Exception:
            _logger.info("private_mail_sync decided_not_kept")

    async def _stop(self) -> None:
        tasks, self._running = [*self._running], []
        if self._arriving is not None:
            tasks.append(self._arriving)
            self._arriving = None
        if self._reading is not None:
            tasks.append(self._reading)
            self._reading = None
        self._early.clear()
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)

    def _missed(self) -> set[str]:
        """Conversations to ask about once more, now that a related one is known.

        Batches read at the same time do not see each other's findings. When one holds an open request
        or a date and another, naming the same reference, says later that it was done or moved, the
        first is read again with that finding beside it.
        """
        held = [
            finding
            for finding in self.ledger.findings(set(), self.wall())
            if finding["thread"] in self._saved_as
        ]
        return {
            asked["thread"]
            for asked in held
            if asked["target_kind"] is not None
            for later in held
            if self._saved_as[later["thread"]] != self._saved_as[asked["thread"]]
            and later["anchors"] & asked["anchors"]
            and later["on"] >= asked["on"]
            and (later["target_kind"] is None or (later["date"] and later["date"] != asked["date"]))
            and self._saved_as[later["thread"]] >= self._knew[asked["thread"]]
            and self._saved_as[asked["thread"]] >= self._knew[later["thread"]]
        }

    def _show_early(self, thread: str, cards: list, updates: list, reminders: list) -> None:
        """Show what was verified about a conversation while its batch is still being decided.

        Only one not known yet: the saved finding of any other stands until its new one is complete.
        """
        if thread not in self.ledger.threads and (cards or updates or reminders):
            self._early[thread] = (cards, updates, reminders)
            self._news.set()

    def _listener(
        self, packet: brief.Packet, thread_of: dict[str, str], rest_of: dict[str, list]
    ) -> Callable[[str], None]:
        """Hears one answer as it is written, and shows each attention item once it is verified, so
        the first one waits for nothing that is written after it."""
        checked = 0

        def heard(text: str) -> None:
            nonlocal checked
            items = brief.finished_attention(text)
            if len(items) <= checked:
                return
            checked = len(items)
            verified = brief.verify_items(
                {"attention": items, "updates": []},
                packet,
                owner_user_id=self.owner,
                account=self.credential,
                seal=self.seal,
            )
            for card in verified["attention"]:
                alias = card["_thread"]
                thread = thread_of.get(alias)
                # One that failed a check, or was shown in part, is settled by the finished answer.
                if thread and not rest_of.get(thread) and not {alias, None} & verified["flagged"]:
                    self._show_early(thread, [card], [], [])

        return heard

    async def _ask(self, prompt: str, heard: Callable[[str], None]) -> dict[str, Any]:
        for attempt in range(1, _MODEL_ATTEMPTS + 1):
            try:
                answer: dict[str, Any] = await brief._run_gene(
                    prompt, self.owner, self.consent, model=self.model, on_partial_text=heard
                )
                return answer
            except MailOverviewError as exc:
                if exc.code != "BRIEF_UNAVAILABLE" or attempt == _MODEL_ATTEMPTS:
                    raise
                pause = _MODEL_RETRY_PAUSE_SECONDS
                if is_resource_exhausted(exc):
                    pause = _RATE_LIMIT_PAUSE_SECONDS
                    self.at_once = max(1, self.at_once // 2)
                await asyncio.sleep(pause * attempt)
        raise AssertionError("unreachable")

    async def _fetch(
        self, ids: list[str], owner_of: dict[str, str], newest: set[str]
    ) -> list[dict]:
        """The readable text of these messages. A conversation's newest message is read further."""

        async def read(chunk: list[str]) -> list[dict]:
            budgets = {message: BRIEF_TEXT_BYTES_NEWEST for message in chunk if message in newest}
            async with self._fetching:
                got: list[dict] = await self._read(
                    lambda reader: reader.brief_batch(chunk, text_bytes=budgets)
                )
            if any(owner_of.get(row["message_id"]) != row["thread_id"] for row in got):
                raise GmailMetadataError("source_changed")
            if self.delivery:
                self.offered.update(row["message_id"] for row in got)
            return got

        parts = await _together([read(chunk) for chunk in _chunks(ids, FETCH_CHUNK)])
        return [row for part in parts for row in part]

    async def _decide(
        self,
        rows: list[dict],
        sizes: dict[str, int],
        rest_of: dict[str, list[tuple[str, int]]],
        pending: list[str],
    ) -> tuple[dict[str, tuple[list, list, list, list, list]], dict[str, tuple[str, ...]]]:
        """What the model decided about each conversation, asking again about any it did not.

        A conversation comes back decided (with or without findings), or marked as not verified.
        None is ever returned as empty because the model did not get to it.
        """
        found: dict[str, tuple[list, list, list, list, list]] = {
            thread: ([], [], [], [], []) for thread in pending
        }
        unverified: dict[str, tuple[str, ...]] = {}
        everything = ("attention", "updates")
        pool = list(rows)
        owner_of = {row["message_id"]: row["thread_id"] for row in pool}
        widened: set[str] = set()
        todo = set(pending)
        # The first ask, then one more for each time a conversation was not decided about. Giving
        # a conversation the messages it asked for is one extra ask, however many ask for them.
        allowed, rounds = 1 + _COVERAGE_ATTEMPTS, 0
        # When a call runs out of time because it was asked about too much at once, it is asked
        # again about half as many conversations, and then the rest. That is continuation, not a
        # failed scan; it is tried a few times at most.
        halves, only = 0, None
        contacts = self.ledger.contacts()
        # A conversation whose finding failed verification is asked about once more, alone with the
        # same messages: a model that missed a quote usually gets it right the second time. What
        # verified the first time is kept unless the second read verified more.
        retried: set[str] = set()
        # What code rejected the first time, by conversation, so the one repeat can say what to fix.
        feedback: dict[str, tuple[str, ...]] = {}
        stash: dict[str, tuple[list, list, list, list, list]] = {}
        # The owner's other open findings that these conversations may change or be changed by. Chosen
        # once for the whole call from what the ledger already holds: no Gmail read, no model call.
        others = self._others(pool, pending)
        self.related_offered += len(others)
        while todo and rounds < allowed:
            # Once an initial reading consumed the scan budget, checkpoint verified
            # threads before retrying rejects. Do not lose the whole group on disconnect.
            if rounds and stash and todo <= stash.keys() and self._out_of_time():
                break
            rounds += 1
            asking = todo if only is None else todo & only
            subset = [row for row in pool if row["thread_id"] in asking]
            packet = brief.build_packet(
                subset, now=self.started, limit=None, sizes=sizes, contacts=contacts
            )
            thread_of = {message.thread: message.thread_id for message in packet.messages}
            for thread in asking - set(thread_of.values()):
                # Nothing readable came back for it: it cannot be said to hold nothing.
                unverified[thread] = everything
                todo.discard(thread)
            if not packet.messages:
                break
            if self.model is None:
                self.model = self.model_factory()
                if self.model is None:
                    raise MailOverviewError(
                        "PRIVATE_MAIL_MODEL_UNAVAILABLE", "Mail analysis unavailable.", 503
                    )
            try:
                corrections = {
                    alias: list(feedback[thread_id])
                    for alias, thread_id in thread_of.items()
                    if thread_id in feedback
                }
                raw = await self._ask(
                    brief.model_prompt(packet, others, corrections),
                    self._listener(packet, thread_of, rest_of),
                )
            except MailOverviewError as exc:
                asked = sorted(set(thread_of.values()))
                if exc.code != "BRIEF_TIMEOUT" or len(asked) < 2 or halves >= _MAX_HALVINGS:
                    raise
                halves += 1
                allowed += 1
                only = set(asked[: len(asked) // 2])
                continue
            only = None
            self.model_calls += 1
            verified = brief.verify_items(
                raw,
                packet,
                owner_user_id=self.owner,
                account=self.credential,
                seal=self.seal,
                others=others,
            )
            await self.check()
            self._require_selection()
            if verified["rejected"]:
                # Counts by reason code only: no quote, subject, name or address is ever logged.
                _logger.info(
                    "private_mail_sync rejected=%s",
                    json.dumps(verified["rejected"], sort_keys=True),
                )
            reviewed = {thread_of[alias] for alias in verified["reviewed"] if alias in thread_of}
            earlier = {thread_of[alias] for alias in verified["earlier"] if alias in thread_of}
            since: dict[str, float] = {}
            for card in verified["attention"]:
                thread = thread_of.get(card["_thread"])
                if thread is None or thread in widened or thread in earlier:
                    continue
                # A request that stays open from an early message, in a conversation shown in part,
                # may have been settled by a message that was not shown. Code does not judge that: it
                # only makes sure those messages are read once before the request is called open.
                if any(at > card["_since"] for _, at in rest_of.get(thread, [])):
                    earlier.add(thread)
                    since[thread] = card["_since"]
            reviewed -= earlier
            round_items: dict[str, tuple[list, list, list, list, list]] = {
                thread: ([], [], [], [], []) for thread in reviewed
            }
            for slot, section in ((0, "attention"), (1, "updates"), (2, "reminders")):
                for item in verified[section]:
                    owner_thread = thread_of.get(item.get("_thread"))
                    if owner_thread is not None and owner_thread in reviewed:
                        round_items[owner_thread][slot].append(item)
            for link in verified.get("links", []):
                # A link is kept with the conversation this call is assessing (see `_store`), and
                # only once that conversation was decided about.
                holder = link.get("_store")
                if holder in reviewed:
                    round_items[holder][3].append(link)
                    self.related_linked += 1
            for closing in verified.get("closings", []):
                # What a message says was done is kept with the conversation that holds the message.
                if closing.get("_thread") in reviewed:
                    round_items[closing["_thread"]][4].append(closing)
            # A rejection that names no conversation cannot be told apart: every conversation in
            # this call is looked at again later, and what did verify is still shown.
            everyone = None in verified["flagged"]
            flagged = {thread_of.get(alias) for alias in verified["flagged"] if alias is not None}
            sections = tuple(verified["incomplete"]) or ("attention",)
            reasons = verified.get("reasons") or {}
            redo: set[str] = set()
            for thread in reviewed:
                failed = everyone or thread in flagged
                if failed and thread not in retried:
                    redo.add(thread)
                    stash[thread] = round_items[thread]
                    feedback[thread] = tuple(
                        sorted(
                            {
                                code
                                for alias, listed in reasons.items()
                                if alias is None or thread_of.get(alias) == thread
                                for code in listed
                            }
                        )
                    )
                    continue
                items = round_items[thread]
                kept = stash.pop(thread, None)
                if failed and kept is not None and sum(map(len, kept)) > sum(map(len, items)):
                    items = kept
                for slot in range(5):
                    found[thread][slot].extend(items[slot])
                if failed:
                    unverified[thread] = sections
                    codes = {
                        code
                        for alias, listed in reasons.items()
                        if alias is None or thread_of.get(alias) == thread
                        for code in listed
                    }
                    self._why[thread] = tuple(sorted(codes))
            if redo:
                retried |= redo
                allowed += 1
            todo -= reviewed - redo
            for thread in earlier:
                # The messages not shown, newest last. Those after the open request come first.
                rest = [
                    message
                    for message, at in sorted(rest_of.get(thread, []), key=lambda m: m[1])
                    if at > since.get(thread, 0)
                ]
                room = FULL_THREAD_MESSAGES - (sizes.get(thread, 0) - len(rest_of.get(thread, [])))
                if thread in widened or not rest or room <= 0:
                    # It was shown everything there is to show and still cannot tell.
                    unverified[thread] = everything
                    self._why[thread] = ("need_earlier",)
                    todo.discard(thread)
                    continue
                if not widened:
                    allowed += 1
                widened.add(thread)
                fresh = rest[-room:]
                owner_of.update({message: thread for message in fresh})
                pool.extend(await self._fetch(fresh, owner_of, set()))
            if todo:
                # What is settled is shown now, not after the others have been asked about again.
                for thread in reviewed - redo - unverified.keys():
                    cards, updates, reminders, *_ = found[thread]
                    self._show_early(thread, cards, updates, reminders)
        for thread, items in stash.items():
            # Keep the first reading until the next attempt settles it.
            self._why[thread] = feedback.get(thread, ())
            for slot in range(5):
                found[thread][slot].extend(items[slot])
            unverified.setdefault(thread, everything)
        for thread in todo:
            unverified[thread] = everything
        self._contacts.update(_contributions(pool))
        self._remember_relations(pool, found)
        return found, unverified

    def _others(self, rows: list[dict], pending: list[str]) -> dict[str, dict[str, Any]]:
        """The owner's other open findings that these conversations might change or be changed by.

        Read from what the ledger already holds, so it costs no Gmail read and no model call, and it is
        empty (and the prompt unchanged) when the owner has nothing else open.
        """
        self._knew.update(dict.fromkeys(pending, self._batches_kept))
        findings = self.ledger.findings(set(pending), self.wall())
        if not findings:
            return {}
        by_thread: dict[str, list[dict]] = {}
        for row in rows:
            by_thread.setdefault(row["thread_id"], []).append(row)
        anchors = {
            thread: mail_related.anchors_of(by_thread.get(thread, []), self.credential)
            for thread in pending
        }
        profiles = mail_related.profiles_of(list(pending), _contributions(rows), anchors)
        return mail_related.select_others(findings, profiles)

    def _remember_relations(
        self, rows: list[dict], found: dict[str, tuple[list, list, list, list, list]]
    ) -> None:
        """Keep what each conversation names, and the links an earlier read of it made that still stand.

        A conversation read again does not lose a link just because this read did not repeat it: the
        link stays while the message it rests on still says what it quoted. A string check, no model.
        """
        by_thread: dict[str, list[dict]] = {}
        for row in rows:
            by_thread.setdefault(row["thread_id"], []).append(row)
        for thread, thread_rows in by_thread.items():
            self._anchors[thread] = mail_related.anchors_of(thread_rows, self.credential)
        for thread, parts in found.items():
            earlier = self.ledger.links_of(thread)
            statements = self.ledger.closings_of(thread)
            if not earlier and not statements:
                continue
            texts = {
                self.seal(
                    owner_user_id=self.owner, account=self.credential, message_id=row["message_id"]
                ): str(row.get("text") or "")
                for row in by_thread.get(thread, [])
            }
            kept = mail_related.revalidate(earlier, texts, self.ledger.holds)
            new = parts[3]
            ids = {link["id"] for link in new}
            slots = {
                (link["target"]["thread"], link["target"]["key"], link["effect"]) for link in new
            }
            for link in kept:
                slot = (link["target"]["thread"], link["target"]["key"], link["effect"])
                if link["id"] not in ids and slot not in slots:
                    new.append(link)
            # A statement that something was done stands while its message still says it.
            said = {closing["id"] for closing in parts[4]}
            for closing in mail_related.revalidate(statements, texts, self.ledger.holds):
                if closing["id"] not in said and len(parts[4]) < mail_related.MAX_CLOSINGS:
                    parts[4].append(closing)

    async def _fetch_batch(self, batch: list[tuple]) -> list[dict]:
        owner_of = {message: thread for thread, context, _, _, _ in batch for message in context}
        newest = {context[-1] for _, context, _, _, _ in batch if context}
        return await self._fetch(list(owner_of), owner_of, newest)

    async def _decide_batch(
        self, batch: list[tuple]
    ) -> tuple[dict[str, tuple[list, list, list, list, list]], dict[str, tuple[str, ...]]]:
        """Have the model decide about one batch's conversations. Writes nothing."""
        held = [self._bodies.pop(thread, None) for thread, *_ in batch]
        rows = (
            await self._fetch_batch(batch)
            if None in held
            else [row for part in held for row in part or []]
        )
        await self.check()
        self._require_selection()
        sizes = {thread: len(context) + len(rest) for thread, context, _, rest, _ in batch}
        rest_of = {
            thread: [
                (member["id"], member["at"]) for member in members if member["id"] in set(rest)
            ]
            for thread, _, _, rest, members in batch
        }
        return await self._decide(rows, sizes, rest_of, [t for t, *_ in batch])

    async def _keep(self, batch: list[tuple], decided: tuple[dict, dict]) -> None:
        """Save what one batch found, once the grant and the model choice are confirmed again."""
        await self.check()
        self._require_selection()
        now = self.wall()
        found, unverified = decided
        for thread, _, signature, _, _ in batch:
            cards, updates, reminders, links, closings = found[thread]
            self._early.pop(thread, None)
            self.ledger.put(
                thread,
                signature,
                now,
                cards,
                updates,
                unverified=unverified.get(thread, ()),
                reminders=reminders,
                why=self._why.pop(thread, ()),
                contacts=self._contacts.pop(thread, None),
                anchors=self._anchors.pop(thread, None),
                links=links,
                closings=closings,
            )
            self._saved_as.setdefault(thread, self._batches_kept)
            self.assessed += 1
        self._batches_kept += 1

    # -- one request for many conversations -----------------------------------------------------

    def _hold(self, stale: list[tuple]) -> None:
        for thread, members, _ in stale:
            priority = max(
                2 if member.get("starred") else 1 if member.get("important") else 0
                for member in members
            )
            entry = self.ledger.threads.get(thread)
            # A conversation read before counts only the emails that arrived since.
            since = entry[1] if entry else 0
            emails = sum(member["at"] > since for member in members) or len(members)
            self.ledger.hold(thread, priority, self.wall(), emails)

    async def read_together(self, stale: list[tuple], *, requests: int = 1) -> None:
        """Read these changed conversations in at most `requests` AI requests made at once.

        By section, the same mail goes to three requests made together, one for each Overview section,
        and `requests` does not apply. If one of the three fails, none of them is saved.

        Nothing is asked twice: what does not fit, and what an answer did not decide or prove, stays
        in `ledger.waiting`. A failed request holds its conversations and pauses automatic reads for an
        hour. Only a key with no credit is raised. `stale` comes from `_stale`.
        """
        ledger = self.ledger
        if not stale:
            ledger.first_read, ledger.dirty = False, True
            await self._save(force=True)
            return
        self._hold(stale)
        order = sorted(
            stale,
            key=lambda row: (ledger.waiting[row[0]][0], max(m["at"] for m in row[1])),
            reverse=True,
        )
        entries = []
        for row in order:
            thread, context, signature, rest, members = _entry(row)
            if len(members) <= FULL_THREAD_MESSAGES:
                # There is no second ask, so what one would have fetched is shown now.
                context, rest = [member["id"] for member in members], []
            entries.append((thread, context, signature, rest, members))
        size, requests = (SECTION_MESSAGES, 1) if self.by_section else (GROUP_MESSAGES, requests)
        chosen = [
            entry for batch in self._packed(entries, size, size)[:requests] for entry in batch
        ]
        self.model = self.model or self.model_factory()
        if self.model is None:
            raise MailOverviewError(
                "PRIVATE_MAIL_MODEL_UNAVAILABLE", "Mail analysis unavailable.", 503
            )
        # Written before asking: a run that dies, or a second device, does not pay for it again.
        ledger.read_after, ledger.dirty = self.wall() + _FAILED_PAUSE_SECONDS, True
        await self._save(force=True)
        if not self.persisted:
            return
        # Every email goes to the AI here: no rule answers in its place.
        bodies: dict[str, list[dict]] = {}
        for message in await self._fetch_batch(chosen):
            bodies.setdefault(message["thread_id"], []).append(message)
        asked = self._packed(chosen, size, size)[:requests]
        contacts = ledger.contacts()
        questions = []
        for batch in asked:
            rows = [row for entry in batch for row in bodies.pop(entry[0], [])]
            sizes = {entry[0]: len(entry[4]) for entry in batch}
            packet = brief.build_packet(
                rows, now=self.started, limit=None, sizes=sizes, contacts=contacts
            )
            others = self._others(rows, [entry[0] for entry in batch])
            self.related_offered += len(others)
            questions.append((batch, rows, packet, others))

        async def ask(batch, packet, others):
            if not packet.messages:
                return {}
            plain = brief.model_prompt(packet, others, mail_last=True)

            async def request(text, **section):
                self.model_calls += 1
                try:
                    return await brief.run_group_gene(
                        text,
                        self.owner,
                        self.consent,
                        model=self.model,
                        usage=self.usage,
                        **section,
                    )
                except MailOverviewError as exc:
                    return exc

            if self.by_section:
                # Tracked follow-ups keep their own check (`followups_wait_for_group_read`).
                sections = list(brief.SECTION_TASKS)
                parts = await _together([request(plain, section=name) for name in sections])
                failed = [part for part in parts if isinstance(part, MailOverviewError)]
                if failed:
                    return next((f for f in failed if f.code == AI_CREDIT_EXHAUSTED), failed[0])
                return brief.merge_sections(dict(zip(sections, parts, strict=True)))
            prompt = mail_group_read.with_open_requests(self, plain, {entry[0] for entry in batch})
            answer = await request(prompt)
            if isinstance(answer, MailOverviewError):
                return answer
            return mail_group_read.hear(self, prompt, answer)

        answers = await _together(
            [ask(batch, packet, others) for batch, _, packet, others in questions]
        )
        await self.check()
        self._require_selection()
        failures = [answer for answer in answers if isinstance(answer, MailOverviewError)]
        for (batch, rows, packet, others), answer in zip(questions, answers, strict=True):
            if not isinstance(answer, MailOverviewError):
                await self._keep_group(batch, rows, packet, others, answer)
        ledger.read_after = self.wall() + (
            _FAILED_PAUSE_SECONDS if failures else _READ_PAUSE_SECONDS
        )
        ledger.first_read, ledger.dirty = ledger.first_read and bool(failures), True
        await self._save(force=True)
        for failure in failures:
            if failure.code == AI_CREDIT_EXHAUSTED:
                raise failure

    async def _keep_group(self, batch, rows, packet, others, raw) -> None:
        """Save what one answer proved. A conversation it did not prove stays not read, and is asked
        about once more. After that it is shown as not verified, so it does not cost a request for
        every check and still never get an answer."""
        everything = ("attention", "updates")
        verified = brief.verify_items(
            raw,
            packet,
            owner_user_id=self.owner,
            account=self.credential,
            seal=self.seal,
            others=others,
        )
        if verified["rejected"]:
            _logger.info(
                "private_mail_sync rejected=%s", json.dumps(verified["rejected"], sort_keys=True)
            )
        thread_of = {message.thread: message.thread_id for message in packet.messages}
        verdicts = brief._verdicts(raw, packet)
        reviewed = {thread_of[alias] for alias in verified["reviewed"]}
        earlier = {thread_of[alias] for alias in verified["earlier"]}
        hidden = {
            thread: [member["at"] for member in members if member["id"] in set(rest)]
            for thread, _, _, rest, members in batch
        }
        for card in verified["attention"]:
            holder = thread_of.get(card["_thread"])
            if holder and any(at > card["_since"] for at in hidden[holder]):
                earlier.add(holder)
        found: dict[str, tuple[list, list, list, list, list]] = {
            entry[0]: ([], [], [], [], []) for entry in batch
        }
        for slot, section in enumerate(everything + ("reminders",)):
            for item in verified[section]:
                holder = thread_of.get(item.get("_thread"))
                if holder is not None and holder in reviewed:
                    found[holder][slot].append(item)
        for link in verified.get("links", []):
            if link.get("_store") in reviewed:
                found[link["_store"]][3].append(link)
                self.related_linked += 1
        for closing in verified.get("closings", []):
            if closing.get("_thread") in reviewed:
                found[closing["_thread"]][4].append(closing)
        # A rejection that names no conversation: only one the model called empty is surely right.
        flagged = {thread_of.get(alias) for alias in verified["flagged"] if alias is not None}
        if None in verified["flagged"]:
            flagged |= {
                thread for alias, thread in thread_of.items() if verdicts.get(alias) != "nothing"
            }
        kept, unverified, unread = [], {}, []
        for entry in batch:
            thread = entry[0]
            if thread in earlier or thread not in thread_of.values():
                # Asking again cannot help: it is shown as not verified, never as empty.
                unverified[thread] = everything
                self._why[thread] = ("need_earlier",)
                kept.append(entry)
            elif thread in reviewed and thread not in flagged:
                kept.append(entry)
            elif self.ledger.unproven.get(thread) == entry[2]:
                unverified[thread] = everything
                self._why[thread] = ("unproven",)
                kept.append(entry)
            else:
                unread.append(entry)
                if any(found[thread]):
                    # What did verify is shown; with no signature the conversation is read again.
                    kept.append((thread, entry[1], "", entry[3], entry[4]))
        self._contacts.update(_contributions(rows))
        self._remember_relations(rows, found)
        await self._keep(kept, (found, unverified))
        self._hold([(thread, members, signature) for thread, _, signature, _, members in unread])
        self.ledger.unproven.update({entry[0]: entry[2] for entry in unread})

    async def _read_waiting(self, requests: int = MAX_FIRST_REQUESTS) -> AsyncIterator[None]:
        """Read what waits, with the whole window listed, and show it only once it is all answered."""
        ledger = self.ledger
        states: dict[str, list[dict] | None] = {
            thread: self._collected[thread]
            for thread in ledger.waiting
            if thread in self._collected
        }
        for chunk in _chunks([t for t in ledger.waiting if t not in states], THREAD_STATE_CHUNK):
            states.update(await self._read(lambda reader, ids=chunk: reader.thread_states(ids)))
        stale = self._stale(states)
        for thread in states.keys() - {row[0] for row in stale}:
            ledger.waiting.pop(thread, None)
        task = self._reading = asyncio.create_task(self.read_together(stale, requests=requests))
        while not (await asyncio.wait([task], timeout=_HEARTBEAT_SECONDS))[0]:
            yield
        task.result()
        self._reading = None
        _logger.info(
            "private_mail_one_request requests=%d tokens_in=%d tokens_out=%d gmail_calls=%d "
            "seconds=%.1f waiting=%d",
            self.model_calls,
            self.usage["in"],
            self.usage["out"],
            self.gmail_calls,
            self.wall() - (ledger.scan["started"] or self.wall()),
            len(ledger.waiting),
        )
        yield

    # -- the first scan ------------------------------------------------------------------------

    async def _page(self, scan: dict, *, older: bool = False) -> dict[str, Any] | None:
        query = BRIEF_SCAN_QUERY
        if scan["after"]:
            query += f" after:{scan['after']}"
        if scan["before"]:
            query += f" before:{scan['before']}"
        token, baseline = scan["page"], not older and scan["baseline"] is None
        self._page_key = (
            self.owner,
            self.credential,
            self.subject,
            query,
            token,
            self.ledger.scan["started"],
        )
        kept = _take_page(self._page_key, needs_baseline=baseline)
        if kept is not None:
            return kept
        # With nothing to show yet, a few likely urgent conversations are read before the rest.
        first = (
            {"first": FIRST_BATCH_MESSAGES}
            if not self.ledger.threads and not self.one_request
            else {}
        )
        try:
            return await self._read(
                lambda reader: reader.scan_page(
                    query=query, page_token=token, with_baseline=baseline, **first
                )
            )
        except GmailMetadataError as exc:
            # A thread may include years of older mail. Only the listing owns pagination.
            if exc.code == "page_token_expired" and token and query not in self.replayed:
                self.replayed.add(query)
                scan["page"] = None
                self.ledger.dirty = True
                return await self._page(scan, older=older)
            if exc.code not in {"retryable", "page_token_expired"}:
                raise
            self.paused = True
            return None

    async def _extend(self) -> AsyncIterator[None]:
        """One older page per turn, always after catching up on current mail."""
        ledger = self.ledger
        work = ledger.next_extension()
        if not work:
            return
        if self._out_of_time():
            self.paused = True
            return
        page = await self._page(work, older=True)
        if page is None:
            return
        states = {thread: info["members"] for thread, info in page["threads"].items()}
        async for _ in mail_group_read.arrived(self, self._stale(states)):
            yield
        if self.paused:
            # Refresh membership after the next history check so an older page
            # cannot overwrite a new reply received between requests.
            return
        ledger.settle_scan(seen=ledger.scan["seen"] + len(states))
        if page["next"]:
            work["page"] = page["next"]
        else:
            ledger.finish_extension()
        self.paused = bool(ledger.backfill)
        if self.one_request and not ledger.backfill and ledger.waiting:
            # The owner chose this range and all of it is listed: the next run, asked for at once,
            # reads it without waiting for the pause between group reads.
            ledger.first_read, ledger.read_after, ledger.dirty = True, 0.0, True
            self.paused = True

    async def _first_scan(self) -> AsyncIterator[None]:
        ledger = self.ledger
        if not ledger.scan["started"]:
            ledger.settle_scan(started=self.wall())
        if ledger.scan["after"] is None:
            ledger.settle_scan(
                after=ledger.history_floor(ledger.scan["started"])
                if ledger.initial_bootstrap_completed
                else int(ledger.scan["started"] - ledger.window_days() * _DAY_SECONDS)
            )
        while ledger.scan["state"] == "first":
            if self._out_of_time():
                self.paused = True
                return
            page = await self._page(ledger.scan)
            if page is None:
                return
            if ledger.scan["baseline"] is None and page["baseline"]:
                ledger.settle_scan(baseline=page["baseline"], total=None)
            states = {thread: info["members"] for thread, info in page["threads"].items()}
            if self.one_request:
                # Nothing is asked until Gmail has listed the whole window.
                stale = self._stale(states)
                self._hold(stale)
                self._collected.update({thread: members for thread, members, _ in stale})
                if stale:
                    ledger.first_read = True
            else:
                async for _ in self._assess(self._stale(states), page):
                    yield
            if self.paused:
                _keep_page(self._page_key, page)
                await self._save()
                return
            changes: dict[str, Any] = {"seen": ledger.scan["seen"] + len(page["threads"])}
            if page["next"]:
                changes["page"] = page["next"]
                ledger.settle_scan(**changes)
            else:
                # Everything up to the baseline has been read. Later runs read only changes.
                if not ledger.scan["baseline"]:
                    raise GmailMetadataError("invalid_response")
                if ledger.covered_since is None:
                    ledger.covered_since = ledger.scan["after"]
                ledger.initial_bootstrap_completed = True
                ledger.settle_scan(**changes, state="ready", page=None, before=None, after=None)
                if self.one_request:
                    # Shown before the rules or model changed and older than the window: read too.
                    for thread in ledger.stale_shown(self.wall()):
                        ledger.hold(thread, 0, self.wall())
                        ledger.first_read = True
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
                if exc.code == "retryable" or (
                    exc.code == "page_token_expired" and "history" in self.replayed
                ):
                    self.paused = True
                    return
                if exc.code != "page_token_expired" or not page:
                    raise
                self.replayed.add("history")
                page = None
                ledger.settle_history(start=None, page=None, target=None)
                continue
            for chunk in _chunks(result["threads"], THREAD_STATE_CHUNK):
                states = await self._read(lambda reader, ids=chunk: reader.thread_states(ids))
                async for _ in mail_group_read.arrived(self, self._stale(states)):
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
            async for _ in mail_group_read.arrived(self, self._stale(states)):
                yield
            if self.paused:
                await self._save()
                return
        # Never wider than the mailbox window: with no known position the read starts one
        # window back from now, not at the beginning of the mailbox.
        floor = ledger.history_floor(self.wall())
        if anchor and anchor < floor:
            ledger.uncovered_gaps.append({"from": int(anchor), "to": floor})
        ledger.reset_scan(after=max(anchor - _DAY_SECONDS, floor) if anchor else floor)
        ledger.settle_history(id=None, start=None, page=None, target=None)
        self.gap = True
        self.mode = "update"
        await self._save(force=True)

    async def _retry_unverified(self) -> AsyncIterator[None]:
        """A finding that could not be verified is looked at again once its pause is over."""
        for chunk in _chunks(self.ledger.due_again(self.wall()), THREAD_STATE_CHUNK):
            states = await self._read(lambda reader, ids=chunk: reader.thread_states(ids))
            async for _ in mail_group_read.arrived(self, self._stale(states)):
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
            if self.one_request and self.ledger.scan["state"] == "ready":
                due = self.read_now or self.ledger.read_after <= self.wall()
                if (
                    self.ledger.first_read
                    and not self.ledger.backfill
                    and due
                    and (
                        self.read_now
                        or not self.ledger.read_after
                        or await mail_group_read.first_read_again(self)
                    )
                ):
                    self.read_now = False
                    async for _ in self._read_waiting():
                        yield
                if not self.ledger.first_read and not self.ledger.waiting:
                    self.ledger.finish_rescan()
            elif self.ledger.invalidated_at and self.ledger.scan["state"] == "ready":
                async for _ in self._finish_rescan():
                    yield
                if self.paused:
                    return
            self.gap = False
            async for _ in self._follow_history():
                yield
            if self.paused or not self.gap:
                if not self.paused:
                    async for _ in mail_group_read.read_waiting(self):
                        yield
                if not self.paused and not self.one_request:
                    async for _ in self._retry_unverified():
                        yield
                if not self.paused and self.ledger.backfill:
                    async for _ in self._extend():
                        yield
                return

    async def _observe_delivery(self) -> None:
        if self.notification_slot is None:
            return
        from hushh_mcp.services.pod_gmail_doorbell import pod_gmail_doorbell

        slot, credential = self.notification_slot
        try:
            async with asyncio.timeout(1):
                delivery = await pod_gmail_doorbell().queued_work(account_id=slot)
                if delivery and delivery["credentialId"] == credential:
                    self.delivery = delivery
        except Exception:
            # A notification is a hint only. History is authoritative.
            _logger.info("private_mail_sync delivery_unavailable")

    async def _settle_delivery(self) -> None:
        from hushh_mcp.services.pod_gmail_doorbell import pod_gmail_doorbell

        if not self.delivery or self.notification_slot is None:
            return
        offered = self.offered.intersection(self.delivery["messageIds"])
        if not offered:
            return
        try:
            async with asyncio.timeout(1):
                await pod_gmail_doorbell().acknowledge_read(
                    self.delivery, tuple(offered), account_id=self.notification_slot[0]
                )
        except Exception:
            _logger.info("private_mail_sync delivery_pending")

    async def frames(self) -> AsyncIterator[dict[str, Any]]:
        async with _lock(self.owner, self.credential):
            await self.check()
            signature = fingerprint(model_identity())
            now = self.wall()
            self.ledger = await self.store.load(self.credential, self.subject, signature, now)
            await self.check()
            unset = self.ledger.window["days"] is None
            self.ledger = await ensure_window(
                self.store, self.ledger, now, self.legacy_window_choice
            )
            self.mode = "update" if self.ledger.initial_bootstrap_completed else "first"
            if self.history_days is not None or self.history_since is not None:
                try:
                    self.ledger.choose_history(
                        now,
                        days=self.history_days,
                        since=self.history_since,
                        zone=self.history_zone,
                    )
                except ValueError:
                    raise MailOverviewError(
                        "INVALID_MAIL_RANGE", "Choose a valid range.", 422
                    ) from None
                await self._save(force=True)
                if not self.persisted:
                    raise MailOverviewError(
                        "MAIL_RANGE_NOT_SAVED", "Mail history could not be saved.", 503
                    )
            if self.extend_since is not None:
                if not 0 < self.extend_since < now:
                    raise MailOverviewError("INVALID_MAIL_RANGE", "Choose an earlier date.", 422)
                self.ledger.request_extension(self.extend_since)
                await self._save(force=True)
            if unset and self.mode == "first":
                await self.check()
                # The first progress frame comes before Gmail and only after the range is saved.
                yield self._frame(complete=False)
            complete = False
            try:
                if self.ledger.threads:
                    # What was found before is shown at once, from any device, before Gmail is asked.
                    yield self._frame(complete=False, saved=True)
                await self._observe_delivery()
                async for _ in self._steps():
                    await self.check()
                    yield self._frame(complete=False)
                complete = not self.paused and self.ledger.scan["state"] == "ready"
                # A run that ended before the mailbox was up to date asks to be run again.
                self.paused = self.paused or not complete
                frame = self._frame(complete=complete)
                if self.ledger.scan["state"] == "ready":
                    banner = {
                        "needsInput": sum(map(owner_acts, frame["attention"])),
                        "unverified": bool(frame["incomplete"]),
                    }
                    if banner != self.ledger.banner:
                        self.ledger.banner = banner
                        self.ledger.dirty = True
                await self._save(force=True)
                await self.check()
                if self.persisted and not self.ledger.dirty and self.delivery and self.offered:
                    await self._settle_delivery()
                    await self.check()
                frame["scan"]["stored"] = self.persisted
                frame["coverage"]["may_be_partial"] |= not self.persisted
                frame["coverage"]["sync_complete"] &= self.persisted
                yield frame
            finally:
                # A closed screen cancels everything here again and again. What the model already
                # answered is paid for, so it is saved first, but never for longer than this.
                with anyio.move_on_after(_CLOSING_SECONDS, shield=True):
                    await self._stop_and_keep()
                    await mail_group_read.finish(self)
                    await self._save(force=True)
                _logger.info(
                    "private_mail_sync mode=%s threads=%d assessed=%d settled=%d reused=%d dropped=%d "
                    "model_calls=%d gmail_calls=%d related_offered=%d related_linked=%d "
                    "complete=%s paused=%s",
                    self.mode,
                    len(self.ledger.threads),
                    self.assessed,
                    self.settled,
                    self.reused,
                    self.dropped,
                    self.model_calls,
                    self.gmail_calls,
                    self.related_offered,
                    self.related_linked,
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
    window_days=None,
    extend_since=None,
    history_days=None,
    history_since=None,
    history_zone=None,
    notification_slot=None,
    read_now=False,
    background=False,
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
        window_days,
        extend_since,
        history_days,
        history_since,
        notification_slot,
        read_now and mail_one_request_enabled(),
        background=background,
        history_zone=history_zone,
    )
    # Closed with this stream, so a screen that goes away stops the batches still being decided.
    async with aclosing(run.frames()) as frames:
        async for frame in frames:
            yield frame


_volatile = VolatileStore()


def forget_assessments() -> None:
    """Drop everything this runtime remembers without a durable store. For tests and sign-out."""
    _volatile._ledgers.clear()
    _page_memo.clear()
    _recent_reads.clear()
    _slower.clear()
