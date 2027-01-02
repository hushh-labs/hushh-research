"""One plan and one answer over every mailbox, each email labelled, nothing hidden."""

from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from hushh_mcp.services import pod_connector_credentials as store
from hushh_mcp.services.email_delegated_read import _broader_query, make_mail_read_offer
from hushh_mcp.services.gmail_metadata_reader import GmailMetadataError
from hushh_mcp.services.pod_gmail_local import PodLocalEmailReadPort
from scripts.eval_mail_all_mailboxes import CASES, FakePort, ask
from tests import pod_connector_harness as h

HOME, SCHOOL = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6", "b1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6"


def _port(**options) -> FakePort:
    return FakePort(json.loads(CASES.read_text()), **options)


def _reader(port, **options):
    return port.reader(user_id="owner", require_access=AsyncMock(), **options)


def _gene(plan, answer=None):
    """The model's two steps, and what each was given."""
    seen = []

    async def gene(**kwargs):
        seen.append(json.loads(kwargs["prompt"]))
        return plan if kwargs["gene_id"].endswith("planner") else answer

    return gene, seen


async def test_one_list_newest_first_and_every_row_names_its_mailbox():
    port = _port()
    reader = _reader(port)
    page = await reader.read(
        "search_inbox", {"query": "from:Priya", "limit": 3, "mailbox": "inbox"}
    )
    rows = page["untrusted_external_content"]
    assert [row["account_email"].split("@")[0] for row in rows] == [
        "sam.work",
        "sam.school",
        "sam.work",
    ]
    assert [row["source_ref"] for row in rows] == ["mail:1", "mail:2", "mail:3"]
    assert len({row["thread_ref"] for row in rows}) == 3
    assert reader.offered_message_ids() == ("w1", "s4", "w2")
    assert reader.ordinal_accounts() == ("default", SCHOOL, "default")
    assert {box for box, _, _ in port.log} == {"default", HOME, SCHOOL}


@pytest.mark.parametrize(
    ("operation", "left_out"), [("search_inbox", True), ("list_recent", False)]
)
async def test_the_limit_holds_across_mailboxes_and_a_cut_search_says_so(operation, left_out):
    arguments = {"limit": 4, "mailbox": "inbox"}
    if operation == "search_inbox":
        arguments["query"] = "after:2026/09/01"
    page = await _reader(_port()).read(operation, arguments)
    assert len(page["untrusted_external_content"]) == page["coverage"]["returned"] == 4
    assert page["coverage"]["matches_beyond_page"] is left_out


async def test_one_mailbox_is_passed_through_without_labels():
    port = _port()
    port._addresses = {"default": "sam.work@example.test"}
    reader = _reader(port)
    page = await reader.read("list_recent", {"limit": 2, "mailbox": "inbox"})
    assert "account_email" not in page["untrusted_external_content"][0]
    assert "mailboxes" not in page["coverage"]
    assert reader.ordinal_accounts() == ()


async def test_a_mailbox_that_cannot_be_read_is_named_and_all_failing_is_an_error():
    gene, _ = _gene(
        {"operation": "search_inbox", "query": "from:Dana", "mailbox": "inbox"},
        {"answer": "Dana asked about lunch.", "source_refs": ["mail:1"]},
    )
    port = _port(lost=(HOME,))
    text = (await ask(port, "anything from Dana?", gene, port.reader))["response"]
    assert "I couldn't read sam.home@example.test, so mail there is not included." in text
    assert "Reconnect it in Connections" in text
    with pytest.raises(GmailMetadataError, match="reconnect_required"):
        await _reader(_port(lost=("default", HOME, SCHOOL))).read("list_recent", {"limit": 1})


async def test_withdrawn_access_in_one_mailbox_stops_the_whole_read():
    port = _port()
    bound = port.bound_reader

    def refuse(box, *rest):
        reader = bound(box, *rest)
        if box == HOME:
            reader.read = AsyncMock(side_effect=PermissionError("withdrawn"))
        return reader

    port.bound_reader = refuse
    with pytest.raises(PermissionError):
        await _reader(port).read("list_recent", {"limit": 1})


async def test_a_thread_is_never_mixed_from_two_mailboxes():
    page = await _reader(_port()).read(
        "read_thread", {"query": "from:Dana", "mailbox": "anywhere", "limit": 5}
    )
    rows = page["untrusted_external_content"]
    assert {row["account_email"] for row in rows} == {"sam.work@example.test"}


async def test_the_owner_can_name_one_mailbox():
    gene, seen = _gene(
        {
            "operation": "read_message",
            "query": "from:Dana",
            "account": "Sam.Home@example.test",
            "limit": 1,
        },
        {"answer": "She got tickets.", "source_refs": ["mail:1"]},
    )
    port = _port()
    result = await ask(port, "what did Dana send to my home email", gene, port.reader)
    assert seen[0]["mailboxes"] == [f"sam.{box}@example.test" for box in ("work", "home", "school")]
    assert {box for box, _, _ in port.log} == {HOME}
    assert result["offer"]["ordinal_accounts"] == [HOME]
    assert result["response"].endswith("I only checked sam.home@example.test.")


@pytest.mark.parametrize("operation", ["list_recent", "mail_brief"])
async def test_a_named_mailbox_is_read_alone_when_another_has_no_address_yet(operation):
    port = _port()
    port._addresses = {"default": "", HOME: "sam.home@example.test"}
    gene, _ = _gene(
        {"operation": operation, "account": "sam.home@example.test"},
        {"answer": "She got tickets.", "source_refs": ["mail:1"], "findings": []},
    )
    await ask(port, "what is new in my home email", gene, port.reader)
    assert {box for box, _, _ in port.log} == {HOME}


@pytest.mark.parametrize("replaced", [False, True])
@pytest.mark.parametrize("operation", ["mail_brief", "list_needs_reply"])
async def test_a_saved_miss_never_widens_a_named_live_read(operation, replaced):
    """An account added after planning cannot receive a read for the original mailbox."""
    port = _port()
    port._addresses = {"default": "sam.work@example.test"}
    port.mail = []  # This checks which mailbox is opened, without interpreting any content.
    asked = []

    async def miss(**kwargs):
        asked.append(kwargs["address"])
        if replaced:
            port._addresses.clear()
        port._addresses[HOME] = "sam.home@example.test"

    port.saved_mailboxes = miss
    gene, _ = _gene({"operation": operation, "account": "Sam.Work@example.test"})
    result = await ask(port, "anything for work?", gene, port.reader)
    assert asked == ["Sam.Work@example.test"]
    assert {box for box, _, _ in port.log} == (set() if replaced else {"default"})
    assert result["structured"]["status"] == ("connection_changed" if replaced else "ok")


def _listed(ids=("w8", "h6"), held=("default", HOME), search=None):
    return make_mail_read_offer(
        {
            "message_ids": list(ids),
            "account": "sub-default",
            "mailbox": "inbox",
            "ordinal_accounts": list(held),
            "search": search,
            "pod_credential_id": "main-credential",
        },
        owner_id="eval-owner",
        conversation_id="eval",
    )


async def _open_from_list(port, gene, **listed):
    from hushh_mcp.services.email_delegated_read import run_delegated_mail_read

    return await run_delegated_mail_read(
        gmail=port,
        user_id="eval-owner",
        consent_token="t",  # noqa: S106 - made-up authority
        conversation_id="eval",
        message="read the second one",
        require_access=AsyncMock(),
        receipt_reads=True,
        read_offer=_listed(**listed),
        gene_runner=gene,
        reader_factory=port.reader,
    )


@pytest.mark.parametrize(
    ("named", "allowed"),
    [("", True), ("Sam.Work@example.test", True), ("sam.home@example.test", False)],
)
async def test_show_more_cannot_move_a_search_to_another_mailbox(named, allowed):
    port = _port()
    gene, _ = _gene({"operation": "next_results", "account": named})
    result = await _open_from_list(
        port,
        gene,
        ids=("w8",),
        held=("default",),
        search={"queries": ["from:Dana"], "account": "sam.work@example.test", "shown": ["w8"]},
    )
    assert [box for box, _, _ in port.log] == (["default"] if allowed else [])
    assert result["structured"]["status"] == ("ok" if allowed else "input_required")


@pytest.mark.parametrize(
    ("named", "ordinal", "opened"),
    [
        ("", 2, HOME),
        ("Sam.Home@example.test", 2, HOME),
        ("sam.work@example.test", 1, "default"),
        ("sam.work@example.test", 2, None),
        ("sam.home@example.test", 1, None),
    ],
)
async def test_a_listed_email_is_opened_only_in_the_mailbox_that_was_named(named, ordinal, opened):
    port = _port()
    gene, _ = _gene(
        {
            "operation": "read_offered",
            "ordinal": ordinal,
            "target_origin": "offered",
            "account": named,
        },
        {"answer": "Tickets.", "source_refs": ["mail:1"]},
    )
    result = await _open_from_list(port, gene)
    assert {box for box, _, _ in port.log} == ({opened} if opened else set())
    if not opened:
        assert result["structured"]["status"] == "input_required"
        assert f"not {named}. Should I open it?" in result["response"]


@pytest.mark.parametrize("main_key", ["default", HOME])
@pytest.mark.parametrize("ordinal", [1, 2])
@pytest.mark.parametrize("named", ["sam.home@example.test", "sam.school@example.test"])
async def test_the_named_mailbox_is_known_by_its_own_key(named, ordinal, main_key):
    """The first mailbox may have a key of its own, when the main one is not connected."""
    port = _port()
    port._addresses = {main_key: "sam.home@example.test", SCHOOL: "sam.school@example.test"}
    for row in port.mail:
        row["box"] = main_key if row["box"] == HOME else row["box"]
    gene, _ = _gene(
        {
            "operation": "read_offered",
            "ordinal": ordinal,
            "target_origin": "offered",
            "account": named,
        },
        {"answer": "Tickets.", "source_refs": ["mail:1"]},
    )
    result = await _open_from_list(port, gene, ids=("h6", "s4"), held=(main_key, SCHOOL))
    right = ("home" in named) is (ordinal == 1)
    assert [box for box, _, _ in port.log] == ([(main_key, SCHOOL)[ordinal - 1]] if right else [])
    assert result["structured"]["status"] == ("ok" if right else "input_required")


async def test_the_second_one_is_opened_in_the_mailbox_it_is_in():
    port = _port()
    gene, _ = _gene(
        {"operation": "read_offered", "ordinal": 2, "target_origin": "offered"},
        {"answer": "Tickets.", "source_refs": ["mail:1"]},
    )
    result = await _open_from_list(port, gene)
    offer = _listed()
    assert port.log == [(HOME, "read_message_by_id", {"mailbox": "inbox", "message_ids": ["h6"]})]
    assert result["structured"]["status"] == "ok"
    # The whole list stays open, still bound to the main mailbox, so "the first one" works next.
    kept = {k: result["offer"][k] for k in ("message_ids", "account", "ordinal_accounts")}
    assert kept == {k: offer[k] for k in kept}
    assert result["offer"]["pod_credential_id"] == "main-credential"
    assert result["offer"]["selected_ordinal"] == 2


def _found_in(boxes):
    """A port whose mailboxes answer with these (id, day) rows, and whether they only came close."""

    def bound(box, *_):
        rows, loose = boxes[box]
        page = {
            "untrusted_external_content": [
                {"source_ref": f"mail:{n}", "received_at": f"2026-12-{day:02}T09:00:00Z"}
                for n, (_, day) in enumerate(rows, 1)
            ],
            "metadata_only": False,
            "truncated": False,
            "coverage": {
                "matches_beyond_page": False,
                "items_omitted": False,
                "content_shortened": False,
            },
        }
        return SimpleNamespace(
            loosely_matched=loose,
            read=AsyncMock(return_value=page),
            offered_message_ids=lambda: tuple(identity for identity, _ in rows),
        )

    port = _port()
    port._addresses = {box: f"{box}@example.test" for box in boxes}
    port.bound_reader = bound
    return port


async def test_an_exact_match_is_never_pushed_out_by_newer_near_matches():
    port = _found_in(
        {"default": ([("exact", 1)], False), HOME: ([("n1", 20), ("n2", 19), ("n3", 18)], True)}
    )
    reader = _reader(port)
    await reader.read("read_message", {"query": "dentist visit", "limit": 3, "mailbox": "anywhere"})
    assert reader.offered_message_ids() == ("exact",)


async def test_two_things_asked_for_at_once_both_survive_the_merge():
    port = _found_in(
        {"default": ([("order", 2), ("visit", 1)], False), HOME: ([("h1", 20), ("h2", 19)], False)}
    )
    reader = _reader(port)
    await reader.read(
        "read_message",
        {"query": "order", "also_find": ["visit"], "limit": 1, "mailbox": "anywhere"},
    )
    assert reader.offered_message_ids() == ("order", "h1", "visit", "h2")
    assert reader.ordinal_accounts() == ("default", HOME, "default", HOME)


async def test_nothing_found_is_said_only_after_one_wider_search():
    plan = {"operation": "read_message", "query": "bookcase after:2026/12/20", "limit": 1}
    gene, seen = _gene(plan, {"answer": "It shipped earlier.", "source_refs": ["mail:1"]})
    port = _port()
    result = await ask(port, "bookcase email this week", gene, port.reader)
    assert result["response"].startswith("Nothing matched exactly, so I searched more broadly.")
    assert seen[1]["broader_search"] is True
    assert len(port.log) == 6  # Two searches in each of three mailboxes, one plan, one answer.
    assert len(seen) == 2

    # Near matches are shown as near matches, never as the answer.
    gene, _ = _gene(plan, {"answer": "Here is something else.", "source_refs": []})
    port = _port()
    result = await ask(port, "bookcase email this week", gene, port.reader)
    assert "did not find any matching mail" in result["response"]
    assert "something else" not in result["response"]
    assert result["response"].count("#one-mail-read-") == len(result["offer"]["message_ids"]) == 1


@pytest.mark.parametrize(
    ("query", "wider"),
    [
        (
            "from:inn subject:(stay booked) after:1 before:2",
            "({inn stay booked} after:1 before:2) OR (from:inn subject:(stay booked))",
        ),
        ("a OR b newer_than:9d", "({a b} newer_than:9d) OR (a OR b)"),
        ('"two words" -category:promotions is:unread', "(two words)"),
        ("word", "word"),
        ("bill -(promo OR sale) -subject:{ad news}", "bill"),
        ("after:2026/12/01", ""),
    ],
)
def test_a_wider_query_changes_the_shape_and_never_the_words(query, wider):
    assert _broader_query(query) == wider


async def test_the_pod_finds_its_own_mailboxes_and_reads_each_with_its_own_login(
    monkeypatch, tmp_path
):
    slots = {
        "gmail": h.credential("gmail", h.SCOPES["gmail"]),
        f"gmail:{HOME}": h.credential(
            "gmail", h.SCOPES["gmail"], credential_id="home", account_id=HOME, subject="home"
        ),
        f"gmail:{SCHOOL}": h.credential(
            "gmail",
            h.SCOPES["gmail"],
            credential_id="school",
            account_id=SCHOOL,
            subject="school",
            status=store.STATUS_NEEDS_REAUTH,
        ),
    }
    _, _, google = h.install(monkeypatch, tmp_path, connectors=slots)
    h.route_inbox(google)
    try:
        port = PodLocalEmailReadPort(h.OWNER_UID, owner_session=True)
        boxes = await port.mailboxes()
        assert [(box.key, box.reason) for box in boxes] == [
            ("default", ""),
            (HOME, ""),
            (SCHOOL, "reconnect_required"),
        ]
        reader = port.all_mail_reader(gmail=port, user_id=h.OWNER_UID, require_access=AsyncMock())
        page = await reader.read("list_recent", {"limit": 4, "mailbox": "inbox"})
        await reader.require_current()
        assert reader.ordinal_accounts().count(HOME) == 2
        assert [box["unread_reason"] for box in page["coverage"]["mailboxes"]] == [
            "",
            "",
            "reconnect_required",
        ]
        # Disconnecting one mailbox during the answer releases nothing.
        store.set_active_connector_credentials({"gmail": slots["gmail"]})
        with pytest.raises(GmailMetadataError):
            await reader.require_current()
        with pytest.raises(PermissionError):
            port.all_mail_reader(gmail=port, user_id="else", require_access=AsyncMock())
    finally:
        h.uninstall()


async def test_a_lost_main_mailbox_is_named_when_another_stands_in(monkeypatch, tmp_path):
    lost = store.STATUS_NEEDS_REAUTH
    slots = {
        "gmail": h.credential("gmail", h.SCOPES["gmail"], status=lost),
        f"gmail:{HOME}": h.credential(
            "gmail", h.SCOPES["gmail"], credential_id="home", account_id=HOME, subject="home"
        ),
    }
    h.install(monkeypatch, tmp_path, connectors=slots)
    try:
        boxes = await PodLocalEmailReadPort(h.OWNER_UID, owner_session=True).mailboxes()
        assert [box.reason for box in boxes] == ["", "reconnect_required"]
    finally:
        h.uninstall()


async def test_hosted_mailboxes_name_the_lost_one_and_read_one_address_once(monkeypatch, tmp_path):
    def account(key, email, status="connected"):
        return {
            "account_id": key,
            "google_email": email,
            "status": status,
            "connected": status == "connected",
        }

    listed = [
        account("default", "Main@example.test"),
        account("again", "main@example.test"),
        account("home", "home@example.test"),
        account("old", "old@example.test", "needs_reauth"),
    ]
    h.install(
        monkeypatch,
        tmp_path,
        connectors={"gmail": h.credential("gmail", h.SCOPES["gmail"])},
    )
    monkeypatch.setattr(
        "hushh_mcp.services.pod_gmail_local._brokered_gmail_accounts", lambda *_: listed
    )
    try:
        boxes = await PodLocalEmailReadPort(h.OWNER_UID, owner_session=True).mailboxes()
        assert [(box.key, box.email, box.reason) for box in boxes] == [
            ("default", "Main@example.test", ""),
            ("home", "home@example.test", ""),
            ("old", "old@example.test", "reconnect_required"),
        ]
    finally:
        h.uninstall()


async def test_a_slow_wider_search_keeps_the_first_answer(monkeypatch):
    from hushh_mcp.services import email_delegated_read as delegated

    monkeypatch.setattr(
        delegated, "_READ_DEADLINE_SECONDS", delegated._ANSWER_RESERVE_SECONDS + 0.3
    )
    gene, _ = _gene({"operation": "read_message", "query": "nothing after:2026/12/20", "limit": 1})
    port = _port()
    made = []

    def factory(**kwargs):
        reader = port.reader(**kwargs)
        made.append(reader)
        if len(made) == 2:
            reader.read = lambda *_: asyncio.sleep(30)
        return reader

    result = await ask(port, "nothing", gene, factory)
    assert len(made) == 2
    assert result["structured"]["status"] == "ok"
    assert "did not find any matching mail" in result["response"]
    assert "broader" not in result["response"]


async def test_a_calendar_invite_is_never_started_from_another_mailboxes_email(monkeypatch):
    from hushh_mcp.agents.calendar import tools
    from hushh_mcp.services import pod_gmail_local

    offer = make_mail_read_offer(
        {
            "message_ids": ["w8", "h6"],
            "account": "main",
            "mailbox": "inbox",
            "ordinal_accounts": ["default", HOME],
            "pod_credential_id": "main-credential",
        },
        owner_id="owner",
        conversation_id="chat",
    )
    read = AsyncMock(side_effect=GmailMetadataError("source_changed"))
    monkeypatch.setattr(pod_gmail_local, "calendar_mail_source", read)
    monkeypatch.setattr(
        "hushh_mcp.one_adk.pod_connector_tools.pod_tool_owner", AsyncMock(return_value="owner")
    )
    monkeypatch.setattr(tools, "_conversation_id", lambda _context: "chat")
    context = SimpleNamespace(
        state={"temp:one_execution_surface": "typed_chat", "hussh:mail_read_offer": offer}
    )
    assert await tools._selected_mail_sender(context, 2, None) is None
    read.assert_not_awaited()
    await tools._selected_mail_sender(context, 1, None)
    read.assert_awaited_once()


@pytest.mark.parametrize(("index", "wrong_folder"), [(1, False), (2, False), (2, True)])
async def test_reading_a_brief_ordinal_rechecks_its_exact_login_before_opening(
    monkeypatch, tmp_path, index, wrong_folder
):
    """An ordinal in an authorized brief belongs to the login that produced that row."""
    from hushh_mcp.services.email_delegated_read import run_delegated_mail_read

    slots = {
        "gmail": h.credential("gmail", h.SCOPES["gmail"], credential_id="work"),
        f"gmail:{HOME}": h.credential(
            "gmail", h.SCOPES["gmail"], credential_id="home", account_id=HOME, subject="home"
        ),
    }
    _, _, google = h.install(monkeypatch, tmp_path, connectors=slots)
    h.route_inbox(google)
    try:
        gmail = PodLocalEmailReadPort(h.OWNER_UID, owner_session=True)
        places = AsyncMock(wraps=gmail.mail_places)
        monkeypatch.setattr(gmail, "mail_places", places)
        offer = make_mail_read_offer(
            {
                "message_ids": ["m1", "m2"],
                "thread_ids": ["t-m1", "t-m2"],
                "ordinal_accounts": ["default", HOME],
                "ordinal_connections": ["work", "home"],
                "brief_states": ["needs_owner", "can_wait"],
                "brief_start": "2026-12-20",
                "account": h.SUBJECT,
                "mailbox": "inbox",
            },
            owner_id=h.OWNER_UID,
            conversation_id="chat",
        )

        synthetic_token = "synthetic"

        async def open_row(mailbox="inbox"):
            gene, prompts = _gene(
                {
                    "operation": "read_offered",
                    "target_origin": "offered",
                    "ordinal": index,
                    "mailbox": mailbox,
                },
                {"answer": "Opened the message.", "source_refs": ["mail:1"]},
            )
            google.requests.clear()
            result = await run_delegated_mail_read(
                gmail=gmail,
                user_id=h.OWNER_UID,
                conversation_id="chat",
                consent_token=synthetic_token,
                message="read that one",
                require_access=AsyncMock(),
                receipt_reads=True,
                read_offer=offer,
                reader_factory=gmail.all_mail_reader,
                gene_runner=gene,
            )
            return result["structured"]["status"], len(prompts)

        assert await open_row() == ("ok", 2)
        assert any(request.url.path.endswith(f"/messages/m{index}") for request in google.requests)
        expected_slot = "default" if index == 1 else HOME
        assert places.await_args.kwargs["emails"] == [(expected_slot, f"m{index}")]
        if wrong_folder:
            assert await open_row("sent") == ("input_required", 1)
            assert not google.requests
            return
        # A late attachment lookup from another login must not reach the answer model.
        places.return_value = [{"connection": "wrong", "files": [{"name": "private"}]}]
        assert await open_row() == ("connection_changed", 1)
        places.return_value = [None]
        key = "gmail" if index == 1 else f"gmail:{HOME}"
        from dataclasses import replace

        store.set_active_connector_credentials(
            {**slots, key: replace(slots[key], granted_scopes=("openid",))}
        )
        assert await open_row() == ("connection_changed", 1)
        assert not google.requests
        store.set_active_connector_credentials(
            {**slots, key: replace(slots[key], credential_id="new")}
        )
        assert await open_row() == ("connection_changed", 1)
        assert not google.requests
    finally:
        h.uninstall()


@pytest.mark.parametrize("swap", ["address", "reconnected", "unchanged"])
async def test_named_next_page_checks_the_inventory_login_before_and_on_replay(
    monkeypatch, tmp_path, swap
):
    """A default reassigned after inventory must never see the previous account's search."""
    from dataclasses import replace

    from hushh_mcp.services.email_delegated_read import run_delegated_mail_read

    main = replace(h.credential("gmail", h.SCOPES["gmail"]), account_email=h.EMAIL)
    other = h.credential(
        "gmail", h.SCOPES["gmail"], credential_id="secondary", account_id=HOME, subject="second"
    )
    slots = {"gmail": main, f"gmail:{HOME}": other}
    _, tokens, google = h.install(monkeypatch, tmp_path, connectors=slots)
    h.route_inbox(google)
    try:
        port = PodLocalEmailReadPort(h.OWNER_UID, owner_session=True)
        inventory = await port.mailboxes()
        offer = make_mail_read_offer(
            {
                "message_ids": ["m1"],
                "account": main.account_subject,
                "mailbox": "inbox",
                "search": {"queries": ["from:Dana"], "account": h.EMAIL.upper(), "shown": ["m1"]},
            },
            owner_id=h.OWNER_UID,
            conversation_id="chat",
        )
        assert offer
        # Replay an already listed mailbox after the default slot changes.
        monkeypatch.setattr(port, "mailboxes", AsyncMock(return_value=inventory))
        if swap == "address":
            store.set_active_connector_credentials(
                {**slots, "gmail": replace(main, account_email="different@example.test")}
            )
        elif swap == "reconnected":
            store.set_active_connector_credentials(
                {**slots, "gmail": replace(main, credential_id="replacement")}
            )
        for _ in range(2):
            gene, prompts = _gene({"operation": "next_results"})
            result = await run_delegated_mail_read(
                gmail=port,
                user_id=h.OWNER_UID,
                conversation_id="chat",
                consent_token="synthetic",  # noqa: S106
                message="more",
                require_access=AsyncMock(),
                receipt_reads=True,
                read_offer=offer,
                reader_factory=port.all_mail_reader,
                gene_runner=gene,
            )
            assert len(prompts) == 1
            if swap == "unchanged":
                assert result["structured"]["status"] == "ok"
                assert any(req.url.path.endswith("/messages/m2") for req in google.requests)
                assert set(tokens.account_asks) == {""}
            else:
                assert not tokens.asks and not google.requests
                assert result["structured"]["status"] == "connection_changed"
    finally:
        h.uninstall()
