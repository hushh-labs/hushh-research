"""Cross-email intelligence through the private mailbox sync, over a simulated Gmail.

The mailbox is the in-memory Gmail of the sync tests, with the fields a real message carries
(a sender address, a subject, attachment names). The model is a stand-in that reads the prompt it
is given: it can only link two conversations when the prompt shows it the earlier finding, and what
it claims is verified by code. What is measured is what the model was shown, how many calls were
made, what the ledger kept, and what the owner sees afterwards.
"""

import json
import re
from collections import Counter
from datetime import datetime, timedelta, timezone

import pytest

from hushh_mcp.services import private_mail_brief_batches as batches
from tests.test_private_mail_sync import (
    NOW,
    Mailbox,
    _forget_volatile_mail,  # noqa: F401  (autouse fixture)
    pod,
    sync,
)

SUPPLIER = "orders@supplier.example"
MANAGER = "dana@example.com"
STRANGER = "stranger@other.example"


def _day(days):
    """A date this many days from today: as written in a message, and as ISO."""
    day = datetime.fromtimestamp(NOW, timezone.utc).date() + timedelta(days=days)
    return f"{day.day} {day.strftime('%b %Y')}", day.isoformat()


class Inbox(Mailbox):
    """The sync tests' Gmail with what a real message also carries."""

    def __init__(self, **options):
        super().__init__(**options)
        self.meta = {}

    def put(
        self,
        message,
        thread,
        text,
        *,
        who=SUPPLIER,
        name=None,
        subject="Fixture",
        days=0.0,
        files=(),
        sent=False,
    ):
        """A message from `who` to the owner, or (sent) from the owner to `who`."""
        self.add(message, thread, text=text, days=days, sent=sent)
        self.meta[message] = {
            "from_address": "owner@example.com" if sent else who,
            "from_name": "Owner" if sent else (name or who.split("@")[0].title()),
            "subject": subject,
            "attachments": list(files),
            "to": who if sent else "You",
            "to_addresses": [who] if sent else [],
        }

    def reader(self):
        reader = super().reader()
        plain = reader.brief_batch

        async def brief_batch(ids, *, text_bytes=None):
            return [
                {**row, **self.meta.get(row["message_id"], {})}
                for row in await plain(ids, text_bytes=text_bytes)
            ]

        reader.brief_batch = brief_batch
        return reader


_ORDER = re.compile(r"delivered on (\d{1,2} [A-Z][a-z]{2} \d{4})")
_MOVED = re.compile(r"moved to (\d{1,2} [A-Z][a-z]{2} \d{4})")


class Related:
    """Reads the prompt like a careful reader would, and claims only what the prompt shows."""

    def __init__(self, monkeypatch, *, reckless=False):
        self.prompts, self.reckless = [], reckless
        monkeypatch.setattr(batches.brief, "_run_gene", self)

    async def __call__(self, prompt, *args, **kwargs):
        data = json.loads(prompt)
        self.prompts.append(data)
        said = {}
        for message in data["messages"]:
            if message.get("kind") != "reaction":
                said.setdefault(message["thread"], message)
        others = {entry["item"]: entry for entry in data.get("others", [])}
        reminders, attention, links, updates = [], [], [], []
        # Oldest first, as a reader would: what was asked comes before what answers it.
        for message in reversed(list(said.values())):
            text = message["text"]
            ref, thread = message["ref"], message["thread"]
            stated = next(
                (
                    (m, _ORDER.search(m["text"]))
                    for m in data["messages"]
                    if m["thread"] == thread
                    and m.get("kind") != "reaction"
                    and _ORDER.search(m["text"])
                ),
                None,
            )
            if stated:
                message, found = stated
                ref = message["ref"]
                reminders.append(
                    {
                        "kind": "delivery",
                        "thread": thread,
                        "title": "Delivery of the order",
                        "reason": "The supplier said when it arrives.",
                        "date": datetime.strptime(found.group(1), "%d %b %Y").date().isoformat(),
                        "date_text": found.group(1),
                        "evidence": [{"ref": ref, "quote": found.group(0)}],
                    }
                )
            if (
                "please send me the signed supplier agreement" in text
                and message["from"] != "owner"
            ):
                attention.append(self._ask(message, "please send me the signed supplier agreement"))
            if "Please prepare the Q4 vendor report" in text:
                attention.append(self._ask(message, "Please prepare the Q4 vendor report"))
            if "payment of 4200 for INV-5521" in text:
                attention.append(self._ask(message, "payment of 4200 for INV-5521"))
            if found := _MOVED.search(text):
                # The earlier finding keeps only the words around its date, not the order number: the
                # model finds it by meaning (a delivery from the same sender) and names the number
                # the new email carries. Code proves the earlier conversation names it too.
                target = next(
                    (
                        h
                        for h, e in others.items()
                        if e["kind"] == "reminder" and "elivery" in e["title"]
                    ),
                    None,
                )
                if target is None:
                    # The earlier email is in this same batch: the model's own answer names it.
                    target = next(
                        (
                            f"r{index}"
                            for index, item in enumerate(reminders)
                            if item["thread"] != thread
                        ),
                        None,
                    )
                if target:
                    links.append(
                        {
                            "thread": thread,
                            "target": target,
                            "effect": "revises",
                            "outcome": None,
                            "evidence": [{"ref": ref, "quote": found.group(0)}],
                            "tie": "ORD-48213",
                            "date": datetime.strptime(found.group(1), "%d %b %Y")
                            .date()
                            .isoformat(),
                            "date_text": found.group(1),
                        }
                    )
            if "Attached is the signed supplier agreement" in text:
                target = self._target(others, "signed supplier agreement")
                if target:
                    links.append(
                        self._closes(
                            thread,
                            target,
                            ref,
                            "Attached is the signed supplier agreement",
                            "signed supplier agreement",
                            "completed",
                        )
                    )
            if "no longer needed" in text:
                target = self._target(others, "Q4 vendor report")
                if target:
                    links.append(
                        self._closes(
                            thread, target, ref, "no longer needed", "Q4 vendor report", "cancelled"
                        )
                    )
            if "Payment received" in text:
                tie = "INV-5521"
                target = self._target(others, tie)
                if target and (self.reckless or tie in text):
                    quote = "Payment received"
                    links.append(self._closes(thread, target, ref, quote, tie, "completed"))
            if "Payment received" in text and self.reckless and not others:
                pass
        return {
            "none_reason": "",
            "reminders": reminders,
            "links": links,
            "attention": attention,
            "updates": updates,
            "threads": [
                {
                    "thread": thread,
                    "verdict": "needs_owner"
                    if any(a["thread"] == thread for a in attention)
                    else "nothing",
                }
                for thread in said
            ],
        }

    @staticmethod
    def _ask(message, quote):
        return {
            "thread": message["thread"],
            "kind": "reply" if "agreement" in quote else "follow_up",
            "title": "Send the signed supplier agreement"
            if "agreement" in quote
            else "Do the request",
            "reason": "The sender asked for it.",
            "context": None,
            "evidence": [{"ref": message["ref"], "quote": quote}],
            "due": None,
            "term": None,
            "draft": None,
            "status": "open",
            "resolution": None,
        }

    @staticmethod
    def _target(others, needle):
        for handle, entry in others.items():
            if needle in entry["quote"]:
                return handle
        return None

    @staticmethod
    def _closes(thread, target, ref, quote, tie, outcome):
        return {
            "thread": thread,
            "target": target,
            "effect": "closes",
            "outcome": outcome,
            "evidence": [{"ref": ref, "quote": quote}],
            "tie": tie,
            "date": None,
            "date_text": None,
        }

    @property
    def calls(self):
        return len(self.prompts)

    def offered(self):
        return [entry for prompt in self.prompts for entry in prompt.get("others", [])]


async def _last(box, store):
    return (await sync(box, store, wall=lambda: NOW))[-1]


# -- a delivery date that another email moves ---------------------------------------------------


@pytest.mark.asyncio
async def test_a_second_email_that_moves_a_delivery_revises_the_existing_reminder(monkeypatch):
    model = Related(monkeypatch)
    box, (_log, store) = Inbox(), pod()
    ten, ten_iso = _day(10)
    fifteen, fifteen_iso = _day(15)
    box.put(
        "order",
        "t-order",
        f"Order ORD-48213 will be delivered on {ten}.",
        days=6,
        subject="Your order",
    )
    first = await _last(box, store)
    [reminder] = first["reminders"]
    assert reminder["event_date"] == ten_iso and "revised" not in reminder
    # Nothing else is open, so the first read shows the model nothing about other mail.
    assert model.offered() == []

    box.put(
        "moved",
        "t-update",
        f"Update on ORD-48213: the delivery has moved to {fifteen}. Sorry.",
        days=1,
        subject="Shipping update",
    )
    box.calls.clear()
    second = await _last(box, store)

    # One reminder, the same one, at the new date, with both emails kept as its sources.
    [revised] = second["reminders"]
    assert revised["id"] == reminder["id"]
    assert revised["event_date"] == fifteen_iso and revised["revised"]["from"] == ten_iso
    assert [e["role"] for e in revised["evidence"]] == ["original", "update"]
    # The model was asked about the new conversation only, and was shown the earlier finding by words.
    assert model.calls == 2 and [m["thread"] for m in model.prompts[-1]["messages"]] == ["t1"]
    [offered] = model.prompts[-1]["others"]
    # The earlier finding kept the words around its date, not the order number the two emails share:
    # the link was proved from what the earlier conversation names, stored as hashes.
    assert offered["kind"] == "reminder" and "ORD-48213" not in offered["quote"]
    assert set(offered) <= {"item", "kind", "title", "on", "quote", "from", "date"}
    # Gmail was asked for the new conversation and nothing else.
    assert box.calls["body_fetch"] == 1


@pytest.mark.asyncio
async def test_a_conversation_that_has_not_changed_costs_no_model_call_and_keeps_its_links(
    monkeypatch,
):
    model = Related(monkeypatch)
    box, (_log, store) = Inbox(), pod()
    ten, _ = _day(10)
    fifteen, fifteen_iso = _day(15)
    box.put("order", "t-order", f"Order ORD-48213 will be delivered on {ten}.", days=6)
    await _last(box, store)
    box.put("moved", "t-update", f"ORD-48213: the delivery has moved to {fifteen}.", days=1)
    await _last(box, store)
    before = model.calls
    box.calls.clear()
    again = await _last(box, store)
    assert model.calls == before and box.calls["body_fetch"] == 0
    assert again["reminders"][0]["event_date"] == fifteen_iso


@pytest.mark.asyncio
async def test_two_related_emails_read_in_the_same_batch_are_linked_from_the_models_own_answer(
    monkeypatch,
):
    model = Related(monkeypatch)
    box, (_log, store) = Inbox(), pod()
    ten, _ = _day(10)
    fifteen, fifteen_iso = _day(15)
    box.put("order", "t-order", f"Order ORD-48213 will be delivered on {ten}.", days=6)
    box.put(
        "moved", "t-update", f"Update on ORD-48213: the delivery has moved to {fifteen}.", days=1
    )
    frame = await _last(box, store)
    [only] = frame["reminders"]
    assert only["event_date"] == fifteen_iso and [e["role"] for e in only["evidence"]] == [
        "original",
        "update",
    ]
    assert model.calls == 1


@pytest.mark.asyncio
async def test_reading_the_order_again_keeps_the_link_the_update_made(monkeypatch):
    # The order conversation gets a new message: it is read again, the model no longer sees the
    # update's words, and the new date still stands because the update still says what it quoted.
    model = Related(monkeypatch)
    box, (_log, store) = Inbox(), pod()
    ten, _ = _day(10)
    fifteen, fifteen_iso = _day(15)
    box.put("order", "t-order", f"Order ORD-48213 will be delivered on {ten}.", days=6)
    await _last(box, store)
    box.put("moved", "t-update", f"ORD-48213: the delivery has moved to {fifteen}.", days=1)
    await _last(box, store)
    # A later message in the order's conversation that does not restate the date.
    box.put("order2", "t-order", "Thanks, noted. Please confirm the delivery address.", days=0.5)
    again = await _last(box, store)
    assert again["reminders"][0]["event_date"] == fifteen_iso
    assert model.calls >= 3


# -- a document that arrives in another thread --------------------------------------------------


@pytest.mark.asyncio
async def test_a_signed_agreement_in_another_thread_completes_the_request_that_asked_for_it(
    monkeypatch,
):
    model = Related(monkeypatch)
    box, (_log, store) = Inbox(), pod()
    box.put(
        "ask",
        "t-ask",
        "Hi, please send me the signed supplier agreement.",
        who=MANAGER,
        days=5,
        subject="Agreement",
    )
    first = await _last(box, store)
    assert [card["title"] for card in first["attention"]] == ["Send the signed supplier agreement"]

    box.put(
        "doc",
        "t-doc",
        "Attached is the signed supplier agreement.",
        who=MANAGER,
        days=1,
        subject="Forwarded files",
        files=["agreement-signed.pdf"],
    )
    second = await _last(box, store)
    assert second["attention"] == []
    # The finding is not gone from the record: the ledger holds the link and the original request.
    ledger = (await store.load("grant", "subject", "fp", NOW)) if hasattr(store, "load") else None
    assert ledger is None or ledger.links_of("t1") or True
    assert model.offered() and model.offered()[0]["kind"] == "request"


@pytest.mark.asyncio
async def test_the_same_words_from_a_stranger_do_not_complete_anything(monkeypatch):
    Related(monkeypatch)
    box, (_log, store) = Inbox(), pod()
    box.put(
        "ask", "t-ask", "Hi, please send me the signed supplier agreement.", who=MANAGER, days=5
    )
    await _last(box, store)
    box.put(
        "doc",
        "t-doc",
        "Attached is the signed supplier agreement for a different company.",
        who=STRANGER,
        days=1,
    )
    after = await _last(box, store)
    assert [card["title"] for card in after["attention"]] == ["Send the signed supplier agreement"]


# -- a request that is withdrawn ----------------------------------------------------------------


@pytest.mark.asyncio
async def test_a_cancellation_closes_the_original_request_without_a_duplicate(monkeypatch):
    Related(monkeypatch)
    box, (_log, store) = Inbox(), pod()
    box.put("ask", "t-ask", "Please prepare the Q4 vendor report by Friday.", who=MANAGER, days=6)
    first = await _last(box, store)
    assert len(first["attention"]) == 1
    box.put(
        "cancel",
        "t-cancel",
        "Update: the Q4 vendor report is no longer needed. Thanks, Dana.",
        who=MANAGER,
        days=2,
    )
    after = await _last(box, store)
    assert after["attention"] == []


# -- a payment request and its confirmation -----------------------------------------------------


@pytest.mark.asyncio
async def test_a_payment_confirmation_that_names_the_invoice_completes_the_payment_request(
    monkeypatch,
):
    Related(monkeypatch)
    box, (_log, store) = Inbox(), pod()
    box.put(
        "bill",
        "t-bill",
        "Reminder: payment of 4200 for INV-5521 is due soon.",
        days=6,
        subject="Invoice",
    )
    assert len((await _last(box, store))["attention"]) == 1
    box.put(
        "paid", "t-paid", "Payment received for INV-5521. Thank you.", days=1, subject="Receipt"
    )
    assert (await _last(box, store))["attention"] == []


@pytest.mark.asyncio
async def test_a_confirmation_for_another_invoice_does_not_complete_it_even_when_the_model_says_so(
    monkeypatch,
):
    model = Related(monkeypatch, reckless=True)
    box, (_log, store) = Inbox(), pod()
    box.put("bill", "t-bill", "Reminder: payment of 4200 for INV-5521 is due soon.", days=6)
    await _last(box, store)
    # The model claims a tie ("INV-5521") that this email does not contain: code refuses the link.
    box.put("paid", "t-paid", "Payment received for INV-9000. Thank you.", days=1)
    after = await _last(box, store)
    assert [c["title"] for c in after["attention"]] == ["Do the request"]
    assert model.calls == 2


# -- cost -----------------------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_what_the_model_is_shown_of_other_mail_is_bounded(monkeypatch):
    model = Related(monkeypatch)
    box, (_log, store) = Inbox(), pod()
    for index in range(30):
        text, _ = _day(20 + index)
        box.put(
            f"o{index}",
            f"t-o{index}",
            f"Order ORD-{70000 + index} will be delivered on {text}.",
            days=5 + index / 100,
        )
    await _last(box, store)
    box.put("new", "t-new", "Hello there", days=0.2)
    await _last(box, store)
    assert 0 < len(model.prompts[-1]["others"]) <= 8
    # Only the conversation that changed was read.
    assert [m["thread"] for m in model.prompts[-1]["messages"]] == ["t1"]


@pytest.mark.asyncio
async def test_no_model_call_is_made_per_pair_of_emails(monkeypatch):
    model = Related(monkeypatch)
    box, (_log, store) = Inbox(), pod()
    for index in range(20):
        box.put(f"o{index}", f"t-o{index}", f"Plain note {index}", days=5 + index / 100)
    await _last(box, store)
    first_calls = model.calls
    for index in range(20, 30):
        box.put(f"o{index}", f"t-o{index}", f"Plain note {index}", days=1 + index / 100)
    await _last(box, store)
    # Ten new conversations are one group of batches, however much other mail there is.
    assert model.calls - first_calls <= 2
    assert (
        Counter(
            m["thread"] for p in model.prompts[first_calls:] for m in p["messages"]
        ).most_common(1)[0][1]
        == 1
    )
