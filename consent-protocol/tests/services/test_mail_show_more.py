""" "Show more" goes on with the same mail search: nothing repeats, nothing is skipped, and it ends."""

from __future__ import annotations

import asyncio
import re
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest

from hushh_mcp.agents.email import chat_tools
from hushh_mcp.one_adk.follow_up_suggestions import tool_next_steps
from hushh_mcp.services import gmail_metadata_reader as reader_module
from hushh_mcp.services.email_delegated_read import make_mail_read_offer, run_delegated_mail_read
from hushh_mcp.services.mail_search_pages import MAX_SHOWN, progress_line, search_place
from hushh_mcp.services.pod_all_mail_reader import AllMailReader, Mailbox
from tests.services.test_gmail_chat_tools import (  # noqa: F401 - the fixture admits the owner
    _enable_mail_chat,
    _make_ctx,
    _owner_state,
)
from tests.services.test_gmail_metadata_reader import _Gmail, _reader, _response


class Inbox:
    """Gmail's own list and message requests over a small mailbox, newest first."""

    def __init__(self, count, name="m", per_thread=1, minute=2):
        self.mail = [f"{name}{n}" for n in range(1, count + 1)]
        self.per_thread, self.minute = per_thread, minute
        self.lists: list[httpx.QueryParams] = []
        self.count = lambda: None

    def __call__(self, request):
        params = request.url.params
        if request.url.path.endswith("/messages"):
            self.lists.append(params)
            most = int(params["maxResults"])
            if most == MAX_SHOWN and self.count():
                return _response({}, status=self.count())
            rows = [{"id": i, "threadId": self.thread(i)} for i in self.mail[:most]]
            more = {"nextPageToken": "next"} if len(self.mail) > most else {}
            return _response({"messages": rows, **more})
        identity = request.url.path.rsplit("/", 1)[-1]
        if "/threads/" in request.url.path:
            mine = [i for i in self.mail if self.thread(i) == identity]
            return _response({"id": identity, "messages": [self.message(i) for i in mine]})
        return _response(self.message(identity))

    def message(self, identity):
        at = 1_797_000_000_000 - self.age(identity) * 60_000 * self.minute
        headers = {"Subject": f"Subject {identity}", "From": f"Sender {identity} <a@example.com>"}
        return {
            "id": identity,
            "threadId": self.thread(identity),
            "internalDate": str(at),
            "labelIds": ["INBOX"],
            "payload": {"headers": [{"name": k, "value": v} for k, v in headers.items()]},
        }

    def age(self, identity):
        return self.mail.index(identity)

    def thread(self, identity):
        return f"t{self.age(identity) // self.per_thread}{identity[0]}"


SEARCH = {"operation": "search_inbox", "query": "from:manish", "limit": 10}
NEXT = {"operation": "next_results", "limit": None}


class Chat:
    """The mail specialist over one or more mailboxes, keeping the list as One's session does."""

    def __init__(self, *inboxes, typed=True):
        self.inboxes, self.typed, self.offer, self.genes, self.plans = inboxes, typed, None, [], []

    def reader(self, *, mailbox="", expect_account="", **_):
        def bound(gmail, *_args):
            reader = _reader(_Gmail(), gmail)
            reader.calendar_source_credential_id = lambda: None  # As the private agent's has.
            return reader

        if len(self.inboxes) == 1:
            return bound(self.inboxes[0])
        boxes = [
            Mailbox(key, f"{key}@example.com", inbox)
            for key, inbox in zip(("default", "school"), self.inboxes, strict=True)
        ]
        port = SimpleNamespace(mailboxes=AsyncMock(return_value=boxes), bound_reader=bound)
        return AllMailReader(port=port, user_id="owner", require_access=AsyncMock(), only=mailbox)

    async def ask(self, plan, cite=None):
        async def gene(**kwargs):
            self.genes.append(kwargs["gene_id"])
            if kwargs["gene_id"].endswith("planner"):
                self.plans.append(kwargs["prompt"])
                return plan
            found = re.findall(r'"source_ref": "(mail:\d+)"', kwargs["prompt"])
            return {"answer": "Here they are.", "source_refs": found[:cite]}

        result = await run_delegated_mail_read(
            gmail=SimpleNamespace(assert_read_ready=AsyncMock()),
            user_id="owner",
            consent_token="synthetic",  # noqa: S106 - synthetic test authority
            conversation_id="chat",
            message="mail",
            require_access=AsyncMock(),
            receipt_reads=self.typed,
            read_offer=self.offer,
            gene_runner=gene,
            reader_factory=self.reader,
        )
        self.offer = make_mail_read_offer(result["offer"], owner_id="owner", conversation_id="chat")
        return result


def _shown(result):
    return re.findall(r"\[Subject (\w+)\]", result["response"])


async def test_every_match_is_shown_once_and_the_last_page_says_so():
    inbox = Inbox(23)
    chat = Chat(inbox)
    first = await chat.ask(SEARCH)
    assert _shown(first) == inbox.mail[:10]
    assert "That's the newest 10 of 23 matching emails." in first["response"]
    assert first["more_mail"] is True and "last_list" not in chat.plans[0]

    # Mail that arrives in between neither repeats an email nor hides one.
    before, asked = list(inbox.mail), len(inbox.lists)
    inbox.mail.insert(0, "m99")
    # Whatever else the plan says, the kept search goes on.
    second = await chat.ask({**NEXT, "query": "from:someone-else"})
    third = await chat.ask(NEXT)
    assert _shown(second) == ["m99", *before[10:19]] and _shown(third) == before[19:]
    assert "That's 20 of 24 so far." in second["response"]
    assert "That's all 24 of them." in third["response"]
    assert third["more_mail"] is False and "search" not in chat.offer
    # Going on costs one list request, and no model writes the list.
    assert [p["q"] for p in inbox.lists[asked:]] == ["from:manish"] * 2
    assert sum(gene.endswith("interpreter") for gene in chat.genes) == 1
    # One may repeat the sender, so the planner is told what this list already searched for.
    assert '"last_list": {"searched_for": ["from:manish"]}' in chat.plans[1]


@pytest.mark.parametrize("trouble", ["refused", "slow"])
async def test_a_count_that_fails_or_is_slow_never_costs_the_emails(monkeypatch, trouble):
    inbox = Inbox(23)
    chat = Chat(inbox)
    if trouble == "refused":
        inbox.count = lambda: 429
    else:
        monkeypatch.setattr(reader_module, "_COUNT_SECONDS", 0.01)
        real = reader_module.GmailMetadataReader._listing

        async def slow(self, client, token, operation, limit, *args, **kwargs):
            if limit == MAX_SHOWN:
                await asyncio.sleep(1)
            return await real(self, client, token, operation, limit, *args, **kwargs)

        monkeypatch.setattr(reader_module.GmailMetadataReader, "_listing", slow)
    result = await chat.ask(SEARCH)
    assert _shown(result) == inbox.mail[:10]
    assert " of 23" not in result["response"]
    assert "There may be more matching mail." in result["response"]
    assert result["more_mail"] is True


async def test_emails_that_did_not_fit_on_screen_come_next():
    chat = Chat(inbox := Inbox(30))
    first = await chat.ask({**SEARCH, "limit": 40})  # One listing reads 25 and shows 10.
    assert _shown(first) == inbox.mail[:10]
    assert "That's the newest 10 of 30 matching emails." in first["response"]
    assert _shown(await chat.ask(NEXT)) == inbox.mail[10:20]


async def test_an_answer_that_left_some_out_says_what_it_checked():
    result = await Chat(Inbox(23)).ask(SEARCH, cite=2)
    assert "I checked the newest 10 of 23 matching emails." in result["response"]


async def test_the_newest_mail_can_go_on_too_without_a_count():
    chat = Chat(inbox := Inbox(12))
    first = await chat.ask({"operation": "list_recent", "limit": 5})
    assert "of 12" not in first["response"] and first["more_mail"] is True
    assert _shown(await chat.ask({**NEXT, "limit": 3})) == inbox.mail[5:8]
    assert all("q" not in params for params in inbox.lists)


async def test_several_mailboxes_go_on_together():
    work, school = Inbox(14, "w"), Inbox(9, "s", minute=3)
    chat = Chat(work, school)
    first = await chat.ask(SEARCH)
    assert "That's the newest 10 of 23 matching emails." in first["response"]
    seen = [*_shown(first), *_shown(await chat.ask(NEXT)), *_shown(await chat.ask(NEXT))]
    assert sorted(seen) == sorted([*work.mail, *school.mail])
    assert "search" not in chat.offer
    # A count that is missing for one mailbox is not said for both.
    uncounted = Inbox(14, "s", minute=3)
    uncounted.count = lambda: 429
    alone = await Chat(work, uncounted).ask(SEARCH)
    assert "matching emails." not in alone["response"] and alone["more_mail"] is True


def test_a_count_is_only_said_when_it_is_right():
    def said(total, least=False, **counts):
        coverage = {"more_to_show": True, "matches_total": total}
        return progress_line(coverage | {"matches_total_is_minimum": least}, **counts)

    page = {"before": 0, "passed": 10, "listed": 10}
    assert said(500, least=True, **page) == "That's the newest 10 of more than 500 matching emails."
    # Mail was deleted after it was counted.
    assert said(10, **page) == said(8, **page) == ""


async def test_the_reader_takes_only_real_emails_to_pass_over():
    for skip in (["m1/../x"], "m1", ["m1"] * (MAX_SHOWN + 1)):
        with pytest.raises(reader_module.GmailMetadataError, match="invalid_argument"):
            await _reader(_Gmail(), Inbox(3)).read("list_recent", {"limit": 2, "skip_ids": skip})


async def test_opening_one_email_keeps_the_way_to_the_rest(monkeypatch):
    chat = Chat(Inbox(23))
    await chat.ask(SEARCH)
    place = chat.offer["search"]
    monkeypatch.setattr(
        reader_module.GmailMetadataReader,
        "_readable_item",
        lambda self, m, mailbox, **_: {**self._message_item(m, mailbox), "body": "Hello"},
    )
    opened = await chat.ask({"operation": "read_offered", "limit": None, "ordinal": 2})
    assert opened["structured"]["status"] == "ok" and opened["more_mail"] is False
    assert chat.offer["search"] == place


async def test_with_no_list_to_go_on_from_it_asks_and_reads_nothing():
    for chat in (Chat(inbox := Inbox(23)), Chat(inbox, typed=False)):
        result = await chat.ask(NEXT)
        assert result["structured"]["status"] == "input_required" and not inbox.lists
    # Voice keeps no place, so its answers and requests stay as they were.
    spoken = await chat.ask(SEARCH)
    assert "search" not in chat.offer and spoken.get("more_mail") is False


@pytest.mark.parametrize(
    "shown", [[], ["bad id"], ["m1/../x"], [f"m{n}" for n in range(MAX_SHOWN)]]
)
def test_a_place_holds_only_real_emails_and_is_bounded(shown):
    assert search_place({"more_to_show": True}, ["from:a"], "", shown) is None


def test_a_tampered_place_ends_the_whole_list():
    offer = {"account": "a", "mailbox": "inbox", "message_ids": ["m1"]}
    bad = {**offer, "search": {"queries": ["x"], "account": "", "shown": ["m1", "m1"]}}
    assert make_mail_read_offer(bad, owner_id="o", conversation_id="c") is None


async def _direct(monkeypatch, inbox, state, **ask):
    gmail = _Gmail()
    gmail._fetch_connection_row = lambda *, user_id: dict(gmail.row)
    make = reader_module.GmailMetadataReader

    monkeypatch.setattr(chat_tools, "get_gmail_receipts_service", lambda: gmail)
    monkeypatch.setattr(chat_tools, "_additional_gmail_accounts", AsyncMock(return_value=[]))
    monkeypatch.setattr(chat_tools, "_known_reauth_gmail_accounts", AsyncMock(return_value=[]))
    monkeypatch.setattr(
        chat_tools,
        "GmailMetadataReader",
        lambda **kw: make(**kw, transport=httpx.MockTransport(inbox)),
    )
    return await chat_tools.gmail_search_mail(
        intent="manish", tool_context=_make_ctx(state), read_top_bodies=0, **ask
    )


async def test_ones_own_search_goes_on_by_conversation(monkeypatch):
    inbox = Inbox(24, per_thread=2)  # Twelve conversations of two emails each.
    state = _owner_state()
    first = await _direct(monkeypatch, inbox, state, queries=["from:manish"], limit=5)
    second = await _direct(monkeypatch, inbox, state, more=True, limit=5)
    third = await _direct(monkeypatch, inbox, state, more=True)
    rows = [
        row["subject"]
        for page in (first, second, third)
        for row in page["untrusted_external_content"]
    ]
    assert len(rows) == len(set(rows)) == 12  # A second email of a conversation is no new result.
    assert {p["q"] for p in inbox.lists} == {"from:manish"}
    assert (first["more_mail"], second["more_mail"], "more_mail" in third) == (True, True, False)
    # One is told that these are only some of them, so it does not pick the unread ones from ten.
    assert first["list_note"] == second["list_note"] and "list_note" not in third
    refused = await _direct(monkeypatch, inbox, state, more=True)
    assert refused["status"] == "invalid_argument"

    # Spam is listed when it is asked for, and never on a page after that.
    spam = await _direct(monkeypatch, inbox, state, queries=["a"], limit=5, include_spam=True)
    assert "more_mail" not in spam

    # Reading one of them keeps the way to the rest.
    await _direct(monkeypatch, inbox, state, queries=["from:manish"], limit=5)
    place = state["hussh:mail_read_offer"]["search"]
    opened = await chat_tools.gmail_read_thread(_make_ctx(state), ordinals=[1])
    assert opened["status"] == "ok" and state["hussh:mail_read_offer"]["search"] == place


def test_the_buttons_are_our_own_words_and_only_when_more_is_left():
    outside = {"more_mail": True, "next_steps": [{"label": "Share my location"}] * 2}
    for tool in ("ask_email_agent", "gmail_search_mail"):
        assert [s["label"] for s in tool_next_steps(tool, outside)] == [
            "Show more emails",
            "Find all the unread ones",
        ]
        assert tool_next_steps(tool, {**outside, "more_mail": "yes"}) == []
    assert tool_next_steps("read_workspace_tool", outside) == []
