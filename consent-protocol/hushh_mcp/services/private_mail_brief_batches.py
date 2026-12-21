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
import json
import logging
import time
from collections import OrderedDict
from datetime import datetime, timezone
from functools import partial
from typing import Any, AsyncIterator

from hushh_mcp.services import mail_overview_brief as brief
from hushh_mcp.services import mail_related
from hushh_mcp.services.gmail_metadata_reader import GmailMetadataError
from hushh_mcp.services.mail_overview import (
    BRIEF_SCAN_QUERY,
    BRIEF_TEXT_BYTES_NEWEST,
    MailHistoryExpired,
    MailOverviewError,
)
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
# Batches asked at the same time. Each is its own model call and its own few Gmail reads; what each
# finds is written in order once the group is done. Bounded so a scan never meets the provider's
# rate limit or the private runtime's budget.
PARALLEL_BATCHES = 3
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


async def _assess_once(prompt, owner, consent, model):
    for attempt in range(1, _MODEL_ATTEMPTS + 1):
        try:
            return await brief._run_gene(prompt, owner, consent, model=model)
        except MailOverviewError as exc:
            if exc.code != "BRIEF_UNAVAILABLE" or attempt == _MODEL_ATTEMPTS:
                raise
            await asyncio.sleep(_MODEL_RETRY_PAUSE_SECONDS * attempt)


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
    ):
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
        # What the last read of each conversation found out about why a finding could not be
        # verified, and who it was between. Both are handed to the ledger when the conversation is
        # saved and are never shown.
        self._why: dict[str, tuple[str, ...]] = {}
        self._contacts: dict[str, dict[str, list[Any]]] = {}
        # What each conversation names (salted hashes) and the links its last read established.
        self._anchors: dict[str, list[str]] = {}
        # What one run found out about how its model calls related to other conversations.
        self.related_offered = self.related_linked = 0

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
        attention, updates, unverified = self.ledger.view(now)
        scan = self.ledger.scan
        return {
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
            "reminders": self.ledger.reminders_view(now),
            # Reminders a later message closed (a delivery that arrived, a request withdrawn), so a
            # reminder the owner set for one is lifted instead of ringing for something that is over.
            "closed": self.ledger.closed_reminders(now),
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

    async def _assess(self, stale: list[tuple]) -> AsyncIterator[None]:
        batches: list[list[tuple]] = []
        batch: list[tuple] = []
        size = 0
        for thread, members, signature in stale:
            context, rest = _context(members)
            if batch and size + len(context) > MODEL_BATCH_MESSAGES:
                batches.append(batch)
                batch, size = [], 0
            batch.append((thread, context, signature, rest, members))
            size += len(context)
        if batch:
            batches.append(batch)
        for start in range(0, len(batches), PARALLEL_BATCHES):
            if start and self._out_of_time():
                self.paused = True
                return
            async for _ in self._batch_group(batches[start : start + PARALLEL_BATCHES]):
                yield

    async def _fetch(
        self, ids: list[str], owner_of: dict[str, str], newest: set[str]
    ) -> list[dict]:
        """The readable text of these messages. A conversation's newest message is read further."""
        rows: list[dict] = []
        for chunk in _chunks(ids, FETCH_CHUNK):
            budgets = {message: BRIEF_TEXT_BYTES_NEWEST for message in chunk if message in newest}
            got = await self._read(
                lambda reader, ids=chunk, budgets=budgets: reader.brief_batch(
                    ids, text_bytes=budgets
                )
            )
            if any(owner_of.get(row["message_id"]) != row["thread_id"] for row in got):
                raise GmailMetadataError("source_changed")
            if self.delivery:
                self.offered.update(row["message_id"] for row in got)
            rows.extend(got)
        return rows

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
                raw = await _assess_once(
                    brief.model_prompt(packet, others, corrections),
                    self.owner,
                    self.consent,
                    self.model,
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

    async def _decide_batch(
        self, batch: list[tuple]
    ) -> tuple[dict[str, tuple[list, list, list, list, list]], dict[str, tuple[str, ...]]]:
        """Read one batch's mail and have the model decide about its conversations. Writes nothing."""
        owner_of = {message: thread for thread, context, _, _, _ in batch for message in context}
        newest = {context[-1] for _, context, _, _, _ in batch if context}
        rows = await self._fetch(list(owner_of), owner_of, newest)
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

    async def _batch_group(self, group: list[list[tuple]]) -> AsyncIterator[None]:
        """Up to PARALLEL_BATCHES batches at once; what each found is saved in order afterwards."""
        if self.model is None:
            self.model = self.model_factory()
            if self.model is None:
                raise MailOverviewError(
                    "PRIVATE_MAIL_MODEL_UNAVAILABLE", "Mail analysis unavailable.", 503
                )
        decided = await _together([self._decide_batch(batch) for batch in group])
        await self.check()
        self._require_selection()
        now = self.wall()
        for batch, (found, unverified) in zip(group, decided, strict=True):
            for thread, _, signature, _, _ in batch:
                cards, updates, reminders, links, closings = found[thread]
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
                self.assessed += 1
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
        try:
            return await self._read(
                lambda reader: reader.scan_page(
                    query=query, page_token=token, with_baseline=baseline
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
        async for _ in self._assess(self._stale(states)):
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
            async for _ in self._assess(self._stale(states)):
                yield
            if self.paused:
                _keep_page(self._page_key, page)
                await self._save()
                return
            changes: dict[str, Any] = {"seen": ledger.scan["seen"] + len(states)}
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
                        now, days=self.history_days, since=self.history_since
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
                        "needsInput": len(frame["attention"]),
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
                await self._save(force=True)
                _logger.info(
                    "private_mail_sync mode=%s threads=%d assessed=%d reused=%d dropped=%d "
                    "model_calls=%d gmail_calls=%d related_offered=%d related_linked=%d "
                    "complete=%s paused=%s",
                    self.mode,
                    len(self.ledger.threads),
                    self.assessed,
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
    notification_slot=None,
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
    )
    async for frame in run.frames():
        yield frame


_volatile = VolatileStore()


def forget_assessments() -> None:
    """Drop everything this runtime remembers without a durable store. For tests and sign-out."""
    _volatile._ledgers.clear()
    _page_memo.clear()
