"""Chat's mail brief counts and hides what the Mail page does."""

import json
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock
from zoneinfo import ZoneInfo

import pytest

from hushh_mcp.services import pod_mail_saved_findings as findings
from hushh_mcp.services.mail_saved_brief import day_mail, owner_choices, saved_brief
from hushh_mcp.services.mail_source_identity import seal_source_id
from hushh_mcp.services.pod_mail_saved_findings import SavedMailbox
from hushh_mcp.services.pod_mail_sync_state import conversation_ref

KEY, OWNER = b"k" * 32, "owner-1"
NOW = datetime(2026, 12, 24, 15, tzinfo=timezone.utc)
COVERS = (
    "This covers mail since Dec 17. To include older mail, choose a longer time in "
    "[Mail](/one/gmail)."
)
NONE = {"hidden": [], "followed": [], "tracked": [], "followups": []}


def sid(message, account="box-1"):
    return seal_source_id(key=KEY, owner_user_id=OWNER, account=account, message_id=message)


def card(message, title, *, kind="reply", quote="", account="box-1", due=None):
    source = sid(message, account)
    ask = {"status": "open", "kind": kind, "evidence": [{"source_id": source, "quote": quote}]}
    return {
        "id": f"card-{message}",
        "title": title,
        "person": "Dana Reyes",
        "reason": "Asked for a date",
        "kind": kind,
        "due": {"date": due} if due else None,
        "evidence": [{"source_id": source, "on": "2026-12-23"}],
        "action": {"source_id": source},
        "obligations": [ask] if quote else [],
    }


def box(attention=(), updates=(), *, connection="login-1", mailbox="box-1", **changes):
    coverage = {
        "initial_bootstrap_completed": True,
        "unverified": False,
        "covered_since": None,
        "window_days": 7,
    }
    picture = {
        "attention": list(attention),
        "updates": list(updates),
        "last_synced_at": int(NOW.timestamp()) - 3600,
        "coverage": coverage,
    }
    values = {"picture": picture, "current": True, **changes}
    return SavedMailbox(
        connection, "subject", mailbox, f"{mailbox}@example.test", "default", **values
    )


def followup(message, title, *, owed=True, holds=False, quote="send it"):
    return {
        "connection": "login-1",
        "source": sid(message),
        "quotes": [[sid(message), quote]],
        "title": title,
        "person": "Sam Lee",
        "due": "",
        "owed": owed,
        "holds": holds,
    }


def tracked(message, quote, settled=False):
    return {"connection": "login-1", "source": sid(message), "quote": quote, "settled": settled}


def brief(boxes, choices=NONE, scope="brief", since=None, now=NOW, limit=None):
    sent = owner_choices(json.dumps(choices)) if choices is not None else None
    if choices is not None:
        assert sent is not None
    return saved_brief(
        boxes,
        scope=scope,
        choices=sent,
        since=since,
        limit=limit,
        owner_user_id=OWNER,
        key=KEY,
        now=now,
    )


def test_numbers_name_the_emails_shown():
    answer = brief([box([card("m1", "Pick a date", due="2026-12-24"), card("m2", "Sign it")])])
    assert answer.text.startswith("2 things need you.")
    assert "1. **Dana Reyes** · [Pick a date](#one-mail-read-1): Asked for a date. Due today." in (
        answer.text
    )
    assert "[Draft reply](#one-mail-reply-2)" in answer.text
    assert answer.message_ids == ["m1", "m2"] and answer.complete


def test_two_requests_in_one_email_share_one_item_with_no_bullet():
    """UAT 26 Dec + P0 #4: count numbered emails (2) while retaining both distinct asks under #1."""
    second = {**card("m1", "Send the file"), "id": "card-m1-again"}
    text = brief([box([card("m1", "Pick a date"), second, card("m2", "Sign it")])]).text
    listed = text.split("**Needs your attention**\n")[1].splitlines()
    assert text.startswith("2 things need you.")
    assert [line[:3] for line in listed[:3]] == ["1. ", "   ", "2. "]
    assert listed[0].endswith("  ")  # A Markdown line break, not a new list.
    assert listed[1].startswith("   [Send the file](#one-mail-read-1)")
    assert text.count("Dana Reyes") == 2


@pytest.mark.parametrize(
    "choices",
    [
        {"hidden": [{"connection": "login-1", "item": "card-m1", "stamp": sid("m1")}]},
        {"followed": [{"connection": "login-1", "source": sid("m1")}]},
        {"tracked": [tracked("m1", "sign it", settled=True)]},
    ],
)
def test_what_the_owner_put_away_stays_away(choices):
    answer = brief([box([card("m1", "Sign it", quote="sign it")])], {**NONE, **choices})
    assert answer.text == f"Nothing in your mail needs you right now.\n\n{COVERS}"


def test_a_put_away_item_returns_with_a_new_email():
    old = {"connection": "login-1", "item": "card-m1", "stamp": sid("older")}
    assert "Sign it" in brief([box([card("m1", "Sign it")])], {**NONE, "hidden": [old]}).text


def test_a_tracked_request_is_counted_once():
    choices = {
        **NONE,
        "tracked": [tracked("m1", "sign it")],
        "followups": [followup("m1", "Sign it", quote="sign it")],
    }
    boxes = [box([card("m1", "Sign it", quote="sign it")])]
    assert brief(boxes, choices).text.startswith("1 thing needs you.")
    choices["followups"][0]["holds"] = True
    held = brief(boxes, choices)
    assert held.text.startswith("1 thing needs you.") and "Sam Lee" in held.text


def test_followups_show_who_acts():
    choices = {**NONE, "followups": [followup("m1", "Reply"), followup("m2", "File", owed=False)]}
    answer = brief([box()], choices, scope="followups")
    needs, waiting = answer.text.split("**Waiting on others**")
    assert "Reply" in needs and "File" in waiting and "Draft reply" not in waiting


def test_a_brief_for_today_leaves_out_what_came_before():
    today = NOW.date()
    old, new = card("m1", "Pick a date"), card("m2", "Sign it")
    new["evidence"][0]["on"] = "2026-12-24"
    answer = brief([box([old, new])], since=today)
    assert answer.text.startswith("1 thing needs you.")
    assert "Sign it" in answer.text and "Pick a date" not in answer.text
    assert "1 other thing still needs you in [Mail]" in answer.text
    none = brief([box([old])], since=today)
    # One sentence: it never says nothing needs the owner and then that something does.
    assert none.text == (
        "Nothing from today needs you, but 1 other thing still needs you in [Mail](/one/gmail)."
    )
    assert "Pick a date" not in none.text and none.message_ids == []


@pytest.mark.parametrize(
    ("zone", "at", "today"),
    [
        ("Asia/Kolkata", "2026-12-23T22:30:00+00:00", True),
        ("America/Los_Angeles", "2026-12-24T04:00:00+00:00", False),
    ],
)
def test_today_is_the_owners_day(zone, at, today):
    now = datetime(2026, 12, 24, 9, tzinfo=ZoneInfo(zone))
    item = card("m1", "Sign it")
    item["evidence"][0].update(on=at[:10], at=at)
    assert ("Sign it" in brief([box([item])], since=now.date(), now=now).text) is today


def test_a_brief_lists_as_many_as_asked():
    text = brief([box([card(f"m{n}", f"Thing {n}") for n in range(5)])], limit=3).text
    assert text.count("#one-mail-read-") == 3 and "2 more in [Mail]" in text


def test_a_follow_up_does_not_bring_an_older_card_into_the_brief_for_today():
    old = card("m1", "Sign it", quote="sign it")
    choices = {
        **NONE,
        "tracked": [tracked("m1", "sign it")],
        "followups": [followup("m1", "Sign it", quote="sign it"), followup("m9", "Undated")],
    }
    text = brief([box([old])], choices, since=NOW.date()).text
    assert "Sign it" not in text and "Undated" not in text
    assert "2 other things still need you" in text


def new(message, subject, at):
    return {
        "message_id": message,
        "sender": "Priya Rao",
        "subject": subject,
        "received_at": f"2026-12-24T{at}+00:00",
    }


def test_mail_newer_than_the_last_check_is_listed_and_not_only_admitted():
    """Report page 12: "I haven't read mail that came in after 6:17 AM yet"."""
    came = [new("m9", "Lunch?", "14:40:00"), new("m8", "Budget", "14:10:00")]
    answer = brief([box([card("m1", "Pick a date")], current=False, new=came, more_new=True)])
    assert "I haven't read" not in answer.text
    listed = answer.text.split("**New, not read yet**\n")[1].splitlines()
    assert listed[0] == "2. **Priya Rao** · [Lunch?](#one-mail-read-2), Dec 24, 2026, 2:40 PM"
    assert listed[1].startswith("3. **Priya Rao** · [Budget](#one-mail-read-3)")
    assert "More new mail is in your [Inbox](/one/gmail?workspace=inbox)." in answer.text
    assert answer.message_ids == ["m1", "m9", "m8"] and len(answer.slots) == 3
    assert not answer.complete


def test_with_only_new_mail_the_brief_never_says_nothing_needs_you():
    answer = brief([box(current=False, new=[new("m9", "Lunch?", "14:40:00")])])
    assert answer.text.startswith("Nothing in the mail I've read needs you.\n\n**New, not read")
    # Nothing newer came in, so the check that ran out of time missed nothing.
    settled = brief([box(current=False, new=[])])
    assert settled.text == f"Nothing in your mail needs you right now.\n\n{COVERS}"
    assert settled.complete
    # Follow-ups are about requests One already knows.
    assert (
        "New, not read"
        not in brief(
            [box(current=False, new=[new("m9", "Hi", "14:40:00")])], scope="followups"
        ).text
    )


def test_missing_choices_are_said_and_never_read_as_none():
    assert "I couldn't get your follow-ups" in brief([box()], None, scope="followups").text
    assert "put away" in brief([box([card("m1", "Sign it")])], None).text


def test_an_unfinished_check_never_says_nothing_needs_you():
    lost = SavedMailbox("login-2", "s", "box-2", "work@example.test", "w", needs_reconnect=True)
    late = brief([box(current=False), lost])
    assert late.text.startswith("Nothing needs you in the mail checked so far.")
    assert "came in after 2:00 PM" in late.text and "Reconnect it in Connections" in late.text
    assert not late.complete


@pytest.mark.parametrize(
    ("since", "lead"),
    [
        (NOW.date(), "Nothing from today needs you so far, but 2 other things still need you in "),
        (
            NOW.date().replace(day=23),
            "Nothing since Dec 23 needs you so far, but 2 other things still need you in ",
        ),
    ],
)
def test_an_unfinished_brief_never_says_nothing_and_then_something(since, lead):
    old = [card("m1", "Pick a date"), card("m2", "Sign it")]
    for item in old:
        item["evidence"][0]["on"] = "2026-12-20"
    answer = brief([box(old, current=False)], since=since)
    assert answer.text.startswith(f"{lead}[Mail](/one/gmail).\n\n") and not answer.complete
    assert answer.text.count("still need you") == 1
    assert "Nothing needs you" not in answer.text


def test_an_unfinished_brief_that_shows_something_still_counts_the_rest():
    old, new = card("m1", "Pick a date"), card("m2", "Sign it")
    old["evidence"][0]["on"] = "2026-12-20"
    answer = brief([box([old, new], current=False)], since=NOW.date().replace(day=23))
    assert answer.text.startswith("1 thing needs you.")
    assert "1 other thing still needs you in [Mail](/one/gmail)." in answer.text


def test_mail_waiting_for_the_next_read_is_said_once():
    waiting = box(current=False)
    waiting.picture["coverage"]["unverified"] = True
    answer = brief([waiting])
    assert "I haven't read mail that came in after" in answer.text
    assert "still being checked" not in answer.text and not answer.complete
    waiting = box()
    waiting.picture["coverage"]["unverified"] = True
    waiting.picture["verification"] = {"recovering": True}
    answer = brief([waiting])
    assert "still being checked" in answer.text and not answer.complete


def test_an_email_of_another_mailbox_or_owner_is_never_offered():
    answer = brief([box([card("m1", "Sign it", account="someone-else")])])
    assert answer.message_ids == [] and "#one-mail" not in answer.text


def test_mail_cannot_write_links_into_the_answer():
    answer = brief([box([card("m1", "[Pay](https://bad.test)")])])
    assert "](https://bad.test)" not in answer.text


@pytest.mark.parametrize("raw", ["", "null", "{}", '{"hidden": 1}', "not json"])
def test_malformed_choices_count_as_not_sent(raw):
    assert owner_choices(raw) is None


async def test_only_the_mailbox_asked_about_is_checked_and_only_if_it_reaches_back(monkeypatch):
    logins = [SimpleNamespace(account_email=f"box-{n}@example.test") for n in (1, 2)]
    monkeypatch.setattr(findings.store, "read_login", AsyncMock(return_value=logins))
    opened = AsyncMock(side_effect=lambda owner, held: box(mailbox=held.account_email[:5]))
    refreshed = AsyncMock()
    monkeypatch.setattr(findings, "_open", opened)
    monkeypatch.setattr(findings, "_refresh", refreshed)

    async def read(**asked):
        grant = "fixture"
        return await findings.saved_mailboxes(
            OWNER, check=AsyncMock(), consent_token=grant, model_factory=object, **asked
        )

    assert [found.mailbox_id for found in await read(address="BOX-2@example.test")] == ["box-2"]
    assert opened.await_count == refreshed.await_count == 1
    assert await read(since=0.0) is None and refreshed.await_count == 1


def test_a_request_the_owner_may_not_own_is_not_shown_as_their_task():
    from hushh_mcp.services.email_mail_brief import _finding_line

    finding = {"source_ref": "mail:1", "category": "action_items", "detail": "Approve the plan."}
    row = {"sender": "Alice", "subject": "Plan"}
    assert "[may need you]: Approve" in _finding_line({**finding, "state": "unclear"}, row)
    assert "may need you" not in _finding_line({**finding, "state": "active"}, row)


@pytest.mark.parametrize(
    ("followed", "holds", "shown"),
    [(False, False, False), (True, False, True), (False, True, True)],
)
def test_a_reread_conversation_replaces_only_what_one_found_in_it(followed, holds, shown):
    old = {**followup("t1", "Check contract v1", holds=holds), "thread": sid("t1")}
    other = {**followup("t2", "Book the hall"), "thread": sid("t2")}
    choices = {**NONE, "followups": [old, other]}
    if followed:
        choices["followed"] = [{"connection": "login-1", "source": sid("t1")}]
    newer = {
        **card("m2", "Check contract v2", quote="check v2"),
        "conversation": conversation_ref("t1"),
    }
    text = brief([box([newer])], choices).text
    assert "contract v2" in text and "Book the hall" in text
    assert ("contract v1" in text) is shown


def test_an_item_says_when_a_newer_email_is_not_read_yet():
    held = {**card("m1", "Check contract v1"), "conversation": conversation_ref("t1")}
    new = [
        {
            "message_id": "m2",
            "conversation": conversation_ref("t1"),
            "subject": "Use v2",
            "from": "Dana <dana@example.test>",
            "snippet": "v2 instead",
        }
    ]
    text = brief([box([held, card("m3", "Sign it")], new=new)]).text
    assert text.count("so this may have changed") == 1


def test_what_can_wait_leaves_out_what_is_due_or_matters():
    cards = [
        {**card("m1", "Pay rent", due="2026-12-26"), "priority": {"level": "low"}},
        {**card("m2", "Call the lawyer"), "priority": {"level": "urgent"}},
        {**card("m3", "Pick a logo"), "priority": {"level": "low"}},
        card("m4", "Not graded"),
    ]
    late = {**followup("m8", "Ask about the quote", owed=False), "due": "2026-12-26"}
    choices = {**NONE, "followups": [followup("m9", "Read the draft"), late]}
    text = brief([box(cards)], choices, scope="can_wait").text
    assert "Ask about the quote" not in text
    assert text.startswith("1 thing can wait.") and "Pick a logo" in text
    assert "4 other things still need you" in text
    assert not any(
        title in text for title in ("Pay rent", "Call the lawyer", "Read the draft", "Not graded")
    )
    assert brief([box()], scope="can_wait").text.startswith("Nothing in your mail needs you")


@pytest.mark.parametrize(
    ("recovering", "said"), [(True, "still being checked"), (False, "couldn't fully check")]
)
def test_still_checking_is_said_only_while_it_is_true(recovering, said):
    unsure = box([card("m1", "Sign it")])
    unsure.picture["coverage"]["unverified"] = True
    unsure.picture["verification"] = {"recovering": recovering}
    assert said in brief([unsure]).text


@pytest.mark.parametrize("scope", ["brief", "can_wait"])
def test_mail_that_cannot_be_opened_takes_no_place(scope):
    """Review of PR 12587: a limit of one went to a bad row and hid the next email."""
    level = {"priority": {"level": "low"}} if scope == "can_wait" else {}
    bad = {**card("m0", "Not theirs"), **level, "evidence": [], "action": {}}
    other = {**card("m9", "Another mailbox", account="box-2"), **level}
    answer = brief(
        [box([bad, other, {**card("m1", "Pick a date"), **level}])], scope=scope, limit=1
    )
    assert answer.message_ids == ["m1"], answer.text
    assert "Pick a date" in answer.text and "(#one-mail-read-1)" in answer.text
    assert "2 things" not in answer.text and "more in [Mail]" not in answer.text


@pytest.mark.parametrize("scope", ["brief", "can_wait"])
def test_one_id_in_two_mailboxes_gets_no_number(scope):
    level = {"priority": {"level": "low"}} if scope == "can_wait" else {}
    boxes = [
        box([{**card("m1", "First home"), **level}, {**card("m2", "Only here"), **level}]),
        box(
            [{**card("m1", "Second home", account="box-2"), **level}],
            connection="login-2",
            mailbox="box-2",
        ),
    ]
    answer = brief(boxes, scope=scope)
    assert answer.message_ids == ["m2"] and not answer.complete
    assert "Only here" in answer.text and "home" not in answer.text
    assert "left unnumbered" in answer.text


def test_the_day_counts_what_it_lists():
    boxes = [box([card(f"m{n}", f"Task {n}") for n in range(12)])]
    items, needing = day_mail(
        boxes, owner_choices(json.dumps(NONE)), NOW, 9, key=KEY, owner_user_id=OWNER
    )
    assert len(items) == 9 and needing == 12


async def test_a_checked_mailbox_gives_chat_its_findings_before_they_are_merged(monkeypatch):
    """The marks that tell two requests apart are gone from what the app gets, so chat asks for its own."""
    from hushh_mcp.services import pod_mail_followups

    found = box([card("m2", "Check v2")]).picture
    asked = {}

    async def run_mail(_operation, _selection, **given):
        asked.update(given)

        async def frames():
            yield {**found, "scan": {"complete": True}}

        return frames()

    monkeypatch.setattr(pod_mail_followups, "run_mail", run_mail)
    monkeypatch.setattr(findings, "public_account_id", lambda _held: "default")
    monkeypatch.setattr(findings, "_same_binding", lambda *_: True)
    monkeypatch.setattr(findings.store, "read_login", AsyncMock())
    checked = box([card("m1", "Old")], current=False)
    held = SimpleNamespace(credential_id="login-1")
    await findings._refresh(checked, OWNER, held, AsyncMock(), "", object, 5)
    assert asked["unmerged"] is True and checked.current
    assert [item["title"] for item in checked.picture["attention"]] == ["Check v2"]


@pytest.mark.parametrize("bad", ["box-2", "shared"])
def test_an_email_that_cannot_be_opened_never_hides_a_follow_up(bad):
    """Review of PR 12587: both went missing, and the brief said nothing needed the owner."""
    newer = {
        **card("m2", "Check contract v2", account="box-2" if bad == "box-2" else "box-1"),
        "conversation": conversation_ref("t1"),
    }
    boxes = [box([newer])]
    if bad == "shared":
        # The same id in a second mailbox, so it gets no number here.
        twin = card("m2", "Somebody else", account="box-2")
        boxes.append(box([twin], connection="login-2", mailbox="box-2"))
    old = {**followup("t1", "Check contract v1"), "thread": sid("t1")}
    answer = brief(boxes, {**NONE, "followups": [old]})
    assert "contract v1](#one-mail-read-1)" in answer.text and "v2" not in answer.text
    assert answer.message_ids == ["t1"]


def test_a_follow_up_that_cannot_be_opened_never_hides_an_email():
    bad = {**followup("m9", "Kept file", holds=True), "source": sid("m9", "box-2")}
    bad["quotes"] = [[sid("m1"), "send it"]]
    answer = brief([box([card("m1", "Send it", quote="send it")])], {**NONE, "followups": [bad]})
    assert answer.message_ids == ["m1"] and "Kept file" not in answer.text


def test_the_brief_says_how_far_back_mail_was_read():
    """Dev 1 Jan: older mail was missing and nothing said that only 7 days were read."""
    near, far = box([card("m1", "Sign it")]), box([], connection="login-2", mailbox="box-2")
    far.picture["coverage"]["covered_since"] = int(NOW.timestamp()) - 30 * 86400
    # The shortest reach is the one that is true of every mailbox.
    assert COVERS in brief([near, far]).text
    assert "Nov 24" in brief([far]).text
    # A day that was asked for, a follow-up list and an unfinished first read need no such line.
    assert "This covers" not in brief([near], since=NOW.date()).text
    assert "This covers" not in brief([near], scope="followups").text
    near.picture["coverage"]["initial_bootstrap_completed"] = False
    assert "This covers" not in brief([near]).text


def test_a_follow_up_leads_only_when_it_matters_more():
    """Dev 1 Jan: a call from four days ago was listed above a launch blocker."""
    blocker = {
        **card("m1", "Resolve the payment suspension"),
        "priority": {"level": "urgent", "why": "It blocks the launch."},
    }
    old = {**followup("m2", "Confirm the call"), "due": "2026-12-20"}
    text = brief([box([blocker])], {**NONE, "followups": [old]}).text
    assert text.index("payment suspension") < text.index("Confirm the call")
    # A follow-up on an email that One judged urgent is as urgent as that email.
    held = {**followup("m1", "Pay the balance", holds=True), "due": "2026-12-24"}
    text = brief([box([blocker])], {**NONE, "followups": [held, old]}).text
    assert text.index("Pay the balance") < text.index("Confirm the call")


def test_one_request_in_two_emails_is_listed_once():
    """Dev 1 Jan: the same bank confirmation was listed twice. The Mail page's own rule decides."""
    words = "Please confirm the purpose of the 500 wire with the bank"

    def asked(message, said=words, **changes):
        found = card(message, "Confirm wire purpose", quote=said, **changes)
        found["evidence"] = [{**found["evidence"][0], "quote": said}]
        return found

    again = [asked("m1"), asked("m2")]
    answer = brief([box(again)])
    assert answer.text.startswith("1 thing needs you.")
    assert len(answer.message_ids) == 1 and "Asked in 2 emails." in answer.text
    items, needing = day_mail([box(again)], None, NOW, 9, key=KEY, owner_user_id=OWNER)
    assert len(items) == needing == 1 and items[0]["asked_in_emails"] == 2
    again[1] = asked("m2", words.replace("500", "900"))
    assert brief([box(again)]).text.startswith("2 things need you.")
    # A copy that cannot be opened hides nothing.
    again[1] = asked("m2", account="box-2")
    assert brief([box(again)]).message_ids == ["m1"]


def test_a_request_to_many_people_says_so():
    """Dev 1 Jan: a request to the whole team read as the owner's own task."""
    team = {**card("m1", "Test the build"), "sent_to": "14 people"}
    text = brief([box([team, card("m2", "Sign the form")])]).text
    assert "Asked for a date. Sent to 14 people." in text
    assert text.index("Sign the form") < text.index("Test the build")


WIRE = "Please confirm the purpose of the 500 wire with the bank"


def request(
    message, title="Confirm wire purpose", *, said=WIRE, body="", on="2026-12-23", **changes
):
    """One saved request as the agent holds it, with the marks that tell two requests apart."""
    found = card(message, title, quote=said, **changes)
    found["evidence"] = [{**found["evidence"][0], "quote": said, "on": on}]
    marks = {"_body": body, "_sender_key": "sam", "_proofs": [message], "_requester": "Sam Lee"}
    return {**found, **(marks if body else {})}


def two_homes(*cards):
    """Two mailboxes that both hold an email with the id "m2"."""
    twin = card("m2", "Somebody else", account="box-2")
    return [box(cards), box([twin], connection="login-2", mailbox="box-2")]


def test_an_older_copy_stays_when_the_newest_one_cannot_be_numbered():
    """Review of PR 12587: repeats were folded onto the newest email before it was known to open."""
    boxes = two_homes(
        request("m1", body="same", on="2026-12-22"), request("m2", body="same", on="2026-12-23")
    )
    answer = brief(boxes)
    assert answer.message_ids == ["m1"] and "Confirm wire purpose" in answer.text
    assert "Asked in" not in answer.text and not answer.complete
    # What the owner put away on the Mail page is the whole request, newest email and all.
    away = {"connection": "login-1", "item": "card-m1", "stamp": sid("m2")}
    assert brief(boxes, {**NONE, "hidden": [away]}).message_ids == []


def test_two_requests_with_the_same_quote_stay_two():
    """Review of PR 12587: a second merge without the message bodies joined them."""
    two = [request("m1", body="first"), request("m2", body="second")]
    answer = brief([box(two)])
    assert answer.text.startswith("2 things need you.") and len(answer.message_ids) == 2
    items, needing = day_mail([box(two)], None, NOW, 9, key=KEY, owner_user_id=OWNER)
    assert len(items) == needing == 2
    same = [request("m1", body="one"), request("m2", body="one")]
    assert "Asked in 2 emails." in brief([box(same)]).text
    # The marks stay in the agent.
    shown = json.dumps(items) + answer.text
    assert not any(mark in shown for mark in ("_body", "_proofs", "_sender_key", "first", "second"))


@pytest.mark.parametrize("by_hand", [False, True])
def test_a_follow_up_that_moved_to_an_unusable_email_gives_its_request_back(by_hand):
    """Review of PR 12587: the follow-up was dropped, and its tracking still hid the first email."""
    moved = {**followup("m2", "Sign it", quote="sign it"), "quotes": [[sid("m1"), "sign it"]]}
    choices = {**NONE, "tracked": [tracked("m1", "sign it")], "followups": [moved]}
    if by_hand:
        choices["followed"] = [{"connection": "login-1", "source": sid("m1")}]
    boxes = two_homes(card("m1", "Sign it", quote="sign it"))
    answer = brief(boxes, choices)
    assert answer.message_ids == ["m1"] and "Sign it" in answer.text
    # Once it is done, its request stays away.
    done = {**NONE, "tracked": [tracked("m1", "sign it", settled=True)]}
    assert "m1" not in brief(boxes, done).message_ids
    # Another follow-up that does open still stands for the request.
    other = followup("m1", "Sign it", quote="sign it", owed=False)
    answer = brief(boxes, {**choices, "followups": [moved, other]})
    assert "**Needs your attention**" not in answer.text
    assert answer.text.count("Sign it") == 1


@pytest.mark.parametrize(
    "unsure", ["not reconciled", "newer mail unlisted", "more new mail", "not read yet", "retried"]
)
def test_an_older_card_never_replaces_a_follow_up_it_may_not_know_about(unsure):
    """Review of PR 12587: being in one conversation was taken as proof that the card is newer."""
    late = {**followup("m9", "Send the signed copy"), "thread": sid("t1")}
    held = {
        **card("m2", "Check contract v1", quote="check v1"),
        "conversation": conversation_ref("t1"),
        "provisional": unsure == "retried",
    }
    came = [{**new("m9", "Signed copy", "14:40:00"), "conversation": conversation_ref("t1")}]
    state = {
        "not reconciled": {"reconciled": False},
        "newer mail unlisted": {"current": False, "new": None},
        "more new mail": {"current": False, "new": [], "more_new": True},
        "not read yet": {"current": False, "new": came},
        "retried": {},
    }[unsure]
    text = brief([box([held], **state)], {**NONE, "followups": [late]}).text
    assert "Send the signed copy" in text and "Check contract v1" in text
    settled = {**held, "provisional": False}
    text = brief([box([settled])], {**NONE, "followups": [late]}).text
    assert "Send the signed copy" not in text


def test_an_email_known_to_be_newer_than_the_card_keeps_its_follow_up():
    late = {**followup("m9", "Send the signed copy"), "thread": sid("t1")}
    held = {
        **card("m2", "Check contract v1", quote="check v1"),
        "conversation": conversation_ref("t1"),
    }
    told = {"id": "u9", "title": "Signed", "line": "Signed.", "on": "2026-12-24"}
    told["evidence"] = [{"source_id": sid("m9"), "on": "2026-12-24"}]
    text = brief([box([held], [told])], {**NONE, "followups": [late]}).text
    assert "Send the signed copy" in text


@pytest.mark.parametrize(
    "mark", [{"priority": {"level": "urgent"}}, {"signals": {"starred": True}}]
)
def test_an_urgent_request_in_progress_cannot_wait(mark):
    """Review of PR 12587: with no date, a request moved to In Progress was listed as one that can."""
    level = {"priority": {"level": "low"}}
    held = {**card("m1", "Unblock the launch", quote="unblock it"), **level, **mark}
    choices = {
        **NONE,
        "tracked": [tracked("m1", "unblock it")],
        "followups": [followup("m1", "Unblock the launch", owed=False, quote="unblock it")],
    }
    assert "Unblock the launch" not in brief([box([held])], choices, scope="can_wait").text
    calm = {**card("m1", "Unblock the launch", quote="unblock it"), **level}
    assert "Unblock the launch" in brief([box([calm])], choices, scope="can_wait").text


def test_one_email_is_one_thing_that_can_wait():
    """Review of PR 12587: a follow-up and an update of one email counted as two."""
    told = {"id": "u1", "title": "Order shipped", "line": "It is on its way.", "on": "2026-12-23"}
    told["evidence"] = [{"source_id": sid("m1"), "on": "2026-12-23"}]
    choices = {**NONE, "followups": [followup("m1", "Ask about the order", owed=False)]}
    text = brief([box([], [told])], choices, scope="can_wait").text
    assert text.startswith("1 thing can wait.")
    assert "Ask about the order" in text and "Order shipped" in text
    assert "**Only updates**" not in text
    # With the owner's own request first, the line still says who acts.
    low = {**card("m1", "Pick a logo"), "priority": {"level": "low"}}
    text = brief([box([low], [told])], choices, scope="can_wait").text
    assert text.startswith("1 thing can wait.") and text.count("Waiting on them.") == 1


@pytest.mark.parametrize(
    ("asked", "followed_up", "kept"),
    [
        ({"at": "2026-12-23T08:00:00+00:00"}, {"at": "2026-12-23T18:00:00+00:00"}, True),
        ({"at": "2026-12-23T18:00:00+00:00"}, {"at": "2026-12-23T08:00:00+00:00"}, False),
        # The same moment told from two places.
        ({"at": "2026-12-23T08:00:00+00:00"}, {"at": "2026-12-23T13:30:00+05:30"}, False),
        # Only the day is known, so either may be the newer one.
        ({}, {}, True),
        ({"at": "2026-12-23T18:00:00+00:00"}, {}, True),
        ({}, {"at": "2026-12-23T08:00:00+00:00"}, True),
        ({"at": "2026-12-24T00:30:00+00:00", "on": "2026-12-24"}, {}, False),
        ({"on": "2026-12-22"}, {}, True),
        ({"on": "2026-12-24"}, {}, False),
    ],
)
def test_the_time_says_which_of_two_requests_of_one_day_is_newer(asked, followed_up, kept):
    """Review of PR 12587: a card of 8 AM hid the follow-up of 6 PM."""
    held = {
        **card("m2", "Check contract v1", quote="check v1"),
        "conversation": conversation_ref("t1"),
    }
    held["evidence"][0].update(asked)
    told = {"id": "u9", "title": "Signed", "line": "Signed.", "on": "2026-12-23"}
    told["evidence"] = [{"source_id": sid("m9"), "on": "2026-12-23", **followed_up}]
    late = {**followup("m9", "Send the signed copy"), "thread": sid("t1")}
    text = brief([box([held], [told])], {**NONE, "followups": [late]}).text
    assert ("Send the signed copy" in text) is kept and "Check contract v1" in text


def test_a_follow_up_found_in_the_email_of_the_card_is_not_listed_twice():
    held = {
        **card("m2", "Check contract v1", quote="check v1"),
        "conversation": conversation_ref("t1"),
    }
    same = {**followup("m2", "Look at the contract"), "thread": sid("t1")}
    text = brief([box([held])], {**NONE, "followups": [same]}).text
    assert text.startswith("1 thing needs you.") and "Look at the contract" not in text


def _many(count):
    return [followup(f"m{n}", f"Ask {n}", owed=False) for n in range(count)]


@pytest.mark.parametrize("scope", ["brief", "needs_you", "followups"])
@pytest.mark.parametrize(
    ("came", "whole"),
    [
        ("nothing", False),
        ("an empty list", True),
        ("a marked empty list", True),
        ("a cut list", False),
        # An app from before the mark sends the first 200 and says nothing.
        ("199 unmarked", True),
        ("200 unmarked", False),
        ("200 marked as all", True),
    ],
)
def test_nothing_needs_you_is_said_only_with_every_follow_up(scope, came, whole):
    """Review of PR 12587: with no follow-ups sent, One said that nothing needed the owner."""
    sent = {
        "nothing": None,
        "an empty list": NONE,
        "a marked empty list": {**NONE, "moreFollowups": False},
        "a cut list": {**NONE, "moreFollowups": True},
        "199 unmarked": {**NONE, "followups": _many(199)},
        "200 unmarked": {**NONE, "followups": _many(200)},
        "200 marked as all": {**NONE, "followups": _many(200), "moreFollowups": False},
    }[came]
    answer = brief([box([])], sent, scope=scope)
    assert answer.complete is whole
    assert ("Nothing in your mail needs you right now." in answer.text) is whole
    assert ("follow-ups" in answer.text.lower() and "couldn't" in answer.text) is (
        came == "nothing"
    )
    assert ("You have more follow-ups than I could check here." in answer.text) is (
        not whole and came != "nothing"
    )


def test_the_agent_still_reads_the_choices_it_passed_on():
    from hushh_mcp.one_adk.email_specialist_context import admit_mail_choices
    from hushh_mcp.one_adk.request_secrets import resolve_request_secret
    from hushh_mcp.services.mail_saved_brief import owner_choices

    for more in ({}, {"moreFollowups": True}, {"moreFollowups": False}):
        sent = {**NONE, "followups": [followup("m1", "Sign it")], **more}
        kept = owner_choices(resolve_request_secret(admit_mail_choices({"mailChoices": sent})))
        assert kept is not None and kept.moreFollowups is more.get("moreFollowups")


@pytest.mark.asyncio
@pytest.mark.parametrize(("came", "whole"), [("nothing", False), ("empty", True), ("cut", False)])
async def test_the_days_brief_says_when_follow_ups_were_left_out(monkeypatch, came, whole):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from hushh_mcp.one_adk import day_brief
    from hushh_mcp.one_adk.email_specialist_context import STATE_MAIL_CHOICES, admit_mail_choices
    from hushh_mcp.one_adk.request_secrets import store_request_secret
    from hushh_mcp.services import pod_gmail_local, pod_owner_cloud
    from hushh_mcp.services.pod_session_authority import LOCAL_TOKEN_PREFIX

    monkeypatch.setattr(
        pod_gmail_local.PodLocalEmailReadPort,
        "saved_mailboxes",
        AsyncMock(return_value=([box([])], KEY)),
    )
    monkeypatch.setattr(pod_owner_cloud, "personal_sandbox_workspace_runtime", lambda: True)
    monkeypatch.setattr(
        "hushh_mcp.one_adk.workspace_mcp_tools._owner", AsyncMock(return_value=OWNER)
    )
    choices = {"nothing": {}, "empty": {"mailChoices": NONE}}.get(
        came, {"mailChoices": {**NONE, "moreFollowups": True}}
    )
    sent = admit_mail_choices(choices)
    state = {
        "hussh:timezone": "UTC",
        "hussh:consent_token": store_request_secret(LOCAL_TOKEN_PREFIX + "tok"),
        STATE_MAIL_CHOICES: sent,
    }
    found = await day_brief._saved_mail(SimpleNamespace(state=state), OWNER, NOW)
    assert found is not None
    assert found[0]["status"] == ("checked" if whole else "partly_checked")
    assert ("needing_the_owner" in found[0]) is whole
    assert ("follow_ups_not_checked" in found[0]) is not whole


@pytest.mark.parametrize("urgent_is", ["a request", "waiting", "an update"])
def test_an_email_that_holds_something_urgent_cannot_wait(urgent_is):
    """Review of PR 12587: one email was both urgent and fine to leave."""
    low = {**card("m1", "Pick a logo", quote="pick one"), "priority": {"level": "low"}}
    pay = {"id": "card-pay", "title": "Pay the invoice", "priority": {"level": "urgent"}}
    attention, updates, choices = [low], [], NONE
    if urgent_is == "a request":
        attention.append({**card("m1", "", quote="pay it"), **pay})
    elif urgent_is == "waiting":
        attention.append({**card("m1", "", quote="pay it", kind="follow_up"), **pay})
    else:
        updates.append({**card("m1", ""), **pay, "line": "Due now."})
    calm = {**card("m2", "Book the hall"), "priority": {"level": "low"}}
    answer = brief([box([*attention, calm], updates)], choices, scope="can_wait")
    assert answer.text.startswith("1 thing can wait."), answer.text
    assert answer.message_ids == ["m2"]
    assert "Pick a logo" not in answer.text and "Pay the invoice" not in answer.text
    assert "1 other thing still needs you" in answer.text


@pytest.mark.parametrize("more_new", [False, True])
@pytest.mark.parametrize(("arrived", "left"), [(50, 0), (51, 1), (55, 5)])
def test_an_answer_numbers_at_most_fifty_emails(arrived, left, more_new):
    """Review of PR 12587: with 55, none of them could be opened by number."""
    boxes = [
        box(
            connection=f"login-{b}",
            mailbox=f"box-{b}",
            current=False,
            new=[
                new(f"n{b}-{n}", f"Subject {b}-{n}", f"1{n}:{b:02}:00")
                for n in range(5)
                if b * 5 + n < arrived
            ],
            more_new=more_new and b == 0,
        )
        for b in range(11)
    ]
    answer = brief(boxes)
    assert len(answer.message_ids) == len(answer.slots) == 50
    assert "50. **" in answer.text and "51. **" not in answer.text
    at_least = "At least " if more_new else ""
    said = {
        0: "More new mail is in your [Inbox]" if more_new else "",
        1: f"\n{at_least}1 more new email is in your [Inbox]",
        5: f"\n{at_least}5 more new emails are in your [Inbox]",
    }[left]
    assert said in answer.text
    assert answer.text.count("in your [Inbox]") == (1 if left or more_new else 0)
