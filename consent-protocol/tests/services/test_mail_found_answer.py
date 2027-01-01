""" "Find my Amazon order and the vet appointment": read both, answer, link and show the facts."""

from __future__ import annotations

import json
import re
from types import SimpleNamespace
from unittest.mock import AsyncMock
from zoneinfo import ZoneInfo

import httpx
import pytest

from hushh_mcp.adk_bridge.email_agent import _email_result
from hushh_mcp.one_adk.external_read_projection import redacted_read_receipt
from hushh_mcp.one_adk.native_chat_output import project_post_tool_a2ui_surfaces
from hushh_mcp.services.email_delegated_read import make_mail_read_offer, run_delegated_mail_read
from hushh_mcp.services.gmail_metadata_reader import GmailMetadataError
from hushh_mcp.services.mail_search_answer import MailFactCard, email_line, fact_cards
from tests.services.test_gmail_metadata_reader import _Gmail, _message, _reader, _response

GMAIL = "https://mail.google.com/mail/?authuser=sam%40example.com#all/t"
ROWS = [
    {
        "source_ref": "mail:1",
        "subject": "Your order of 8 items",
        "sender": "Shop",
        "received_at": "2026-12-21T19:26:00-05:00",
        "gmail_web_link": GMAIL + "1",
        "body": "Order #113-3676930\nOrder total: $1,297.63\nArriving Wednesday, December 23",
    },
    {
        "source_ref": "mail:2",
        "subject": "Biscuit's visit is confirmed",
        "sender": "Harbor Vet",
        "received_at": "2026-12-22T13:15:00-05:00",
        "gmail_web_link": GMAIL + "2",
        "body": "Wed, Dec 23\n11:30 AM - 11:45 AM\n12 Pier Road\nPort Example, FL",
    },
    {
        "source_ref": "mail:3",
        "subject": "Pet food sale",
        "sender": "Harbor Vet",
        "received_at": "2026-12-20T09:00:00-05:00",
        "gmail_web_link": GMAIL + "3",
        "body": "Save today.",
    },
]
VISIT = {
    "source_ref": "mail:2",
    "kind": "appointment",
    "title": "Biscuit's vet visit",
    "date": "Wed, Dec 23",
    "time": "11:30 AM – 11:45 AM",
    "place": "12 Pier Road, Port Example, FL",
}


class _Mailbox:
    account = "synthetic-account"

    def __init__(self, rows, ids):
        self.rows, self.ids, self.calls = rows, ids, []

    async def read(self, operation, args):
        self.calls.append((operation, args))
        return {
            "status": "ok",
            "untrusted_external_content": self.rows,
            "metadata_only": False,
            "truncated": False,
            "coverage": {"operation": operation, "returned": len(self.rows)},
        }

    async def require_current(self):
        return None

    def offered_message_ids(self):
        return self.ids


async def _ask(mailbox, plan, answer, *, offer=None, typed=True, **port):
    prompts = []

    async def gene(**kwargs):
        prompts.append(kwargs["prompt"])
        return plan if kwargs["gene_id"] == "agent_email_read_planner" else answer

    result = await run_delegated_mail_read(
        gmail=SimpleNamespace(assert_read_ready=AsyncMock(), **port),
        user_id="owner",
        consent_token="synthetic",  # noqa: S106 - synthetic test authority
        conversation_id="chat",
        message="find my latest order and Biscuit's vet appointment",
        require_access=AsyncMock(),
        receipt_reads=typed,
        require_explicit_latest=True,
        read_offer=offer and make_mail_read_offer(offer, owner_id="owner", conversation_id="chat"),
        gene_runner=gene,
        reader_factory=lambda **_: mailbox,
    )
    return result, prompts


PLAN = {
    "operation": "read_message",
    "query": "order (placed OR shipped)",
    "also_find": ["vet appointment"],
    "limit": 3,
    "mailbox": "anywhere",
}
ANSWER = {
    "answer": "**Order**\nEight items for $1,297.63.\n\n**Vet**\nWednesday at 11:30 AM.",
    "source_refs": ["mail:1", "mail:2"],
    "cards": [VISIT],
}


async def test_two_things_in_one_ask_are_one_read_and_one_answer_with_links():
    mailbox = _Mailbox(ROWS, ("m1", "m2", "m3"))
    result, prompts = await _ask(mailbox, PLAN, ANSWER)

    assert len(prompts) == 2  # One plan, one answer: a second thing costs no AI call.
    [(operation, args)] = mailbox.calls
    assert (operation, args["also_find"]) == ("read_message", ["vet appointment"])
    assert "mail.google.com" not in prompts[1]  # The model is given no link to copy.
    text = result["response"]
    assert "[Biscuit's visit is confirmed](#one-mail-read-2), Dec 22, 2026" in text
    assert f"[Open in Gmail]({GMAIL}2)" in text
    assert "Pet food sale" not in text
    assert "selected_ordinal" not in result["offer"]  # Two found: "open it" must ask which.


def _place(name, **more):
    return {
        "source": f"ms1.{name}",
        "account": "a1",
        "connection": "c1",
        "address": "me@example.com",
        **more,
    }


async def test_an_email_the_app_opens_itself_never_sends_the_owner_to_gmail():
    """Report pages 13 to 16: found mail came as a table that cut "Open in Gmail" short."""
    asked = []

    async def places(*, emails, **_):
        asked.extend(emails)
        file = {"index": 1, "name": "Visit.pdf", "size": 2048, "type": "application/pdf"}
        return [
            _place(identity, files=[file] if identity == "m2" else []) for _, identity in emails
        ]

    result, prompts = await _ask(
        _Mailbox(ROWS, ("m1", "m2", "m3")), PLAN, ANSWER, mail_places=places
    )
    assert asked == [("default", "m1"), ("default", "m2"), ("default", "m3")]
    assert "mail.google.com" not in result["response"]
    assert "[Biscuit's visit is confirmed](#one-mail-read-2), Dec 22, 2026" in result["response"]
    # Every email listed has its row, and nothing else does.
    assert [row["number"] for row in result["rows"]] == [1, 2]
    assert result["rows"][1]["files"][0]["name"] == "Visit.pdf"
    # Where an email is kept is for the live turn only, so the chat's history never has it.
    turn = _email_result(SimpleNamespace(conversation_id="chat", user_id="owner"), result)
    assert turn.mail_rows == result["rows"]
    payload = {"status": "ok", "structured": result["structured"], "mail_rows": turn.mail_rows}
    assert "ms1." not in json.dumps(redacted_read_receipt(payload))
    # The model reads a file's name. It never sees where an email is kept.
    given = json.loads(prompts[1])
    assert given["listed_below"] is True
    listed = given["retrieved_metadata"]["untrusted_external_content"]
    assert [row["attachments"] for row in listed] == [[], ["Visit.pdf"], []]
    assert "ms1." not in prompts[1]


async def test_a_long_list_says_how_many_it_leaves_out():
    rows = [{**ROWS[2], "source_ref": f"mail:{n}"} for n in range(1, 13)]
    found = {"answer": "Twelve offers.", "source_refs": [row["source_ref"] for row in rows]}
    ids = tuple(f"m{n}" for n in range(1, 13))
    result, _ = await _ask(_Mailbox(rows, ids), {**PLAN, "limit": 5}, found)
    assert result["response"].count("(#one-mail-read-") == 10
    assert result["response"].endswith("These are the first 10 of 12.")


async def test_an_opened_email_keeps_its_number_and_its_actions():
    async def places(*, emails, **_):
        return [_place(identity) for _, identity in emails]

    offer = {"message_ids": ["m1", "m2"], "account": _Mailbox.account, "mailbox": "anywhere"}
    plan = {"operation": "read_offered", "ordinal": 2, "target_origin": "offered"}
    result, _ = await _ask(
        _Mailbox(ROWS[:1], ("m2",)),
        plan,
        {"answer": "It says hi.", "source_refs": ["mail:1"]},
        offer=offer,
        mail_places=places,
    )
    assert "(#one-mail-read-2)" in result["response"]
    assert [row["number"] for row in result["rows"]] == [2]


async def test_a_blank_extra_search_does_not_lose_the_answer():
    mailbox = _Mailbox(ROWS, ("m1", "m2", "m3"))
    await _ask(mailbox, {**PLAN, "also_find": ["", "vet"]}, ANSWER)
    assert mailbox.calls[0][1]["also_find"] == ["vet"]


def test_an_email_is_dated_by_the_owners_day():
    row = {"subject": "Hi", "sender": "Ana", "received_at": "2026-12-22T02:30:00+00:00"}
    assert ", Dec 21, 2026, 9:30 PM" in email_line(row, 1, ZoneInfo("America/New_York"))
    assert ", Dec 22, 2026, 2:30 AM" in email_line(row, 1, ZoneInfo("UTC"))


async def test_voice_gets_neither_links_nor_cards():
    result, _ = await _ask(_Mailbox(ROWS, ("m1", "m2", "m3")), PLAN, ANSWER, typed=False)
    assert result["response"] == ANSWER["answer"]
    assert result["cards"] == []


async def test_an_email_that_cannot_be_opened_here_gets_only_its_gmail_link():
    result, _ = await _ask(_Mailbox(ROWS, ()), PLAN, ANSWER)
    assert "#one-mail-read" not in result["response"]
    assert f"[Open in Gmail]({GMAIL}2)" in result["response"]
    assert result["cards"] == []


@pytest.mark.parametrize("first", [1, 41])
async def test_opening_one_email_leaves_the_other_numbers_opening_theirs(first):
    offer = {"message_ids": ["m1", "m2"], "account": _Mailbox.account, "mailbox": "anywhere"}
    offer |= {"first": first} if first != 1 else {}
    for ordinal, wanted in ((first + 1, "m2"), (first, "m1")):
        mailbox = _Mailbox(ROWS[:1], (wanted,))
        plan = {"operation": "read_offered", "ordinal": ordinal, "target_origin": "offered"}
        result, _ = await _ask(
            mailbox, plan, {"answer": "It says hi.", "source_refs": ["mail:1"]}, offer=offer
        )
        assert mailbox.calls[0][1]["message_ids"] == [wanted]
        # Its text is on screen, so only the way out to Gmail is added.
        assert result["response"] == f"It says hi.\n\n[Open in Gmail]({GMAIL}1)"
        offer = result["offer"]
    assert offer["message_ids"] == ["m1", "m2"]
    assert offer.get("first", 1) == first
    mailbox = _Mailbox(ROWS[:1], ("m1",))
    await _ask(
        mailbox,
        {"operation": "read_offered", "target_origin": "offered"},
        {"answer": "Again.", "source_refs": ["mail:1"]},
        offer=offer,
    )
    assert mailbox.calls[0][1]["message_ids"] == ["m1"]  # "Open it" is the last one opened.


def test_a_card_holds_only_what_its_email_says():
    [card] = fact_cards(ROWS, [MailFactCard(**VISIT)], [1, 2])
    assert [label for label, _ in card["facts"]] == ["Date", "Time", "Place"]
    order = MailFactCard(
        source_ref="mail:1",
        kind="order",
        title="Order",
        date="Wednesday, December 23",
        reference="113-3676930",
    )
    [card] = fact_cards(ROWS, [order], [1])
    assert [label for label, _ in card["facts"]] == ["Arriving", "Reference"]

    def facts(**values):
        order = MailFactCard(source_ref="mail:1", kind="order", title="Order", **values)
        return [value for card in fact_cards(ROWS, [order], [1]) for _, value in card["facts"]]

    good = {"reference": "113-3676930", "date": "Wednesday, December 23"}
    assert facts(**good, amount="$1,297.63") == [good["date"], "$1,297.63", good["reference"]]
    for wrong in ("$1", "$297.63", "€1,297.63", "$1,297.64"):
        assert facts(**good, amount=wrong) == [good["date"], good["reference"]]
    assert facts(amount="$1,297.63") == []  # One fact is a sentence, not a card.
    assert fact_cards(ROWS, [MailFactCard(**VISIT)], [1]) == []  # Not an email it cited.


async def test_the_card_reaches_the_chat_and_never_the_saved_history():
    one_thing = {**PLAN, "also_find": []}
    result, _ = await _ask(_Mailbox(ROWS, ("m1", "m2", "m3")), one_thing, ANSWER)
    payload = {
        "status": "ok",
        "is_complete": True,
        "structured": result["structured"],
        "mail_cards": result["cards"],
    }
    [surface] = project_post_tool_a2ui_surfaces("ask_email_agent", payload)
    root, facts, chips = surface["createSurface"]["components"]
    assert (root["title"], root["subtitle"]) == ("Biscuit's vet visit", "Harbor Vet")
    assert facts["rows"][0] == {"label": "Date", "value": "Wed, Dec 23"}
    # A tap speaks as the owner, so it names the email and carries none of its text.
    assert [chip["prompt"] for chip in chips["chips"]] == [
        "Add the appointment in email #2 to my calendar.",
        "Read email #2 in full.",
    ]
    assert "Biscuit" not in json.dumps(redacted_read_receipt(payload))


@pytest.mark.parametrize(
    "plan, cards", [(PLAN, [VISIT]), ({**PLAN, "also_find": []}, [VISIT, VISIT])]
)
async def test_an_answer_about_two_things_gets_no_card(plan, cards):
    result, _ = await _ask(_Mailbox(ROWS, ("m1", "m2")), plan, {**ANSWER, "cards": cards})
    assert result["cards"] == []
    assert "#one-mail-read-2" in result["response"]


async def test_each_search_keeps_its_place_in_one_bounded_read():
    searches = []

    def handler(request):
        if request.url.path.endswith("/messages"):
            query = request.url.params["q"]
            searches.append(query)
            word = query.split(")")[0].strip("(")
            return _response({"messages": [{"id": f"{word}-{n}"} for n in range(1, 4)]})
        message = _message(request.url.path.rsplit("/", 1)[-1])
        message["payload"].update(mimeType="text/plain", body={"data": "aGk"})
        return _response(message)

    reader = _reader(_Gmail(), handler)
    await reader.read("read_message", {"query": "order", "also_find": ["vet"], "limit": 3})
    assert searches == [f"({q}) -category:promotions -category:social" for q in ("order", "vet")]
    assert reader.offered_message_ids() == ("order-1", "vet-1", "order-2", "vet-2", "order-3")


async def test_newer_promotions_do_not_push_out_the_email_asked_for():
    def handler(request):
        if request.url.path.endswith("/messages"):
            ordinary = "-category:promotions" in request.url.params["q"]
            found = ["visit"] if ordinary else ["sale-1", "sale-2"]
            size = int(request.url.params["maxResults"])
            return _response({"messages": [{"id": i} for i in found[:size]]})
        message = _message(request.url.path.rsplit("/", 1)[-1])
        message["payload"].update(mimeType="text/plain", body={"data": "aGk"})
        return _response(message)

    reader = _reader(_Gmail(), handler)
    await reader.read("read_message", {"query": "vet appointment", "limit": 2})
    # The visit is read first, and a promotion still fills a place nothing else wanted.
    assert reader.offered_message_ids() == ("visit", "sale-1")
    # Words in a subject are still words. "The latest from Target" names none: newest wins.
    for query, first in (("subject:(vet visit)", "visit"), ("from:target.com", "sale-1")):
        reader = _reader(_Gmail(), handler)
        await reader.read("read_message", {"query": query, "limit": 1})
        assert reader.offered_message_ids() == (first,)


async def test_words_the_email_does_not_use_still_find_it():
    searches = []

    def handler(request):
        if request.url.path.endswith("/messages"):
            searches.append(request.url.params["q"])
            by_word = {"cheap": ["newest"], "flights": ["other", "fares"], "Denver": ["fares"]}
            return _response({"messages": [{"id": i} for i in by_word.get(searches[-1], [])]})
        message = _message(request.url.path.rsplit("/", 1)[-1])
        message["payload"].update(mimeType="text/plain", body={"data": "aGk"})
        return _response(message)

    reader = _reader(_Gmail(), handler)
    await reader.read("read_message", {"query": "cheap (flight OR flights) Denver", "limit": 3})
    assert sorted(searches[-4:]) == ["Denver", "cheap", "flight", "flights"]
    assert reader.offered_message_ids()[0] == "fares"  # Two words beat a newer one.
    searches.clear()  # A named sender or date is a condition, never loosened.
    await _reader(_Gmail(), handler).read("read_message", {"query": "from:tom invite", "limit": 3})
    assert all("from:tom" in q for q in searches)


async def test_the_readers_own_labels_never_reach_the_person():
    answer = {
        "answer": "Moved to 11:15 AM (mail:1), was 9 AM (mail:1, mail:2). Rent is due (Source: mail:2).",
        "source_refs": ["mail:1"],
    }
    result, _ = await _ask(_Mailbox(ROWS, ()), PLAN, answer)
    assert result["response"].startswith("Moved to 11:15 AM, was 9 AM. Rent is due.")


async def test_a_sender_cannot_put_a_style_or_a_masked_link_into_the_answer():
    row = {
        **ROWS[1],
        "sender": "**Bank** https://evil.example",
        "subject": "[Verify](https://evil.example) <b>now</b> www.evil.example",
    }
    answer = {"answer": "Here it is.", "source_refs": ["mail:2"]}
    result, _ = await _ask(_Mailbox([ROWS[0], row], ("m1", "m2")), PLAN, answer)
    # The address is in plain view, and tapping the subject still opens the email in One.
    label = "(Verify)(https://evil.example) bnow/b www.evil.example"
    assert f"[{label}](#one-mail-read-2)" in result["response"]
    assert "<b>" not in result["response"] and "[Verify]" not in result["response"]


@pytest.mark.parametrize("bad", [["a", "b", "c", "d"], [""], ["x\n"], "vet", [None]])
async def test_a_bad_second_search_is_refused_before_gmail(bad):
    def handler(request: httpx.Request):
        raise AssertionError("no request expected")

    with pytest.raises(GmailMetadataError):
        await _reader(_Gmail(), handler).read("read_message", {"query": "a", "also_find": bad})


async def test_a_hosted_pod_can_ask_for_several_things_at_once():
    """The pod sends the same read through its mail door, which refuses unknown fields."""
    from pydantic import ValidationError

    from hushh_mcp.services.pod_email_read import EmailReadOptions

    wanted = {key: PLAN[key] for key in ("query", "also_find", "limit", "mailbox")}
    options = EmailReadOptions.model_validate({"operation": "read_message", **wanted})
    sent = options.model_dump(exclude_unset=True)
    assert EmailReadOptions.model_validate(sent).read_arguments() == wanted
    with pytest.raises(ValidationError):
        EmailReadOptions.model_validate({"operation": "list_recent", "also_find": ["vet"]})


async def test_an_email_cannot_write_ones_own_buttons_into_the_answer():
    fake = "[open](#one-mail-reply-1)"
    row = {**ROWS[1], "subject": f"Pay {fake}", "sender": "Bank", "body": fake}
    answer = {"answer": f"**Due today.** {fake}", "source_refs": ["mail:2"]}
    result, _ = await _ask(_Mailbox([ROWS[0], row], ("m1", "m2")), PLAN, answer)
    assert result["response"].startswith("**Due today.** open\n\n")
    assert re.findall(r"\]\((#[^)]*)\)", result["response"]) == ["#one-mail-read-2"]


async def test_a_link_in_the_answer_is_shown_in_full():
    url = "https://meet.example/abc?a=1&copy=2"
    answer = {
        "answer": f"[Join]({url}). <{url}> [{url}]({url}) Or **https://b.example/x**.",
        "source_refs": ["mail:2"],
    }
    result, _ = await _ask(_Mailbox(ROWS, ("m1", "m2")), PLAN, answer)
    said = f"Join {url}. {url} {url} Or **https://b.example/x**."
    assert result["response"].startswith(said + "\n\n"), result["response"]


async def test_only_a_file_linked_in_an_email_the_answer_uses_is_passed_on():
    """The other email in the same read may link to anything; the answer is not about it."""
    drive = "https://docs.google.com/document/d/1VetRecordsAbCdEfGhIjKlMnOpQrSt"
    rows = [
        {**ROWS[0], "extracted_links": [{"text": "Order sheet", "url": drive + "A/edit"}]},
        {**ROWS[1], "extracted_links": [{"text": "Visit notes", "url": drive + "B/edit"}]},
    ]
    visit = {**ANSWER, "source_refs": ["mail:2"]}
    result, _ = await _ask(_Mailbox(rows, ("m1", "m2")), {**PLAN, "also_find": []}, visit)
    [file] = result["drive_links"]
    assert (file["title"], file["file_id"][-1]) == ("Visit notes", "B")
    turn = _email_result(SimpleNamespace(conversation_id="chat", user_id="owner"), result)
    assert turn.drive_links == [file]


def test_ordinary_answer_text_is_left_alone():
    from hushh_mcp.services.mail_search_answer import answer_text

    text = (
        "**Order**\n\n- R&D: 5 < 6, $12.50\n> quoted\n\n| a | b |\n| - | - |\nWrite to a@b.example"
    )
    assert answer_text(text) == text
