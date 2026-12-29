"""Overview and Follow-ups synchronization of a private mailbox, over a simulated Gmail.

The mailbox here is a small in-memory Gmail: messages in conversations, a history of what changed,
paging, a history position that can expire. The log is a sealed object store that can be fenced.
Messages are synthetic. The model is a stand-in that reads the prompt it is given, so what is
measured is what is sent to it, how many Gmail reads were made, and what was saved.
"""

import asyncio
import json
import re
import time
from collections import Counter
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock

import anyio
import pytest
from fastapi import HTTPException

from hushh_mcp.services import pod_mail_sync_state as state
from hushh_mcp.services import private_mail_brief_batches as batches
from hushh_mcp.services.gmail_metadata_reader import GmailMetadataError
from hushh_mcp.services.mail_overview import MailHistoryExpired, MailOverviewError
from hushh_mcp.services.mail_overview_brief import CORRECTION_TEXT
from hushh_mcp.services.pod_mail_sync_state import (
    LEDGER_KEY,
    SealedStore,
    VolatileStore,
    forget_mailbox,
)

KEY = b"x" * 32
NOW = time.time()
DAY = 86400
BODY_MARKER = "UNIQUE-BODY-TEXT-THAT-IS-NEVER-STORED"


class Objects:
    """A versioned object store."""

    def __init__(self):
        self.data, self.version = {}, {}

    async def get_bounded_with_generation(self, key, *, max_bytes):
        return self.data.get(key), self.version.get(key, "")

    async def put_if_generation(self, key, blob, generation):
        if self.version.get(key, "") != generation:
            return None
        self.data[key] = blob
        self.version[key] = str(int(self.version.get(key) or 0) + 1)
        return self.version[key]


class Log:
    """What the store needs of the pod's commit log. Sealing is plain JSON so tests can look inside."""

    def __init__(self, hushh_id="hid"):
        self._owner_id = hushh_id
        self._store = Objects()
        self.open = True

    async def require_open(self):
        if not self.open:
            raise RuntimeError("the log is fenced")

    def _seal(self, record):
        return json.dumps(record, sort_keys=True).encode()

    def _unseal(self, blob):
        return json.loads(blob)


class Mailbox:
    """A tiny Gmail: newest-first paging, conversations, and a history of what changed."""

    def __init__(self, page=100, history_page=500):
        self.messages, self.changes, self.hid = {}, [], 1000
        self.expired_before = 0
        self.page, self.history_page_size = page, history_page
        self.calls, self.queries, self.fail = Counter(), [], {}
        # How long Gmail takes to tell one conversation's state.
        self.state_seconds = 0

    def add(
        self,
        message,
        thread,
        *,
        days=0.0,
        text="Synthetic note",
        sent=False,
        labels=(),
        reaction=None,
        header=None,
        reply_to=None,
        machine=None,
        subject="Fixture",
    ):
        self.messages[message] = dict(
            thread=thread,
            at=int(NOW - days * DAY),
            text=text,
            sent=sent,
            labels=set(labels) | ({"SENT"} if sent else {"INBOX"}),
            reaction=reaction,
            header=header,
            reply_to=reply_to,
            machine=machine,
            subject=subject,
        )
        self._changed(thread)

    def label(self, message, *, add=(), remove=()):
        """A label change on one message, the way Gmail's history reports it."""
        held = self.messages[message]
        held["labels"] |= set(add)
        held["labels"] -= set(remove)
        marks = {"STARRED", "IMPORTANT"} & (set(add) | set(remove))
        self._changed(held["thread"], "mark" if marks else "label")

    def delete(self, message):
        thread = self.messages.pop(message)["thread"]
        self._changed(thread)

    def _changed(self, thread, kind="message"):
        self.hid += 1
        self.changes.append((self.hid, thread, kind))

    def _members(self, thread):
        found = [
            (m["at"], mid)
            for mid, m in self.messages.items()
            if m["thread"] == thread and not ({"DRAFT", "TRASH", "SPAM"} & m["labels"])
        ]
        return [
            {
                "id": mid,
                "at": at,
                "sent": self.messages[mid]["sent"],
                "starred": "STARRED" in self.messages[mid]["labels"],
                "important": "IMPORTANT" in self.messages[mid]["labels"],
            }
            for at, mid in sorted(found)
        ]

    def reader(self):
        box = self
        reader = SimpleNamespace(api_calls=0)

        async def scan_page(*, query, page_token, with_baseline, first=None):
            box.calls["scan_page"] += 1
            box.queries.append(query)
            if box.fail.get("scan_page"):
                raise box.fail["scan_page"]
            low = high = None
            for word in query.split():
                if word.startswith("after:"):
                    low = int(word[6:])
                if word.startswith("before:"):
                    high = int(word[7:])
            ordered = sorted(
                ((m["at"], mid, m["thread"]) for mid, m in box.messages.items()), reverse=True
            )
            ordered = [
                row
                for row in ordered
                if (low is None or row[0] > low)
                and (high is None or row[0] < high)
                and not ({"DRAFT", "TRASH", "SPAM"} & box.messages[row[1]]["labels"])
            ]
            start = int(page_token or 0)
            window = ordered[start : start + box.page]
            threads = list(dict.fromkeys(thread for _, _, thread in window))
            later = []
            if first is not None and len(threads) > 3 * first:
                marked = {
                    m["thread"]
                    for m in box.messages.values()
                    if {"IMPORTANT", "STARRED"} & m["labels"]
                }
                threads.sort(key=lambda thread: thread not in marked)
                threads, later = threads[:first], threads[first:]
            reader.api_calls += 1 + len(threads) + (1 if with_baseline else 0)
            box.calls["thread_get"] += len(threads)
            return {
                "threads": {t: {"members": box._members(t) or None} for t in threads},
                "later": later,
                "next": str(start + box.page) if start + box.page < len(ordered) else None,
                "baseline": str(box.hid) if with_baseline else None,
                "total": len({t for _, _, t in ordered}),
            }

        async def thread_states(ids):
            await asyncio.sleep(box.state_seconds * len(ids))
            box.calls["thread_states"] += len(ids)
            reader.api_calls += len(ids)
            return {t: box._members(t) or None for t in ids}

        async def history_page(*, start, page_token):
            box.calls["history_page"] += 1
            reader.api_calls += 1
            if int(start) < box.expired_before:
                raise MailHistoryExpired
            # Gmail reports every change; the reader names a conversation only for a message that
            # came or went or a mark that changed. Reading and archiving cost nothing.
            seen = [(t, kind) for hid, t, kind in box.changes if hid > int(start)]
            changed = list(dict.fromkeys(t for t, kind in seen if kind != "label"))
            marked = sorted({t for t, kind in seen if kind == "mark"})
            offset = int(page_token or 0)
            window = changed[offset : offset + box.history_page_size]
            more = offset + box.history_page_size < len(changed)
            return {
                "threads": window,
                "history_id": str(box.hid),
                "next": str(offset + box.history_page_size) if more else None,
                "marked": marked,
                "ignored": sum(1 for _t, kind in seen if kind == "label"),
            }

        async def brief_batch(ids, *, text_bytes=None):
            box.calls["brief_batch"] += 1
            box.calls["body_fetch"] += len(ids)
            reader.api_calls += len(ids)
            if box.fail.get("brief_batch"):
                failure = box.fail["brief_batch"]
                if box.calls["brief_batch"] >= failure["at"]:
                    raise failure["error"]
            return [
                dict(
                    message_id=mid,
                    thread_id=box.messages[mid]["thread"],
                    direction="sent" if box.messages[mid]["sent"] else "received",
                    subject=box.messages[mid]["subject"],
                    machine=box.messages[mid]["machine"],
                    # One person per conversation, so a count of conversations is a count of cards:
                    # the same person asking the same thing in two conversations is one card. The
                    # name is built from the thread without containing its id (ids never reach the model).
                    from_name="Sender "
                    + box.messages[mid]["thread"].translate(
                        str.maketrans("0123456789", "abcdefghij")
                    ),
                    received_at=datetime.fromtimestamp(
                        box.messages[mid]["at"], timezone.utc
                    ).isoformat(),
                    text="" if box.messages[mid]["reaction"] else box.messages[mid]["text"],
                    starred="STARRED" in box.messages[mid]["labels"],
                    important="IMPORTANT" in box.messages[mid]["labels"],
                    reaction=box.messages[mid]["reaction"],
                    header_id=box.messages[mid]["header"],
                    reply_to_header=box.messages[mid]["reply_to"],
                )
                for mid in ids
                if mid in box.messages
            ]

        reader.scan_page, reader.thread_states = scan_page, thread_states
        reader.history_page, reader.brief_batch = history_page, brief_batch
        return reader


_REMIND = re.compile(r"renew by (\d{1,2} [A-Z][a-z]{2} \d{4})")


def _on(days):
    """A date this many days from today, as written in a message and as ISO."""
    day = datetime.fromtimestamp(NOW, timezone.utc).date() + timedelta(days=days)
    return f"{day.day} {day.strftime('%b %Y')}", day.isoformat()


class Model:
    """Reads the prompt and asks about every conversation whose newest message is a question."""

    def __init__(self, monkeypatch, *, quote="Synthetic question"):
        self.prompts, self.quote = [], quote
        monkeypatch.setattr(batches.brief, "_run_gene", self)

    async def __call__(self, prompt, *args, **kwargs):
        messages = json.loads(prompt)["messages"]
        self.prompts.append(messages)
        newest = {}
        for message in messages:
            newest.setdefault(message["thread"], message)
        # A conversation's newest message that is a reaction has no words; the last thing said is
        # what the model reads, as a person would.
        said = {}
        for message in messages:
            if message.get("kind") != "reaction":
                said.setdefault(message["thread"], message)
        newest = said
        delivered = [m for m in newest.values() if "Delivery confirmed" in m["text"]]
        asked = [
            m for m in newest.values() if m["from"] != "owner" and "Synthetic question" in m["text"]
        ]
        reminders = []
        for message in newest.values():
            found = _REMIND.search(message.get("text", ""))
            if found:
                text = found.group(1)
                reminders.append(
                    {
                        "kind": "expiry",
                        "thread": message["thread"],
                        "title": "Renew the passport",
                        "reason": "It expires soon.",
                        "date": datetime.strptime(text, "%d %b %Y").date().isoformat(),
                        "date_text": text,
                        "evidence": [{"ref": message["ref"], "quote": f"renew by {text}"}],
                    }
                )
        return {
            "none_reason": "",
            "reminders": reminders,
            "threads": [
                {
                    "thread": thread,
                    "verdict": "needs_owner"
                    if any(m["thread"] == thread for m in asked)
                    else ("update" if any(m["thread"] == thread for m in delivered) else "nothing"),
                }
                for thread in newest
            ],
            "updates": [
                {
                    "thread": message["thread"],
                    "kind": "received",
                    "after": {"ref": message["ref"], "quote": "Delivery confirmed"},
                    "title": "Delivered",
                    "line": "The parcel arrived.",
                }
                for message in delivered
            ],
            "attention": [
                {
                    "thread": message["thread"],
                    "kind": "reply",
                    "evidence": [{"ref": message["ref"], "quote": self.quote}],
                    "title": "Reply to the question",
                    "reason": "A question is pending.",
                    "status": "open",
                    "resolution": None,
                }
                for message in newest.values()
                if message["from"] != "owner" and "Synthetic question" in message["text"]
            ],
        }

    @property
    def messages(self):
        return sum(len(prompt) for prompt in self.prompts)


def sync(box, store, *, credential="grant", subject="subject", **options):
    async def run():
        return [
            frame
            async for frame in batches.brief_batches(
                box.reader,
                AsyncMock(),
                "owner",
                "slot",
                credential,
                KEY,
                "consent",
                object,
                subject=subject,
                store=store,
                **options,
            )
        ]

    return run()


def pod():
    log = Log()
    return log, SealedStore(log, owner="owner", hushh_id="hid")


@pytest.fixture(autouse=True)
def _forget_volatile_mail(monkeypatch):
    # These tests are about how the scan runs, so a new mailbox starts at the long-standing 21 days
    # unless a test asks for `shipped_default`. The default window itself is covered in the section
    # on the window below.
    monkeypatch.setattr(state, "DEFAULT_WINDOW_DAYS", 21)
    # The older way, which asks while mail is listed. The default is in test_private_mail_sections.
    monkeypatch.setenv("MAIL_ONE_REQUEST_ENABLED", "false")
    batches.forget_assessments()
    yield
    batches.forget_assessments()


def questions(box, count, *, start=0, days=1.0):
    for n in range(start, start + count):
        box.add(f"m{n:05d}", f"t{n:05d}", days=days + n / 100000, text="Synthetic question")


# -- rules before the model --------------------------------------------------------------------


def automated(box, name, subject, text="Hello Sam, thank you for your order.", **options):
    box.add(f"m-{name}", f"t-{name}", subject=subject, text=text, machine="notice", **options)


@pytest.mark.asyncio
async def test_only_mail_that_may_need_the_owner_is_read_by_the_model(monkeypatch):
    model = Model(monkeypatch)
    box, (_log, store) = Mailbox(), pod()
    for n in range(40):
        automated(box, f"order{n}", "Your order is confirmed", days=1 + n / 100)
    automated(
        box,
        "plan",
        "Final reminder: only a few hours left to choose your plan",
        "Your choice has not reached us.",
        days=1,
    )
    questions(box, 1)
    last = (await sync(box, store))[-1]

    read = {message["subject"] for prompt in model.prompts for message in prompt}
    assert read == {"Fixture", "Final reminder: only a few hours left to choose your plan"}
    assert len(model.prompts) == 1 and model.messages == 2
    assert last["scan"]["complete"] and last["coverage"]["messages"] == 42
    assert len(last["attention"]) == 1
    assert {update["title"] for update in last["updates"]} == {"Your order is confirmed"}

    # What rules found is saved like any other finding: nothing is read or asked again.
    model.prompts.clear()
    bodies = box.calls["body_fetch"]
    again = (await sync(box, store))[-1]
    assert not model.prompts and box.calls["body_fetch"] == bodies
    assert again["updates"] == last["updates"] and again["attention"] == last["attention"]


@pytest.mark.asyncio
async def test_opening_mail_with_nothing_new_never_asks_the_model(monkeypatch):
    """Every way back to Mail (a tab, the window, unlocking) is this same read."""
    model = Model(monkeypatch)
    box, (log, store) = Mailbox(), pod()
    questions(box, 12)
    for n in range(12):
        box.add(f"n{n}", f"tn{n}", days=2, text="See you there.")
        automated(box, f"order{n}", "Your order is confirmed", days=1 + n / 100)
    first = (await sync(box, store, wall=lambda: NOW))[-1]
    asked = len(model.prompts)
    assert first["scan"]["complete"] and asked
    for later in (5, 120, 3600, 3 * DAY):
        batches.forget_assessments()  # A locked session or a restart keeps nothing in memory.
        unlocked = SealedStore(log, owner="owner", hushh_id="hid")
        again = (await sync(box, unlocked, wall=lambda at=NOW + later: at))[-1]
        assert len(again["attention"]) == 12 and len(model.prompts) == asked
    questions(box, 1, start=90, days=-3)
    await sync(box, store, wall=lambda: NOW + 3 * DAY)
    assert len(model.prompts) == asked + 1 and len(model.prompts[-1]) == 1


@pytest.mark.asyncio
async def test_an_email_the_model_keeps_misreading_is_not_paid_for_every_six_hours(monkeypatch):
    model = Model(monkeypatch, quote="Words that are not in the email")
    box, (_log, store) = Mailbox(), pod()
    questions(box, 1)
    at, asked = NOW, []
    for wait in (0, 60, 300, *[7 * 3600] * 6):
        at += wait
        last = (await sync(box, store, wall=lambda now=at: now))[-1]
        asked.append(len(model.prompts))
    tries = state.UNVERIFIED_RECOVERY_ATTEMPTS
    assert asked[0] < asked[1] < asked[tries - 1]
    assert set(asked[tries - 1 :]) == {asked[tries - 1]}
    assert last["scan"]["complete"] and not last["attention"]

    # Something new in the conversation is a new email to read.
    box.add("again", "t00000", days=-2, text="Synthetic question")
    await sync(box, store, wall=lambda: at)
    assert len(model.prompts[-1]) == 2


@pytest.mark.asyncio
async def test_a_mailbox_of_automated_mail_alone_never_needs_the_model(monkeypatch):
    model = Model(monkeypatch)
    box, (_log, store) = Mailbox(), pod()
    for n in range(30):
        automated(box, f"order{n}", "Your order is confirmed", days=1 + n / 100)
    last = (await sync(box, store))[-1]
    assert last["scan"]["complete"] and last["updates"] and not model.prompts


@pytest.mark.asyncio
async def test_automated_mail_about_something_still_open_is_read_by_the_model(monkeypatch):
    model = Model(monkeypatch)
    box, (_log, store) = Mailbox(), pod()
    box.add("m1", "t1", days=2, text="Synthetic question about order TI-20481-88")
    await sync(box, store)
    model.prompts.clear()
    automated(box, "sent", "Your order TI-20481-88 is confirmed", days=0.5)
    automated(box, "other", "Your order TI-99999-11 is confirmed", days=0.4)
    await sync(box, store)
    assert [m["subject"] for prompt in model.prompts for m in prompt] == [
        "Your order TI-20481-88 is confirmed"
    ]


# -- the first scan ----------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_a_mailbox_of_over_3000_messages_is_read_to_the_end_with_nothing_left_out(
    monkeypatch,
):
    monkeypatch.setattr(batches, "_READS_A_MINUTE", 10_000)  # In one run, not over minutes.
    model = Model(monkeypatch)
    box, (_log, store) = Mailbox(), pod()
    for n in range(3150):
        box.add(
            f"m{n:05d}",
            f"t{n:05d}",
            days=1 + n / 1000,
            text=BODY_MARKER if n % 10 else "Synthetic question",
        )
    frames = await sync(box, store)

    last = frames[-1]
    assert last["scan"]["complete"] and not last["scan"]["paused"]
    assert last["coverage"]["messages"] == 3150
    assert last["coverage"]["window_days"] == 21
    assert not last["coverage"]["may_be_partial"]
    assert len(last["attention"]) == 315
    assert model.messages == 3150
    assert box.calls["scan_page"] == 32
    assert box.calls["body_fetch"] == 3150


@pytest.mark.asyncio
async def test_an_unresolved_request_stays_long_after_it_is_older_than_the_window(monkeypatch):
    Model(monkeypatch)
    box, (_log, store) = Mailbox(), pod()
    box.add("old", "tOld", days=20, text="Synthetic question")
    for n in range(300):
        box.add(f"n{n}", f"tn{n}", days=1 + n / 1000)
    clock = {"now": NOW}
    first = (await sync(box, store, wall=lambda: clock["now"]))[-1]
    assert [item["title"] for item in first["attention"]] == ["Reply to the question"]
    # Two months on, with far more mail since, the request is still the owner's to answer.
    clock["now"] = NOW + 60 * DAY
    for n in range(300, 700):
        box.add(f"n{n}", f"tn{n}", days=-59 + n / 100000)
    later = (await sync(box, store, wall=lambda: clock["now"]))[-1]
    assert [item["id"] for item in later["attention"]] == [i["id"] for i in first["attention"]]


@pytest.mark.asyncio
async def test_a_newly_connected_mailbox_reads_only_the_last_21_days_and_then_only_changes(
    monkeypatch,
):
    model = Model(monkeypatch)
    box, (_log, store) = Mailbox(), pod()
    for n in range(30):
        box.add(f"new{n}", f"tnew{n}", days=1 + n / 100, text="Synthetic question")
    for n in range(20):
        box.add(f"mid{n}", f"tmid{n}", days=22 + n, text="Synthetic question")
    box.add("ancient", "tAncient", days=400, text="Synthetic question")
    first = (await sync(box, store, wall=lambda: NOW))[-1]

    # Nothing older than 21 days was listed, fetched or asked about.
    assert first["scan"]["complete"] and first["coverage"]["messages"] == 30
    assert model.messages == 30 and box.calls["body_fetch"] == 30
    assert box.queries and all("after:" in query for query in box.queries)
    after = int(box.queries[0].split("after:")[1].split()[0])
    assert after == int(NOW - 21 * DAY)

    # A later reply in a conversation older than the window is a change, so it is read, with its thread.
    box.add("reply", "tmid3", days=0.1, text="Synthetic question")
    box.calls.clear()
    again = (await sync(box, store, wall=lambda: NOW))[-1]
    assert box.calls["thread_states"] == 1 and box.calls["scan_page"] == 0
    assert len(again["attention"]) == 31
    assert "after:" not in " ".join(box.queries[1:])


# -- not repeating work ------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_a_refresh_with_nothing_new_costs_one_history_read_and_no_model_call(monkeypatch):
    model = Model(monkeypatch)
    box, (_log, store) = Mailbox(), pod()
    questions(box, 40)
    await sync(box, store)
    assert model.messages == 40
    box.calls.clear()

    again = await sync(box, store)

    assert model.messages == 40
    assert box.calls == Counter({"history_page": 1})
    assert again[-1]["scan"]["complete"] and len(again[-1]["attention"]) == 40


@pytest.mark.asyncio
async def test_a_burst_and_a_reply_to_an_old_conversation_assess_only_those_conversations(
    monkeypatch,
):
    model = Model(monkeypatch)
    box, (_log, store) = Mailbox(), pod()
    questions(box, 200, days=20)
    first = (await sync(box, store))[-1]
    assert len(first["attention"]) == 200
    spent = model.messages
    box.calls.clear()

    # A burst of 30 new conversations, one more message in an old one, and the owner's reply
    # settling another.
    for n in range(30):
        box.add(f"new{n}", f"tnew{n}", days=0.1, text="Synthetic question")
    box.add("more", "t00003", days=0.05, text="Synthetic question")
    box.add("reply", "t00004", days=0.04, sent=True, text="Done, thanks")
    after = (await sync(box, store))[-1]

    assert box.calls["thread_states"] == 32
    assert model.messages - spent == 30 + 2 + 2
    assert box.calls["body_fetch"] == 30 + 2 + 2
    assert len(after["attention"]) == 200 + 30 - 1
    # The answered conversation is settled. The one that gained a question keeps its card, which
    # belongs to the conversation. Every other card is exactly the one it was.
    gone = {item["id"] for item in first["attention"]} - {item["id"] for item in after["attention"]}
    assert len(gone) == 1
    assert (
        len(
            {item["id"] for item in first["attention"]}
            & {item["id"] for item in after["attention"]}
        )
        == 199
    )


@pytest.mark.asyncio
async def test_a_conversation_that_is_deleted_stops_being_asked_of_the_owner(monkeypatch):
    Model(monkeypatch)
    box, (_log, store) = Mailbox(), pod()
    questions(box, 3)
    await sync(box, store)
    box.delete("m00001")
    after = (await sync(box, store))[-1]
    assert len(after["attention"]) == 2
    assert after["coverage"]["messages"] == 2


@pytest.mark.asyncio
async def test_a_message_moved_to_trash_leaves_its_conversation(monkeypatch):
    Model(monkeypatch)
    box, (_log, store) = Mailbox(), pod()
    questions(box, 2)
    await sync(box, store)
    box.messages["m00000"]["labels"].add("TRASH")
    box._changed("t00000")
    assert len((await sync(box, store))[-1]["attention"]) == 1


@pytest.mark.asyncio
async def test_a_passing_update_fades_with_the_message_behind_it_but_an_open_action_does_not(
    monkeypatch,
):
    Model(monkeypatch)
    box, (_log, store) = Mailbox(), pod()
    box.add("recent", "tRecent", days=3, text="Delivery confirmed")
    box.add("old", "tOld", days=20, text="Delivery confirmed")
    box.add("ask", "tAsk", days=20, text="Synthetic question")
    last = (await sync(box, store))[-1]
    assert [item["title"] for item in last["updates"]] == ["Delivered"]
    assert len(last["attention"]) == 1  # the 20-day-old request is still the owner's to answer


# -- interruption, restart, a lost position -----------------------------------------------------


@pytest.mark.asyncio
async def test_an_interrupted_first_scan_resumes_without_assessing_anything_twice(monkeypatch):
    model = Model(monkeypatch)
    box, (log, store) = Mailbox(page=100), pod()
    questions(box, 250)
    # The last body read of the second page fails, after other batches of that page were decided.
    # What they found is kept.
    box.fail["brief_batch"] = dict(at=34, error=GmailMetadataError("invalid_response"))
    with pytest.raises(GmailMetadataError):
        await sync(box, store)
    saved = json.loads(log._store.data[LEDGER_KEY])["mailboxes"]["grant"]
    # The first page was complete and saved, so the position is the second. The second page is
    # not marked done, and what was assessed of it is already kept.
    assert saved["scan"]["state"] == "first" and saved["scan"]["page"] == "100"
    assert 100 < len(saved["threads"]) < 200

    box.fail.clear()
    final = (await sync(box, store))[-1]
    assert final["scan"]["complete"] and len(final["attention"]) == 250
    assert model.messages == 250  # every conversation was assessed exactly once


@pytest.mark.asyncio
async def test_a_runtime_restart_shows_the_saved_picture_before_gmail_is_asked(monkeypatch):
    model = Model(monkeypatch)
    box, (log, store) = Mailbox(), pod()
    questions(box, 25)
    await sync(box, store)

    restarted = SealedStore(log, owner="owner", hushh_id="hid")
    box.calls.clear()
    stream = batches.brief_batches(
        box.reader, AsyncMock(), "owner", "slot", "grant", KEY, "consent", object,
        subject="subject", store=restarted,
    )  # fmt: skip
    first = await anext(stream)
    assert first["scan"]["saved"] and not first["scan"]["complete"]
    assert len(first["attention"]) == 25
    assert box.calls == Counter()
    rest = [frame async for frame in stream]
    assert rest[-1]["scan"]["complete"] and model.messages == 25


@pytest.mark.asyncio
async def test_a_run_that_uses_its_time_pauses_and_the_next_one_carries_on(monkeypatch):
    model = Model(monkeypatch)
    box, (_log, store) = Mailbox(page=10), pod()
    questions(box, 60)
    ticks = iter(range(10, 10_000, 10))
    paused = await sync(box, store, clock=lambda: next(ticks), budget=35)
    assert paused[-1]["scan"]["paused"] and not paused[-1]["scan"]["complete"]
    assert 0 < model.messages < 60

    done = (await sync(box, store))[-1]
    assert done["scan"]["complete"] and len(done["attention"]) == 60
    assert model.messages == 60


@pytest.mark.asyncio
async def test_a_run_leaves_gmail_room_for_the_owner_and_never_waits_past_its_time(monkeypatch):
    Model(monkeypatch)
    box, (_log, store) = Mailbox(page=10), pod()
    questions(box, 30)
    waits = []

    async def sleep(seconds):
        waits.append(seconds)
        if len(waits) == 3:
            batches._recent_reads.clear()  # A minute has passed.

    monkeypatch.setattr(batches.asyncio, "sleep", sleep)
    batches._note_reads("owner", batches._READS_A_MINUTE - 1, refused=False)
    assert batches._has_room("owner")
    batches._note_reads("owner", 1, refused=False)
    assert not batches._has_room("owner") and batches._has_room("another owner")
    assert (await sync(box, store))[-1]["scan"]["complete"]
    assert len(waits) >= 3

    waits.clear()
    batches._note_reads("owner", batches._READS_A_MINUTE, refused=False)
    ticks = iter(range(10, 10_000, 10))
    monkeypatch.setattr(batches.asyncio, "sleep", AsyncMock())
    box.add("new", "new", text="Can you send the plan?")
    # No room for the whole run: it still ends, and without an error.
    assert (await sync(box, store, clock=lambda: next(ticks), budget=35))[-1]["scan"]


def test_a_run_gmail_refused_reads_half_as_fast_for_a_while(monkeypatch):
    now = [1000.0]
    monkeypatch.setattr(batches.time, "monotonic", lambda: now[0])
    batches._note_reads("owner", 150, refused=True)
    assert not batches._has_room("owner")
    now[0] += 61
    batches._note_reads("owner", 74, refused=False)
    assert batches._has_room("owner")
    batches._note_reads("owner", 1, refused=False)
    assert not batches._has_room("owner")
    now[0] += batches._SLOWER_SECONDS
    batches._note_reads("owner", 800, refused=False)
    assert batches._has_room("owner")


@pytest.mark.asyncio
async def test_a_run_paused_in_the_middle_of_a_page_does_not_read_that_page_from_gmail_again(
    monkeypatch,
):
    # One Gmail page of 100 conversations needs several model calls, so a run can use its time in the
    # middle of it. The request asked for at once carries on from that page without listing it and
    # reading its conversations again, and every conversation is still assessed exactly once.
    model = Model(monkeypatch)
    box, (_log, store) = Mailbox(page=100), pod()
    questions(box, 100)
    ticks = iter(range(10, 10_000, 10))
    paused = await sync(box, store, clock=lambda: next(ticks), budget=15)
    assert paused[-1]["scan"]["paused"] and paused[-1]["scan"]["mode"] == "first"
    assert 0 < model.messages < 100
    assert box.calls["scan_page"] == 1

    done = (await sync(box, store))[-1]
    assert done["scan"]["complete"] and len(done["attention"]) == 100
    assert box.calls["scan_page"] == 1
    assert model.messages == 100


@pytest.mark.asyncio
async def test_a_page_left_by_a_paused_run_is_not_used_after_the_runtime_forgets(monkeypatch):
    model = Model(monkeypatch)
    box, (_log, store) = Mailbox(page=100), pod()
    questions(box, 100)
    ticks = iter(range(10, 10_000, 10))
    paused = await sync(box, store, clock=lambda: next(ticks), budget=15)
    assert paused[-1]["scan"]["mode"] == "first" and 0 < model.messages < 100
    assert box.calls["scan_page"] == 1

    batches.forget_assessments()
    await sync(box, store)
    assert box.calls["scan_page"] == 2
    assert model.messages == 100


@pytest.mark.asyncio
async def test_a_history_position_gmail_no_longer_holds_is_recovered_from_the_last_complete_point(
    monkeypatch,
):
    model = Model(monkeypatch)
    box, (_log, store) = Mailbox(), pod()
    questions(box, 30, days=15)
    box.add("gone", "tGone", days=19, text="Synthetic question")
    await sync(box, store)
    assert model.messages == 31
    # While the position is lost: a conversation is deleted and two arrive.
    box.delete("gone")
    box.add("fresh1", "tFresh1", days=0.2, text="Synthetic question")
    box.add("fresh2", "tFresh2", days=0.1, text="Synthetic question")
    box.expired_before = box.hid
    box.calls.clear()
    box.queries.clear()

    after = (await sync(box, store))[-1]

    assert after["scan"]["complete"] and len(after["attention"]) == 32
    assert model.messages == 31 + 2
    # Only mail since the last complete point, less a day, was listed again.
    assert box.queries and all("after:" in query for query in box.queries)
    assert box.calls["body_fetch"] == 2


@pytest.mark.asyncio
async def test_an_open_action_older_than_the_window_is_assessed_again_by_a_new_model_not_dropped(
    monkeypatch,
):
    model = Model(monkeypatch)
    box, (log, store) = Mailbox(), pod()
    box.add("old", "tOld", days=20, text="Synthetic question")
    identity = {"now": "model-a"}
    monkeypatch.setattr(batches, "model_identity", lambda: identity["now"])
    clock = {"now": NOW}
    first = (await sync(box, store, wall=lambda: clock["now"]))[-1]
    assert len(first["attention"]) == 1 and model.messages == 1

    # A month later the new model reads the window again. The request is now far outside it.
    clock["now"] = NOW + 30 * DAY
    identity["now"] = "model-b"
    after = (await sync(box, store, wall=lambda: clock["now"]))[-1]
    assert after["scan"]["complete"] and len(after["attention"]) == 1
    assert model.messages == 2  # looked at once more under the new model
    assert json.loads(log._store.data[LEDGER_KEY])["mailboxes"]["grant"]["invalidatedAt"] == 0


@pytest.mark.asyncio
async def test_open_findings_are_never_given_up_to_make_the_object_fit(monkeypatch):
    from hushh_mcp.services import pod_mail_sync_state as state

    Model(monkeypatch)
    box, (log, store) = Mailbox(), pod()
    questions(box, 40, days=18)
    for n in range(400):
        box.add(f"q{n}", f"tq{n}", days=2 + n / 1000, text="Synthetic note")
    await sync(box, store)
    first = json.loads(log._store.data[LEDGER_KEY])["mailboxes"]["grant"]
    assert len(first["threads"]) == 440
    open_ids = {t for t, entry in first["threads"].items() if entry[2]}
    assert len(open_ids) == 40

    # The bound shrinks to a fraction of what is held: the quiet conversations go, the open ones stay.
    quiet = [t for t in first["threads"] if t not in open_ids]
    only_open = {**first, "threads": {t: first["threads"][t] for t in open_ids}}
    floor = len(log._seal({"mailboxes": {"grant": only_open}}))
    total = len(log._store.data[LEDGER_KEY])
    assert len(quiet) == 400 and floor < total
    # Room for every open finding and about a tenth of the quiet conversations.
    monkeypatch.setattr(state, "MAX_OBJECT_BYTES", floor + (total - floor) // 10)
    ledger = await store.load("grant", "subject", first["fingerprint"], NOW)
    assert await store.save(ledger) is True
    kept = json.loads(log._store.data[LEDGER_KEY])["mailboxes"]["grant"]["threads"]
    assert open_ids <= set(kept) and len(kept) < 440
    assert len(log._store.data[LEDGER_KEY]) <= state.MAX_OBJECT_BYTES

    # Where even the open ones cannot fit, nothing is dropped and nothing is written over what is
    # saved: the run goes on from memory, and says its picture was not stored.
    monkeypatch.setattr(state, "MAX_OBJECT_BYTES", 2_000)
    saved_bytes = log._store.data[LEDGER_KEY]
    ledger = await store.load("grant", "subject", first["fingerprint"], NOW)
    open_before = {t for t, entry in ledger.threads.items() if entry[2]}
    assert await store.save(ledger) is False
    assert {t for t, entry in ledger.threads.items() if entry[2]} == open_before
    assert log._store.data[LEDGER_KEY] == saved_bytes
    frames = await sync(box, store)
    assert len(frames[-1]["attention"]) == 40 and frames[-1]["scan"]["stored"] is False


@pytest.mark.asyncio
async def test_a_lost_history_position_after_a_long_first_scan_still_finds_changes_made_during_it(
    monkeypatch,
):
    model = Model(monkeypatch)
    box, (_log, store) = Mailbox(page=10), pod()
    questions(box, 25, days=3)
    clock = {"now": NOW}
    options = dict(wall=lambda: clock["now"])
    ticks = iter(range(10, 10_000, 10))
    cut = await sync(box, store, clock=lambda: next(ticks), budget=25, **options)
    assert cut[-1]["scan"]["paused"]

    # Three days pass before the scan finishes. In that time a reply arrives in a conversation the
    # scan had already read, and Gmail stops holding the position the scan began from.
    clock["now"] = NOW + 3 * DAY
    box.add("late", "t00000", days=-1, text="Synthetic question")
    box.expired_before = box.hid
    final = (await sync(box, store, **options))[-1]

    # The recovery starts from the day the scan began, not the day it ended, so the reply is found.
    assert final["scan"]["complete"]
    latest = [
        p for p in model.prompts if any("late" in m.get("text", "") for m in p)
    ] or model.prompts
    assert latest
    assert box.queries[-1].count("after:") == 1
    after = int(box.queries[-1].split("after:")[1].split()[0])
    assert after <= NOW - DAY + 5
    assert any(
        any(m["text"] == "Synthetic question" and m["ref"] for m in p) for p in model.prompts[-2:]
    )
    assert len(final["attention"]) == 25


@pytest.mark.asyncio
async def test_a_lost_history_position_rechecks_everything_the_owner_can_see(monkeypatch):
    Model(monkeypatch)
    box, (_log, store) = Mailbox(), pod()
    box.add("update", "tUpdate", days=15, text="Synthetic note")
    box.add("fresh-update", "tFresh", days=2, text="Delivery confirmed")
    box.add("ask", "tAsk", days=19, text="Synthetic question")
    first = (await sync(box, store))[-1]
    assert len(first["updates"]) == 1 and len(first["attention"]) == 1
    # While the position is lost, the conversation behind the update and the one behind the open
    # action are deleted. Neither has a new message, so no listing would show it.
    box.delete("fresh-update")
    box.delete("ask")
    box.expired_before = box.hid
    after = (await sync(box, store))[-1]
    assert after["updates"] == [] and after["attention"] == []


# -- who the saved state belongs to -------------------------------------------------------------


@pytest.mark.asyncio
async def test_mailboxes_keep_separate_state_and_a_disconnect_forgets_only_its_own(monkeypatch):
    model = Model(monkeypatch)
    one, two = Mailbox(), Mailbox()
    log, store = pod()
    questions(one, 5)
    questions(two, 7)
    await sync(one, store, credential="grant-one", subject="one")
    await sync(two, store, credential="grant-two", subject="two")
    assert model.messages == 12

    await store.forget("grant-one")
    again_two = await sync(two, store, credential="grant-two", subject="two")
    assert model.messages == 12  # the other mailbox was untouched
    assert len(again_two[-1]["attention"]) == 7
    again_one = await sync(one, store, credential="grant-one", subject="one")
    assert model.messages == 17  # a forgotten mailbox starts over
    assert len(again_one[-1]["attention"]) == 5


@pytest.mark.asyncio
async def test_saved_state_is_not_reused_for_another_google_account_under_the_same_grant(
    monkeypatch,
):
    model = Model(monkeypatch)
    box, (_log, store) = Mailbox(), pod()
    questions(box, 4)
    await sync(box, store, subject="first-account")
    await sync(box, store, subject="second-account")
    assert model.messages == 8


@pytest.mark.asyncio
async def test_a_different_model_choice_assesses_everything_again_but_a_restart_does_not(
    monkeypatch,
):
    model = Model(monkeypatch)
    box, (_log, store) = Mailbox(), pod()
    questions(box, 6)
    identity = {"now": "model-a"}
    monkeypatch.setattr(batches, "model_identity", lambda: identity["now"])
    await sync(box, store)
    # The pod's selection revision is a counter that starts over with every process. It must not
    # decide whether what was saved is still good.
    counter = {"now": 41}
    monkeypatch.setattr(batches, "ai_selection_revision", lambda: counter["now"])
    await sync(box, store)
    assert model.messages == 6
    identity["now"] = "model-b"
    await sync(box, store)
    assert model.messages == 12


@pytest.mark.asyncio
async def test_open_findings_stay_visible_while_a_new_model_or_new_rules_read_the_mailbox_again(
    monkeypatch,
):
    model = Model(monkeypatch)
    box, (_log, store) = Mailbox(page=10), pod()
    questions(box, 30)
    identity = {"now": "model-a"}
    monkeypatch.setattr(batches, "model_identity", lambda: identity["now"])
    before = (await sync(box, store))[-1]
    assert len(before["attention"]) == 30
    spent = model.messages

    # The model changes, and the new run is cut off after its first page.
    identity["now"] = "model-b"
    ticks = iter(range(10, 10_000, 10))
    stream = batches.brief_batches(
        box.reader, AsyncMock(), "owner", "slot", "grant", KEY, "consent", object,
        subject="subject", store=store, clock=lambda: next(ticks), budget=25,
    )  # fmt: skip
    first = await anext(stream)
    # The saved picture is the first thing shown, whole, before anything is read again.
    assert first["scan"]["saved"] and len(first["attention"]) == 30
    cut = [first, *[frame async for frame in stream]]
    assert cut[-1]["scan"]["paused"] and len(cut[-1]["attention"]) == 30
    assert 0 < model.messages - spent < 30

    # One conversation is answered while the mailbox is read again; another is gone from it.
    box.add("reply", "t00003", days=0.01, sent=True, text="Done")
    box.delete("m00007")
    done = (await sync(box, store))[-1]
    # Every conversation was assessed again under the new model; the reply adds one message and the
    # ones read before the cut may be read once more if they changed.
    assert done["scan"]["complete"] and 30 <= model.messages - spent <= 30 + 3
    gone = {item["id"] for item in before["attention"]} - {item["id"] for item in done["attention"]}
    assert len(gone) == 2 and len(done["attention"]) == 28
    saved = json.loads(_log._store.data[LEDGER_KEY])["mailboxes"]["grant"]
    assert saved["invalidatedAt"] == 0 and len(saved["threads"]) == 29


@pytest.mark.asyncio
async def test_a_selection_that_changes_during_a_run_saves_nothing_from_that_run(monkeypatch):
    Model(monkeypatch)
    box, (log, store) = Mailbox(), pod()
    questions(box, 6)
    revision = {"now": 1}
    monkeypatch.setattr(batches, "ai_selection_revision", lambda: revision["now"])

    real = batches.brief._run_gene

    async def switching(*args, **kwargs):
        revision["now"] = 2
        return await real(*args, **kwargs)

    monkeypatch.setattr(batches.brief, "_run_gene", switching)
    with pytest.raises(GmailMetadataError):
        await sync(box, store)
    # The owner's choice of window is theirs and is kept; nothing the run found is.
    saved = log._store.data.get(LEDGER_KEY)
    assert saved is None or json.loads(saved)["mailboxes"]["grant"]["threads"] == {}


# -- what is stored -----------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_what_is_stored_is_findings_and_positions_never_message_text(monkeypatch):
    Model(monkeypatch)
    box, (log, store) = Mailbox(), pod()
    box.add("a", "tA", days=1, text="Synthetic question " + BODY_MARKER)
    box.add("b", "tB", days=2, text=BODY_MARKER)
    await sync(box, store)

    raw = log._store.data[LEDGER_KEY].decode()
    assert BODY_MARKER not in raw and "Fixture" not in raw
    saved = json.loads(raw)["mailboxes"]["grant"]
    assert set(saved) == {
        "subject",
        "fingerprint",
        "scan",
        "history",
        "threads",
        "invalidatedAt",
        "initial_bootstrap_completed",
        "covered_since",
        "uncovered_gaps",
        "backfill",
        "banner",
        "window",
    }
    assert saved["window"]["days"] == 21
    quote = saved["threads"]["tA"][2][0]["evidence"][0]["quote"]
    assert quote == "Synthetic question"
    assert saved["threads"]["tB"][2:4] == [[], []]  # assessed, nothing to show, nothing kept


@pytest.mark.asyncio
async def test_an_unreadable_saved_window_never_starts_a_wider_scan(monkeypatch):
    model = Model(monkeypatch)
    box, (log, store) = Mailbox(), pod()
    await keep_window(store, 1)
    questions(box, 3)
    log.open = False

    with pytest.raises(RuntimeError, match="the log is fenced"):
        await sync(box, store)

    assert not box.calls and model.messages == 0
    assert saved_window(log) == 1


@pytest.mark.asyncio
async def test_revocation_during_a_saved_window_load_prevents_a_saved_mail_frame(monkeypatch):
    model = Model(monkeypatch)
    box, (_, store) = Mailbox(), pod()
    questions(box, 1, days=0.5)
    await sync(box, store)
    revoked = AsyncMock(side_effect=[None, HTTPException(409)])
    stream = batches.brief_batches(
        box.reader, revoked, "owner", "slot", "grant", KEY, "consent", object,
        subject="subject", store=store,
    )  # fmt: skip

    with pytest.raises(HTTPException):
        await anext(stream)
    assert model.messages == 1


@pytest.mark.asyncio
async def test_an_unconfirmed_first_window_write_never_starts_reading(monkeypatch, shipped_default):
    model = Model(monkeypatch)
    box, (log, store) = Mailbox(), pod()
    questions(box, 3)
    monkeypatch.setattr(log._store, "put_if_generation", AsyncMock(return_value=None))

    with pytest.raises(RuntimeError, match="MAIL_SYNC_WINDOW_NOT_STORED"):
        await sync(box, store)

    assert not box.calls and model.messages == 0


@pytest.mark.asyncio
async def test_concurrent_first_window_writes_keep_the_first_saved_range(shipped_default):
    _, store = pod()
    signature = state.fingerprint(state.model_identity())
    original = await store.load("grant", "subject", signature, NOW)
    concurrent = await store.load("grant", "subject", signature, NOW)
    assert (await state.ensure_window(store, original, NOW, 1)).window_days() == 1
    assert (await state.ensure_window(store, concurrent, NOW, 7)).window_days() == 1


@pytest.mark.asyncio
async def test_a_writer_that_lost_the_race_keeps_the_other_mailboxs_state(monkeypatch):
    Model(monkeypatch)
    one, two = Mailbox(), Mailbox()
    log, store = pod()
    questions(one, 2)
    questions(two, 2)
    await sync(one, store, credential="grant-one", subject="one")
    other = SealedStore(log, owner="owner", hushh_id="hid")
    await sync(two, other, credential="grant-two", subject="two")
    kept = set(json.loads(log._store.data[LEDGER_KEY])["mailboxes"])
    assert kept == {"grant-one", "grant-two"}


@pytest.mark.asyncio
async def test_the_store_is_refused_for_a_log_that_belongs_to_another_owner():
    with pytest.raises(ValueError):
        SealedStore(Log("someone-else"), owner="owner", hushh_id="hid")


@pytest.mark.asyncio
async def test_a_disconnect_removes_the_saved_mailbox(monkeypatch):
    from hushh_mcp.services import pod_mail_sync_state as state

    Model(monkeypatch)
    box, (log, store) = Mailbox(), pod()
    questions(box, 2)
    await sync(box, store)
    monkeypatch.setattr(state, "resolve_store", lambda owner, **_kind: store)
    await forget_mailbox("owner", "grant")
    assert "grant" not in json.loads(log._store.data[LEDGER_KEY])["mailboxes"]


# -- findings that cannot be verified, and the model call ---------------------------------------


@pytest.mark.asyncio
async def test_a_conversation_that_could_not_be_verified_is_assessed_again_later_not_every_check(
    monkeypatch,
):
    model = Model(monkeypatch, quote="Something nobody wrote")
    box, (_log, store) = Mailbox(), pod()
    questions(box, 2)
    clock = {"now": NOW}
    options = dict(wall=lambda: clock["now"])
    last = (await sync(box, store, **options))[-1]
    assert last["incomplete"] == ["attention"] and last["attention"] == []
    # Asked once more straight away, alone, before it is reported as not verified; the owner is told
    # it is being checked again while attempts remain.
    assert model.messages == 4
    assert last["verification"]["recovering"] is True
    await sync(box, store, **options)
    assert model.messages == 4  # not on every check
    clock["now"] += 11 * 60
    last = (await sync(box, store, **options))[-1]
    assert model.messages == 8  # the short first pause is over
    assert last["verification"]["recovering"] is True
    clock["now"] += 61 * 60
    last = (await sync(box, store, **options))[-1]
    assert model.messages == 12
    assert last["verification"]["recovering"] is False  # attempts used up: now it is said plainly


@pytest.mark.asyncio
async def test_the_repeat_ask_names_what_code_rejected_and_a_fixed_answer_leaves_nothing_unverified(
    monkeypatch,
):
    prompts = []

    async def model(prompt, *args, **kwargs):
        payload = json.loads(prompt)
        prompts.append(payload)
        message = payload["messages"][0]
        # The first answer states a number its quote does not carry; once told, it copies it right.
        line = "The 7 parcels arrived." if "corrections" not in payload else "The parcel arrived."
        return {
            "none_reason": "",
            "reminders": [],
            "threads": [{"thread": message["thread"], "verdict": "update"}],
            "updates": [
                {
                    "thread": message["thread"],
                    "kind": "received",
                    "after": {"ref": message["ref"], "quote": "Delivery confirmed"},
                    "title": "Delivered",
                    "line": line,
                }
            ],
            "attention": [],
        }

    monkeypatch.setattr(batches.brief, "_run_gene", model)
    box, (_log, store) = Mailbox(), pod()
    box.add("fresh-update", "tFresh", days=2, text="Delivery confirmed")
    last = (await sync(box, store))[-1]

    assert len(prompts) == 2
    assert "corrections" not in prompts[0]
    assert prompts[1]["corrections"][0]["fix"] == [CORRECTION_TEXT["number_not_in_quote"]]
    # Nothing the owner could be told "could not be verified" about: the update stands.
    assert last["incomplete"] == [] and last["verification"]["threads"] == 0
    assert [row["title"] for row in last["updates"]] == ["Delivered"]


@pytest.mark.asyncio
async def test_a_dropped_model_call_is_retried_and_one_that_keeps_failing_is_not_retried_forever(
    monkeypatch,
):
    monkeypatch.setattr(batches, "_MODEL_RETRY_PAUSE_SECONDS", 0)
    calls = []

    async def flaky(prompt, *args, **kwargs):
        calls.append(prompt)
        if len(calls) == 1:
            raise MailOverviewError("BRIEF_UNAVAILABLE", "One can't check right now.", 503)
        threads = {m["thread"] for m in json.loads(prompt)["messages"]}
        return {
            "attention": [],
            "updates": [],
            "threads": [{"thread": t, "verdict": "nothing"} for t in sorted(threads)],
            "none_reason": "",
        }

    monkeypatch.setattr(batches.brief, "_run_gene", flaky)
    box, (_log, store) = Mailbox(), pod()
    questions(box, 3)
    frames = await sync(box, store)
    assert frames[-1]["scan"]["complete"] and len(calls) == 2

    for code, expected in (("BRIEF_UNAVAILABLE", 3), ("BRIEF_TIMEOUT", 1)):
        calls.clear()

        async def failing(prompt, *args, _code=code, **kwargs):
            calls.append(prompt)
            raise MailOverviewError(_code, "Not now.", 503)

        monkeypatch.setattr(batches.brief, "_run_gene", failing)
        other, (_, fresh) = Mailbox(), pod()
        questions(other, 1)
        with pytest.raises(MailOverviewError) as failure:
            await sync(other, fresh)
        assert failure.value.code == code and len(calls) == expected


@pytest.mark.asyncio
async def test_a_provider_that_is_busy_is_tried_once_more_and_a_revoked_grant_stops_the_scan(
    monkeypatch,
):
    Model(monkeypatch)
    box, (_log, store) = Mailbox(page=6), pod()
    questions(box, 18)
    box.fail["brief_batch"] = dict(at=2, error=GmailMetadataError("retryable"))
    real = box.reader

    def reader():
        made = real()
        original = made.brief_batch

        async def once(ids, **options):
            try:
                return await original(ids, **options)
            finally:
                box.fail.pop("brief_batch", None)

        made.brief_batch = once
        return made

    box.reader = reader
    assert (await sync(box, store))[-1]["scan"]["complete"]

    revoked = AsyncMock(side_effect=[None, None, HTTPException(409)])
    box2, (_, store2) = Mailbox(page=6), pod()
    questions(box2, 18)
    stream = batches.brief_batches(
        box2.reader, revoked, "owner", "slot", "grant", KEY, "consent", object,
        subject="subject", store=store2,
    )  # fmt: skip
    with pytest.raises(HTTPException):
        _ = [frame async for frame in stream]


@pytest.mark.asyncio
async def test_without_a_durable_store_a_runtime_still_skips_what_it_already_assessed(monkeypatch):
    model = Model(monkeypatch)
    box, store = Mailbox(), VolatileStore()
    questions(box, 5)
    await sync(box, store)
    await sync(box, store)
    assert model.messages == 5


# -- what the model decides about every conversation -------------------------------------------


class Scripted:
    """A model that answers with whatever the test hands it, and keeps what it was asked."""

    def __init__(self, monkeypatch, answer):
        self.prompts, self.answer = [], answer
        monkeypatch.setattr(batches.brief, "_run_gene", self)

    async def __call__(self, prompt, *args, **kwargs):
        payload = json.loads(prompt)
        self.prompts.append(payload)
        return self.answer(payload)


def _says_nothing(payload, *, skip=()):
    threads = sorted({m["thread"] for m in payload["messages"]})
    return {
        "attention": [],
        "updates": [],
        "threads": [{"thread": t, "verdict": "nothing"} for t in threads if t not in skip],
        "none_reason": "nothing needs the owner",
    }


@pytest.mark.asyncio
async def test_a_conversation_the_model_skips_is_asked_about_again_and_never_recorded_as_empty(
    monkeypatch,
):
    box, (_log, store) = Mailbox(), pod()
    questions(box, 6)
    sizes = []

    def answer(payload):
        threads = sorted({m["thread"] for m in payload["messages"]})
        sizes.append(len(threads))
        # The first answer stops after the first conversation, as a cut-off answer does.
        return _says_nothing(payload, skip=threads[1:] if len(sizes) == 1 else ())

    model = Scripted(monkeypatch, answer)
    frames = await sync(box, store)
    assert sizes == [6, 5]  # the five it did not decide about were asked again, only those
    assert len(model.prompts) == 2
    assert frames[-1]["incomplete"] == []


@pytest.mark.asyncio
async def test_a_conversation_the_model_never_decides_about_is_kept_as_not_verified_not_as_empty(
    monkeypatch,
):
    box, (log, store) = Mailbox(), pod()
    box.add("ok", "tOk", days=1, text="A plain note")
    for n in range(3):
        box.add(f"hard{n}", f"tHard{n}", days=2 + n, text="SKIPPED by the model")

    def answer(payload):
        # Aliases are minted again for every call, so the conversations to skip are told apart by
        # what they say.
        hard = {m["thread"] for m in payload["messages"] if "SKIPPED" in m["text"]}
        return _says_nothing(payload, skip=hard)

    model = Scripted(monkeypatch, answer)
    frames = await sync(box, store)
    last = frames[-1]
    assert last["scan"]["complete"]
    # Every conversation the model would not decide about is held for another look and the owner
    # is told that something could not be checked. None is shown as "nothing found".
    assert last["incomplete"] == ["attention", "updates"]
    saved = json.loads(log._store.data[LEDGER_KEY])["mailboxes"]["grant"]["threads"]
    waiting = [thread for thread, entry in saved.items() if entry[4]]
    assert sorted(waiting) == ["tHard0", "tHard1", "tHard2"]
    assert saved["tOk"][4] is None
    assert len(model.prompts) == 1 + batches._COVERAGE_ATTEMPTS


def _long_thread(box, *, count=30, sent_at=(10, 20)):
    for n in range(count):
        owner = n in sent_at
        box.add(
            f"long{n:02d}",
            "tLong",
            days=29 - n if count == 30 else count - n,
            sent=owner,
            text=f"{'Owner message' if owner else 'Their message'} {n}",
        )


@pytest.mark.asyncio
async def test_a_long_conversation_is_read_from_its_start_its_end_and_the_owners_own_words(
    monkeypatch,
):
    box, (_log, store) = Mailbox(), pod()
    _long_thread(box, count=30, sent_at=(10, 20))
    model = Scripted(monkeypatch, _says_nothing)
    await sync(box, store)
    [prompt] = model.prompts
    shown = {m["text"] for m in prompt["messages"]}
    assert len(prompt["messages"]) == batches.THREAD_CONTEXT_MESSAGES
    assert "Their message 0" in shown  # what began it
    assert {f"Their message {n}" for n in range(24, 30)} <= shown  # where it stands
    # What the owner already said, and the answer to each, so a settled request is not read as open.
    assert {"Owner message 10", "Their message 11", "Owner message 20", "Their message 21"} <= shown
    assert prompt["conversations_shown_in_part"] == [
        {"thread": "t1", "earlier_messages_not_shown": 30 - batches.THREAD_CONTEXT_MESSAGES}
    ]


@pytest.mark.asyncio
async def test_a_model_that_needs_the_missing_messages_is_given_them_once(monkeypatch):
    box, (_log, store) = Mailbox(), pod()
    _long_thread(box, count=30, sent_at=(10, 20))

    def answer(payload):
        thread = payload["messages"][0]["thread"]
        if "conversations_shown_in_part" in payload and len(payload["messages"]) <= 12:
            return {
                "attention": [],
                "updates": [],
                "threads": [{"thread": thread, "verdict": "need_earlier_messages"}],
                "none_reason": "",
            }
        newest = max(payload["messages"], key=lambda m: int(m["text"].rsplit(" ", 1)[1]))
        return {
            "attention": [
                {
                    "thread": thread,
                    "kind": "reply",
                    "title": "Reply to the question",
                    "reason": "A question is pending.",
                    "evidence": [{"ref": newest["ref"], "quote": newest["text"]}],
                    "status": "open",
                    "resolution": None,
                }
            ],
            "updates": [],
            "threads": [{"thread": thread, "verdict": "needs_owner"}],
            "none_reason": "",
        }

    model = Scripted(monkeypatch, answer)
    frames = await sync(box, store)
    assert [len(p["messages"]) for p in model.prompts] == [12, 30]
    assert "conversations_shown_in_part" not in model.prompts[1]
    assert [item["title"] for item in frames[-1]["attention"]] == ["Reply to the question"]
    assert box.calls["body_fetch"] == 30  # each message was read once, never twice


@pytest.mark.asyncio
async def test_a_model_that_still_cannot_tell_leaves_the_conversation_not_verified(monkeypatch):
    box, (_log, store) = Mailbox(), pod()
    _long_thread(box, count=40, sent_at=(5,))
    Scripted(
        monkeypatch,
        lambda p: {
            "attention": [],
            "updates": [],
            "threads": [
                {"thread": m["thread"], "verdict": "need_earlier_messages"}
                for m in p["messages"][:1]
            ],
            "none_reason": "",
        },
    )
    last = (await sync(box, store))[-1]
    assert last["attention"] == [] and last["incomplete"] == ["attention", "updates"]


def _several_requests_answer(settled):
    def answer(payload):
        newest = {}
        for message in payload["messages"]:
            newest.setdefault(message["thread"], message)
        thread, message = next(iter(newest.items()))
        owner = [m for m in payload["messages"] if m["from"] == "owner"]
        items = []
        for title, quote in (
            ("Send the signed NDA", "Please send the NDA"),
            ("Confirm the quote", "Please confirm the quote"),
            ("Share the photos", "Please share the photos"),
        ):
            source = next(m for m in payload["messages"] if quote in m["text"])
            done = title == "Send the signed NDA" and settled and owner
            items.append(
                {
                    "thread": thread,
                    "kind": "reply",
                    "title": title,
                    "reason": "They asked for it.",
                    "evidence": [{"ref": source["ref"], "quote": quote}],
                    "status": "resolved" if done else "open",
                    "resolution": {"ref": owner[0]["ref"], "quote": "NDA attached"}
                    if done
                    else None,
                }
            )
        return {
            "attention": items,
            "updates": [],
            "threads": [{"thread": thread, "verdict": "needs_owner"}],
            "none_reason": "",
        }

    return answer


@pytest.mark.asyncio
async def test_several_requests_in_one_conversation_are_one_card_and_one_settled_leaves_the_rest(
    monkeypatch,
):
    box, (_log, store) = Mailbox(), pod()
    box.add(
        "a1",
        "tm",
        days=3,
        text="Please send the NDA. Please confirm the quote. Please share the photos.",
    )
    Scripted(monkeypatch, _several_requests_answer(settled=False))
    first = (await sync(box, store))[-1]
    [card] = first["attention"]
    assert [o["status"] for o in card["obligations"]] == ["open", "open", "open"]

    # The owner sends the NDA. The conversation changed, so it is read again, and only that request
    # is settled.
    box.add("a2", "tm", days=1, sent=True, text="NDA attached.")
    Scripted(monkeypatch, _several_requests_answer(settled=True))
    after = (await sync(box, store))[-1]
    [card2] = after["attention"]
    assert card2["id"] == card["id"]
    states = {o["title"]: o["status"] for o in card2["obligations"]}
    assert states == {
        "Send the signed NDA": "resolved",
        "Confirm the quote": "open",
        "Share the photos": "open",
    }


@pytest.mark.asyncio
async def test_updates_read_newest_first_whatever_order_their_conversations_were_saved_in(
    monkeypatch,
):
    box, (_log, store) = Mailbox(), pod()
    Model(monkeypatch)
    box.add("old", "tOld", days=8, text="Delivery confirmed")
    first = (await sync(box, store))[-1]
    assert [u["on"] for u in first["updates"]] == [first["updates"][0]["on"]]
    box.add("new", "tNew", days=1, text="Delivery confirmed")
    later = (await sync(box, store))[-1]
    dates = [u["on"] for u in later["updates"]]
    assert dates == sorted(dates, reverse=True) and len(dates) == 2


@pytest.mark.asyncio
async def test_the_check_says_what_it_covered_and_never_a_whole_mailbox_total(monkeypatch):
    Model(monkeypatch)
    box, (_log, store) = Mailbox(), pod()
    questions(box, 3)
    frames = await sync(box, store)
    for frame in frames:
        assert frame["scan"]["total"] is None
        assert frame["coverage"]["window_days"] == 21


def _open_request_from(pick):
    """A model that calls a request open, citing the message `pick` chooses, and records each ask."""
    asks = []

    def answer(payload):
        asks.append(payload)
        thread = payload["messages"][0]["thread"]
        cited = pick(payload["messages"])
        return {
            "attention": [
                {
                    "thread": thread,
                    "kind": "reply",
                    "title": "Reply to the question",
                    "reason": "A question is pending.",
                    "evidence": [{"ref": cited["ref"], "quote": cited["text"]}],
                    "status": "open",
                    "resolution": None,
                }
            ],
            "updates": [],
            "threads": [{"thread": thread, "verdict": "needs_owner"}],
            "none_reason": "",
        }

    return asks, answer


def _number(message):
    return int(message["text"].rsplit(" ", 1)[1])


@pytest.mark.asyncio
async def test_a_request_kept_open_from_an_early_message_has_the_unseen_messages_read_once(
    monkeypatch,
):
    box, (_log, store) = Mailbox(), pod()
    _long_thread(box, count=30, sent_at=(10, 20))
    asks, answer = _open_request_from(lambda messages: min(messages, key=_number))
    Scripted(monkeypatch, answer)
    frames = await sync(box, store)
    # The request is cited from message 0. Messages after it were not shown, so they are read before
    # it is called open: once, never again.
    assert [len(ask["messages"]) for ask in asks] == [12, 30]
    assert "conversations_shown_in_part" in asks[0] and "conversations_shown_in_part" not in asks[1]
    assert box.calls["body_fetch"] == 30
    assert [item["title"] for item in frames[-1]["attention"]] == ["Reply to the question"]


@pytest.mark.asyncio
async def test_a_request_from_the_newest_message_needs_nothing_more(monkeypatch):
    box, (_log, store) = Mailbox(), pod()
    _long_thread(box, count=30, sent_at=(10, 20))
    asks, answer = _open_request_from(lambda messages: max(messages, key=_number))
    Scripted(monkeypatch, answer)
    frames = await sync(box, store)
    assert [len(ask["messages"]) for ask in asks] == [12]
    assert len(frames[-1]["attention"]) == 1


@pytest.mark.asyncio
async def test_a_short_conversation_is_never_widened(monkeypatch):
    box, (_log, store) = Mailbox(), pod()
    _long_thread(box, count=10, sent_at=(4,))
    asks, answer = _open_request_from(lambda messages: min(messages, key=_number))
    Scripted(monkeypatch, answer)
    await sync(box, store)
    assert [len(ask["messages"]) for ask in asks] == [10]


@pytest.mark.asyncio
async def test_a_call_that_runs_out_of_time_is_asked_again_about_half_as_much_not_failed(
    monkeypatch,
):
    box, (_log, store) = Mailbox(), pod()
    questions(box, 8)
    asked = []

    async def slow_when_large(prompt, *args, **kwargs):
        messages = json.loads(prompt)["messages"]
        asked.append(len(messages))
        if len(messages) > 3:
            raise MailOverviewError("BRIEF_TIMEOUT", "Too slow.", 504)
        return _says_nothing(json.loads(prompt))

    monkeypatch.setattr(batches.brief, "_run_gene", slow_when_large)
    frames = await sync(box, store)
    assert frames[-1]["scan"]["complete"] and frames[-1]["incomplete"] == []
    # 8 timed out, then 4 timed out, then 2 fitted; the other 6 timed out and were split in turn.
    # Every conversation was decided about exactly once and none was dropped.
    assert asked == [8, 4, 2, 6, 3, 3]
    assert frames[-1]["coverage"]["messages"] == 8


@pytest.mark.asyncio
async def test_a_call_that_keeps_timing_out_on_one_conversation_still_fails_honestly(monkeypatch):
    box, (_log, store) = Mailbox(), pod()
    questions(box, 1)

    async def never(prompt, *args, **kwargs):
        raise MailOverviewError("BRIEF_TIMEOUT", "Too slow.", 504)

    monkeypatch.setattr(batches.brief, "_run_gene", never)
    with pytest.raises(MailOverviewError) as failure:
        await sync(box, store)
    assert failure.value.code == "BRIEF_TIMEOUT"


@pytest.mark.asyncio
async def test_batches_are_asked_together_up_to_the_limit(monkeypatch):
    box, (_log, store) = Mailbox(), pod()
    for n in range(90):
        box.add(f"m{n:03d}", f"t{n:03d}", days=1 + n / 1000, text="Synthetic question")
    running, peak, order = 0, 0, []
    full = asyncio.Event()

    async def slow(prompt, *args, **kwargs):
        nonlocal running, peak
        payload = json.loads(prompt)
        order.append(len(payload["messages"]))
        running += 1
        peak = max(peak, running)
        if running == batches.PARALLEL_BATCHES:
            full.set()
        # Hold every call until the limit is reached, however slow the machine is.
        await asyncio.wait_for(full.wait(), 30)
        await asyncio.sleep(0.02)
        running -= 1
        return _says_nothing(payload)

    monkeypatch.setattr(batches.brief, "_run_gene", slow)
    frames = await sync(box, store)
    assert frames[-1]["scan"]["complete"] and frames[-1]["coverage"]["messages"] == 90
    # Never more than the limit, and really together: the next batch starts as soon as one ends.
    assert peak == batches.PARALLEL_BATCHES == 6
    assert order[0] == batches.FIRST_BATCH_MESSAGES and sum(order) == 90


def _timed(monkeypatch, seconds):
    """A model that takes `seconds(newest conversation number)` to answer, and what it was asked."""
    asked = []

    async def answer(prompt, *args, **kwargs):
        payload = json.loads(prompt)
        # Conversation n of `paced` says so in its text.
        numbers = [int(re.search(r"number (\d+)", m["text"])[1]) for m in payload["messages"]]
        asked.append(min(numbers))
        await asyncio.sleep(seconds(min(numbers)))
        return _says_nothing(payload)

    monkeypatch.setattr(batches.brief, "_run_gene", answer)
    return asked


def paced(box, count):
    for n in range(count):
        box.add(f"m{n:03d}", f"t{n:03d}", days=1 + n / 1000, text=f"Synthetic note number {n}")


@pytest.mark.asyncio
async def test_the_first_answer_comes_from_a_small_batch_and_a_slow_one_holds_nothing_back(
    monkeypatch,
):
    # 100 conversations are 6, then 16 at a time: seven batches. The second is far slower.
    box, (_log, store) = Mailbox(), pod()
    paced(box, 100)
    asked = _timed(monkeypatch, lambda newest: 1.0 if newest == 6 else 0.05)
    stream = batches.brief_batches(
        box.reader, AsyncMock(), "owner", "slot", "grant", KEY, "consent", object,
        subject="subject", store=store,
    )  # fmt: skip
    began, seen = time.monotonic(), {}
    async for frame in stream:
        seen.setdefault(frame["coverage"]["messages"], time.monotonic() - began)
        if frame["coverage"]["messages"] == batches.FIRST_BATCH_MESSAGES:
            await asyncio.sleep(0.3)
            # The seventh batch did not wait for the slow one.
            assert len(asked) == 7
    assert seen[6] < 0.5  # one short call, not the slow one
    # Everything but the slow batch is shown while it is still being decided.
    assert list(seen) == [0, 6, 22, 38, 54, 70, 84, 100]
    assert seen[84] < 0.9 and seen[100] < 1.7  # the slow call and little else


@pytest.mark.asyncio
async def test_likely_urgent_mail_is_read_first_while_the_rest_is_still_being_listed(monkeypatch):
    # The one email Gmail marks important is the 41st newest, and telling the state of 60
    # conversations takes far longer than reading that one.
    box, (_log, store) = Mailbox(), pod()
    questions(box, 60)
    box.messages["m00040"]["labels"].add("IMPORTANT")
    model = Model(monkeypatch)
    box.state_seconds = 0.01
    stream = batches.brief_batches(
        box.reader, AsyncMock(), "owner", "slot", "grant", KEY, "consent", object,
        subject="subject", store=store,
    )  # fmt: skip
    frames, states_known = [], None
    async for frame in stream:
        frames.append(frame)
        if frame["attention"] and states_known is None:
            states_known = box.calls["thread_get"] + box.calls["thread_states"]
    # The sender of conversation t00040, as the fixture writes it.
    assert "Sender taaaea" in [m["from"] for m in model.prompts[0]]
    assert states_known < 60
    # Nothing is read twice or left out, and it costs no more calls than reading it in one go.
    assert box.calls["thread_get"] + box.calls["thread_states"] == 60
    assert box.calls["body_fetch"] == 60 and len(model.prompts) == 5
    assert frames[-1]["scan"]["complete"] and len(frames[-1]["attention"]) == 60


@pytest.mark.asyncio
async def test_the_first_item_waits_for_no_later_item_and_no_update(monkeypatch):
    # One answer, still being written: the first request is complete, a second one is not yet.
    box, (_log, store) = Mailbox(), pod()
    questions(box, 2)
    box.add("m2", "t2", days=0.5, text="Delivery confirmed")
    answers, written = Model(monkeypatch), asyncio.Event()

    async def writing(prompt, *args, on_partial_text, **kwargs):
        answer = await answers(prompt)
        text = json.dumps({"attention": answer["attention"], **answer})
        on_partial_text(text[: text.index('"thread"') + 1])
        on_partial_text(text[: text.index('"status"', text.index('"status"') + 1)])
        await asyncio.wait_for(written.wait(), 2)
        return answer

    monkeypatch.setattr(batches.brief, "_run_gene", writing)
    seen = []
    async for frame in batches.brief_batches(
        box.reader, AsyncMock(), "owner", "slot", "grant", KEY, "consent", object,
        subject="subject", store=store,
    ):  # fmt: skip
        seen.append((len(frame["attention"]), len(frame["updates"]), frame["scan"]["checked"]))
        if frame["attention"]:
            written.set()
        last = frame
    assert (1, 0, 0) in seen and seen[-1] == (2, 1, 3)
    # What was shown early is what was found.
    assert len({card["id"] for card in last["attention"]}) == 2


@pytest.mark.asyncio
async def test_an_early_item_is_checked_like_any_other_and_never_shown_as_a_guess(monkeypatch):
    box, (_log, store) = Mailbox(), pod()
    questions(box, 2)
    answers = Model(monkeypatch, quote="Words nobody wrote in this email")

    async def writing(prompt, *args, on_partial_text, **kwargs):
        answer = await answers(prompt)
        on_partial_text(json.dumps({"attention": answer["attention"]}))
        await asyncio.sleep(0.01)
        return answer

    monkeypatch.setattr(batches.brief, "_run_gene", writing)
    assert all(frame["attention"] == [] for frame in await sync(box, store))


@pytest.mark.asyncio
async def test_what_is_settled_is_shown_before_another_conversation_is_asked_about_again(
    monkeypatch,
):
    # The answer about one of three conversations fails its check and is asked about once more.
    box, (_log, store) = Mailbox(), pod()
    questions(box, 3)
    answers, shown = Model(monkeypatch), asyncio.Event()

    async def one_wrong(prompt, *args, **kwargs):
        answer = await answers(prompt)
        if len(answers.prompts) == 1:
            answer["attention"][0]["evidence"][0]["quote"] = "Words nobody wrote in this email"
        else:
            await asyncio.wait_for(shown.wait(), 2)
        return answer

    monkeypatch.setattr(batches.brief, "_run_gene", one_wrong)
    counts = []
    async for frame in batches.brief_batches(
        box.reader, AsyncMock(), "owner", "slot", "grant", KEY, "consent", object,
        subject="subject", store=store,
    ):  # fmt: skip
        counts.append(len(frame["attention"]))
        if counts[-1] == 2:
            shown.set()
    assert 2 in counts and counts[-1] == 3
    assert [len(prompt) for prompt in answers.prompts] == [3, 1]


@pytest.mark.asyncio
async def test_gmail_being_busy_while_the_rest_is_listed_keeps_what_was_found(monkeypatch):
    box, (_log, store) = Mailbox(), pod()
    questions(box, 60)
    Model(monkeypatch)
    real = box.reader

    def busy():
        reader = real()
        reader.thread_states = AsyncMock(side_effect=GmailMetadataError("retryable"))
        return reader

    box.reader = busy
    paused = (await sync(box, store))[-1]
    assert paused["scan"]["paused"] and len(paused["attention"]) == batches.FIRST_BATCH_MESSAGES
    box.reader = real
    done = (await sync(box, store))[-1]
    assert done["scan"]["complete"] and len(done["attention"]) == 60
    assert box.calls["body_fetch"] == 60


@pytest.mark.asyncio
async def test_closing_the_stream_stops_the_batches_being_decided(monkeypatch):
    box, (_log, store) = Mailbox(), pod()
    paced(box, 100)
    _timed(monkeypatch, lambda newest: 0.01 if newest == 0 else 30)
    before = asyncio.all_tasks()
    stream = batches.brief_batches(
        box.reader, AsyncMock(), "owner", "slot", "grant", KEY, "consent", object,
        subject="subject", store=store,
    )  # fmt: skip
    async for frame in stream:
        if frame["coverage"]["messages"] == 6:
            break
    assert asyncio.all_tasks() - before
    await stream.aclose()
    await asyncio.sleep(0.01)
    assert asyncio.all_tasks() == before
    # What was already shown is saved, and the mailbox is free for the next check.
    _timed(monkeypatch, lambda newest: 0)
    assert (await sync(box, store))[-1]["coverage"]["messages"] == 100


async def _left_after(box, store, answered, count, how, check=None):
    """Read Mail's stream and leave, the given way, once `count` model calls have answered."""

    async def read():
        stream = batches.brief_batches(
            box.reader, check or AsyncMock(), "owner", "slot", "grant", KEY, "consent", object,
            subject="subject", store=store,
        )  # fmt: skip
        async for _ in stream:
            pass

    async def leave(cancel):
        while len(answered) < count:
            await asyncio.sleep(0.001)
        cancel()

    if how == "task":
        task = asyncio.create_task(read())
        await leave(task.cancel)
        await asyncio.gather(task, return_exceptions=True)
        return
    # The web server ends a stream whose screen went away by cancelling the scope it runs in.
    async with anyio.create_task_group() as group:
        group.start_soon(leave, group.cancel_scope.cancel)
        await read()


def _answers(monkeypatch, *quick):
    """A model that answers only these batches (by newest conversation), and which ones it answered."""
    answered = []

    async def answer(prompt, *args, **kwargs):
        payload = json.loads(prompt)
        newest = min(int(re.search(r"number (\d+)", m["text"])[1]) for m in payload["messages"])
        await asyncio.sleep(0.01 if newest in quick else 30)
        answered.append(newest)
        return _says_nothing(payload)

    monkeypatch.setattr(batches.brief, "_run_gene", answer)
    return answered


@pytest.mark.asyncio
@pytest.mark.parametrize("how", ["task", "server"])
async def test_answers_already_paid_for_are_kept_when_mail_closes(monkeypatch, how):
    # 100 conversations are 6, then 16 at a time: seven calls.
    box, (_log, store) = Mailbox(), pod()
    paced(box, 100)
    answered = _answers(monkeypatch, 0, 6, 22)
    await _left_after(box, store, answered, 3, how)
    assert sorted(answered) == [0, 6, 22]

    asked = _timed(monkeypatch, lambda newest: 0)
    assert (await sync(box, store))[-1]["coverage"]["messages"] == 100
    assert len(asked) == 4 and min(asked) == 38


@pytest.mark.asyncio
async def test_a_finished_batch_is_saved_while_the_others_are_still_being_decided(monkeypatch):
    box, (log, store) = Mailbox(), pod()
    paced(box, 100)
    answered = _answers(monkeypatch, 0)

    def saved():
        return json.loads(log._store.data[LEDGER_KEY])["mailboxes"]["grant"]["threads"]

    async def read():
        await _left_after(box, store, answered, 2, "task")

    reading = asyncio.create_task(read())
    try:
        async with asyncio.timeout(5):
            while LEDGER_KEY not in log._store.data or len(saved()) < 6:
                await asyncio.sleep(0.01)
    finally:
        reading.cancel()


@pytest.mark.asyncio
@pytest.mark.parametrize("how", ["task", "server"])
async def test_closing_mail_after_access_ended_saves_nothing_more(monkeypatch, how):
    box, (log, store) = Mailbox(), pod()
    paced(box, 100)
    answered, check = _answers(monkeypatch, 0, 6, 22), AsyncMock()
    monkeypatch.setattr(batches, "_SAVE_INTERVAL_SECONDS", 10**12)  # Only the last save can write.
    real = batches._Run._stop

    async def stop(run):
        check.side_effect = HTTPException(409)
        await real(run)

    monkeypatch.setattr(batches._Run, "_stop", stop)
    await _left_after(box, store, answered, 3, how, check)
    assert not json.loads(log._store.data[LEDGER_KEY])["mailboxes"]["grant"]["threads"]


@pytest.mark.asyncio
@pytest.mark.parametrize("how", ["task", "server"])
async def test_a_save_that_hangs_does_not_hold_a_closed_screen(monkeypatch, how):
    box, (_log, store) = Mailbox(), pod()
    paced(box, 100)
    answered = _answers(monkeypatch, 0, 6, 22)
    monkeypatch.setattr(batches, "_CLOSING_SECONDS", 0.2, raising=False)

    async def hangs(ledger, **_options):
        await asyncio.sleep(60)

    async def leave_while_it_hangs():
        monkeypatch.setattr(batches, "_SAVE_INTERVAL_SECONDS", 10**12)
        first = asyncio.create_task(_left_after(box, store, answered, 3, how))
        while not answered:
            await asyncio.sleep(0.001)
        monkeypatch.setattr(store, "save", hangs)
        await first

    began = time.monotonic()
    await leave_while_it_hangs()
    assert time.monotonic() - began < 3
    # The mailbox is free for the next check.
    assert not batches._lock("owner", "grant").locked()


@pytest.mark.asyncio
async def test_nothing_decided_after_access_ends_is_saved(monkeypatch):
    box, (log, store) = Mailbox(), pod()
    paced(box, 100)
    check = AsyncMock()

    def seconds(newest):
        if newest == 22:
            check.side_effect = HTTPException(409)
        # The first answer comes back once access has ended, however busy the machine is.
        return 0.5 if newest == 0 else 1.0

    _timed(monkeypatch, seconds)
    stream = batches.brief_batches(
        box.reader, check, "owner", "slot", "grant", KEY, "consent", object,
        subject="subject", store=store,
    )  # fmt: skip
    with pytest.raises(HTTPException):
        _ = [frame async for frame in stream]
    saved = json.loads(log._store.data[LEDGER_KEY])["mailboxes"]["grant"]
    assert saved["threads"] == {}


@pytest.mark.asyncio
async def test_a_rate_limit_halves_how_many_run_and_waits_before_asking_again(monkeypatch):
    monkeypatch.setattr(batches, "_RATE_LIMIT_PAUSE_SECONDS", 0.05)
    box, (_log, store) = Mailbox(), pod()
    paced(box, 200)
    running, late_peak, calls = 0, 0, 0

    class Limited(Exception):
        status_code = 429

    async def model(prompt, *args, **kwargs):
        nonlocal running, late_peak, calls
        calls += 1
        if calls == 2:
            try:
                raise Limited("Too many requests")
            except Limited:
                raise MailOverviewError("BRIEF_UNAVAILABLE", "Not now.", 503) from None
        running += 1
        if calls > 7:
            late_peak = max(late_peak, running)
        await asyncio.sleep(0.02)
        running -= 1
        return _says_nothing(json.loads(prompt))

    monkeypatch.setattr(batches.brief, "_run_gene", model)
    assert (await sync(box, store))[-1]["coverage"]["messages"] == 200
    assert 0 < late_peak <= batches.PARALLEL_BATCHES // 2


class _NoCredit(Exception):
    """How Gemini refuses a key whose prepaid credit is used up."""

    code, status = 402, "RESOURCE_EXHAUSTED"


@pytest.mark.asyncio
async def test_a_key_with_no_credit_stops_the_check_at_the_first_refusal_and_keeps_what_was_found(
    monkeypatch,
):
    from hushh_mcp.agents.email import runtime

    box, (_log, store) = Mailbox(), pod()
    questions(box, 90)
    calls, refused = 0, None

    async def turn(_agent, *, prompt_parts, **_kwargs):
        nonlocal calls, refused
        # Nothing more is asked once the provider has said no.
        assert refused is None
        calls += 1
        if calls == 1:
            return _says_nothing(json.loads(prompt_parts))
        await asyncio.sleep(0.02 if calls == 2 else 5)
        refused = calls
        raise _NoCredit("402 RESOURCE_EXHAUSTED. Your prepayment credits are depleted.")

    monkeypatch.setattr(runtime, "run_single_turn", turn)
    frames = []
    with pytest.raises(MailOverviewError) as failure:
        async for frame in batches.brief_batches(
            box.reader, AsyncMock(), "owner", "slot", "grant", KEY, "consent", lambda: "gemini-test",
            subject="subject", store=store,
        ):  # fmt: skip
            frames.append(frame)
    assert failure.value.code == "AI_CREDIT_EXHAUSTED"
    assert calls == refused
    assert frames[-1]["coverage"]["messages"] == batches.FIRST_BATCH_MESSAGES


@pytest.mark.asyncio
async def test_a_request_and_its_closing_read_at_the_same_time_are_still_linked(monkeypatch):
    # Both are in the first page, in batches that run together, so neither sees the other.
    box, (_log, store) = _reverse_order_mailbox("ORCH-4412"), pod()
    box.page = 100
    for n in range(60):
        box.add(f"n{n:03d}", f"tn{n:03d}", days=1.5 + n / 1000)
    model = Scripted(monkeypatch, _reverse_order_answer("ORCH-4412"))

    async def slow(prompt, *args, **kwargs):
        await asyncio.sleep(0.05)
        out = await model(prompt)
        decided = {item["thread"] for item in out["threads"]}
        others = {m["thread"] for m in json.loads(prompt)["messages"]} - decided
        out["threads"] += [{"thread": thread, "verdict": "nothing"} for thread in others]
        return out

    monkeypatch.setattr(batches.brief, "_run_gene", slow)
    last = (await sync(box, store))[-1]
    assert last["scan"]["complete"] and last["attention"] == []
    # Only the request was asked about again, once.
    assert len(model.prompts) == 6 and len(model.prompts[-1]["messages"]) == 1

    # Read in one call, they were seen together and nothing is asked twice.
    both, (_log, other) = _reverse_order_mailbox("ORCH-4412"), pod()
    both.page = 100
    model.prompts.clear()
    await sync(both, other)
    assert len(model.prompts) == 1


@pytest.mark.asyncio
async def test_a_batch_that_fails_stops_the_others_and_fails_as_itself(monkeypatch):
    box, (_log, store) = Mailbox(), pod()
    questions(box, 60)
    calls = 0

    async def one_fails(prompt, *args, **kwargs):
        nonlocal calls
        calls += 1
        if calls == 2:
            raise MailOverviewError("BRIEF_INVALID", "Unusable answer.", 502)
        await asyncio.sleep(0.05)
        return _says_nothing(json.loads(prompt))

    monkeypatch.setattr(batches.brief, "_run_gene", one_fails)
    with pytest.raises(MailOverviewError) as failure:
        await sync(box, store)
    assert failure.value.code == "BRIEF_INVALID"


# -- how far back a mailbox is read: 7 days, unless it already has a window ---------------------


def aged(box, count, *, days, start=0, text="Synthetic question"):
    for n in range(start, start + count):
        box.add(f"a{n:04d}", f"ta{n:04d}", days=days + n / 100000, text=text)


@pytest.fixture
def shipped_default(monkeypatch):
    """A new mailbox starts at the 7 days the product ships with (the rest of this file uses 21)."""
    monkeypatch.setattr(state, "DEFAULT_WINDOW_DAYS", 7)


async def keep_window(store, days, *, credential="grant", subject="subject"):
    """A mailbox that already has a window: an owner's earlier pick of one of the old four."""
    ledger = await store.load(credential, subject, state.fingerprint(state.model_identity()), NOW)
    ledger.window = {"days": days, "at": NOW}
    assert await store.save(ledger)


def saved_window(log, credential="grant"):
    return json.loads(log._store.data[LEDGER_KEY])["mailboxes"][credential]["window"]["days"]


@pytest.mark.asyncio
async def test_a_new_mailbox_is_read_over_7_days_at_once_and_nobody_is_asked(
    monkeypatch, shipped_default
):
    model = Model(monkeypatch)
    box, (log, store) = Mailbox(), pod()
    aged(box, 4, days=3)
    aged(box, 4, days=20, start=10)

    frames = await sync(box, store, wall=lambda: NOW)

    # No frame asks anything: there is no question to answer and no window to wait for.
    assert all("window" not in frame for frame in frames)
    last = frames[-1]
    assert last["scan"]["complete"] and last["coverage"]["window_days"] == 7
    assert last["coverage"]["messages"] == 4 and model.messages == 4
    assert int(box.queries[0].split("after:")[1].split()[0]) == int(NOW - 7 * DAY)
    assert saved_window(log) == 7


@pytest.mark.asyncio
async def test_the_screen_is_told_the_check_has_begun_before_anything_is_read(
    monkeypatch, shipped_default
):
    # A mailbox with nothing saved shows that the check is under way from the first frame, which is
    # sent before Gmail is asked for anything.
    Model(monkeypatch)
    box, (_log, store) = Mailbox(), pod()
    questions(box, 5)
    frames = []
    stream = batches.brief_batches(
        box.reader, AsyncMock(), "owner", "slot", "grant", KEY, "consent", object,
        subject="subject", store=store,
    )  # fmt: skip
    async for frame in stream:
        frames.append(frame)
        if len(frames) == 1:
            assert box.calls["scan_page"] == 0
            assert frame["scan"]["complete"] is False and not frame["scan"]["paused"]
            assert frame["scan"]["checked"] == 0 and frame["attention"] == []
    assert frames[-1]["scan"]["complete"]


@pytest.mark.asyncio
@pytest.mark.parametrize("days", [1, 7, 30, 90])
async def test_a_mailbox_with_a_window_is_read_exactly_that_far_back_and_keeps_it(
    monkeypatch, shipped_default, days
):
    model = Model(monkeypatch)
    box, (log, store) = Mailbox(), pod()
    aged(box, 4, days=0.5)  # inside every window
    aged(box, 4, days=5, start=10)
    aged(box, 4, days=20, start=20)
    aged(box, 4, days=60, start=30)
    aged(box, 4, days=200, start=40)
    expected = {1: 4, 7: 8, 30: 12, 90: 16}[days]
    await keep_window(store, days)

    last = (await sync(box, store, wall=lambda: NOW))[-1]

    assert last["scan"]["complete"] and last["coverage"]["window_days"] == days
    assert last["coverage"]["messages"] == expected
    assert model.messages == expected and len(last["attention"]) == expected
    assert int(box.queries[0].split("after:")[1].split()[0]) == int(NOW - days * DAY)
    assert saved_window(log) == days  # the default never replaced it


@pytest.mark.asyncio
async def test_the_default_is_saved_before_anything_is_read_and_a_second_run_does_not_start_over(
    monkeypatch, shipped_default
):
    model = Model(monkeypatch)
    box, (log, store) = Mailbox(), pod()
    questions(box, 5)
    box.fail["scan_page"] = GmailMetadataError("invalid_response")
    with pytest.raises(GmailMetadataError):
        await sync(box, store)
    assert saved_window(log) == 7

    # Another device carries on with the same 7 days and reads each conversation once.
    box.fail.pop("scan_page")
    restarted = SealedStore(log, owner="owner", hushh_id="hid")
    last = (await sync(box, restarted))[-1]
    assert last["scan"]["complete"] and last["coverage"]["window_days"] == 7
    assert model.messages == 5

    # A reload after that is an update, not a second first scan.
    again = (await sync(box, restarted))[-1]
    assert again["scan"]["mode"] == "update" and model.messages == 5 and saved_window(log) == 7


@pytest.mark.asyncio
@pytest.mark.parametrize("stored_days", [1, 7, 30, 90])
async def test_reconnecting_the_verified_mailbox_rotates_the_grant_without_a_first_scan(
    monkeypatch, tmp_path, shipped_default, stored_days
):
    from dataclasses import replace

    from hushh_mcp.services import pod_connector_connect as connect_service
    from hushh_mcp.services import pod_connector_credentials as credentials
    from hushh_mcp.services import pod_mail_followups as followups
    from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog
    from hushh_mcp.services.pod_connector_credential_seal import OpenedConnectorCredential
    from hushh_mcp.services.pod_mail_accounts import public_account_id

    model = Model(monkeypatch)
    box, (log, store) = Mailbox(), pod()
    questions(box, 4, days=0.5)
    journal = PodCommitLog(LocalObjectStore(str(tmp_path / "journal")), KEY, owner_id="hid")
    monkeypatch.setattr(credentials, "_ACTIVE", {})
    scopes = ("https://www.googleapis.com/auth/gmail.readonly",)

    async def connect(credential, issued, mail_account=None):
        return await credentials.record_connector_credential(
            journal,
            hushh_id="hid",
            opened=OpenedConnectorCredential(
                kind="authorization_code",
                connector_id="gmail",
                provider="google",
                credential_id=credential,
                issued_at_ms=issued,
                client_profile="hussh_ios",
                scopes=scopes,
                mail_account=mail_account,
            ),
            account_subject="subject",
            granted_scopes=scopes,
            refresh_token="fixture",  # noqa: S106
        )

    original = await connect("original-grant", 1)
    # A predecessor pod stored only a credential ID. Reconnect must adopt that existing ledger.
    legacy = replace(original, gmail_mailbox_lineage="")
    await journal.append(credentials.RECORD_KIND, credentials._payload("hid", legacy))
    await keep_window(store, stored_days, credential=legacy.credential_id)
    first = (await sync(box, store, credential=original.credential_id))[-1]
    assert first["scan"]["complete"] and first["attention"]
    account = public_account_id(original)
    current = original
    for next_id, issued in (("rotated-grant", 2), ("latest-grant", 3)):
        current = await connect(
            next_id,
            issued,
            {"mode": "reconnect", "accountId": account, "credentialId": current.credential_id},
        )
    replayed, _ = await credentials.read_connector_credentials(journal, hushh_id="hid")
    assert replayed["gmail"].credential_id == "latest-grant"
    assert replayed["gmail"].gmail_mailbox_id == "original-grant"

    monkeypatch.setattr(credentials, "active_mail_account", lambda _: replayed["gmail"])
    monkeypatch.setattr(state, "resolve_store", lambda _owner, **_: store)
    monkeypatch.setattr(followups, "resolve_pod_log_key", lambda: KEY)
    monkeypatch.setattr(
        "hushh_mcp.services.mail_overview.OverviewMailReader", lambda **_: box.reader()
    )

    async def brief(connection):
        return await followups.run_mail(
            "brief",
            followups.BriefSelection(account=account, connection=connection),
            owner="owner",
            check=AsyncMock(),
            consent_token="consent",  # noqa: S106
            model_factory=object,
            progressive=True,
        )

    box.calls.clear()
    with pytest.raises(HTTPException, match="MAIL_CONNECTION_CHANGED"):
        await brief(original.credential_id)
    frames = [frame async for frame in await brief(current.credential_id)]

    assert frames[0]["scan"]["saved"] and frames[0]["scan"]["mode"] == "update"
    assert frames[-1]["scan"]["complete"] and frames[-1]["coverage"]["window_days"] == stored_days
    assert frames[-1]["attention"] == first["attention"]
    assert not box.calls["scan_page"] and model.messages == 4
    assert saved_window(log, credential=original.credential_id) == stored_days

    monkeypatch.setattr("hushh_mcp.services.pod_owner_cloud.pod_owner_user_id", lambda: "owner")
    monkeypatch.setattr(connect_service, "_revoke_unless_shared", AsyncMock(return_value=True))
    stale_clear = await connect_service.disconnect(
        journal, hushh_id="hid", connector_id="gmail", expected_credential_id=original.credential_id
    )
    assert stale_clear is None and saved_window(log, original.credential_id) == stored_days

    assert await connect_service.disconnect(
        journal, hushh_id="hid", connector_id="gmail", expected_credential_id=current.credential_id
    )
    assert original.credential_id not in json.loads(log._store.data[LEDGER_KEY])["mailboxes"]
    readded = await connect(original.credential_id, 4)
    # Reusing the old OAuth envelope ID cannot revive the previous mailbox identity.
    assert readded.gmail_mailbox_id != legacy.gmail_mailbox_id
    fresh = await store.load(
        readded.gmail_mailbox_id, "subject", state.fingerprint(state.model_identity()), NOW
    )
    assert fresh.window["days"] is None and fresh.scan["state"] == "first"


@pytest.mark.asyncio
@pytest.mark.parametrize("existing", [None, 1, 30, 90])
async def test_an_old_tabs_choice_is_acknowledged_without_replacing_a_saved_range(
    monkeypatch, shipped_default, existing
):
    from hushh_mcp.services import pod_mail_followups as followups

    selection = followups.BriefSelection.model_validate(
        {"account": "slot", "connection": "grant", "scan_window_days": 7}
    )
    Model(monkeypatch)
    box, (log, store) = Mailbox(), pod()
    questions(box, 2, days=0.5)
    if existing is not None:
        await keep_window(store, existing)

    frames = await sync(box, store, window_days=selection.scan_window_days)
    effective = existing or 7
    assert frames[-1]["scan"]["complete"]
    assert frames[-1]["window"] == {"days": effective, "needed": False}
    assert saved_window(log) == effective
    assert box.calls["scan_page"] > 0


@pytest.mark.asyncio
async def test_a_second_run_never_widens_or_resets_the_window_of_a_scan_that_has_begun(
    monkeypatch, shipped_default
):
    model = Model(monkeypatch)
    box, (log, store) = Mailbox(), pod()
    aged(box, 5, days=3)
    aged(box, 5, days=60, start=10)
    first = (await sync(box, store, wall=lambda: NOW))[-1]
    assert first["coverage"]["messages"] == 5 and model.messages == 5

    again = (await sync(box, store, wall=lambda: NOW))[-1]
    assert again["coverage"]["window_days"] == 7 and again["coverage"]["messages"] == 5
    assert model.messages == 5 and saved_window(log) == 7


@pytest.mark.asyncio
async def test_a_mailbox_read_before_it_had_a_window_keeps_it_and_is_never_given_the_default(
    monkeypatch, shipped_default
):
    model = Model(monkeypatch)
    box, (log, store) = Mailbox(), pod()
    questions(box, 6)
    await sync(box, store)
    # What an older version of the pod saved: the same ledger with no window at all.
    raw = json.loads(log._store.data[LEDGER_KEY])
    del raw["mailboxes"]["grant"]["window"]
    log._store.data[LEDGER_KEY] = json.dumps(raw, sort_keys=True).encode()
    box.calls.clear()

    restarted = SealedStore(log, owner="owner", hushh_id="hid")
    frames = await sync(box, restarted)

    assert frames[0]["scan"]["saved"] and len(frames[0]["attention"]) == 6
    assert frames[-1]["coverage"]["window_days"] == 21
    assert frames[-1]["scan"]["complete"] and model.messages == 6  # nothing was read or asked twice


@pytest.mark.asyncio
async def test_a_mailbox_with_no_mail_in_the_window_is_not_read_for_the_first_time_again(
    monkeypatch, shipped_default
):
    Model(monkeypatch)
    box, (log, store) = Mailbox(), pod()
    aged(box, 3, days=50)
    first = await sync(box, store)
    assert first[0]["scan"]["mode"] == "first"
    assert first[-1]["scan"]["complete"] and first[-1]["attention"] == []
    assert (await sync(box, store))[0]["scan"]["mode"] == "update" and saved_window(log) == 7


@pytest.mark.asyncio
async def test_a_lost_history_position_never_reads_further_back_than_the_window(
    monkeypatch, shipped_default
):
    model = Model(monkeypatch)
    box, (_log, store) = Mailbox(), pod()
    aged(box, 4, days=2)
    aged(box, 4, days=40, start=10)
    await sync(box, store, wall=lambda: NOW)
    spent = model.messages
    assert spent == 4

    box.add("fresh", "tFresh", days=0.1, text="Synthetic question")
    box.expired_before = box.hid  # Gmail no longer holds the saved position
    box.queries.clear()
    recovered = (await sync(box, store, wall=lambda: NOW))[-1]

    assert recovered["scan"]["complete"] and recovered["coverage"]["window_days"] == 7
    assert recovered["coverage"]["messages"] == 5 and model.messages == spent + 1
    lows = [int(q.split("after:")[1].split()[0]) for q in box.queries if "after:" in q]
    assert lows and all(low >= int(NOW - 7 * DAY) - 1 for low in lows)


# -- starred and important marks ---------------------------------------------------------------


def marked_prompt(model):
    flat = [m for prompt in model.prompts for m in prompt]
    return {m["thread"]: m for m in flat if m.get("starred")}


@pytest.mark.asyncio
async def test_a_star_added_to_an_old_assessed_conversation_reassesses_only_that_conversation(
    monkeypatch,
):
    model = Model(monkeypatch)
    box, (_log, store) = Mailbox(), pod()
    questions(box, 40, days=10)
    await sync(box, store)
    spent = model.messages
    box.calls.clear()

    box.label("m00007", add=["STARRED"])
    after = (await sync(box, store))[-1]

    assert box.calls["thread_states"] == 1 and box.calls["history_page"] == 1
    assert model.messages - spent == 1 and box.calls["body_fetch"] == 1
    starred = [c for c in after["attention"] if c.get("signals", {}).get("starred")]
    assert len(starred) == 1 and len(after["attention"]) == 40
    assert list(marked_prompt(model)) and "t00007" not in json.dumps(model.prompts)


@pytest.mark.asyncio
async def test_removing_a_star_changes_the_conversation_back(monkeypatch):
    model = Model(monkeypatch)
    box, (_log, store) = Mailbox(), pod()
    box.add("s1", "tS", days=2, text="Synthetic question", labels=["STARRED"])
    first = (await sync(box, store))[-1]
    assert first["attention"][0]["signals"] == {"starred": True}

    box.label("s1", remove=["STARRED"])
    spent = model.messages
    second = (await sync(box, store))[-1]
    assert model.messages - spent == 1
    assert "signals" not in second["attention"][0]


@pytest.mark.asyncio
async def test_reading_archiving_and_categorizing_cost_no_gmail_read_and_no_model_call(monkeypatch):
    model = Model(monkeypatch)
    box, (_log, store) = Mailbox(), pod()
    questions(box, 30, days=3)
    await sync(box, store)
    spent = model.messages
    box.calls.clear()

    for n in range(30):
        box.label(f"m{n:05d}", add=["UNREAD", "CATEGORY_UPDATES"], remove=["INBOX"])
    again = (await sync(box, store))[-1]

    assert model.messages == spent
    assert box.calls == Counter({"history_page": 1})
    assert len(again["attention"]) == 30 and again["scan"]["complete"]


@pytest.mark.asyncio
async def test_a_conversation_older_than_the_window_that_is_starred_later_is_read_by_a_targeted_sync(
    monkeypatch, shipped_default
):
    model = Model(monkeypatch)
    box, (_log, store) = Mailbox(), pod()
    box.add("old", "tOld", days=60, text="Synthetic question")
    aged(box, 3, days=2)
    first = (await sync(box, store, wall=lambda: NOW))[-1]
    assert first["coverage"]["messages"] == 3 and model.messages == 3
    box.calls.clear()

    box.label("old", add=["STARRED"])
    after = (await sync(box, store, wall=lambda: NOW))[-1]

    # Only that conversation was read: no listing, no widening of the scan.
    assert box.calls["scan_page"] == 0 and box.calls["thread_states"] == 1
    assert after["coverage"]["window_days"] == 7 and len(after["attention"]) == 4
    assert [c for c in after["attention"] if c.get("signals", {}).get("starred")]


@pytest.mark.asyncio
async def test_a_star_orders_the_list_and_creates_nothing(monkeypatch):
    Model(monkeypatch)
    box, (_log, store) = Mailbox(), pod()
    box.add("quiet", "tQuiet", days=1, text="Synthetic note", labels=["STARRED"])
    last = (await sync(box, store))[-1]
    assert last["attention"] == [] and last["updates"] == [] and last["reminders"] == []


# -- emoji reactions ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_a_reaction_reaches_the_model_as_who_reacted_with_what_and_never_as_text(monkeypatch):
    model = Model(monkeypatch)
    box, (_log, store) = Mailbox(), pod()
    box.add("ask", "tR", days=2, text="Synthetic question", header="ask-1@mail.example.com")
    box.add(
        "react",
        "tR",
        days=1,
        text="Priya reacted via Gmail",
        reaction={"emoji": "👍"},
        reply_to="ask-1@mail.example.com",
        header="react-1@mail.example.com",
    )
    await sync(box, store)
    [prompt] = model.prompts
    reaction = next(m for m in prompt if m.get("kind") == "reaction")
    original = next(m for m in prompt if m.get("kind") != "reaction")
    assert reaction["emoji"] == "👍" and reaction["reacts_to"] == original["ref"]
    assert "text" not in reaction and "Priya reacted via Gmail" not in json.dumps(prompt)


@pytest.mark.asyncio
async def test_a_reaction_alone_never_creates_an_action_an_update_or_a_reminder(monkeypatch):
    Model(monkeypatch)
    box, (_log, store) = Mailbox(), pod()
    box.add("a", "tA", days=2, text="Synthetic note", header="a-1@mail.example.com")
    box.add("r", "tA", days=1, text="x", reaction={"emoji": "❤️"}, reply_to="a-1@mail.example.com")
    last = (await sync(box, store))[-1]
    assert last["attention"] == [] and last["updates"] == [] and last["reminders"] == []


@pytest.mark.asyncio
async def test_a_new_reaction_reassesses_only_its_own_conversation(monkeypatch):
    model = Model(monkeypatch)
    box, (_log, store) = Mailbox(), pod()
    questions(box, 20, days=5)
    await sync(box, store)
    spent = model.messages
    box.calls.clear()

    box.add("react", "t00003", days=0.1, text="x", reaction={"emoji": "🙏"})
    await sync(box, store)

    assert box.calls["thread_states"] == 1
    assert model.messages - spent == 2  # that conversation's two messages, no other


# -- reminders ---------------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_a_reminder_is_saved_with_its_conversation_and_shown_before_gmail_is_asked(
    monkeypatch,
):
    Model(monkeypatch)
    box, (log, store) = Mailbox(), pod()
    text, iso = _on(40)
    box.add("p", "tP", days=3, text=f"Your passport needs you to renew by {text}.")
    first = (await sync(box, store))[-1]
    [reminder] = first["reminders"]
    assert reminder["event_date"] == iso and reminder["kind"] == "expiry"
    assert (
        reminder["remind_on"]
        == (datetime.fromisoformat(iso) - timedelta(days=14)).date().isoformat()
    )

    # A restart on another device: the reminder is in the first frame, before Gmail is asked.
    box.calls.clear()
    restarted = SealedStore(log, owner="owner", hushh_id="hid")
    stream = batches.brief_batches(
        box.reader, AsyncMock(), "owner", "slot", "grant", KEY, "consent", object,
        subject="subject", store=restarted,
    )  # fmt: skip
    opening = await anext(stream)
    assert opening["scan"]["saved"] and [r["id"] for r in opening["reminders"]] == [reminder["id"]]
    assert box.calls == Counter()
    [_ async for _ in stream]


@pytest.mark.asyncio
async def test_a_reminder_outlives_the_recent_updates_window_and_goes_after_its_day(monkeypatch):
    Model(monkeypatch)
    box, (_log, store) = Mailbox(), pod()
    text, iso = _on(30)
    box.add("p", "tP", days=1, text=f"Please renew by {text}.")
    box.add("d", "tD", days=1, text="Delivery confirmed")
    clock = {"now": NOW}
    first = (await sync(box, store, wall=lambda: clock["now"]))[-1]
    assert len(first["reminders"]) == 1 and len(first["updates"]) == 1

    # Three weeks on, the passing update has faded and the reminder has not.
    clock["now"] = NOW + 21 * DAY
    later = (await sync(box, store, wall=lambda: clock["now"]))[-1]
    assert later["updates"] == [] and [r["event_date"] for r in later["reminders"]] == [iso]

    # The day after the date, it is gone.
    clock["now"] = NOW + 32 * DAY
    gone = (await sync(box, store, wall=lambda: clock["now"]))[-1]
    assert gone["reminders"] == []


@pytest.mark.asyncio
async def test_a_message_that_moves_the_date_revises_the_reminder_and_nothing_else_is_reassessed(
    monkeypatch,
):
    model = Model(monkeypatch)
    box, (_log, store) = Mailbox(), pod()
    first_text, first_iso = _on(30)
    box.add("p1", "tP", days=3, text=f"Please renew by {first_text}.")
    questions(box, 10, days=3)
    first = (await sync(box, store))[-1]
    assert [r["event_date"] for r in first["reminders"]] == [first_iso]
    id_before = first["reminders"][0]["id"]
    spent = model.messages
    box.calls.clear()

    new_text, new_iso = _on(45)
    box.add("p2", "tP", days=0.1, text=f"Update: please renew by {new_text}.")
    second = (await sync(box, store))[-1]

    assert [r["event_date"] for r in second["reminders"]] == [new_iso]
    assert second["reminders"][0]["id"] == id_before  # the same reminder, moved
    assert box.calls["thread_states"] == 1 and model.messages - spent == 2


@pytest.mark.asyncio
async def test_a_reminder_for_a_date_the_message_does_not_state_is_never_shown(monkeypatch):
    class Inventing(Model):
        async def __call__(self, prompt, *args, **kwargs):
            answer = await super().__call__(prompt, *args, **kwargs)
            for item in answer["reminders"]:
                item["date"] = "2099-01-01"
                item["date_text"] = "1 Jan 2099"
            return answer

    Inventing(monkeypatch)
    box, (_log, store) = Mailbox(), pod()
    text, _iso = _on(20)
    box.add("p", "tP", days=3, text=f"Please renew by {text}.")
    last = (await sync(box, store))[-1]
    assert last["reminders"] == []


@pytest.mark.asyncio
async def test_reminders_and_the_window_are_kept_per_mailbox_and_never_cross_accounts(
    monkeypatch, shipped_default
):
    Model(monkeypatch)
    one, two = Mailbox(), Mailbox()
    log, store = pod()
    text, _iso = _on(25)
    one.add("p", "tP", days=1, text=f"Please renew by {text}.")
    two.add("q", "tQ", days=1, text="Synthetic question")
    await keep_window(store, 30, credential="grant-one", subject="one")
    first = (await sync(one, store, credential="grant-one", subject="one"))[-1]
    other = SealedStore(log, owner="owner", hushh_id="hid")
    second = (await sync(two, other, credential="grant-two", subject="two"))[-1]

    assert len(first["reminders"]) == 1 and first["coverage"]["window_days"] == 30
    # A second mailbox added later has no window of its own, so it starts at 7 days and is read at
    # once; the first keeps its 30.
    assert second["reminders"] == [] and second["coverage"]["window_days"] == 7
    assert two.calls["scan_page"] > 0
    assert saved_window(log, "grant-one") == 30 and saved_window(log, "grant-two") == 7


# -- a message that settles a request is read before the request ---------------------------------


def _reverse_order_answer(closing_reference):
    """The model reads one conversation at a time. It records what the closing email says was done,
    and when it reads the request it is shown that statement and links the two."""

    def answer(payload):
        messages = payload["messages"]
        out = {
            "attention": [],
            "updates": [],
            "reminders": [],
            "links": [],
            "settled": [],
            "threads": [],
            "none_reason": "",
        }
        for message in messages:
            thread = message["thread"]
            if "I have sent the signed vendor agreement" in message["text"]:
                out["settled"].append(
                    {
                        "thread": thread,
                        "outcome": "completed",
                        "about": f"The signed vendor agreement {closing_reference} was sent",
                        "evidence": [
                            {
                                "ref": message["ref"],
                                "quote": f"I have sent the signed vendor agreement {closing_reference}",
                            }
                        ],
                    }
                )
                out["threads"].append({"thread": thread, "verdict": "nothing"})
            if "Please send me the signed vendor agreement" in message["text"]:
                out["attention"].append(
                    {
                        "thread": thread,
                        "kind": "reply",
                        "title": "Send the signed vendor agreement",
                        "reason": "They asked for it.",
                        "evidence": [
                            {
                                "ref": message["ref"],
                                "quote": "Please send me the signed vendor agreement",
                            }
                        ],
                        "status": "open",
                        "resolution": None,
                    }
                )
                out["threads"].append({"thread": thread, "verdict": "needs_owner"})
                closing = next(
                    (o for o in payload.get("others", []) if o["kind"] == "closing"), None
                )
                if closing:
                    out["links"].append(
                        {
                            "thread": thread,
                            "target": "a0",
                            "effect": "closes",
                            "outcome": "completed",
                            "evidence": [{"ref": closing["item"], "quote": closing["quote"]}],
                            "tie": "ORCH-4412",
                            "date": None,
                            "date_text": None,
                        }
                    )
        return out

    return answer


def _reverse_order_mailbox(closing_reference):
    box = Mailbox(page=1)
    box.add(
        "ask1",
        "tAsk",
        days=3,
        text="Please send me the signed vendor agreement ORCH-4412 by Friday.",
    )
    box.add(
        "done1",
        "tDone",
        days=1,
        sent=True,
        text=f"I have sent the signed vendor agreement {closing_reference} as promised.",
    )
    return box


@pytest.mark.asyncio
async def test_a_closing_email_read_before_its_request_still_closes_it(monkeypatch):
    box, (_log, store) = _reverse_order_mailbox("ORCH-4412"), pod()
    model = Scripted(monkeypatch, _reverse_order_answer("ORCH-4412"))
    last = (await sync(box, store))[-1]

    # The newest conversation (the closing email) is read first, the request second.
    assert len(model.prompts) == 2
    assert "others" not in model.prompts[0]
    [closing] = [o for o in model.prompts[1]["others"] if o["kind"] == "closing"]
    assert closing["outcome"] == "completed" and "ORCH-4412" in closing["quote"]
    # Nothing is left open, and the request is not shown as a fresh one on the next read.
    assert last["attention"] == []
    assert last["incomplete"] == []
    again = (await sync(box, store))[-1]
    assert again["attention"] == []


@pytest.mark.asyncio
async def test_a_closing_statement_about_something_else_leaves_the_request_open(monkeypatch):
    # The email that was sent names a different agreement. The model still tries the link with the
    # request's reference; code finds that reference nowhere in the statement and keeps the request.
    box, (_log, store) = _reverse_order_mailbox("ORCH-9999"), pod()
    Scripted(monkeypatch, _reverse_order_answer("ORCH-9999"))
    last = (await sync(box, store))[-1]
    assert [card["title"] for card in last["attention"]] == ["Send the signed vendor agreement"]


@pytest.mark.asyncio
async def test_what_a_closing_email_said_is_kept_sealed_and_never_shown(monkeypatch):
    box, (log, store) = _reverse_order_mailbox("ORCH-4412"), pod()
    Scripted(monkeypatch, _reverse_order_answer("ORCH-4412"))
    last = (await sync(box, store))[-1]
    assert "vendor agreement" not in json.dumps(last["updates"]) + json.dumps(last["reminders"])
    # Only the quoted line is kept, never the rest of the message it came from.
    sealed = json.dumps(log._store.data, default=str)
    assert "I have sent the signed vendor agreement ORCH-4412" in sealed
    assert "as promised" not in sealed and BODY_MARKER not in sealed


def test_transient_attention_rejection_does_not_publish_half_the_tasks():
    ledger = state.MailboxLedger("box", "subject", "rules")
    fragment = {
        "id": "a",
        "title": "Arrange demo",
        "kind": "reply",
        "person": "Lee",
        "evidence": [],
    }
    ledger.put("t", "sig", 10, [fragment], [], unverified=("attention",), why=("copy",))
    assert ledger.view(11)[0] == []
    ledger.put("t", "sig", 60, [{**fragment, "title": "Arrange demo and share notes"}], [])
    [complete] = ledger.view(61)[0]
    assert complete["id"] == "a" and complete["title"] == "Arrange demo and share notes"


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["retryable", "page_token_expired"])
async def test_page_two_recovery_keeps_the_listing_bounds(monkeypatch, shipped_default, failure):
    """A recent reply can have a thread member long before the listing window."""
    model = Model(monkeypatch)
    box, (log, store) = Mailbox(page=1), pod()
    box.add("original", "recent", days=400, text="Older context")
    box.add("reply", "recent", days=1, text="Synthetic question")
    box.add("other", "other", days=2, text="Synthetic question")
    box.add("old", "old", days=9, text="Synthetic question")
    attempts = []
    reader = box.reader

    def flaky():
        result = reader()
        scan = result.scan_page

        async def page(**kwargs):
            attempts.append(kwargs)
            if kwargs["page_token"] and len(attempts) <= 3:
                raise GmailMetadataError(failure)
            return await scan(**kwargs)

        result.scan_page = page
        return result

    box.reader = flaky
    frames = await sync(box, store, wall=lambda: NOW)
    if failure == "retryable":
        assert all(f["coverage"]["may_be_partial"] for f in frames)
        assert frames[-1]["scan"]["paused"]
        saved = json.loads(log._store.data[LEDGER_KEY])["mailboxes"]["grant"]
        assert saved["scan"]["page"] == "1" and saved["scan"]["before"] is None
        assert not saved["initial_bootstrap_completed"]
        frames = await sync(box, store, wall=lambda: NOW + DAY)
        assert attempts[-1]["page_token"] == "1"
    else:
        assert [a["page_token"] for a in attempts] == [None, "1", None, "1"]
    assert len({a["query"] for a in attempts}) == 1
    assert "before:" not in attempts[0]["query"]
    assert sum(a["with_baseline"] for a in attempts) == 1
    assert len(frames[-1]["attention"]) == 2 and model.messages == 3
    assert frames[-1]["coverage"]["initial_bootstrap_completed"]
    assert not frames[-1]["coverage"]["may_be_partial"]


@pytest.mark.asyncio
async def test_history_recovery_discloses_and_only_explicitly_backfills_gap(
    monkeypatch, shipped_default
):
    Model(monkeypatch)
    box, (log, store) = Mailbox(), pod()
    await sync(box, store, wall=lambda: NOW)
    box.add("uncovered", "hidden", days=-5, text="Synthetic question")
    box.add("current", "current", days=-29, text="Synthetic question")
    box.expired_before = box.hid
    box.queries.clear()
    later = NOW + 30 * DAY
    recovered = (await sync(box, store, wall=lambda: later))[-1]
    assert recovered["scan"]["complete"] and not recovered["scan"]["paused"]
    assert recovered["coverage"]["initial_bootstrap_completed"]
    assert recovered["coverage"]["may_be_partial"]
    assert recovered["coverage"]["uncovered_gaps"] == [
        {"from": int(NOW), "to": int(later - 7 * DAY)}
    ]
    assert len(recovered["attention"]) == 1
    assert len(box.queries) == 1 and f"after:{int(later - 7 * DAY)}" in box.queries[0]
    box.queries.clear()
    restarted = SealedStore(log, owner="owner", hushh_id="hid")
    again = (await sync(box, restarted, wall=lambda: later))[-1]
    assert again["coverage"]["may_be_partial"] and not box.queries
    extended = (await sync(box, restarted, wall=lambda: later, extend_since=int(NOW)))[-1]
    assert len(extended["attention"]) == 2
    assert extended["coverage"]["uncovered_gaps"] == []
    assert not extended["coverage"]["may_be_partial"]


@pytest.mark.asyncio
async def test_older_pages_survive_restart_and_do_not_delay_live_changes(
    monkeypatch, shipped_default
):
    model = Model(monkeypatch)
    box, (log, store) = Mailbox(page=1), pod()
    for n in [2, 7, 12, 25, 100]:
        box.add(str(n), f"t{n}", days=n, text="Synthetic question")
    await sync(box, store, wall=lambda: NOW)
    assert model.messages == 1
    box.queries.clear()
    target = int(NOW - DAY * 30)
    partial = (await sync(box, store, wall=lambda: NOW, extend_since=target))[-1]
    assert partial["scan"]["paused"] and partial["coverage"]["extending_since"] == target
    assert partial["coverage"]["covered_since"] == int(NOW - DAY * 7)
    box.add("live", "new", days=0, text="Synthetic question")
    restarted = SealedStore(log, owner="owner", hushh_id="hid")
    progress = (await sync(box, restarted, wall=lambda: NOW + 1))[-1]
    assert progress["scan"]["paused"] and len(progress["attention"]) == 4
    assert progress["scan"]["mode"] == "update"
    saved = json.loads(log._store.data[LEDGER_KEY])["mailboxes"]["grant"]
    assert "new" in saved["threads"] and saved["history"]["id"] == str(box.hid)
    done = (await sync(box, restarted, wall=lambda: NOW + 2))[-1]
    assert done["coverage"]["covered_since"] == target
    assert done["coverage"]["extending_since"] is None
    assert done["scan"]["complete"] and len(done["attention"]) == 5
    assert model.messages == 5
    assert len(box.queries) == 3 and len(set(box.queries)) == 1
    assert f"after:{target} before:{int(NOW - DAY * 7) + 1}" in box.queries[0]
    box.calls.clear()
    await sync(box, restarted, wall=lambda: NOW + 3, extend_since=target)
    assert box.calls == Counter({"history_page": 1})


@pytest.mark.asyncio
async def test_summary_only_loads_precomputed_count_under_current_mailbox(
    monkeypatch, shipped_default
):
    from hushh_mcp.services import pod_mail_followups as followups

    Model(monkeypatch)
    box, (_log, store) = Mailbox(), pod()
    questions(box, 3)
    await sync(box, store, wall=lambda: NOW)
    held = SimpleNamespace(
        credential_id="current",
        account_subject="subject",
        gmail_mailbox_id="grant",
        status=followups.credentials.STATUS_CONNECTED,
        account_id="",
    )
    monkeypatch.setattr(followups.credentials, "active_mail_account", lambda _: held)
    monkeypatch.setattr(state, "resolve_store", lambda _owner, **_: store)
    selection = followups.BriefSelection(account="slot", connection="current", summary_only=True)

    async def summary():
        return await followups.run_mail(
            "brief",
            selection,
            owner="owner",
            check=AsyncMock(),
            consent_token="fixture",  # noqa: S106
            model_factory=lambda: pytest.fail("unexpected model"),
        )

    banner = await summary()
    assert banner["overviewBanner"] == {"needsInput": 3}
    assert banner["last_synced_at"] == int(NOW)
    assert banner["coverage"]["initial_bootstrap_completed"]
    assert "attention" not in banner

    # What someone else promised is on the list, but it is not waiting on the owner.
    view = state.MailboxLedger.view

    def with_a_promise(self, now):
        attention, updates, unverified = view(self, now)
        promise = attention[0]
        rows = [{**row, "kind": "follow_up"} for row in promise["obligations"]]
        attention[0] = {**promise, "kind": "follow_up", "obligations": rows}
        return attention, updates, unverified

    monkeypatch.setattr(state.MailboxLedger, "view", with_a_promise)
    frames = await sync(box, store, wall=lambda: NOW)
    assert len(frames[-1]["attention"]) == 3
    assert (await summary())["overviewBanner"] == {"needsInput": 2}
    held.credential_id = "replacement"
    with pytest.raises(HTTPException) as error:
        await summary()
    assert error.value.status_code == 409


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("status", "error", "expected"),
    [
        (400, {"errors": [{"location": "pageToken"}]}, "page_token_expired"),
        (400, {"message": "Invalid page token."}, "page_token_expired"),
        (400, {"message": "Invalid query."}, "retryable"),
        (503, {"message": "Invalid page token."}, "retryable"),
    ],
)
async def test_only_explicit_token_errors_authorize_replaying_the_listing(status, error, expected):
    import httpx

    from hushh_mcp.services.gmail_metadata_reader import GmailMetadataReader

    def serve(_request):
        return httpx.Response(
            status, stream=httpx.ByteStream(json.dumps({"error": error}).encode())
        )

    reader = SimpleNamespace(_deadline_at=None)
    async with httpx.AsyncClient(transport=httpx.MockTransport(serve)) as client:
        with pytest.raises(GmailMetadataError, match=expected):
            await GmailMetadataReader._get_private(
                reader, client, "fixture", "/messages", {"pageToken": "page-2"}, recheck=False
            )


@pytest.mark.asyncio
async def test_brief_acknowledges_only_matching_read_ids_and_the_observed_grant(monkeypatch):
    Model(monkeypatch)
    box, (_, store) = Mailbox(), pod()
    box.add("one", "thread", days=2, text="Synthetic question")
    delivery = {"credentialId": "current-grant", "messageIds": ["one", "not-offered"]}
    bell = SimpleNamespace(
        queued_work=AsyncMock(return_value=delivery), acknowledge_read=AsyncMock()
    )
    monkeypatch.setattr("hushh_mcp.services.pod_gmail_doorbell.pod_gmail_doorbell", lambda: bell)
    await sync(box, store, notification_slot=("named", "current-grant"))
    bell.queued_work.assert_awaited_once_with(account_id="named")
    bell.acknowledge_read.assert_awaited_once_with(delivery, ("one",), account_id="named")
    bell.acknowledge_read.reset_mock()
    box.add("not-offered", "second", days=1, text="Synthetic question")
    await sync(box, store, notification_slot=("named", "next-grant"))
    bell.acknowledge_read.assert_not_awaited()


@pytest.mark.parametrize("days", [30, 90, 180, 365])
async def test_change_history_after_bootstrap_uses_only_the_missing_interval_and_keeps_findings(
    monkeypatch, shipped_default, days
):
    model = Model(monkeypatch)
    box, (log, store) = Mailbox(), pod()
    box.add("new", "new-thread", days=2, text="Synthetic question")
    box.add("old", "older-thread", days=20, text="Synthetic question")
    first = (await sync(box, store, wall=lambda: NOW))[-1]
    assert first["coverage"]["sync_complete"]
    assert first["coverage"]["window_days"] == 7
    box.queries.clear()
    widened = (await sync(box, store, wall=lambda: NOW, history_days=days))[-1]
    assert len(widened["attention"]) == 2
    assert len(box.queries) == 1
    assert f"after:{int(NOW - DAY * days)} before:{int(NOW - DAY * 7) + 1}" in box.queries[0]
    assert widened["coverage"]["window_days"] == days
    assert widened["coverage"]["sync_complete"]
    restarted = SealedStore(log, owner="owner", hushh_id="hid")
    box.queries.clear()
    assert (await sync(box, restarted, wall=lambda: NOW))[-1]["coverage"]["window_days"] == days
    narrowed = (await sync(box, restarted, wall=lambda: NOW, history_days=7))[-1]
    assert len(narrowed["attention"]) == 2 and model.messages == 2
    assert narrowed["coverage"]["window_days"] == 7
    assert narrowed["coverage"]["covered_since"] == int(NOW - DAY * days)
    assert not box.queries
    assert (await sync(box, store, wall=lambda: NOW))[-1]["coverage"]["window_days"] == 7


async def test_narrowing_stops_outstanding_older_pages_without_resetting_history(
    monkeypatch, shipped_default
):
    Model(monkeypatch)
    box, (_, store) = Mailbox(page=1), pod()
    questions(box, 3, days=12)
    await sync(box, store, wall=lambda: NOW)
    page = (await sync(box, store, wall=lambda: NOW, history_since=int(NOW - 60 * DAY)))[-1]
    assert page["scan"]["paused"] and not page["coverage"]["sync_complete"]
    assert page["coverage"]["history_since"] == int(NOW - 60 * DAY)
    box.queries.clear()
    box.add("live", "new-thread", days=0, text="Synthetic question")
    narrowed = (await sync(box, store, wall=lambda: NOW + 1, history_days=7))[-1]
    assert narrowed["coverage"]["sync_complete"]
    assert narrowed["coverage"]["history_since"] is None
    assert narrowed["coverage"]["extending_since"] is None
    assert narrowed["scan"]["mode"] == "update"
    assert len(narrowed["attention"]) == 2 and not box.queries


async def test_today_starts_at_the_owners_midnight_and_keeps_what_was_found(
    monkeypatch, shipped_default
):
    model = Model(monkeypatch)
    box, (log, store) = Mailbox(), pod()
    box.add("old", "older-thread", days=5, text="Synthetic question")
    await sync(box, store, wall=lambda: NOW)
    # 03:00 UTC on 2 July is still 1 July in New York, where that day began at 04:00 UTC.
    now = datetime(2027, 7, 2, 3, tzinfo=timezone.utc).timestamp()
    midnight = datetime(2027, 7, 1, 4, tzinfo=timezone.utc).timestamp()
    ledger = await store.load("grant", "subject", "x", now)
    ledger.choose_history(now, days=1, since=None, zone="America/New_York")
    assert ledger.history_floor(now) == midnight
    assert ledger.history_floor(now + 3600) == midnight + DAY  # The next day began at 04:00.

    today = {"history_days": 1, "history_zone": "America/New_York"}
    last = (await sync(box, store, wall=lambda: NOW, **today))[-1]
    assert last["coverage"]["window_days"] == 1
    assert last["coverage"]["history_zone"] == "America/New_York"
    assert {1, 3} <= set(last["coverage"]["history_choices"])
    assert len(last["attention"]) == 1 and model.messages == 1  # Kept, and not read again.
    restarted = SealedStore(log, owner="owner", hushh_id="hid")
    again = (await sync(box, restarted, wall=lambda: NOW))[-1]["coverage"]
    assert again["window_days"] == 1 and again["history_zone"] == "America/New_York"
    wider = (await sync(box, restarted, wall=lambda: NOW, history_days=3))[-1]["coverage"]
    assert wider["window_days"] == 3 and wider["history_zone"] is None


@pytest.mark.parametrize(
    "choice", [{"days": 1}, {"days": 1, "zone": "Not/AZone"}, {"days": 3, "zone": "UTC"}]
)
def test_today_needs_a_real_time_zone_and_nothing_else_takes_one(choice):
    ledger = state.MailboxLedger("mailbox", "subject", "model")
    with pytest.raises(ValueError):
        ledger.choose_history(NOW, since=None, **{"zone": None, **choice})


def test_what_was_verified_is_shown_when_no_retry_comes():
    # Mail read in one request is not retried on its own, so its verified cards once stayed hidden.
    ledger = state.MailboxLedger("mailbox", "subject", "model")
    card = {"id": "a", "kind": "reply", "title": "Answer Maya", "evidence": []}
    ledger.put("thread", "signature", NOW, [card], [], unverified=("attention",))
    assert ledger.view(NOW)[0] == [] and ledger.verification(NOW)["recovering"]
    later = NOW + 20 * 60
    assert [item["title"] for item in ledger.view(later)[0]] == ["Answer Maya"]
    assert not ledger.verification(later)["recovering"]


def test_unverified_analysis_is_distinct_from_gaps_and_unfinished_sync():
    ledger = state.MailboxLedger("mailbox", "subject", "model")
    ledger.initial_bootstrap_completed = True
    ledger.history["id"] = "9"
    ledger.scan["state"] = "ready"
    complete = ledger.coverage(complete=True, unverified=True)
    assert complete["may_be_partial"] and complete["sync_complete"]
    assert not ledger.coverage(complete=False, unverified=True)["sync_complete"]
    ledger.uncovered_gaps.append({"from": 5, "to": 10})
    assert not ledger.coverage(complete=True, unverified=False)["sync_complete"]
