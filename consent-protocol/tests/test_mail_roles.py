"""Who is who in a conversation, and a reply that can never come out backwards.

Case #1 is a real failure: a designer on emergency leave told a client "I'll get you in touch with
another team member to schedule a new call" and copied her manager, the mailbox owner. The reply writer
drafted to the designer, asking her for an update and for news from "another team member": the owner
had taken herself for the client. The model is a stand-in here; what is proved is the code around it.
"""

import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from hushh_mcp.services import gmail_reply_source_service as replies
from hushh_mcp.services import mail_roles as roles
from hushh_mcp.services import pod_mail_draft as drafting
from hushh_mcp.services import pod_mail_followups as mail
from hushh_mcp.services.gmail_delivery_service import GmailDeliveryError
from hushh_mcp.services.mail_source_identity import seal_source_id

OWNER = "jhumma@studio.test"
KEY = b"k" * 32
ANOUSHKA = "Anoushka <anoushka@studio.test>"
FRIEDA = "Frieda <frieda@client.test>"
JHUMMA = f"Jhumma Kumari <{OWNER}>"
LEAVE = (
    "Hi Frieda, I am so sorry I missed our call today. I am on emergency leave and cannot make it. "
    "I'll get you in touch with another team member to schedule a new call. "
    "They'll follow up with you shortly."
)
BACKWARDS = {
    "greeting": "Hi Anoushka,",
    "body": "Could you please share an update on the rescheduled call? I haven't heard from another team member yet.",
    "closing": "Best regards,",
}
RIGHT = {
    "greeting": "Hi Frieda,",
    "body": "I'm Jhumma. Anoushka asked me to pick this up, so I'll get our call rescheduled. Would any of these work this week, or could you share a couple of times?",
    "closing": "Best regards,",
}


def row(day, sender, to, body, *, cc="", labels=("INBOX",), subject="Application Update"):
    return {
        "source_ref": f"ref-{day}",
        "subject": subject,
        "sender": sender,
        "received_at": f"2026-{day}T10:00:00+00:00",
        "body": body,
        "body_truncated": False,
        "headers_metadata": {"from": sender, "to": to, "cc": cc, "labels": list(labels)},
        "attachment_details": [],
    }


# -- who is who -------------------------------------------------------------------------------


def test_the_owner_copied_on_a_hand_over_is_the_colleague_who_takes_it_over():
    found = roles.resolve_hand_over([row("12-09", ANOUSHKA, FRIEDA, LEAVE, cc=JHUMMA)], OWNER)
    assert found is not None and found.reading == "clear"
    assert found.handed_by.address == "anoushka@studio.test"
    assert found.waiting.address == "frieda@client.test"
    assert found.sender_away and found.scheduling and found.owner_is == "cc"


def test_the_writer_is_told_to_introduce_the_owner_say_who_asked_and_propose_one_next_step():
    found = roles.resolve_hand_over([row("12-09", ANOUSHKA, FRIEDA, LEAVE, cc=JHUMMA)], OWNER)
    rule = found.facts()["rule"].lower()
    for part in (
        "introduce yourself",
        "asked you to pick this up",
        "first person",
        "concrete next step",
    ):
        assert part in rule
    # the unclear reading stays the one short acknowledgement and never gets the taking-over shape
    unclear = roles.resolve_hand_over(
        [row("12-09", ANOUSHKA, FRIEDA, LEAVE, cc=f"{JHUMMA}, Mike <mike@studio.test>")], OWNER
    )
    assert "introduce yourself" not in unclear.facts()["rule"].lower()


def test_a_sentence_that_names_the_owner_makes_the_reading_clear_whoever_else_is_copied():
    body = "Hi Frieda, I have to cancel because I am unwell. Jhumma will follow up with you to schedule a new call."
    mike = "Mike <mike@studio.test>"
    found = roles.resolve_hand_over(
        [row("12-09", ANOUSHKA, FRIEDA, body, cc=f"{JHUMMA}, {mike}")], OWNER
    )
    assert found is not None and found.reading == "clear"


def test_two_teammates_copied_and_nobody_named_is_not_settled_so_it_is_not_guessed():
    mike = "Mike <mike@studio.test>"
    found = roles.resolve_hand_over(
        [row("12-09", ANOUSHKA, FRIEDA, LEAVE, cc=f"{JHUMMA}, {mike}")], OWNER
    )
    assert found is not None and found.reading == "unclear"
    assert len(found.facts()["readings"]) == 2


def test_nothing_is_a_hand_over_when_the_owner_is_only_written_to_or_has_already_written():
    plain = row(
        "12-09", "Raj <raj@studio.test>", JHUMMA, "Can you send her the contract by Friday?"
    )
    assert roles.resolve_hand_over([plain], OWNER) is None
    taken = [
        row("12-09", ANOUSHKA, FRIEDA, LEAVE, cc=JHUMMA),
        row("12-10", JHUMMA, FRIEDA, "Hi Frieda, I'll reschedule.", labels=("SENT",)),
    ]
    assert roles.resolve_hand_over(taken, OWNER) is None
    ordinary = row(
        "12-09", "Lee <lee@client.test>", FRIEDA, "Please send the contract by Friday.", cc=JHUMMA
    )
    assert roles.resolve_hand_over([ordinary], OWNER) is None


# -- the check on a finished reply ------------------------------------------------------------


def _hand_over():
    found = roles.resolve_hand_over([row("12-09", ANOUSHKA, FRIEDA, LEAVE, cc=JHUMMA)], OWNER)
    assert found is not None
    return found


def test_a_reply_that_asks_for_news_of_what_the_owner_owes_is_refused():
    thread = [row("12-09", ANOUSHKA, FRIEDA, LEAVE, cc=JHUMMA)]
    problems = roles.check_reply(
        BACKWARDS["greeting"] + "\n\n" + BACKWARDS["body"],
        to="Anoushka <anoushka@studio.test>",
        owner_email=OWNER,
        owner_name="Jhumma Kumari",
        rows=thread,
        hand_over=_hand_over(),
    )
    assert {"to_is_away", "reversed_ask", "not_taking_over"} <= set(problems)


def test_a_reply_to_the_owner_or_that_greets_the_wrong_person_is_flagged():
    thread = [row("12-09", FRIEDA, JHUMMA, "Can you confirm Thursday?", cc=ANOUSHKA)]
    assert "to_is_owner" in roles.check_reply(
        "Hi Frieda,\n\nThursday.",
        to=JHUMMA,
        owner_email=OWNER,
        owner_name=None,
        rows=thread,
        hand_over=None,
    )
    assert "wrong_name" in roles.check_reply(
        "Hi Anoushka,\n\nThursday.",
        to="Frieda <frieda@client.test>",
        owner_email=OWNER,
        owner_name=None,
        rows=thread,
        hand_over=None,
    )
    assert not roles.check_reply(
        "Hi Frieda,\n\nThursday.",
        to="Frieda <frieda@client.test>",
        owner_email=OWNER,
        owner_name=None,
        rows=thread,
        hand_over=None,
    )


def test_the_reply_code_writes_from_the_roles_is_right_and_never_asks_for_news():
    reply = roles.handover_reply(_hand_over(), owner_name="Jhumma Kumari")
    text = reply["greeting"] + "\n" + reply["body"]
    assert reply["greeting"] == "Hi Frieda,"
    assert "I'm Jhumma." in text and "Anoushka asked me to pick this up" in text
    assert not roles._ASKS_FOR_NEWS.search(text)
    assert (
        roles.check_reply(
            text,
            to="Frieda <frieda@client.test>",
            owner_email=OWNER,
            owner_name="Jhumma Kumari",
            rows=[row("12-09", ANOUSHKA, FRIEDA, LEAVE, cc=JHUMMA)],
            hand_over=_hand_over(),
        )
        == []
    )


# -- the reply goes to the person who is waiting ----------------------------------------------


def _gmail(sender, to, cc, labels=("INBOX",)):
    return {
        "id": "abcd",
        "threadId": "beef",
        "labelIds": list(labels),
        "payload": {
            "headers": [
                {"name": "From", "value": sender},
                {"name": "To", "value": to},
                {"name": "Cc", "value": cc},
                {"name": "Subject", "value": "Application Update"},
                {"name": "Message-ID", "value": "<m1@studio.test>"},
            ]
        },
    }


def test_hand_over_mode_writes_to_the_person_waiting_and_never_back_to_the_one_who_handed_over():
    source = replies.reply_source_from_message(
        _gmail(ANOUSHKA, FRIEDA, JHUMMA),
        account="c",
        owner_email=OWNER,
        mode="hand_over",
        fingerprint_key=KEY,
    )
    assert source.recipient_email == "frieda@client.test"
    assert source.mode == "hand_over"
    assert "anoushka@studio.test" not in source.cc_list and OWNER not in source.cc_list


def test_hand_over_mode_keeps_other_people_already_on_the_email_and_refuses_when_no_one_waits():
    other = "Dee <dee@client.test>"
    source = replies.reply_source_from_message(
        _gmail(ANOUSHKA, f"{FRIEDA}, {other}", JHUMMA),
        account="c",
        owner_email=OWNER,
        mode="hand_over",
        fingerprint_key=KEY,
    )
    assert source.recipient_email == "frieda@client.test"
    assert source.cc_list == ("dee@client.test",)
    with pytest.raises(GmailDeliveryError):
        replies.reply_source_from_message(
            _gmail("Raj <raj@studio.test>", JHUMMA, ""),
            account="c",
            owner_email=OWNER,
            mode="hand_over",
            fingerprint_key=KEY,
        )
    sent = _gmail(JHUMMA, FRIEDA, "", labels=("SENT",))
    with pytest.raises(GmailDeliveryError):
        replies.reply_source_from_message(
            sent, account="c", owner_email=OWNER, mode="hand_over", fingerprint_key=KEY
        )


def test_the_reply_mode_follows_the_flag_and_never_applies_to_a_sent_email():
    received = _gmail(ANOUSHKA, FRIEDA, JHUMMA)
    assert (
        mail.reply_mode(SimpleNamespace(reply_all=False, hand_over=True), received) == "hand_over"
    )
    assert (
        mail.reply_mode(SimpleNamespace(reply_all=True, hand_over=False), received) == "reply_all"
    )
    sent = _gmail(JHUMMA, FRIEDA, "", labels=("SENT",))
    assert mail.reply_mode(SimpleNamespace(reply_all=False, hand_over=True), sent) == "reply"


# -- the draft the owner sees -----------------------------------------------------------------


async def _draft(thread, selected, answers, *, selection=None):
    drafting.forget_voices()
    drafting.forget_identities()
    ids = tuple(f"m{n}" for n in range(len(thread)))
    chosen = thread[selected]
    headers = chosen["headers_metadata"]
    reader = SimpleNamespace(
        account="c",
        read_threads=AsyncMock(return_value={"untrusted_external_content": thread}),
        offered_message_ids=lambda: ids,
        reply_source=AsyncMock(
            return_value=_gmail(headers["from"], headers["to"], headers["cc"], headers["labels"])
        ),
        require_current=AsyncMock(),
        read=AsyncMock(return_value={}),
    )
    queue = list(answers)
    asked = []

    async def gene(**kwargs):
        asked.append(json.loads(kwargs["prompt"]))
        return {
            **queue[min(len(asked) - 1, len(queue) - 1)],
            "suggestions": [],
            "missing_details": [],
        }

    source = seal_source_id(
        key=KEY, owner_user_id="owner", account="slot-c", message_id=ids[selected]
    )
    real = replies.reply_source_from_message
    original = mail.run_email_gene
    replies.reply_source_from_message = lambda **kw: real(**{**kw, "fingerprint_key": KEY})
    mail.run_email_gene = gene
    try:
        result = await mail.assess_mail(
            "draft",
            selection
            or mail.Track(
                account="c",
                connection="slot-c",
                source=source,
                expectation="Reply",
                signer="Jhumma Kumari",
            ),
            owner="owner",
            new_reader=lambda: reader,
            credential_id="slot-c",
            key_resolver=lambda: KEY,
            owner_address=lambda: OWNER,
            consent_token=None,
            model_factory=lambda: object(),
        )
    finally:
        replies.reply_source_from_message = real
        mail.run_email_gene = original
    return result, asked


@pytest.mark.asyncio
async def test_case_one_the_draft_comes_from_the_owner_to_frieda_whatever_the_writer_did():
    thread = [row("12-09", ANOUSHKA, FRIEDA, LEAVE, cc=JHUMMA)]
    result, asked = await _draft(thread, 0, [BACKWARDS, BACKWARDS])
    assert result["from"] == OWNER and result["to"] == "frieda@client.test"
    assert result["hand_over"] is True and result["cc"] == []
    body = result["body"]
    assert body.startswith("Hi Frieda,")
    assert "I'm Jhumma." in body and "I'll get our call rescheduled" in body
    assert not roles._ASKS_FOR_NEWS.search(body)
    assert body.endswith("Best regards,\nJhumma Kumari")
    # The writer was told who is who, and was sent back once with what was wrong.
    assert len(asked) == 2
    assert asked[0]["roles"]["owner_is"] == "the colleague who takes this over"
    assert asked[0]["roles"]["waiting_person"]["address"] == "frieda@client.test"
    assert "reversed_ask" in asked[1]["revision"]["problems"]
    assert [entry["owner_is"] for entry in asked[0]["untrusted_thread"]] == ["cc"]


@pytest.mark.asyncio
async def test_a_right_reply_is_shown_as_the_writer_wrote_it_with_no_second_ask():
    thread = [row("12-09", ANOUSHKA, FRIEDA, LEAVE, cc=JHUMMA)]
    result, asked = await _draft(thread, 0, [RIGHT])
    assert len(asked) == 1
    assert result["to"] == "frieda@client.test" and "Would any of these work" in result["body"]


@pytest.mark.asyncio
async def test_when_roles_cannot_be_settled_the_draft_says_so_and_names_both_readings():
    mike = "Mike <mike@studio.test>"
    thread = [row("12-09", ANOUSHKA, FRIEDA, LEAVE, cc=f"{JHUMMA}, {mike}")]
    result, _ = await _draft(thread, 0, [BACKWARDS, BACKWARDS])
    assert result["to"] == "anoushka@studio.test" and "hand_over" not in result
    assert "Thanks for letting me know" in result["body"]
    note = " ".join(result["missing"])
    assert "could not tell whether you are taking this over from Anoushka" in note
    assert "write to Frieda instead" in note


@pytest.mark.asyncio
async def test_an_ordinary_reply_is_untouched_when_nobody_hands_anything_over():
    thread = [
        row("12-09", "Raj <raj@studio.test>", JHUMMA, "Can you send her the contract by Friday?")
    ]
    answer = {"greeting": "Hi Raj,", "body": "Yes, I'll send it by Friday.", "closing": "Thanks,"}
    result, asked = await _draft(thread, 0, [answer])
    assert len(asked) == 1 and "roles" not in asked[0]
    assert result["to"] == "raj@studio.test" and "hand_over" not in result


@pytest.mark.asyncio
async def test_the_greeting_is_always_the_person_the_reply_goes_to():
    thread = [row("12-09", FRIEDA, JHUMMA, "Can you confirm Thursday for our call?", cc=ANOUSHKA)]
    wrong = {
        "greeting": "Hi Anoushka,",
        "body": "Thursday at 11 works.",
        "closing": "Best regards,",
    }
    result, asked = await _draft(thread, 0, [wrong])
    assert result["to"] == "frieda@client.test" and result["body"].startswith("Hi Frieda,")
    assert len(asked) == 1


def test_the_overview_tells_its_model_when_the_owner_may_be_the_colleague_taking_over():
    from datetime import datetime, timezone

    from hushh_mcp.services import mail_overview_brief as brief

    rows = [
        {
            "message_id": "a1",
            "thread_id": "T1",
            "direction": "received",
            "from_name": "Anoushka",
            "from_address": "anoushka@studio.test",
            "to": "frieda@client.test",
            "to_addresses": ["frieda@client.test"],
            "cc": OWNER,
            "subject": "Application Update",
            "received_at": "2026-12-09T10:00:00+00:00",
            "unread": True,
            "text": LEAVE,
            "attachments": [],
            "text_cut": False,
            "starred": False,
            "important": False,
            "reaction": None,
            "header_id": None,
            "reply_to_header": None,
            "audience": "copied",
            "recipients": 2,
            "sender_is_owner": False,
        }
    ]
    packet = brief.build_packet(
        rows, now=datetime(2026, 12, 10, 13, 0, tzinfo=timezone.utc), limit=None, contacts={}
    )
    sent = json.loads(brief.model_prompt(packet))
    message = sent["messages"][0]
    assert message["owner_is"] == "cc_only"
    assert "another team member" in message["hands_over"]
    assert "hands_over" in sent["note"] and "owes that person the follow-up" in sent["note"]


def test_a_colleague_named_in_the_mail_who_is_not_the_owner_is_not_a_hand_over_to_the_owner():
    # Raj tells Lee that Priya, who is not on the mail, will take over. The owner is only copied and
    # nothing makes the owner that colleague, so there is no hand-over and nobody is told to take over.
    body = "Hi Lee, my colleague Priya will take over the workshop scheduling and get in touch with you shortly."
    lee = "Lee <lee@client.test>"
    raj = "Raj <raj@studio.test>"
    assert roles.resolve_hand_over([row("12-09", raj, lee, body, cc=JHUMMA)], OWNER) is None
    named = "Hi Lee, Priya will follow up with you on the workshop dates."
    assert roles.resolve_hand_over([row("12-09", raj, lee, named, cc=JHUMMA)], OWNER) is None
    # The same sentence naming the owner is a hand-over to the owner.
    mine = "Hi Lee, my colleague Jhumma will take over the workshop scheduling."
    found = roles.resolve_hand_over([row("12-09", raj, lee, mine, cc=JHUMMA)], OWNER)
    assert found is not None and found.reading == "clear"


def test_a_title_before_a_name_is_never_the_name_that_is_greeted():
    assert roles.greeting_first("Dr. Meera Iyer") == "Meera"
    assert roles.greeting_first("Prof Sam Lee") == "Sam"
    assert roles.greeting_first("Meera Iyer") == "Meera"
    assert roles.greeting_first("meera@client.test") is None
    assert roles.greeting_first("Dr.") is None


@pytest.mark.asyncio
async def test_a_greeting_the_writer_left_without_its_comma_gets_one_from_code():
    async def write(_asked):
        return {
            "greeting": "Hi Lee",
            "body": "Thanks. I'll send it today.",
            "closing": "Best regards,",
        }

    parts = await drafting.write_reply({"input": {}}, write, name="Jhumma Kumari", greet="Lee")
    assert parts["body"].startswith("Hi Lee,\n\n")
