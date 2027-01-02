"""Durable Mail synchronization state for one owner's private agent.

Two things are kept for each connected mailbox, in one sealed object beside the commit log:

* the checkpoint: where the first scan stands, and the Gmail `historyId` the mailbox was last
  settled at, so a later check reads only what changed;
* the ledger: for every conversation already assessed, a signature of the exact messages in it
  and what was found, so an unchanged conversation is never sent to the model again.

This is operational state, not memory. It never holds a message body, a snippet, an attachment or
a header. A finding keeps only what the owner already sees on a card: a short title and reason,
a short verified quote and an opaque sealed source id. The unlocked owner's task service writes
verified commitments to PKM separately.

The object is a rebuildable cache. Losing it costs one assessment pass, never an item the owner
saved. It is sealed with the pod's log key, bound to the owner and the mailbox, written with a
compare-and-swap so a stale process cannot replace a newer one, and read back only after the log
confirms it is open.
"""

from __future__ import annotations

import copy
import hashlib
import json
import logging
import os
import time
from collections import OrderedDict
from datetime import date, datetime, timezone
from typing import Any
from zoneinfo import ZoneInfo

from hushh_mcp.services import mail_card_copy, mail_related, mail_repeats
from hushh_mcp.services.mail_priority import attention_key, card_is_open, update_key
from hushh_mcp.services.pod_bounded_object import ObjectReadTooLarge
from hushh_mcp.services.pod_mail_accounts import MAX_ACCOUNTS

LEDGER_KEY = "projections/mail-sync-v1.bin"
# What the rules read in each receipt email, see mail_receipt_readings.
READINGS_KEY = "projections/mail-receipts-v1.bin"
SCHEMA = 1
# The whole object, all of an owner's mailboxes together.
MAX_OBJECT_BYTES = 24 * 1024 * 1024
# What a conversation found for the owner stays until the conversation changes. A passing update is
# short-lived context, so it is kept this long and then falls away; an action that is still open
# never ages out.
UPDATE_RETENTION_SECONDS = 14 * 86400
# A conversation whose finding could not be verified is assessed again after a pause that grows with
# each failed attempt, not on every check: a model that missed once usually gets it right on the next
# read, so the first two pauses are short (the card the owner is waiting for appears within a minute
# or four of the mail, not after ten); a conversation that keeps failing is left, and the owner
# is told it could not be verified. This was (10 minutes, 1 hour, 6 hours): the mails whose
# first reading was rejected (the ones with several people or several requests) took 12+ minutes.
UNVERIFIED_RETRY_STEPS = (45, 3 * 60, 6 * 3600)
UNVERIFIED_RETRY_SECONDS = UNVERIFIED_RETRY_STEPS[-1]
_RETRY_OVERDUE_SECONDS = 10 * 60
# A conversation that the model could not settle without messages that could not be shown to it is not
# going to read differently soon: it waits the longest pause at once.
_PATIENT_REASONS = frozenset({"need_earlier"})
# How many failed attempts a finding gets before the owner is told it could not be verified. Until
# then the screen says it is being checked again. After that the same words are not paid for again:
# the conversation is read when something in it changes, or when the instructions do.
UNVERIFIED_RECOVERY_ATTEMPTS = 3
# Bump when the Overview instructions or what verification accepts change: every saved finding
# was produced under the old rules, so it is assessed again.
ASSESSMENT_VERSION = 4
# The contact counts kept per conversation are bounded: the people on one conversation, nothing more.
_MAX_CONTACTS_PER_THREAD = 12
# How far back a newly connected mailbox is read, in days, when it has no window of its own yet.
DEFAULT_WINDOW_DAYS = 7
# The windows a mailbox can already hold. The owner picked one of the first four while that choice
# existed, and a mailbox read before that choice was read over 21 days. Each keeps its window.
WINDOW_CHOICES = (1, 7, 30, 90)
# One day is "Today": since midnight where the owner is, so it comes with their time zone.
HISTORY_CHOICES = (1, 3, 7, 30, 90, 180, 365)
LEGACY_WINDOW_DAYS = 21
# A reminder stays in view until the day it is about has passed. It is not a passing update: it
# does not age out with the conversation's last message.
REMINDER_GRACE_DAYS = 1
_MAX_MAILBOXES = MAX_ACCOUNTS

_logger = logging.getLogger(__name__)


def model_identity() -> str:
    """Which model reads this owner's mail, in a form that survives a restart.

    The pod's selection revision is a counter that starts over with every process, so it cannot be
    saved. The provider, model and transport can: a different one assesses differently, a new key
    for the same one does not.
    """
    from hushh_mcp.services.pod_ai_selection import current_ai_selection

    selection = current_ai_selection()
    if selection is None:
        return "default"
    shape = "|".join([selection.provider, selection.model or "", selection.transport or ""])
    return hashlib.sha256(shape.encode("utf-8")).hexdigest()[:12]


def fingerprint(identity: str) -> str:
    """What a saved finding depends on: the rules it was made under and the model that made it."""
    from hushh_mcp.agents.email.runtime import EMAIL_OVERVIEW_BRIEF_SCHEMA

    # `links` and `settled` are optional additions: a conversation read without them says exactly what it
    # said before, so adding them must not send every saved conversation back to the model.
    properties = {
        name: value
        for name, value in EMAIL_OVERVIEW_BRIEF_SCHEMA.get("properties", {}).items()
        if name not in ("links", "settled")
    }
    # `summary` is a finishing line that code can also write from what a saved finding already proved
    # (see mail_card_copy.finish_card), so adding it must not send every saved conversation back to the
    # model either.
    attention = copy.deepcopy(properties.get("attention", {}))
    item = attention.get("items", {})
    # Requalify only older open findings through due_again. An unchanged history
    # checkpoint and conversations without open actions need no new scan.
    optional = {
        "summary",
        "requester",
        "reschedule_missed",
        "request_type",
        "meeting_proposal",
        "delegated_event",
        "commitment",
        "commitment_confidence",
    }
    for field in optional:
        item.get("properties", {}).pop(field, None)
    if "required" in item:
        item["required"] = [name for name in item["required"] if name not in optional]
    if attention:
        properties["attention"] = attention
    shape = json.dumps(
        {**EMAIL_OVERVIEW_BRIEF_SCHEMA, "properties": properties}, sort_keys=True, default=str
    )
    digest = hashlib.sha256(shape.encode("utf-8")).hexdigest()[:12]
    return f"{ASSESSMENT_VERSION}:{digest}:{identity}"


def thread_marks(members: list[dict]) -> str:
    """The importance marks on a conversation, message by message: `id:s`, `id:i` or `id:si` for each
    message that is starred or marked important. Reading, archiving and every other label are not
    part of what a conversation says.

    The mark belongs to the message it is on: a star that moves from one message to another leaves
    the same two or three words "starred" on the conversation, yet says something different about it,
    so the conversation's signature must change with it.
    """
    marks = sorted(
        f"{m['id']}:{'s' if m.get('starred') else ''}{'i' if m.get('important') else ''}"
        for m in members
        if m.get("starred") or m.get("important")
    )
    return ",".join(marks)


def thread_signature(thread: str, message_ids: list[str], marks: str = "") -> str:
    """The exact messages in a conversation and the owner's importance marks on them.

    A reply, a deletion, a move, a star added or removed changes it. A conversation with no marks
    has the signature it always had, so adding this changes nothing for an unmarked conversation.
    """
    body = thread + "|" + "|".join(sorted(message_ids))
    if marks:
        body += "|marks:" + marks
    return hashlib.sha256(body.encode("utf-8")).hexdigest()[:24]


def _scan_state() -> dict[str, Any]:
    return {
        "state": "first",  # first: still reading the mailbox; ready: only changes are read
        "page": None,  # Gmail's token for the next page of the listing
        "before": None,  # the listing's upper date bound, when it continues by date
        "after": None,  # the listing's lower date bound, when it recovers a gap
        "oldest": None,  # the oldest message date reached, in epoch seconds
        "baseline": None,  # the historyId read just before the listing began
        "seen": 0,
        "total": None,
        "started": 0.0,
    }


def _history_state() -> dict[str, Any]:
    return {"id": None, "at": 0.0, "start": None, "page": None, "target": None}


def known_zone(name: Any) -> bool:
    """Whether this names a time zone, as "Europe/Berlin" does."""
    if not isinstance(name, str) or not 1 <= len(name) <= 64:
        return False
    try:
        ZoneInfo(name)
    except (KeyError, ValueError, OSError):
        return False
    return True


def _still_retried(retry: dict[str, Any], now: float) -> bool:
    """Whether a reading that failed is about to be tried again. One long overdue is not: mail read
    in one request is never retried on its own, and what was verified in it must not stay hidden."""
    return (
        int(retry.get("n") or 1) < UNVERIFIED_RECOVERY_ATTEMPTS
        and now <= retry["at"] + _RETRY_OVERDUE_SECONDS
    )


def _retry_due(retry: dict[str, Any] | None, now: float) -> bool:
    """A failed reading is tried again until its attempts are used, then only when its mail changes."""
    return (
        retry is not None
        and int(retry.get("n") or 1) < UNVERIFIED_RECOVERY_ATTEMPTS
        and now >= retry["at"]
    )


def _legacy_meeting(card: dict, ask: dict) -> bool:
    return (
        not card.get("_meeting_proposals_checked")
        and ask.get("status") == "open"
        and ask.get("kind") == "reply"
        and ask.get("request_type") == "meeting_request"
        and "meeting_proposal" not in ask
    )


def _needs_qualification(entry: list[Any]) -> bool:
    """Re-read only legacy open requests whose eligibility was never recorded.

    A fresh rejection is a decision too. A retry keeps its own backoff.
    """
    return entry[4] is None and any(
        ask.get("status") == "open"
        and (
            (not card.get("_commitments_checked") and "auto_track" not in ask)
            or _legacy_meeting(card, ask)
            or (
                not card.get("_request_types_checked")
                and ask.get("kind") == "reply"
                and "request_type" not in ask
            )
        )
        for card in entry[2]
        for ask in card.get("obligations") or []
    )


def _review_only(card: dict) -> dict:
    """Keep a provisional finding visible without granting tracking authority."""
    if not card.get("obligations"):
        return card
    return {
        **card,
        "obligations": [
            {
                key: value
                for key, value in ask.items()
                if key not in ("auto_track", "request_type", "meeting_proposal")
            }
            for ask in card["obligations"]
        ],
    }


class MailboxLedger:
    """One mailbox's checkpoint and assessed conversations. Plain data; no I/O."""

    def __init__(self, credential: str, subject: str, signature: str) -> None:
        self.credential = credential
        self.subject = subject
        self.fingerprint = signature
        self.scan = _scan_state()
        self.history = _history_state()
        # The bootstrap survives history recovery and reassessment under new rules.
        self.initial_bootstrap_completed = False
        self.covered_since: int | None = None
        self.uncovered_gaps: list[dict[str, int]] = []
        self.backfill: dict[str, Any] = {}
        self.banner: dict[str, Any] | None = None
        # How far back this mailbox is read. None: a mailbox that was just connected, which starts with
        # the default window (`start_window`) and keeps it.
        self.window: dict[str, Any] = {"days": None, "at": 0.0}
        # thread id -> [signature, assessed_at, attention, updates, unverified, reminders, contacts,
        #               anchors, links]
        self.threads: dict[str, list[Any]] = {}
        # When the rules or the model changed, what was found before is still shown, and every
        # conversation assessed before this moment is looked at again. 0: nothing is pending.
        self.invalidated_at = 0.0
        # With one-request reading on: conversations not read yet, thread -> [priority, since, emails].
        self.waiting: dict[str, list] = {}
        # Conversations that wait although an answer was given: the model did not decide them, or it
        # said something their mail does not prove. Kept with the signature they were asked with.
        self.unproven: dict[str, str] = {}
        self.read_after = 0.0  # no automatic AI read before this
        self.first_read = False  # the whole-window read has not succeeded yet
        # The group-read record when nothing durable holds it (`update_group`); never dumped.
        self.group: dict[str, Any] = {}
        self.dirty = False

    # -- the first scan's window ---------------------------------------------------------------

    def coverage(self, *, complete: bool, unverified: bool) -> dict[str, Any]:
        # Mail that is listed but not read yet cannot support "nothing needs you".
        unverified = unverified or bool(self.waiting)
        return {
            "messages": len(self.threads),
            "window_days": self.window.get("history_days", self.window_days()),
            "history_since": self.window.get("history_since"),
            "history_choices": list(HISTORY_CHOICES),
            "history_zone": self.window.get("history_zone"),
            "sync_complete": bool(
                complete
                and self.initial_bootstrap_completed
                and self.history["id"]
                and not self.backfill
                and not self.uncovered_gaps
            ),
            "initial_bootstrap_completed": self.initial_bootstrap_completed,
            "covered_since": self.covered_since,
            "extending_since": self.backfill.get("target"),
            "uncovered_gaps": list(self.uncovered_gaps),
            "unverified": unverified,
            "may_be_partial": bool(
                not complete or self.backfill or self.uncovered_gaps or unverified
            ),
        }

    def history_floor(self, now: float) -> int:
        """Owner's current lookback. The first scan always uses the original window."""
        if zone := self.window.get("history_zone"):
            here = datetime.fromtimestamp(now, ZoneInfo(zone))
            return int(here.replace(hour=0, minute=0, second=0, microsecond=0).timestamp())
        days = self.window.get("history_days", self.window_days())
        return int(self.window.get("history_since", now - days * 86400))

    def choose_history(
        self, now: float, *, days: int | None, since: int | None, zone: str | None = None
    ) -> None:
        """Change future recovery and request only missing history. Keep all findings and live progress."""
        preference: dict[str, Any]
        if (days == 1) != (zone is not None) or (zone is not None and not known_zone(zone)):
            raise ValueError("INVALID_MAIL_RANGE")
        if days is not None and since is None and type(days) is int and days in HISTORY_CHOICES:
            preference = {"history_days": days, **({"history_zone": zone} if zone else {})}
        elif days is None and type(since) is int and 0 < since < now:
            preference = {"history_since": since}
        else:
            raise ValueError("INVALID_MAIL_RANGE")
        changed = any(self.window.get(key) != value for key, value in preference.items())
        if changed:
            self.window.pop("history_days", None)
            self.window.pop("history_since", None)
            self.window.pop("history_zone", None)
            self.window.update(preference)
            # A narrower choice must stop outstanding reads beyond the new boundary.
            # A retry of the same choice keeps its original token and fixed bounds.
            self.backfill = {}
            self.dirty = True
        if not self.backfill:
            self.request_extension(self.history_floor(now))
            self.next_extension()

    def request_extension(self, since: int) -> None:
        """Queue an explicit older range. An in-flight page keeps its exact bounds."""
        if self.backfill and self.backfill["target"] <= since:
            return
        self.backfill["target"] = since
        self.dirty = True

    def next_extension(self) -> dict[str, Any] | None:
        """Prefer missing intervals, then older mail. Never replace the live history position."""
        work = self.backfill
        if not work or self.covered_since is None:
            return None
        if "after" in work:
            return work
        target = work["target"]
        for gap in reversed(self.uncovered_gaps):
            if gap["to"] > target:
                start, end = max(target, gap["from"]), gap["to"]
                break
        else:
            start, end = target, self.covered_since
        self.dirty = True
        if start >= end:
            self.backfill = {}
            return None
        # Gmail's date comparisons are exclusive. Include the old lower boundary.
        work.update(after=start, before=end + 1, page=None)
        return work

    def finish_extension(self) -> None:
        work = self.backfill
        start, end = work["after"], work["before"] - 1
        if self.covered_since == end:
            self.covered_since = start
        self.uncovered_gaps = [
            {"from": gap["from"], "to": start} if gap["to"] == end else gap
            for gap in self.uncovered_gaps
            if gap["to"] != end or gap["from"] < start
        ]
        self.backfill = {"target": work["target"]}
        self.dirty = True
        self.next_extension()

    def window_days(self) -> int:
        days = self.window["days"]
        return days if days in (*WINDOW_CHOICES, LEGACY_WINDOW_DAYS) else DEFAULT_WINDOW_DAYS

    def start_window(self, now: float, days: int = DEFAULT_WINDOW_DAYS) -> bool:
        """Give a mailbox that was just connected its window, the default. True when it was given now.

        A mailbox that already has a window, or that is being read or was read before, keeps what it
        has: this never changes one.
        """
        if (
            self.window["days"] is not None
            or self.threads
            or self.scan["started"]
            or self.history["id"]
            or self.scan["state"] != "first"
        ):
            return False
        self.window = {"days": days, "at": now}
        self.dirty = True
        return True

    # -- reading -------------------------------------------------------------------------------

    def fresh(self, thread: str, signature: str, now: float) -> bool:
        """True when this exact conversation was assessed and nothing asks to look again."""
        entry = self.threads.get(thread)
        if entry is None or entry[0] != signature or entry[1] < self.invalidated_at:
            return False
        retry = entry[4]
        return not _retry_due(retry, now) and not _needs_qualification(entry)

    def _parts(self) -> dict[str, mail_related.Part]:
        return {
            thread: mail_related.Part(entry[2], _entry_reminders(entry), _entry_links(entry))
            for thread, entry in self.threads.items()
        }

    def _effective(self, now: float) -> tuple[dict[str, mail_related.Part], list[dict]]:
        """Every conversation's open actions and reminders after the links that still stand."""
        today = datetime.fromtimestamp(now, timezone.utc).date()
        return mail_related.apply_links(self._parts(), today)

    def open_threads(self, now: float) -> set[str]:
        """The conversations that still have something open, after the links that still stand."""
        effective, _ = self._effective(now)
        return {
            thread
            for thread, part in effective.items()
            if any(card_is_open(card) for card in part.cards)
        }

    def unmerged(self, now: float) -> tuple[list[dict], list[dict], set[str]]:
        """Every open action, the updates still current, and what could not be verified, as saved.

        For this agent's own use: each action says which conversation it is in, and whether that
        conversation's last read is only provisional. The marks that tell repeats apart are still
        on, so nothing here is sent out before ``present`` takes them off.
        """
        attention: list[dict] = []
        updates: list[dict] = []
        unverified: set[str] = set()
        effective, _ = self._effective(now)
        for thread, entry in self.threads.items():
            retry = entry[4]
            # Keep verified fragments in the ledger, but do not publish an incomplete
            # set of obligations during a short retry. Other threads stay visible.
            recovering = (
                retry
                and "attention" in retry["sections"]
                and _still_retried(retry, now)
                and not (retry.get("why") and set(retry["why"]) <= _PATIENT_REASONS)
            )
            if not recovering:
                talk = conversation_ref(thread)
                provisional = bool(
                    (retry and "attention" in retry["sections"]) or entry[1] < self.invalidated_at
                )
                for card in effective[thread].cards:
                    card = _review_only(card) if provisional else card
                    attention.append({**card, "conversation": talk, "provisional": provisional})
            updates.extend(item for item in entry[3] if _is_recent(item, entry[1], now))
            if entry[4]:
                unverified.update(entry[4]["sections"])
        return attention, updates, unverified

    def view(self, now: float) -> tuple[list[dict], list[dict], set[str]]:
        """Every open action, then the updates still current, and what could not be verified."""
        attention, updates, unverified = self.unmerged(now)
        today = datetime.fromtimestamp(now, timezone.utc).date()
        # What matters most leads (the level the model gave it), then what is due soon, then what is
        # not dated, and a request overdue by weeks no longer leads its level. Updates read by level,
        # then newest first. A finding saved before levels existed counts as routine.
        # Copies, so a caller can never change what is saved. The order key is not sent on.
        # The same ask in several conversations is one card here, at read time: the saved findings are
        # never rewritten, so a conversation that changes later is still read on its own.
        return (
            [
                _unnamed(present(item, today))
                for item in sorted(
                    mail_repeats.merge_repeats(attention),
                    key=lambda item: attention_key(item, today),
                )
            ],
            [
                _shown(item)
                for item in mail_repeats.merge_update_repeats(sorted(updates, key=update_key))
            ],
            unverified,
        )

    def picture(self, now: float) -> dict[str, Any]:
        """What is saved, shaped like an Overview frame, without asking Gmail anything.

        For this agent's own use, as ``unmerged`` says."""
        attention, updates, unverified = self.unmerged(now)
        return {
            "attention": attention,
            "updates": updates,
            "last_synced_at": int(self.history["at"]) or None,
            "coverage": self.coverage(complete=False, unverified=bool(unverified)),
            "verification": self.verification(now),
        }

    def verification(self, now: float) -> dict[str, Any]:
        """What could not be verified, and whether it is still being looked at again.

        `recovering` is true while every finding in that state still has attempts left: the owner is
        told it is being checked again, not that it failed. Once a finding has used its attempts it is
        reported as not verified.
        """
        held = [entry[4] for entry in self.threads.values() if entry[4]]
        sections = sorted({section for retry in held for section in retry["sections"]})
        return {
            "sections": sections,
            "threads": len(held),
            "recovering": bool(held) and all(_still_retried(retry, now) for retry in held),
        }

    def queue_legacy_meetings(self, now: float) -> None:
        """Use the normal grouped read budget, without disturbing pending retries or history."""
        for thread, entry in self.threads.items():
            if (
                entry[4] is None
                and thread not in self.waiting
                and any(
                    _legacy_meeting(card, ask)
                    for card in entry[2]
                    for ask in card.get("obligations") or []
                )
            ):
                self.hold(thread, 0, now)

    def due_again(self, now: float) -> list[str]:
        """Retry due failures and reassess legacy open commitments on the same bounded path."""
        return [
            thread
            for thread, entry in self.threads.items()
            if _retry_due(entry[4], now) or _needs_qualification(entry)
        ]

    def contacts(self) -> dict[str, dict[str, Any]]:
        """How often the owner and each person wrote to each other, in the conversations read so far.

        Added up from what each conversation contributed, so reading a conversation again replaces its
        part instead of counting it twice, and a forgotten conversation takes its part with it.
        """
        total: dict[str, dict[str, Any]] = {}
        for entry in self.threads.values():
            for address, (sent, received, last) in _entry_contacts(entry).items():
                held = total.setdefault(address, {"sent": 0, "received": 0, "last": None})
                held["sent"] += sent
                held["received"] += received
                if last and (held["last"] is None or last > held["last"]):
                    held["last"] = last
        return total

    def reminders_view(self, now: float) -> list[dict]:
        """Every reminder whose day has not passed, nearest first. They outlive Recent updates."""
        today = datetime.fromtimestamp(now, timezone.utc).date()
        effective, _ = self._effective(now)
        live = [
            item
            for part in effective.values()
            for item in part.reminders
            if _reminder_live(item, today)
        ]
        live.sort(key=lambda item: (str(item.get("event_date") or ""), str(item.get("id") or "")))
        return [_shown(item) for item in live]

    def closed_reminders(self, now: float) -> list[dict]:
        """Reminders a later message closed (completed or cancelled), so one the owner set for them is lifted."""
        _, closed = self._effective(now)
        return closed

    def findings(self, exclude: set[str], now: float) -> list[dict]:
        """What the owner's other conversations hold that a later message could change: an open
        request, an upcoming date, a recent update. After the links that already stand, so a request
        that was settled is not offered again."""
        effective, _ = self._effective(now)
        today = datetime.fromtimestamp(now, timezone.utc).date()
        out: list[dict | None] = []
        for thread, part in effective.items():
            if thread in exclude:
                continue
            entry = self.threads[thread]
            addresses = frozenset(_entry_contacts(entry))
            anchors = frozenset(_entry_anchors(entry))
            for card in part.cards:
                for obligation in card.get("obligations") or []:
                    if obligation.get("status") == "open":
                        out.append(
                            mail_related.request_finding(
                                thread, card, obligation, addresses, anchors
                            )
                        )
            for reminder in part.reminders:
                if _reminder_live(reminder, today):
                    out.append(mail_related.reminder_finding(thread, reminder, addresses, anchors))
            for update in entry[3]:
                if _is_recent(update, entry[1], now):
                    out.append(mail_related.update_finding(thread, update, addresses, anchors))
            for closing in _entry_closings(entry):
                if _closing_standing(closing, entry[1], now):
                    out.append(mail_related.closing_finding(thread, closing, addresses, anchors))
        return [finding for finding in out if finding is not None]

    def links_of(self, thread: str) -> list[dict]:
        entry = self.threads.get(thread)
        return _entry_links(entry) if entry else []

    def settlement_of(self, key: str) -> dict[str, Any] | None:
        """How a later email in another conversation settled or moved the request with this key.

        A request is identified by the message that made it (the sealed id of its first quote). The
        newest closing link wins, then the newest change of date; what comes back names the later email
        by its sealed id so the owner can open it. Read from links the ledger already proved.
        """
        closing: dict | None = None
        moving: dict | None = None
        for entry in self.threads.values():
            for link in _entry_links(entry):
                target = link.get("target") if isinstance(link.get("target"), dict) else {}
                evidence = link.get("evidence") if isinstance(link.get("evidence"), dict) else {}
                if (
                    target.get("kind") != "obligation"
                    or target.get("key") != key
                    or not isinstance(evidence.get("source_id"), str)
                ):
                    continue
                rank = (str(link.get("on") or ""), str(link.get("id") or ""))
                if link.get("effect") == "closes":
                    if closing is None or rank > closing["rank"]:
                        closing = {"rank": rank, "link": link}
                elif link.get("effect") == "revises" and link.get("date"):
                    if moving is None or rank > moving["rank"]:
                        moving = {"rank": rank, "link": link}
        if closing is not None:
            link = closing["link"]
            return {
                "outcome": "cancelled" if link.get("outcome") == "cancelled" else "completed",
                "source": link["evidence"]["source_id"],
            }
        if moving is not None:
            link = moving["link"]
            return {"due": str(link["date"]), "source": link["evidence"]["source_id"]}
        return None

    def closings_of(self, thread: str) -> list[dict]:
        entry = self.threads.get(thread)
        return _entry_closings(entry) if entry else []

    def holds(self, source_id: Any, quote: str) -> bool:
        """Whether some finding still quotes this message with this text."""
        for entry in self.threads.values():
            groups = (
                [item for card in entry[2] for item in (card.get("evidence") or [])]
                + [item for update in entry[3] for item in (update.get("evidence") or [])]
                + [
                    item
                    for reminder in _entry_reminders(entry)
                    for item in (reminder.get("evidence") or [])
                ]
                + [closing.get("evidence") for closing in _entry_closings(entry)]
            )
            for item in groups:
                if (
                    isinstance(item, dict)
                    and item.get("source_id") == source_id
                    and " ".join(str(item.get("quote") or "").casefold().split()) == quote
                ):
                    return True
        return False

    def shown_threads(self, now: float) -> list[str]:
        """Conversations behind anything the owner can see: an open action, a current update, a
        reminder, or a finding waiting to be verified. A lost history position checks these first."""
        today = datetime.fromtimestamp(now, timezone.utc).date()
        return [
            thread
            for thread, entry in self.threads.items()
            if entry[2]
            or entry[4]
            or any(_is_recent(item, entry[1], now) for item in entry[3])
            or any(_reminder_live(item, today) for item in _entry_reminders(entry))
        ]

    # -- writing -------------------------------------------------------------------------------

    def put(
        self,
        thread: str,
        signature: str,
        now: float,
        attention: list[dict],
        updates: list[dict],
        unverified: tuple[str, ...] = (),
        reminders: list[dict] | None = None,
        why: tuple[str, ...] = (),
        contacts: dict[str, list[Any]] | None = None,
        anchors: list[str] | None = None,
        links: list[dict] | None = None,
        closings: list[dict] | None = None,
    ) -> None:
        self.waiting.pop(thread, None)
        self.unproven.pop(thread, None)
        held = self.threads.get(thread)
        # The same conversation failing again counts as another attempt; a conversation that changed
        # starts over.
        before = held[4] if held and held[0] == signature and held[4] else None
        attempt = (int(before.get("n") or 1) + 1) if before and unverified else 1
        retry = {
            "at": now + retry_delay(attempt, why),
            "sections": list(unverified),
            "n": attempt,
            "why": sorted(set(why))[:6],
        }
        self.threads[thread] = [
            signature,
            now,
            [
                {
                    **_stored(item),
                    "_commitments_checked": True,
                    "_request_types_checked": True,
                    "_meeting_proposals_checked": True,
                }
                for item in attention
            ],
            [_stored(item) for item in updates],
            retry if unverified else None,
            [_stored(item) for item in reminders or []],
            _contacts_stored(contacts),
            sorted({str(a) for a in anchors or []})[: mail_related.MAX_ANCHORS],
            [_stored_link(link) for link in links or []],
            [_stored_closing(item) for item in (closings or [])[: mail_related.MAX_CLOSINGS]],
        ]
        self.dirty = True

    def answered(self, thread: str, signature: str, now: float) -> None:
        """The owner replied: what waited on their reply is over. What others owe them stays."""
        entry = self.threads[thread]
        cards = []
        for card in entry[2]:
            if card.get("kind") == "reply":
                continue
            if asks := card.get("obligations"):
                remaining = [a for a in asks if a.get("kind") != "reply"]
                if not remaining:
                    continue
                card = {**card, "obligations": remaining}
            cards.append(card)
        entry[0], entry[1], entry[2], entry[4] = signature, now, cards, None
        getattr(self, "waiting", {}).pop(thread, None)
        self.dirty = True

    def hold(self, thread: str, priority: int, since: float, emails: int = 1) -> None:
        """Keep a conversation as not read yet. A higher priority is read first."""
        self.waiting[thread] = [priority, self.waiting.get(thread, [0, since])[1], emails]
        self.dirty = True

    def drop(self, thread: str) -> None:
        waited = self.waiting.pop(thread, None)
        self.unproven.pop(thread, None)
        if self.threads.pop(thread, None) is not None or waited:
            self.dirty = True

    def settle_scan(self, **changes: Any) -> None:
        self.scan.update(changes)
        self.dirty = True

    def settle_history(self, **changes: Any) -> None:
        self.history.update(changes)
        self.dirty = True

    def reset_scan(self, *, after: float | None = None) -> None:
        """Read the mailbox again, from the newest message, keeping what is already known."""
        fresh = _scan_state()
        fresh["after"] = int(after) if after else None
        self.scan = fresh
        self.dirty = True

    def invalidate(self, signature: str, now: float) -> None:
        """The rules or the model changed. Nothing the owner can see is dropped: every saved
        finding stays until its conversation is assessed again under the new ones."""
        self.fingerprint = signature
        self.invalidated_at = now
        self.scan = _scan_state()
        self.history = _history_state()
        self.dirty = True

    def stale_shown(self, now: float) -> list[str]:
        """Saved before the rules or model changed, and still behind something the owner can see."""
        return [
            thread
            for thread in self.shown_threads(now)
            if self.threads[thread][1] < self.invalidated_at
        ]

    def finish_rescan(self) -> None:
        """The whole mailbox was read again: what was not seen in it is gone, and nothing is pending."""
        if not self.invalidated_at:
            return
        for thread in [t for t, entry in self.threads.items() if entry[1] < self.invalidated_at]:
            del self.threads[thread]
        self.invalidated_at = 0.0
        self.dirty = True

    def shrink(self, keep_fraction: float = 0.8) -> bool:
        """Forget the oldest conversations with nothing open, so the object fits its bound.

        An open action is never forgotten. A forgotten conversation is only assessed again if it
        changes. Returns False when nothing more can be forgotten.
        """
        quiet = sorted(
            (
                thread
                for thread, entry in self.threads.items()
                if not entry[2] and not _entry_reminders(entry) and not _entry_links(entry)
            ),
            key=lambda thread: self.threads[thread][1],
        )
        count = int(len(quiet) * (1 - keep_fraction)) or (1 if quiet else 0)
        for thread in quiet[:count]:
            del self.threads[thread]
        if count:
            self.dirty = True
        return bool(count)

    # -- storage -------------------------------------------------------------------------------

    def dump(self) -> dict[str, Any]:
        return {
            "subject": self.subject,
            "fingerprint": self.fingerprint,
            "scan": self.scan,
            "history": self.history,
            "window": self.window,
            "initial_bootstrap_completed": self.initial_bootstrap_completed,
            "covered_since": self.covered_since,
            "uncovered_gaps": self.uncovered_gaps,
            "backfill": self.backfill,
            "banner": self.banner,
            "threads": self.threads,
            "invalidatedAt": self.invalidated_at,
            **({"waiting": self.waiting} if self.waiting else {}),
            **({"unproven": self.unproven} if self.unproven else {}),
            **({"readAfter": self.read_after} if self.read_after else {}),
            **({"firstRead": True} if self.first_read else {}),
        }

    @classmethod
    def restore(
        cls, raw: Any, credential: str, subject: str, signature: str, now: float
    ) -> MailboxLedger:
        """What was saved. A ledger made for another Google account is not used at all. One made
        under other rules or another model keeps its findings and is assessed again."""
        ledger = cls(credential, subject, signature)
        if (
            not isinstance(raw, dict)
            or raw.get("subject") != subject
            or not isinstance(raw.get("scan"), dict)
            or not isinstance(raw.get("history"), dict)
            or not isinstance(raw.get("threads"), dict)
        ):
            return ledger
        threads: dict[str, list[Any]] = {}
        for thread, entry in raw["threads"].items():
            if (
                isinstance(thread, str)
                and isinstance(entry, list)
                and 5 <= len(entry) <= 10
                and isinstance(entry[0], str)
                and isinstance(entry[1], (int, float))
                and isinstance(entry[2], list)
                and isinstance(entry[3], list)
                and (entry[4] is None or isinstance(entry[4], dict))
                and (len(entry) < 6 or isinstance(entry[5], list))
                and (len(entry) < 7 or isinstance(entry[6], dict))
                and (len(entry) < 8 or isinstance(entry[7], list))
                and (len(entry) < 9 or isinstance(entry[8], list))
                and (len(entry) < 10 or isinstance(entry[9], list))
            ):
                # A conversation saved before reminders, contact counts, anchors, links or closing
                # statements existed has none.
                threads[thread] = [*entry, *_DEFAULT_TAIL[len(entry) - 5 :]]
                # Never share the defaults between conversations.
                threads[thread][5:] = [
                    list(threads[thread][5]),
                    dict(threads[thread][6]),
                    list(threads[thread][7]),
                    list(threads[thread][8]),
                    list(threads[thread][9]),
                ]
        ledger.scan = {
            **_scan_state(),
            **{k: v for k, v in raw["scan"].items() if k in _scan_state()},
        }
        ledger.history = {
            **_history_state(),
            **{k: v for k, v in raw["history"].items() if k in _history_state()},
        }
        ledger.threads = threads
        window = raw.get("window")
        if (
            isinstance(window, dict)
            and window.get("days") in (*WINDOW_CHOICES, LEGACY_WINDOW_DAYS)
            and isinstance(window.get("at"), (int, float))
        ):
            ledger.window = {"days": window["days"], "at": float(window["at"])}
            if window.get("history_days") in HISTORY_CHOICES and (
                window["history_days"] != 1 or known_zone(window.get("history_zone"))
            ):
                ledger.window["history_days"] = window["history_days"]
                if window["history_days"] == 1:
                    ledger.window["history_zone"] = window["history_zone"]
            elif type(window.get("history_since")) is int and window["history_since"] > 0:
                ledger.window["history_since"] = window["history_since"]
        elif (
            threads
            or raw["scan"].get("started")
            or raw["history"].get("id")
            or ledger.scan["state"] != "first"
        ):
            # A mailbox read before it had a window keeps the window it was read with, even if every
            # saved finding was since cleared.
            ledger.window = {"days": LEGACY_WINDOW_DAYS, "at": 0.0}
        # Older checkpoints already finished the first scan even for empty accounts.
        ledger.initial_bootstrap_completed = (
            raw.get(
                "initial_bootstrap_completed",
                ledger.scan["state"] == "ready" and bool(ledger.history["id"]),
            )
            is True
        )
        since = raw.get("covered_since")
        if isinstance(since, int):
            ledger.covered_since = since
        elif ledger.initial_bootstrap_completed:
            start = ledger.window["at"] or ledger.scan["started"] or ledger.history["at"]
            if start:
                ledger.covered_since = int(start - ledger.window_days() * 86400)
        if isinstance(raw.get("uncovered_gaps"), list):
            ledger.uncovered_gaps = raw["uncovered_gaps"]
        if isinstance(raw.get("backfill"), dict):
            ledger.backfill = raw["backfill"]
        if isinstance(raw.get("banner"), dict):
            ledger.banner = raw["banner"]
        # Old date fallback derived an unsafe upper bound from an entire thread.
        if ledger.scan["state"] == "first" and ledger.scan["before"] is not None:
            ledger.settle_scan(before=None, page=None)
        if isinstance(raw.get("waiting"), dict):
            ledger.waiting = {
                str(thread): list(entry)
                for thread, entry in raw["waiting"].items()
                if isinstance(entry, list) and len(entry) == 3
            }
        if isinstance(raw.get("unproven"), dict):
            ledger.unproven = {
                str(thread): held
                for thread, held in raw["unproven"].items()
                if isinstance(held, str) and thread in ledger.waiting
            }
        if isinstance(raw.get("readAfter"), (int, float)):
            ledger.read_after = float(raw["readAfter"])
        ledger.first_read = raw.get("firstRead") is True
        pending = raw.get("invalidatedAt")
        ledger.invalidated_at = float(pending) if isinstance(pending, (int, float)) else 0.0
        if raw.get("fingerprint") != signature:
            ledger.invalidate(signature, now)
        return ledger


# What a conversation saved with fewer parts is given for the missing ones: reminders, contacts,
# anchors, links, closing statements (the first five slots after the five every entry has; entry[5:]).
_DEFAULT_TAIL: tuple[Any, ...] = ([], {}, [], [], [])


def _entry_anchors(entry: list[Any]) -> list[str]:
    held = entry[7] if len(entry) > 7 and isinstance(entry[7], list) else []
    return [item for item in held if isinstance(item, str)]


def _entry_links(entry: list[Any]) -> list[dict]:
    held = entry[8] if len(entry) > 8 and isinstance(entry[8], list) else []
    return [item for item in held if isinstance(item, dict)]


def _entry_closings(entry: list[Any]) -> list[dict]:
    held = entry[9] if len(entry) > 9 and isinstance(entry[9], list) else []
    return [item for item in held if isinstance(item, dict)]


def _stored_closing(closing: dict) -> dict:
    return {key: copy.deepcopy(value) for key, value in closing.items() if not key.startswith("_")}


def _stored_link(link: dict) -> dict:
    return {key: copy.deepcopy(value) for key, value in link.items() if not key.startswith("_")}


def _entry_reminders(entry: list[Any]) -> list[dict]:
    return entry[5] if len(entry) > 5 and isinstance(entry[5], list) else []


def _entry_contacts(entry: list[Any]) -> dict[str, tuple[int, int, str | None]]:
    held = entry[6] if len(entry) > 6 and isinstance(entry[6], dict) else {}
    out: dict[str, tuple[int, int, str | None]] = {}
    for address, value in held.items():
        if (
            isinstance(address, str)
            and isinstance(value, list)
            and len(value) == 3
            and isinstance(value[0], int)
            and isinstance(value[1], int)
        ):
            out[address] = (value[0], value[1], value[2] if isinstance(value[2], str) else None)
    return out


def _contacts_stored(contacts: dict[str, list[Any]] | None) -> dict[str, list[Any]]:
    """The people on one conversation: address -> [owner wrote, they wrote, last day], the busiest
    first and never more than a dozen."""
    if not contacts:
        return {}
    busiest = sorted(contacts.items(), key=lambda pair: -(int(pair[1][0]) + int(pair[1][1])))
    return {address: list(value) for address, value in busiest[:_MAX_CONTACTS_PER_THREAD]}


def retry_delay(attempt: int, why: tuple[str, ...] | list[str] = ()) -> float:
    """How long to wait before reading a conversation again after its `attempt`-th failure."""
    if why and set(why) <= _PATIENT_REASONS:
        return UNVERIFIED_RETRY_STEPS[-1]
    return UNVERIFIED_RETRY_STEPS[min(max(attempt, 1), len(UNVERIFIED_RETRY_STEPS)) - 1]


def _reminder_live(item: dict, today: Any) -> bool:
    try:
        day = datetime.fromisoformat(str(item["event_date"])).date()
    except (KeyError, ValueError):
        return False
    return (today - day).days <= REMINDER_GRACE_DAYS


def _closing_standing(closing: dict, assessed_at: float, now: float) -> bool:
    """A statement that something was done stays available to settle a request read later, for a while."""
    try:
        moment = datetime.fromisoformat(str(closing["on"])).replace(tzinfo=timezone.utc).timestamp()
    except (KeyError, ValueError):
        moment = assessed_at
    return now - moment <= mail_related.CLOSING_RETENTION_DAYS * 86400


def _is_recent(item: dict, assessed_at: float, now: float) -> bool:
    """An update is short-lived context: it is shown while the message behind it is recent."""
    try:
        moment = datetime.fromisoformat(str(item["on"])).replace(tzinfo=timezone.utc).timestamp()
    except (KeyError, ValueError):
        moment = assessed_at
    return now - moment <= UPDATE_RETENTION_SECONDS


def conversation_ref(thread: str) -> str:
    """Names one conversation among the saved findings. It never reveals Gmail's own id."""
    return hashlib.sha256(f"mail-conversation:{thread}".encode()).hexdigest()[:24]


def _shown(item: dict) -> dict:
    return {
        key: value
        for key, value in item.items()
        if key
        not in (
            "_sort",
            "_thread",
            "_since",
            "_at",
            "_commitments_checked",
            "_request_types_checked",
            "_meeting_proposals_checked",
            *mail_repeats.PRIVATE_KEYS,
        )
    }


def present(card: dict, today: date) -> dict:
    """A card after its repeats are folded, with its words finished and its private marks off."""
    return _shown(mail_card_copy.finish_card(card, today=today))


def _unnamed(card: dict) -> dict:
    """The app is not told which conversation a card is in, or how this agent holds it."""
    return {k: v for k, v in card.items() if k not in ("conversation", "provisional")}


def _stored(item: dict) -> dict:
    kept = {
        key: value
        for key, value in copy.deepcopy(item).items()
        if key not in ("_thread", "_since", "_at")
    }
    if "_sort" in kept:
        kept["_sort"] = list(kept["_sort"])
    return kept


class VolatileStore:
    """The same port without a durable log: a pod with none keeps this runtime's memory only."""

    def __init__(self) -> None:
        self._ledgers: OrderedDict[tuple[str, str], MailboxLedger] = OrderedDict()

    async def load(
        self, credential: str, subject: str, signature: str, now: float
    ) -> MailboxLedger:
        held = self._ledgers.get((credential, subject))
        if held is None:
            held = MailboxLedger(credential, subject, signature)
            self._ledgers[(credential, subject)] = held
        elif held.fingerprint != signature:
            held.invalidate(signature, now)
        self._ledgers.move_to_end((credential, subject))
        while len(self._ledgers) > _MAX_MAILBOXES:
            self._ledgers.popitem(last=False)
        return held

    async def save(self, ledger: MailboxLedger, *, initialize: bool = False) -> bool:
        ledger.dirty = False
        return True

    async def update_group(self, credential: str, subject: str, change: Any) -> Any:
        """`SealedStore.update_group`, held on this runtime's ledger."""
        own: dict[str, Any] = {}
        others = []
        for key, ledger in self._ledgers.items():
            if key == (credential, subject):
                own = copy.deepcopy(ledger.group)
            elif ledger.group:
                others.append(ledger.group)
        new, result = change(own, others)
        if new is not None:
            held = self._ledgers.get((credential, subject))
            if held is None:
                held = self._ledgers[(credential, subject)] = MailboxLedger(credential, subject, "")
            held.group = new
        return result

    async def forget(self, credential: str) -> None:
        for key in [key for key in self._ledgers if key[0] == credential]:
            del self._ledgers[key]


class SealedStore:
    """The ledger in the pod's own object store, sealed with the pod's log key."""

    key = LEDGER_KEY

    def __init__(self, log: Any, *, owner: str, hushh_id: str) -> None:
        if not owner or not hushh_id or getattr(log, "_owner_id", None) != hushh_id:
            raise ValueError("Mail sync storage needs the owner's own log")
        self._log, self._owner, self._hushh_id = log, owner, hushh_id

    async def _read(self) -> tuple[dict[str, Any], Any]:
        await self._log.require_open()
        try:
            blob, generation = await self._log._store.get_bounded_with_generation(
                self.key, max_bytes=MAX_OBJECT_BYTES + 1024 * 1024
            )
        except ObjectReadTooLarge:
            # Never written by this code, so it is not ours to read or replace.
            raise RuntimeError("MAIL_SYNC_OBJECT_TOO_LARGE") from None
        if blob is None:
            return {}, generation
        try:
            record = self._log._unseal(blob)
        except Exception:
            raise RuntimeError("MAIL_SYNC_UNREADABLE") from None
        mailboxes = record.get("mailboxes")
        if (
            record.get("kind") != self.key
            or record.get("schema") != SCHEMA
            or record.get("owner") != self._owner
            or record.get("hushhId") != self._hushh_id
            or not isinstance(mailboxes, dict)
        ):
            raise RuntimeError("MAIL_SYNC_UNREADABLE")
        return mailboxes, generation

    async def load(
        self, credential: str, subject: str, signature: str, now: float
    ) -> MailboxLedger:
        mailboxes, _ = await self._read()
        await self._log.require_open()
        return MailboxLedger.restore(mailboxes.get(credential), credential, subject, signature, now)

    async def save(self, ledger: MailboxLedger, *, initialize: bool = False) -> bool:
        """Write this mailbox, leaving every other one as it is. False when it was not stored."""
        for _ in range(4):
            mailboxes, generation = await self._read()
            if initialize:
                saved = MailboxLedger.restore(
                    mailboxes.get(ledger.credential),
                    ledger.credential,
                    ledger.subject,
                    ledger.fingerprint,
                    0.0,
                )
                if saved.window["days"] is not None:
                    # A concurrent request initialized this mailbox. Its choice wins.
                    return False
            prior = mailboxes.get(ledger.credential)
            # The group-read record is only ever changed by `update_group`; a save carries it on.
            group = (
                {"group": prior["group"]}
                if isinstance(prior, dict)
                and prior.get("subject") == ledger.subject
                and "group" in prior
                else {}
            )
            mailboxes[ledger.credential] = {**ledger.dump(), **group}
            for stale in list(mailboxes)[:-_MAX_MAILBOXES]:
                del mailboxes[stale]
            blob = self._seal(mailboxes)
            while len(blob) > MAX_OBJECT_BYTES:
                if not ledger.shrink():
                    return False
                mailboxes[ledger.credential] = {**ledger.dump(), **group}
                blob = self._seal(mailboxes)
            try:
                written = await self._log._store.put_if_generation(LEDGER_KEY, blob, generation)
            except Exception:
                _logger.warning("pod.mail_sync_write_unconfirmed")
                return False
            await self._log.require_open()
            if written is not None:
                ledger.dirty = False
                return True
        return False

    async def update_group(self, credential: str, subject: str, change: Any) -> Any:
        """Change one mailbox's group-read record with a compare-and-swap.

        `change(record, records_of_other_mailboxes)` returns (new record or None, result). It is
        asked again when another writer got there first, so two devices cannot both claim a read.
        """
        for _ in range(4):
            mailboxes, generation = await self._read()
            held = mailboxes.get(credential)
            if not isinstance(held, dict) or held.get("subject") != subject:
                held = {"subject": subject}
            others = [
                value["group"]
                for key, value in mailboxes.items()
                if key != credential and isinstance(value.get("group"), dict)
            ]
            new, result = change(copy.deepcopy(held.get("group") or {}), others)
            if new is None:
                return result
            mailboxes[credential] = {**held, "group": new}
            written = await self._log._store.put_if_generation(
                LEDGER_KEY, self._seal(mailboxes), generation
            )
            await self._log.require_open()
            if written is not None:
                return result
        raise RuntimeError("MAIL_SYNC_GROUP_NOT_STORED")

    def _seal(self, mailboxes: dict[str, Any]) -> bytes:
        return self._log._seal(
            {
                "kind": self.key,
                "schema": SCHEMA,
                "owner": self._owner,
                "hushhId": self._hushh_id,
                "mailboxes": mailboxes,
            }
        )

    async def forget(self, credential: str) -> None:
        """Remove one mailbox's state when it is disconnected or its permission is revoked."""
        for _ in range(4):
            mailboxes, generation = await self._read()
            if credential not in mailboxes:
                return
            del mailboxes[credential]
            written = await self._log._store.put_if_generation(
                self.key, self._seal(mailboxes), generation
            )
            if written is not None:
                return


async def ensure_window(
    store: VolatileStore | SealedStore,
    ledger: MailboxLedger,
    now: float,
    initial_days: int | None = None,
) -> MailboxLedger:
    """Assign and confirm the first range, or adopt the winning concurrent write."""
    if not ledger.start_window(now, initial_days or DEFAULT_WINDOW_DAYS):
        return ledger
    if await store.save(ledger, initialize=True):
        return ledger
    saved = await store.load(ledger.credential, ledger.subject, ledger.fingerprint, now)
    if saved.window["days"] is None:
        raise RuntimeError("MAIL_SYNC_WINDOW_NOT_STORED")
    return saved


def resolve_store(
    owner: str, *, require_durable: bool = False, session_only: bool = False
) -> VolatileStore | SealedStore:
    """The owner's durable store when this pod has a log, else this runtime's memory."""
    hushh_id = (os.environ.get("HUSSH_ID") or "").strip()
    if not hushh_id:
        if session_only:
            raise RuntimeError("MAIL_SYNC_STORE_UNAVAILABLE")
        return _volatile
    try:
        from hushh_mcp.services.pod_memory_service import _resolve_log
        from hushh_mcp.services.pod_session_authority import active_session_authority

        authority = active_session_authority()
        log = getattr(getattr(authority, "_store", None), "_log", None)
        if not session_only and (log is None or getattr(log, "_owner_id", None) != hushh_id):
            log = _resolve_log()
        if log is not None and getattr(log, "_owner_id", None) == hushh_id:
            return SealedStore(log, owner=owner, hushh_id=hushh_id)
    except Exception:
        _logger.warning("pod.mail_sync_store_unavailable")
    if require_durable or session_only:
        raise RuntimeError("MAIL_SYNC_STORE_UNAVAILABLE")
    return _volatile


async def forget_mailbox(owner: str, credential: str) -> None:
    """Drop one mailbox's state. Never raises: a disconnect must not fail on a cache."""
    from hushh_mcp.services import mail_receipt_readings

    for forget in (
        lambda: resolve_store(owner).forget(credential),
        lambda: _volatile.forget(credential),
        lambda: mail_receipt_readings.forget(owner, credential),
    ):
        try:
            await forget()
        except Exception:
            _logger.warning("pod.mail_sync_forget_failed")


_volatile = VolatileStore()


def now() -> float:
    return time.time()
