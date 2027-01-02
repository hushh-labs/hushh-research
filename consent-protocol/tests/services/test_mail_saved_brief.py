"""Chat's mail brief counts and hides what the Mail page does."""

import json
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock
from zoneinfo import ZoneInfo

import pytest

from hushh_mcp.services import pod_mail_saved_findings as findings
from hushh_mcp.services.mail_brief_reconcile import Target, source_of
from hushh_mcp.services.mail_saved_brief import owner_choices, saved_brief
from hushh_mcp.services.mail_source_identity import open_source_id, seal_source_id
from hushh_mcp.services.pod_mail_saved_findings import SavedMailbox

KEY, OWNER = b"k" * 32, "owner-1"
NOW = datetime(2026, 12, 24, 15, tzinfo=timezone.utc)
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
    targets = {}
    for item in (*attention, *updates):
        source = source_of(item)
        identity = open_source_id(source, key=KEY, owner_user_id=OWNER)
        targets[source] = Target(
            item.get("thread_id", identity.message_id), identity.message_id, True
        )
    values = {"picture": picture, "current": True, "targets": targets, **changes}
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
    """UAT 26 Dec: the second request showed as a stray sub-bullet."""
    second = {**card("m1", "Send the file"), "id": "card-m1-again"}
    text = brief([box([card("m1", "Pick a date"), second, card("m2", "Sign it")])]).text
    listed = text.split("**Needs your attention**\n\n")[1].splitlines()
    assert text.startswith("2 things need you.")
    assert [line[:3] for line in listed[:3]] == ["1. ", "   ", "2. "]
    assert listed[0].endswith("  ")
    assert listed[1].startswith("   [Send the file](#one-mail-read-1)")
    assert text.count("#one-mail-read-1") == 2
    assert text.count("#one-mail-read-2") == 1
    assert text.count("#one-mail-reply-") == 2
    assert text.count("Dana Reyes") == 2


def test_a_followup_and_its_own_email_are_one_request_whatever_they_are_called():
    """Jan 2: older mail was worded anew, so the same request showed twice under one number."""
    mail = box([card("m1", "Send the guest count", quote="send it")])
    choices = {**NONE, "followups": [followup("m1", "Send final guest count")]}
    text = brief([mail], choices).text
    assert text.startswith("1 thing needs you.") and text.count("#one-mail-read-1") == 1
    # Two requests in one email can each have a follow-up, and the email adds nothing to them.
    both = card("m1", "Send the guest count and sign the form", quote="send it")
    both["obligations"] += card("m1", "", quote="sign it")["obligations"]
    two = [followup("m1", "Send it"), followup("m1", "Sign the form", quote="sign it")]
    assert brief([box([both])], {**NONE, "followups": two}).text.count("#one-mail-read-1") == 2
    # Another request in that email still shows.
    choices = {**NONE, "followups": [followup("m1", "Sign the form", quote="sign it")]}
    assert brief([mail], choices).text.count("#one-mail-read-1") == 2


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
    assert answer.text.startswith("Nothing in this mail needs you right now.")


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
    found = box(targets={sid(mid): Target("t" + mid, mid, True) for mid in ("m1", "m2")})
    answer = brief([found], choices, scope="followups")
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
    assert "1 other thing still needs you in [Mail]" in none.text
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
    assert "1 other thing still needs you" in text  # The unbound follow-up does not count.


def new(message, subject, at):
    return {
        "message_id": message,
        "thread_id": f"t-{message}",
        "sender": "Priya Rao",
        "subject": subject,
        "received_at": f"2026-12-24T{at}+00:00",
    }


def test_mail_newer_than_the_last_check_is_listed_and_not_only_admitted():
    """Report page 12: "I haven't read mail that came in after 6:17 AM yet"."""
    came = [new("m9", "Lunch?", "14:40:00"), new("m8", "Budget", "14:10:00")]
    answer = brief([box([card("m1", "Pick a date")], current=False, new=came, more_new=True)])
    assert "I haven't read" not in answer.text
    listed = answer.text.split("**New, not read yet**\n\n")[1].splitlines()
    assert listed[0] == "2. **Priya Rao** · [Lunch?](#one-mail-read-2), Dec 24, 2026, 2:40 PM"
    assert listed[1].startswith("3. **Priya Rao** · [Budget](#one-mail-read-3)")
    assert "More new mail is in your [Inbox](/one/gmail?workspace=inbox)." in answer.text
    assert answer.message_ids == ["m1", "m9", "m8"] and len(answer.slots) == 3
    assert not answer.complete


def test_with_only_new_mail_the_brief_never_says_nothing_needs_you():
    answer = brief([box(current=False, new=[new("m9", "Lunch?", "14:40:00")])])
    assert "I found no immediate request" in answer.text and "**New, not read" in answer.text
    # Nothing newer came in, so the check that ran out of time missed nothing.
    settled = brief([box(current=False, new=[])])
    assert settled.text.startswith("Nothing in this mail needs you right now.") and settled.complete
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
    assert late.text.startswith("I found no immediate request in the mail I could verify.")
    assert "came in after 2:00 PM" in late.text and "Reconnect it in Connections" in late.text
    assert not late.complete


@pytest.mark.parametrize(
    ("since", "lead"),
    [
        (NOW.date(), "Dec 24 to Dec 24"),
        (
            NOW.date().replace(day=23),
            "Dec 23 to Dec 24",
        ),
    ],
)
def test_an_unfinished_brief_never_says_nothing_and_then_something(since, lead):
    old = [card("m1", "Pick a date"), card("m2", "Sign it")]
    for item in old:
        item["evidence"][0]["on"] = "2026-12-20"
    answer = brief([box(old, current=False)], since=since)
    assert lead in answer.text and not answer.complete
    assert "2 other things still need you in [Mail]" in answer.text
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
    assert "I couldn't check mail that came in after" in answer.text
    assert "still being checked" not in answer.text and not answer.complete
    waiting = box()
    waiting.picture["coverage"]["unverified"] = True
    answer = brief([waiting])
    assert "could not be verified" in answer.text and not answer.complete


def test_an_email_of_another_mailbox_or_owner_is_never_offered():
    answer = brief([box([card("m1", "Sign it", account="someone-else")])])
    assert answer.message_ids == [] and "#one-mail-read-" not in answer.text
    assert "1 thing needs you" not in answer.text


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


async def test_only_unchanged_owner_threads_can_release_blockers_and_drafts():
    """Core access contract: a thread outside its owner, recipient or live evidence cannot act."""
    import httpx

    from hushh_mcp.services.mail_brief_reconcile import verified_targets
    from hushh_mcp.services.mail_overview import OverviewMailReader
    from hushh_mcp.services.pod_mail_sync_state import MailboxLedger, thread_signature
    from tests.services.test_gmail_metadata_reader import _Gmail, _message, _response

    ledger = MailboxLedger("box-1", "synthetic-account", "synthetic")
    messages = {}
    cards = []
    for mid, quote in (
        ("m1", "Owner, choose a date"),
        ("m2", "Sam, choose a date"),
        ("m3", "Owner, choose a date"),
        ("m4", "Can you share Owner's report, please?"),
        ("m5", "Owner, give an update"),
        ("m6", "Owner, give an update"),
        ("m7", "Sam, choose payment terms"),
    ):
        thread = f"t-{mid}"
        row = card(mid, f"Decision {mid}", quote=quote)
        row["action"].update(kind="draft_reply", draft="I can meet Friday.")
        if mid == "m7":
            # A second request in the same email cannot authorize the first draft.
            other = card(mid, "Shipping address", quote="Owner, confirm the shipping address")
            row["obligations"].append({**other["obligations"][0], "title": other["title"]})
        ledger.put(thread, thread_signature(thread, [mid]), NOW.timestamp(), [row], [])
        cards.append(row)
        email = _message(mid, to="Sam <sam@example.test>")
        email["payload"]["headers"].append({"name": "Cc", "value": "Owner <owner@example.com>"})
        if mid == "m5":
            email["payload"]["headers"].append({"name": "List-Id", "value": "<team.example>"})
        if mid == "m6":
            email["payload"]["headers"][-1]["value"] += ", Owner Smith <second@example.com>"
        messages[thread] = [{**email, "threadId": thread}]
    # Sent after the assessment. A send alone proves neither an answer nor an open debt.
    messages["t-m3"].append(_message("later", labels=["SENT"]))

    def handler(request):
        assert request.method == "GET" and request.url.params["format"] == "metadata"
        thread = request.url.path.rsplit("/", 1)[1]
        return _response({"id": thread, "messages": messages[thread]})

    reader = OverviewMailReader(
        gmail=_Gmail(),
        user_id="owner",
        require_access=AsyncMock(),
        transport=httpx.MockTransport(handler),
    )
    mailbox = box(cards)
    mailbox.targets, partial = await verified_targets(
        reader=reader,
        ledger=ledger,
        picture=mailbox.picture,
        owner=OWNER,
        key=KEY,
        address="owner@example.com",
    )
    assert partial
    answer = brief([mailbox])
    assert answer.text.startswith("2 things need you.")
    assert set(answer.message_ids[:2]) == {"m1", "m7"}
    others = {"m2", "m4", "m5", "m6"}
    assert all(not mailbox.targets[sid(mid)].assigned for mid in others)
    assert len(answer.message_ids[2:]) == 3 and set(answer.message_ids[2:]) <= others
    rows = dict(zip(answer.message_ids, answer.rows, strict=True))
    assert rows["m1"].draft == "I can meet Friday." and rows["m1"].state == "needs_owner"
    assert rows["m7"].title == "Shipping address" and rows["m7"].reply and not rows["m7"].draft
    assert all(row.state == "fyi" and not row.reply and not row.draft for row in answer.rows[2:])


def test_only_the_final_verified_scoped_rows_are_offered():
    """Core selection contract: one ordinal per verified mailbox and conversation."""
    from hushh_mcp.services.email_delegated_read import (
        current_mail_read_offer,
        make_mail_read_offer,
    )
    from hushh_mcp.services.mail_saved_brief import day_mail

    rows = [dict(card(mid, mid), thread_id="t1") for mid in ("m1", "m2")]
    first = box(rows)
    other = box(
        [dict(card("m3", "Second", account="box-2"), thread_id="t1")],
        connection="login-2",
        mailbox="box-2",
    )
    other.slot = "b" * 32
    answer = brief([first, other])
    assert answer.message_ids == ["m1", "m3"]
    assert answer.text.startswith("2 things need you.")
    assert brief([first, other], limit=1).text.startswith("Showing 1 of 2 emails that need you.")
    items, count = day_mail([first, other], None, NOW, 1, owner_user_id=OWNER, key=KEY)
    assert (len(items), count) == (1, 2)
    raw = {
        "message_ids": answer.message_ids,
        "ordinal_accounts": answer.slots,
        "thread_ids": ["t1", "t1"],
        "ordinal_connections": ["login-1", "login-2"],
        "mailbox": "inbox",
        "account": "subject",
    }
    offer = make_mail_read_offer(raw, owner_id=OWNER, conversation_id="chat")
    restored = current_mail_read_offer(offer, owner_id=OWNER, conversation_id="chat")
    assert restored and restored.connection_id_at(2) == "login-2"
    assert current_mail_read_offer(offer, owner_id=OWNER, conversation_id="other") is None
    assert (
        make_mail_read_offer(
            {**raw, "message_ids": ["m1", "m1"], "ordinal_accounts": ["default", "default"]},
            owner_id=OWNER,
            conversation_id="chat",
        )
        is None
    )


async def test_receipt_and_offer_survive_file_timeout_but_not_revocation(monkeypatch):
    """Core read contract: an accessory timeout never bypasses the final authority check."""
    import asyncio

    from hushh_mcp.services import email_delegated_read as mail

    monkeypatch.setattr(mail, "_PLACES_SECONDS", 0.01)
    held = box([card("m1", "Choose a date")], release=AsyncMock())

    async def slow(**_kwargs):
        await asyncio.sleep(2)

    port = SimpleNamespace(saved_mailboxes=AsyncMock(return_value=([held], KEY)), mail_places=slow)

    async def ask():
        grant = "synthetic"
        return await mail.run_delegated_mail_read(
            gmail=port,
            user_id=OWNER,
            consent_token=grant,
            conversation_id="chat",
            message="What's pending on me?",
            require_access=AsyncMock(),
            receipt_reads=True,
            mail_choices=json.dumps(NONE),
            clock=lambda: NOW,
            gene_runner=AsyncMock(return_value={"operation": "mail_brief", "reading_is_all": True}),
        )

    answered = await ask()
    assert answered["offer"]["thread_ids"] == ["m1"]
    assert answered["rows"][0]["source"] == sid("m1")
    assert "Last 7 days" in answered["response"] and "#one-mail-older" in answered["response"]
    held.release.side_effect = PermissionError
    with pytest.raises(PermissionError):
        await ask()


@pytest.mark.parametrize(
    "change", ["legacy", "named", "renamed", "unknown", "renewed", "before_analysis"]
)
async def test_cold_brief_checks_the_complete_thread_and_rechecks_the_grant(monkeypatch, change):
    """Core access contract: verified Sent evidence and the live login are both required."""
    from hushh_mcp.services import mail_overview, mail_overview_brief, pod_ai_selection
    from hushh_mcp.services.gmail_metadata_reader import GmailMetadataError
    from hushh_mcp.services.pod_all_mail_reader import Mailbox, MailboxLogin
    from tests.services.test_mail_overview_brief import (
        NOW as brief_now,
    )
    from tests.services.test_mail_overview_brief import (
        _ask_and_answer_rows,
        _raw,
        _reply_item,
    )

    credential = SimpleNamespace(
        credential_id="login-1",
        account_subject="subject",
        gmail_mailbox_id="box-1",
        account_email="owner@example.com",
        generation=1,
    )
    current = SimpleNamespace(**vars(credential))
    mailbox = Mailbox(
        "default",
        credential.account_email,
        SimpleNamespace(_credential=lambda: current),
        login=None if change == "legacy" else MailboxLogin.capture(credential),
    )
    if change in {"renamed", "unknown"}:
        current.account_email = "" if change == "unknown" else "other@example.com"
    elif change == "renewed":
        current.generation += 1

    async def read(fn):
        return fn()

    monkeypatch.setattr(findings.store, "read_login", read)
    monkeypatch.setattr(findings, "_readable", lambda held: held is current)
    monkeypatch.setattr(pod_ai_selection, "ai_selection_revision", lambda: 1)
    rows = _ask_and_answer_rows()
    packet = mail_overview_brief.build_packet(rows, now=brief_now)
    answer = next(m.ref for m in packet.messages if m.message_id == "g-answer")
    decision = _reply_item(
        packet, status="resolved", resolution={"ref": answer, "quote": "45 days works for us"}
    )
    analyze = AsyncMock(return_value=_raw([decision]))
    monkeypatch.setattr(mail_overview_brief, "_run_gene", analyze)
    members = [
        {"id": "g-ask", "envelope": {"to": credential.account_email, "from": "morgan@example.com"}},
        {"id": "g-answer", "sent": True},
    ]

    async def batch(_ids):
        if change == "before_analysis":
            current.account_email = "other@example.com"
        return rows

    reader = SimpleNamespace(
        brief_has_more=False,
        brief_range=AsyncMock(return_value={"g-ask": "th-a"}),
        thread_states=AsyncMock(return_value={"th-a": members}),
        brief_batch=AsyncMock(side_effect=batch),
        require_current=AsyncMock(),
    )
    monkeypatch.setattr(mail_overview, "OverviewMailReader", lambda **kwargs: reader)
    grant = "synthetic"
    pending = findings.live_mailboxes(
        OWNER,
        check=AsyncMock(),
        consent_token=grant,
        model_factory=object,
        mailboxes=[mailbox],
        address="" if change == "legacy" else "Owner@example.com",
        since=1,
        before=2,
        key=KEY,
    )
    if change not in {"named", "legacy"}:
        with pytest.raises(GmailMetadataError, match="connection_changed"):
            await pending
        analyze.assert_not_awaited()
        if change == "before_analysis":
            reader.brief_batch.assert_awaited_once()
        else:
            reader.brief_range.assert_not_awaited()
            reader.thread_states.assert_not_awaited()
            reader.brief_batch.assert_not_awaited()
        return

    [held] = await pending
    analyze.assert_awaited_once()
    reader.brief_range.assert_awaited_once_with(
        since=1, before=2, limit=mail_overview.BRIEF_MAX_MESSAGES
    )
    reader.brief_batch.assert_awaited_once_with(["g-ask", "g-answer"])
    reader.thread_states.assert_awaited_with(["th-a"], recipients=True)
    assert brief([held], now=brief_now).message_ids == []
    closed = brief([held], now=brief_now, scope="done_or_stale")
    assert closed.message_ids == ["g-ask"] and not closed.rows[0].reply
    reader.require_current.side_effect = GmailMetadataError("connection_changed")
    with pytest.raises(GmailMetadataError):
        await held.release()


async def test_unreachable_calendar_can_neither_close_nor_assign_a_meeting(monkeypatch):
    """Core read contract: an unavailable Calendar preserves unrelated verified mail."""
    import asyncio

    from hushh_mcp.services import mail_meeting_settlement
    from tests.test_mail_meeting_settlement import request

    meeting = card("m1", "Customer visit")
    ask = request()
    ask["evidence"][0]["source_id"] = sid("m1")
    meeting["obligations"] = [ask]
    mailbox = box([meeting, card("m2", "Approve the terms")])

    async def wait(*args):
        await asyncio.sleep(2)

    monkeypatch.setattr(findings, "_CALENDAR_SECONDS", 0.01)
    monkeypatch.setattr(mail_meeting_settlement, "calendar_lookup", lambda *args, **kwargs: wait)
    mailbox.picture = await findings._settle(
        mailbox.picture, OWNER, mailbox.address, NOW.timestamp(), mailbox.targets
    )
    answer = brief([mailbox])
    assert answer.message_ids == ["m2"] and not answer.complete
    assert not brief([mailbox], scope="done_or_stale").message_ids


async def test_an_empty_brief_can_only_request_older_mail_from_the_same_login():
    """A private scope can survive zero rows without authorizing another mailbox or a message."""
    from hushh_mcp.services import email_delegated_read as mail

    work = box()
    port = SimpleNamespace(
        mailboxes=AsyncMock(return_value=[SimpleNamespace(email=work.address)]),
        saved_mailboxes=AsyncMock(return_value=([work], KEY)),
        mail_places=AsyncMock(return_value=[]),
    )

    async def read(prior=None, **plan):
        grant = "synthetic"
        return await mail.run_delegated_mail_read(
            gmail=port,
            user_id=OWNER,
            consent_token=grant,
            conversation_id="chat",
            message="Check my mail",
            read_offer=prior,
            require_access=AsyncMock(),
            receipt_reads=True,
            mail_choices=json.dumps(NONE),
            clock=lambda: NOW,
            gene_runner=AsyncMock(return_value={"operation": "mail_brief", **plan}),
        )

    answer = await read(account=work.address)
    prior = mail.make_mail_read_offer(answer["offer"], owner_id=OWNER, conversation_id="chat")
    assert prior and prior["message_ids"] == [] and not prior["selected_ordinal"]
    older = {"brief_view": "older", "target_origin": "offered"}
    await read(prior, **older)
    arguments = port.saved_mailboxes.await_args.kwargs
    assert arguments["address"] == work.address
    assert arguments["allowed_connections"] == {work.connection}
    port.saved_mailboxes.reset_mock()
    for invalid in (None, {**prior, "created_at_ms": 1}, {**prior, "conversation_id": "other"}):
        result = await read(invalid, **older)
        assert result["structured"]["status"] == "input_required"
    port.saved_mailboxes.assert_not_called()


async def test_what_can_wait_after_a_brief_is_everything_mail_has_for_that_week():
    """Jan 2: it listed 1 of 3, because only the emails on screen were read again."""
    from hushh_mcp.services import email_delegated_read as mail

    low = [{**card(f"m{n}", f"Ask {n}"), "priority": {"level": "low"}} for n in range(5)]
    port = SimpleNamespace(
        mailboxes=AsyncMock(return_value=[]),
        saved_mailboxes=AsyncMock(return_value=([box(low)], KEY)),
        mail_places=AsyncMock(return_value=[]),
    )

    async def read(prior=None, **plan):
        grant = "synthetic"
        return await mail.run_delegated_mail_read(
            gmail=port,
            user_id=OWNER,
            consent_token=grant,
            conversation_id="chat",
            message="What can wait?",
            read_offer=prior,
            require_access=AsyncMock(),
            receipt_reads=True,
            mail_choices=json.dumps(NONE),
            clock=lambda: NOW,
            gene_runner=AsyncMock(return_value={"operation": "mail_brief", **plan}),
        )

    shown = (await read())["offer"]
    assert len(shown["message_ids"]) == 3
    prior = mail.make_mail_read_offer(shown, owner_id=OWNER, conversation_id="chat")
    asked = {"brief_view": "can_wait", "target_origin": "offered"}
    answer = await read(prior, **asked)
    assert len(answer["offer"]["message_ids"]) == 5
    assert "Last 7 days. [Check older mail](#one-mail-older)" in answer["response"]
    assert "threads_by_connection" not in port.saved_mailboxes.await_args.kwargs
    # A list from other dates still means the emails in that list.
    await read({**prior, "brief_start": "2026-12-01"}, **asked)
    assert "threads_by_connection" in port.saved_mailboxes.await_args.kwargs


def test_twelve_requests_are_counted_as_twelve_on_both_surfaces():
    """Mail chat report: the Mail brief said 10 and the day brief said 9, for one inbox."""
    from hushh_mcp.services.mail_saved_brief import day_mail

    mine = box([card(f"m{n}", f"Request {n}") for n in range(12)])
    answer = brief([mine])
    assert answer.text.startswith("Showing 10 of 12 emails that need you.")
    assert len(answer.message_ids) == 10 and "2 more in [Mail](/one/gmail)." in answer.text
    assert brief([mine], limit=12).text.startswith("12 things need you.")
    items, count = day_mail([mine], None, NOW, 9, owner_user_id=OWNER, key=KEY)
    assert (len(items), count) == (9, 12)


def test_an_older_request_due_today_is_in_both_briefs():
    """Mail chat report: the day brief knew a request the Mail brief left out."""
    from datetime import date

    from hushh_mcp.services.mail_saved_brief import day_mail

    def came(message, title, due=None):
        old = card(message, title, due=due)
        old["evidence"][0]["on"] = "2026-12-15"
        return old

    mine = box([came("m1", "Sign today", "2026-12-24"), came("m2", "Sign later", "2026-12-29")])
    answer = brief([mine])
    assert answer.message_ids == ["m1"] and answer.text.startswith("1 thing needs you.")
    assert "1 other thing still needs you in [Mail](/one/gmail)." in answer.text
    items, count = day_mail([mine], None, NOW, 9, owner_user_id=OWNER, key=KEY)
    assert [item["subject"] for item in items] == ["Sign today"] and count == 1
    # Dates the owner names are kept as they were named.
    assert brief([mine], since=date(2026, 12, 22)).message_ids == []
    # Also when they name the very week that is used when they name none.
    named = brief([mine], since=date(2026, 12, 18))
    assert named.message_ids == [] and "2 other things still need you" in named.text
    assert named.text.count("Dec 18 to Dec 24.") == 1 and "Last 7 days" not in named.text
    assert brief([mine], since=date(2026, 12, 10)).message_ids == ["m1", "m2"]
    assert brief([mine], scope="older", since=date(2026, 12, 10)).message_ids == ["m1", "m2"]


def test_an_old_follow_up_never_hides_a_newer_request_in_its_conversation():
    """Mail chat report: an email still to be answered was missing from the brief."""
    mine = box([dict(card("m2", "Check contract v2", quote="check v2"), thread_id="t1")])
    mine.targets[sid("m1")] = Target("t1", "m1", True)
    old = followup("m1", "Check contract v1", quote="check v1")
    answer = brief([mine], {**NONE, "tracked": [tracked("m1", "check v1")], "followups": [old]})
    assert answer.message_ids == ["m2"] and "Check contract v2" in answer.text


@pytest.mark.parametrize("by_hand", [False, True])
def test_a_follow_up_that_cannot_be_opened_gives_its_request_back(by_hand):
    """Both were left out, and the brief said that nothing needed the owner."""
    mine = box([card("m1", "Send it", quote="send it")])
    moved = {**followup("m9", "Send it", holds=True), "quotes": [[sid("m1"), "send it"]]}
    choices = {**NONE, "tracked": [tracked("m1", "send it")], "followups": [moved]}
    if by_hand:
        choices["followed"] = [{"connection": "login-1", "source": sid("m1")}]
    assert brief([mine], choices).message_ids == ["m1"]
    # Done is done, and one that does open still stands for it, once.
    done = {**NONE, "tracked": [tracked("m1", "send it", settled=True)]}
    assert brief([mine], done).message_ids == []
    other = followup("m1", "Send the file", holds=True)
    answer = brief([mine], {**choices, "followups": [moved, other]})
    assert answer.message_ids == ["m1"] and "Send the file" in answer.text


@pytest.mark.parametrize(
    ("mark", "due"),
    [
        ({"priority": {"level": "urgent"}}, None),
        ({"priority": {"level": "low"}, "signals": {"starred": True}}, None),
        ({"priority": {"level": "low"}}, "2026-12-24"),
        ({"priority": {"level": "low"}}, None),
    ],
)
def test_what_presses_in_progress_is_never_what_can_wait(mark, due):
    """Mail chat report: "What can wait?" answered with what needs attention."""
    held = {**card("m1", "Unblock the launch", quote="unblock it"), **mark}
    followed = followup("m1", "Unblock the launch", owed=False, quote="unblock it")
    if due:
        followed["due"] = due
    choices = {**NONE, "tracked": [tracked("m1", "unblock it")], "followups": [followed]}
    calm = mark == {"priority": {"level": "low"}} and due is None
    asked = brief([box([held])], choices, scope="can_wait")
    assert ("Unblock the launch" in asked.text) is calm
    # It is still shown with what is waiting on others.
    assert "Unblock the launch" in brief([box([held])], choices, scope="followups").text


async def test_a_meeting_request_stays_when_no_calendar_is_connected(monkeypatch):
    """Mail lists it, so the brief in chat must count it too."""
    from hushh_mcp.services import pod_google_connections
    from tests.test_mail_meeting_settlement import request

    monkeypatch.setattr(pod_google_connections, "pod_calendar_service", lambda *_: None)
    meeting = card("m1", "Pick a new tour time")
    ask = request()
    ask["evidence"][0]["source_id"] = sid("m1")
    meeting["obligations"] = [ask]
    mailbox = box([meeting])
    mailbox.picture = await findings._settle(
        mailbox.picture, OWNER, mailbox.address, NOW.timestamp(), mailbox.targets
    )
    answer = brief([mailbox])
    assert answer.message_ids == ["m1"] and answer.text.startswith("1 thing needs you.")


async def test_a_first_check_outlasting_the_answer_keeps_running_and_is_said(monkeypatch):
    """A busy week takes longer to judge than an answer may wait, and is never judged twice."""
    import asyncio

    from hushh_mcp.services import email_delegated_read as mail
    from hushh_mcp.services import pod_mail_followups

    held = SimpleNamespace(
        credential_id="c1",
        gmail_mailbox_id="box",
        account_subject="s1",
        account_email="owner@example.test",
        account_id="",
        generation=1,
    )
    empty = findings.SavedMailbox("c1", "s1", "box", held.account_email, "default")
    finish, done = asyncio.Event(), asyncio.Event()

    async def frames():
        await finish.wait()
        done.set()
        yield {}

    async def run_mail(*_, **__):
        return frames()

    monkeypatch.setattr(findings.store, "read_login", AsyncMock(return_value=[held]))
    monkeypatch.setattr(findings, "_open", AsyncMock(return_value=empty))
    monkeypatch.setattr(findings, "_same_binding", lambda *_: True)
    monkeypatch.setattr(findings, "_FIRST_CHECK_SECONDS", 0.01)
    monkeypatch.setattr(pod_mail_followups, "run_mail", run_mail)
    grant = "fixture"
    boxes = await findings.saved_mailboxes(
        OWNER, check=AsyncMock(), consent_token=grant, model_factory=object, since=None
    )
    assert boxes == [empty] and empty.checking and not empty.picture

    port = SimpleNamespace(saved_mailboxes=AsyncMock(return_value=(boxes, KEY)))
    told = await mail._saved_answer(
        port,
        mail.MailReadPlan.model_validate({"operation": "mail_brief"}),
        user_id=OWNER,
        consent_token=grant,
        conversation_id="c",
        require_access=AsyncMock(),
        mail_choices="",
        account="",
        now=NOW,
        prior=None,
    )
    assert "checking your last 7 days" in str(told) and "unavailable" not in str(told)
    finish.set()
    await asyncio.wait_for(done.wait(), 1)


async def test_mail_that_could_not_be_judged_in_time_is_not_called_a_gmail_outage(monkeypatch):
    import asyncio

    from hushh_mcp.services import mail_overview, pod_ai_selection, pod_all_mail_reader
    from hushh_mcp.services.gmail_metadata_reader import GmailMetadataError

    held = SimpleNamespace(
        credential_id="c1", gmail_mailbox_id="box", account_subject="s1", account_email="o@x.test"
    )

    async def slow(**_):
        await asyncio.sleep(1)

    monkeypatch.setattr(findings, "_LIVE_SECONDS", 0.01)
    monkeypatch.setattr(findings.store, "read_login", AsyncMock(return_value=held))
    monkeypatch.setattr(findings, "_readable", lambda _: True)
    monkeypatch.setattr(pod_ai_selection, "ai_selection_revision", lambda: 1)
    monkeypatch.setattr(pod_all_mail_reader, "require_mailbox_login", lambda *_: None)
    monkeypatch.setattr(
        mail_overview, "OverviewMailReader", lambda **_: SimpleNamespace(brief_range=slow)
    )
    mailbox = SimpleNamespace(
        email="o@x.test", key="default", gmail=SimpleNamespace(_credential=lambda: held)
    )
    grant = "fixture"
    with pytest.raises(GmailMetadataError, match="internal_error"):
        await findings.live_mailboxes(
            OWNER,
            check=AsyncMock(),
            consent_token=grant,
            model_factory=object,
            mailboxes=[mailbox],
            address="",
            since=1,
            before=2,
            key=KEY,
        )


@pytest.mark.parametrize("bad", ["another mailbox", "another owner", "shared id"])
def test_an_email_that_cannot_be_opened_never_hides_a_follow_up(bad):
    """Review of PR 12587: both went missing, and the brief said nothing needed the owner."""
    newer = card("m2", "Contract v2", account="box-2" if bad == "another mailbox" else "box-1")
    if bad == "another owner":
        other = seal_source_id(key=KEY, owner_user_id="owner-2", account="box-1", message_id="m2")
        newer["action"] = {"source_id": other}
        newer["evidence"] = [{"source_id": other, "on": "2026-12-23"}]
    targets = {sid("m1"): Target("t1", "m1", True), source_of(newer): Target("t1", "m2", True)}
    boxes = [box(targets=targets)]
    boxes[0].picture["attention"] = [newer]
    if bad == "shared id":
        # The same id in a second mailbox, so it gets no number here.
        twin = card("m2", "Somebody else", account="box-2")
        boxes.append(box([twin], connection="login-2", mailbox="box-2"))
    answer = brief(boxes, {**NONE, "followups": [followup("m1", "Contract v1")]}, scope="followups")
    assert "[Contract v1](#one-mail-read-1)" in answer.text and "v2" not in answer.text
    assert answer.message_ids == ["m1"] and "Nothing in this mail" not in answer.text


@pytest.mark.parametrize("bad", ["another mailbox", "shared id", "someone else's request"])
@pytest.mark.parametrize("holds", [True, False])
def test_a_follow_up_that_cannot_be_listed_never_hides_an_email(bad, holds):
    """Review of PR 12587: an email with several requests dropped the one that is the owner's."""
    mine = card("m1", "Send it", quote="send it")
    boxes = [box([mine])]
    targets = boxes[0].targets
    item = {**followup("m9", "Kept file", holds=holds), "quotes": [[sid("m1"), "send it"]]}
    targets[sid("m9")] = Target("t9", "m9", True)
    if bad == "another mailbox":
        item["source"] = sid("m9", "box-2")
        targets[item["source"]] = Target("t9", "m9", True)
    elif bad == "shared id":
        twin = card("m9", "Somebody else", account="box-2")
        boxes.append(box([twin], connection="login-2", mailbox="box-2"))
    else:
        # Only one of its requests names the owner, so the email itself is not all theirs.
        item = {**followup("m1", "Kept file", holds=holds)}
        targets[sid("m1")] = Target("m1", "m1", False, frozenset({"send it"}))
        mine["evidence"][0]["quote"] = "send it"
    choices = {**NONE, "followups": [item], "tracked": [tracked("m1", "send it")]}
    answer = brief(boxes, choices)
    assert answer.message_ids == ["m1"] and "Kept file" not in answer.text
    assert "[Send it](#one-mail-read-1)" in answer.text
