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


async def _draft(
    thread,
    selected,
    answers,
    *,
    selection=None,
    owner=OWNER,
    signer="Jhumma Kumari",
    lookup=None,
    keep=False,
):
    drafting.forget_voices()
    if not keep:
        drafting.forget_drafts()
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
        search_hybrid=lookup or AsyncMock(return_value={"untrusted_external_content": []}),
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
                signer=signer,
            ),
            owner="owner",
            new_reader=lambda: reader,
            credential_id="slot-c",
            key_resolver=lambda: KEY,
            owner_address=lambda: owner,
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
    assert body.endswith("Thanks,\nJhumma Kumari")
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
        "body": "Thursday works for me.",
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


# -- the person who must act is not always the sender --------------------------------------------

SHARUK = "sharuk@studio.test"
SHARUK_FULL = f"Sharuk Khan <{SHARUK}>"
ASK_TO_CHECK = (
    "Hi Sharuk, Anoushka missed our call today and is on emergency leave. She said Raj would "
    "reschedule it, but I have not heard from him. Could you check with Raj? Thanks, Frieda"
)
TO_RAJ = {
    "greeting": "Hi Raj,",
    "body": "Frieda asked who was meant to reschedule her missed call with Anoushka. Could you share times with her this week?",
    "closing": "Thanks,",
    "delegate": "Raj",
}
TO_FRIEDA = {
    "greeting": "Hi Frieda,",
    "body": "I'll check who is picking up your call and come back to you with a time today.",
    "closing": "Thanks,",
}


def _asked_to_check(**over):
    return [row("12-09", FRIEDA, SHARUK_FULL, ASK_TO_CHECK, subject="Re: Missed call", **over)]


def _mailbox(*people):
    return AsyncMock(
        return_value={"untrusted_external_content": [{"sender": person} for person in people]}
    )


async def _delegated(answers, *, thread=None, lookup=None):
    return await _draft(
        thread or _asked_to_check(),
        0,
        answers,
        owner=SHARUK,
        signer="Sharuk Khan",
        lookup=lookup,
    )


@pytest.mark.asyncio
async def test_a_request_to_check_with_someone_is_drafted_to_that_person_at_the_address_code_found():
    lookup = _mailbox("Raj Patel <raj@studio.test>", "Raj Patel <raj@studio.test>")
    result, asked = await _delegated([TO_RAJ], lookup=lookup)
    assert result["to"] == "raj@studio.test"
    assert result["delegate"] == {"name": "Raj", "found": True}
    assert result["body"].startswith("Hi Raj,") and "share times with her" in result["body"]
    assert result["body"].rstrip().endswith("Sharuk Khan")
    # A message to someone else is no reply in the sender's thread: no "Re:", nobody copied.
    assert result["subject"] == "Application Update" and not result["subject"].startswith("Re:")
    assert result["cc"] == [] and result["reply_all_cc"] == []
    assert "frieda@client.test" not in json.dumps(result)
    assert len(asked) == 1 and "missing" not in result
    lookup.assert_awaited_once()


@pytest.mark.asyncio
async def test_the_address_is_taken_from_the_conversation_when_it_names_the_person_in_its_headers():
    thread = [
        row(
            "12-09",
            FRIEDA,
            SHARUK_FULL,
            ASK_TO_CHECK,
            cc="Raj Patel <raj@studio.test>",
            subject="Re: Missed call",
        )
    ]
    lookup = _mailbox()
    result, _asked = await _delegated([TO_RAJ], thread=thread, lookup=lookup)
    assert result["to"] == "raj@studio.test" and result["delegate"]["found"] is True
    lookup.assert_not_awaited()


@pytest.mark.asyncio
async def test_with_no_address_the_draft_says_so_and_goes_to_nobody_never_to_the_sender():
    result, _asked = await _delegated([TO_RAJ], lookup=_mailbox("Sam Lee <sam@studio.test>"))
    assert result["to"] == "" and result["delegate"] == {"name": "Raj", "found": False}
    assert result["body"].startswith("Hi Raj,")
    note = " ".join(result["missing"])
    assert "could not find Raj's email address" in note and "not addressed to Frieda" in note
    assert "frieda@client.test" not in json.dumps(
        {k: v for k, v in result.items() if k != "missing"}
    )


@pytest.mark.asyncio
async def test_two_different_people_with_that_first_name_are_never_guessed_between():
    lookup = _mailbox("Raj Patel <raj@studio.test>", "Raj Rao <raj.rao@other.test>")
    result, _asked = await _delegated([TO_RAJ], lookup=lookup)
    assert result["to"] == "" and "More than one person" in result["missing"][0]


@pytest.mark.asyncio
async def test_a_failed_mailbox_lookup_is_the_same_as_nothing_found():
    lookup = AsyncMock(side_effect=RuntimeError("provider unavailable"))
    result, _asked = await _delegated([TO_RAJ], lookup=lookup)
    assert result["to"] == "" and result["delegate"]["found"] is False


@pytest.mark.asyncio
@pytest.mark.parametrize("invented", ["Priya", "Frieda", "Sharuk", "Ms. Frieda Lang"])
async def test_a_delegate_the_thread_does_not_name_or_who_is_the_sender_or_owner_is_never_followed(
    invented,
):
    wrong = {**TO_RAJ, "greeting": f"Hi {invented},", "delegate": invented}
    result, asked = await _delegated([wrong, TO_FRIEDA], lookup=_mailbox())
    # Sent back once with the reason, then the reply to the sender stands.
    assert len(asked) == 2 and "delegate" not in result
    assert result["to"] == "frieda@client.test" and result["body"].startswith("Hi Frieda,")
    assert "revision" in asked[1] and "delegate" in json.dumps(asked[1]["revision"]).lower()


@pytest.mark.asyncio
async def test_a_message_for_the_delegate_that_greets_someone_else_is_greeted_by_code():
    off = {**TO_RAJ, "greeting": "Hi Frieda,"}
    result, asked = await _delegated([off], lookup=_mailbox("Raj Patel <raj@studio.test>"))
    assert result["body"].startswith("Hi Raj,") and len(asked) == 1


@pytest.mark.asyncio
async def test_an_ordinary_reply_is_unchanged_when_nobody_is_to_be_asked():
    ordinary = [row("12-09", FRIEDA, SHARUK_FULL, "Can you confirm Thursday at 11? Thanks, Frieda")]
    result, asked = await _delegated(
        [{**TO_FRIEDA, "body": "Thursday at 11 works. I'll send the invite today."}],
        thread=ordinary,
    )
    assert result["to"] == "frieda@client.test" and "delegate" not in result
    assert result["subject"].startswith("Re:") and len(asked) == 1


# -- opening the same card twice is the same draft ------------------------------------------------

CONFIRM = {"greeting": "Hi Frieda,", "closing": "Thanks,"}


def _confirm_thread(*extra):
    return [
        row("12-09", FRIEDA, JHUMMA, "Can you confirm Thursday for our call?", cc=ANOUSHKA),
        *extra,
    ]


def _track(expectation="Reply", **over):
    return mail.Track(
        account="c",
        connection="slot-c",
        source=seal_source_id(key=KEY, owner_user_id="owner", account="slot-c", message_id="m0"),
        expectation=expectation,
        signer="Jhumma Kumari",
        **over,
    )


@pytest.mark.asyncio
async def test_the_same_conversation_and_ask_give_the_same_draft_without_asking_the_writer_again():
    first, asked = await _draft(
        _confirm_thread(), 0, [{**CONFIRM, "body": "Thursday works. I'll send the invite today."}]
    )
    again, asked_again = await _draft(
        _confirm_thread(),
        0,
        [{**CONFIRM, "body": "Yes to Thursday. Expect an invite from me this afternoon."}],
        keep=True,
    )
    assert asked and asked_again == []
    assert again == first and again is not first


@pytest.mark.asyncio
async def test_a_new_message_another_ask_or_a_new_day_writes_a_new_draft():
    first, _ = await _draft(
        _confirm_thread(), 0, [{**CONFIRM, "body": "Thursday works. I'll send the invite today."}]
    )
    other = {**CONFIRM, "body": "Thursday works for me. The invite will follow shortly."}
    later = row("12-10", FRIEDA, JHUMMA, "Also, can we make it 11?", cc=ANOUSHKA, labels=("INBOX",))
    grown, asked = await _draft(_confirm_thread(later), 0, [other], keep=True)
    assert asked and grown["body"] != first["body"]
    changed_ask, asked = await _draft(
        _confirm_thread(), 0, [other], selection=_track("Say yes"), keep=True
    )
    assert asked and changed_ask["body"] != first["body"]


@pytest.mark.asyncio
async def test_writing_a_new_one_replaces_what_was_kept():
    first, _ = await _draft(
        _confirm_thread(), 0, [{**CONFIRM, "body": "Thursday works. I'll send the invite today."}]
    )
    newer = {**CONFIRM, "body": "Thursday works for me. The invite will follow shortly."}
    rewritten, asked = await _draft(
        _confirm_thread(), 0, [newer], selection=_track(fresh=True), keep=True
    )
    assert asked and rewritten["body"] != first["body"]
    kept, asked = await _draft(_confirm_thread(), 0, [CONFIRM], keep=True)
    assert asked == [] and kept["body"] == rewritten["body"]


def test_an_address_or_a_surname_first_as_the_name_is_still_a_recipient():
    """Gmail and Outlook write people this way, and a request to one of them must be seen."""
    from hushh_mcp.services.mail_roles import people

    line = '"owner@example.test" <owner@example.test>, "Doe, Sam" <sam@example.test>'
    assert [(p.address, p.name) for p in people(line)] == [
        ("owner@example.test", "owner@example.test"),
        ("sam@example.test", "Doe, Sam"),
    ]
