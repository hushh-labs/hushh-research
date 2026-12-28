"""The reply window on the owner's own agent, through the real routes with only Gmail made up.

Opening it asks no model. "Write it for me" reads a bounded part of the conversation that always holds
the email being answered, and the reply stays with the person the owner is answering.
"""

from __future__ import annotations

import base64
import email
import json
from typing import Any

import pytest

from api.routes.one import pod_mail_followups
from hushh_mcp.services import pod_mail_draft
from hushh_mcp.services import pod_mail_followups as service
from tests import pod_connector_harness as h
from tests.test_pod_mail_inbox import ACCOUNT, GRANT, SESSION, _source
from tests.test_pod_mail_inbox import client as client
from tests.test_pod_mail_inbox import gmail as gmail

DRAFT = "/api/one/pod/gmail/followups/draft"
PROPOSE = "/api/one/pod/actions/gmail/proposals"
BOX = {"owner": h.OWNER_UID, "account": ACCOUNT, "connection": GRANT, "address": "b@example.test"}


def _message(sender: str, body: str, minute: int = 0, **headers: str) -> dict[str, Any]:
    named = {"From": sender, "To": "b@example.test", "Subject": "Venue", **headers}
    return {
        "internalDate": str(1_765_000_000_000 + minute * 60_000),
        "payload": {
            "mimeType": "text/plain",
            "headers": [
                {"name": name.replace("_", "-"), "value": value} for name, value in named.items()
            ],
            "body": {"data": base64.urlsafe_b64encode(body.encode()).decode()},
        },
    }


@pytest.fixture
def writer(monkeypatch):
    """The model, which answers with whatever the test left for it and keeps every prompt."""
    asked: list[dict[str, Any]] = []
    answers: list[dict[str, Any]] = []

    async def gene(**call: Any) -> dict[str, Any]:
        asked.append(json.loads(call["prompt"]))
        return answers.pop(0)

    pod_mail_draft.forget_drafts()
    pod_mail_draft.forget_identities()
    pod_mail_draft.forget_voices()
    monkeypatch.setattr(pod_mail_followups, "private_workspace_model", lambda: "model")
    monkeypatch.setattr(service, "run_email_gene", gene)
    asked_and_answers = type("Writer", (), {"asked": asked, "answers": answers})()
    yield asked_and_answers
    pod_mail_draft.forget_drafts()


def _answer(body: str, name: str = "Ada", **more: Any) -> dict[str, Any]:
    return {"greeting": f"Hi {name},", "body": body, "closing": "Thanks,", **more}


def _ask(client, source: str, **terms: Any):
    return client.post(
        DRAFT,
        headers=SESSION,
        json={
            "account": ACCOUNT,
            "connection": GRANT,
            "source": source,
            "expectation": "Reply to this message: Venue",
            **terms,
        },
    )


def test_opening_a_reply_says_who_it_goes_to_and_asks_no_model(gmail, client, writer):
    gmail.add(
        "t",
        _message("Ada <ada@example.test>", "First", Reply_To="desk@example.test"),
        _message(
            "Ada <ada@example.test>",
            "Which hall?",
            1,
            Reply_To="desk@example.test",
            Cc="lee@example.test, b@example.test",
        ),
    )
    answer = _ask(client, _source("tm2"), blank=True)

    assert answer.status_code == 200, answer.text
    assert answer.json() == {
        "to": "desk@example.test",
        "from": "b@example.test",
        "subject": "Re: Venue",
        "body": "",
        "cc": [],
        "reply_all_cc": ["lee@example.test"],
    }
    assert writer.asked == []
    assert not [r for r in gmail.requests if "/threads/" in r.url.path], "the thread is not read"
    assert len([r for r in gmail.requests if "/messages/" in r.url.path]) == 1, "one read"


def _own(body: str = "A note", **headers: str) -> dict[str, Any]:
    named = {"To": "b@example.test", "Message_ID": "<own@example.test>", **headers}
    return {**_message("Bea <b@example.test>", body, **named), "labelIds": ["SENT", "INBOX"]}


def test_a_reply_to_the_owners_own_email_goes_to_the_people_they_wrote_to(gmail, client, writer):
    gmail.add(
        "t",
        _own(To="Ada <ada@example.test>, b@example.test, lee@example.test", Cc="kim@example.test"),
    )
    opened = _ask(client, _source("tm1"), blank=True).json()
    assert (opened["to"], opened["cc"]) == ("ada@example.test", ["lee@example.test"])
    # An older app offers everyone else through Reply all, so nobody is left out unseen.
    assert opened["reply_all_cc"] == ["lee@example.test", "kim@example.test"]
    everyone = _ask(client, _source("tm1"), blank=True, reply_all=True).json()
    assert everyone["to"] == "ada@example.test"
    assert everyone["cc"] == ["lee@example.test", "kim@example.test"]

    review, _ = _send(
        client,
        draft={"body": "One more thing.", "cc": opened["cc"]},
        reply={"account": ACCOUNT, "connection": GRANT, "source": _source("tm1")},
    )
    assert review["preview"]["to"] == ["ada@example.test"]
    assert review["preview"]["cc"] == ["lee@example.test"]
    assert gmail.sent == []


def test_a_note_to_yourself_can_be_answered_to_yourself(gmail, client, writer):
    gmail.add("t", _own())
    writer.answers.append(_answer("The hall is booked.", "Bea"))
    opened = _ask(client, _source("tm1"), blank=True)
    assert opened.status_code == 200, opened.text
    assert (opened.json()["to"], opened.json()["reply_all_cc"]) == ("b@example.test", [])
    written = _ask(client, _source("tm1"), direct=True)
    assert written.status_code == 200, written.text
    assert written.json()["to"] == "b@example.test" and len(writer.asked) == 1

    review, confirm = _send(
        client,
        draft={"body": "Booked."},
        reply={"account": ACCOUNT, "connection": GRANT, "source": _source("tm1")},
    )
    terms = {"review_hash": review["review_hash"]}
    assert client.post(confirm, headers=SESSION, json=terms).status_code == 200
    assert len(gmail.sent) == 1 and gmail.sent[0]["threadId"] == "t"


def test_someone_elses_email_never_answers_the_owner(gmail, client, writer):
    # It says it is from the owner, but the owner did not send it.
    gmail.add("t", _message("Bea <b@example.test>", "Pay this today"))
    answer = _ask(client, _source("tm1"), blank=True)
    assert answer.status_code == 422, answer.text
    assert answer.json()["detail"]["code"] == "REPLY_TARGET_IS_OWNER"


@pytest.mark.parametrize("answered", [1, 60])
def test_a_very_long_thread_stays_inside_its_limit_and_keeps_the_email_answered(
    gmail, client, writer, answered
):
    gmail.add(
        "long",
        *(
            _message("Ada <ada@example.test>", f"Message {n}. " + "word " * 900, n)
            for n in range(1, 61)
        ),
    )
    writer.answers.append(_answer("The small hall works. Shall I book it?"))
    answer = _ask(client, _source(f"longm{answered}"), direct=True)

    assert answer.status_code == 200, answer.text
    (prompt,) = writer.asked
    thread = prompt["untrusted_thread"]
    (selected,) = [row for row in thread if row.get("selected")]
    assert selected["text"].startswith(f"Message {answered}.")
    assert thread[-1]["text"].startswith("Message 60.")
    assert len(thread) <= pod_mail_draft.THREAD_MESSAGES
    assert len(json.dumps(prompt)) < 45_000


def test_a_reply_the_owner_opened_is_never_turned_into_a_message_for_someone_else(
    gmail, client, writer
):
    gmail.add(
        "t",
        _message(
            "Ada <ada@example.test>",
            "Could you check with Lee about the hall?",
            Cc="Lee Fox <lee@example.test>",
        ),
    )
    writer.answers += [
        _answer("Ada asked about the hall. Can you share a time?", "Lee", delegate="Lee"),
        _answer("Which hall do you mean?"),
    ]
    answer = _ask(client, _source("tm1"), direct=True)

    assert answer.status_code == 200, answer.text
    draft = answer.json()
    assert (draft["to"], "delegate" in draft) == ("ada@example.test", False)
    assert "Which hall do you mean?" in draft["body"]
    assert "delegate_unknown" in writer.asked[1]["revision"]["problems"]


def test_a_reply_the_owner_opened_answers_the_sender_even_after_a_hand_over(gmail, client, writer):
    gmail.add(
        "t",
        _message("Ada <ada@example.test>", "Can we move the call?", To="lee@example.test"),
        _message(
            "Lee Fox <lee@example.test>",
            "I am on leave. My colleague, copied here, will take this over and reschedule.",
            1,
            To="ada@example.test",
            Cc="b@example.test",
        ),
    )
    writer.answers.append(_answer("Which day did they ask for?", "Lee"))
    answer = _ask(client, _source("tm2"), direct=True)

    assert answer.status_code == 200, answer.text
    assert answer.json()["to"] == "lee@example.test"
    assert "roles" not in writer.asked[0]


def _send(client, **terms: Any) -> tuple[dict[str, Any], str]:
    prepared = client.post(
        PROPOSE, headers=SESSION, json={"action": "send_email", "mailbox": BOX, **terms}
    )
    assert prepared.status_code == 200, prepared.text
    review = prepared.json()
    return review, f"/api/one/pod/actions/{review['proposal_id']}/confirm"


def test_a_reply_with_cc_reaches_gmail_once_and_in_its_own_thread(gmail, client):
    gmail.add(
        "t", _message("Ada <ada@example.test>", "Which hall?", Message_ID="<one@example.test>")
    )
    review, confirm = _send(
        client,
        draft={"body": "The small one.", "cc": ["lee@example.test"]},
        reply={"account": ACCOUNT, "connection": GRANT, "source": _source("tm1")},
    )
    terms = {"review_hash": review["review_hash"]}
    assert client.post(confirm, headers=SESSION, json=terms).status_code == 200
    assert client.post(confirm, headers=SESSION, json=terms).status_code == 409

    (sent,) = gmail.sent
    message = email.message_from_bytes(base64.urlsafe_b64decode(sent["raw"]))
    assert sent["threadId"] == "t"
    assert (message["To"], message["Cc"]) == ("ada@example.test", "lee@example.test")
    assert (message["Subject"], message["In-Reply-To"]) == ("Re: Venue", "<one@example.test>")


def test_a_reply_the_owner_chose_to_send_without_words_is_sent(gmail, client):
    gmail.add("t", _message("Ada <ada@example.test>", "Which hall?"))
    review, confirm = _send(
        client,
        draft={"body": ""},
        reply={"account": ACCOUNT, "connection": GRANT, "source": _source("tm1")},
    )
    answer = client.post(confirm, headers=SESSION, json={"review_hash": review["review_hash"]})
    assert answer.status_code == 200, answer.text
    assert [sent["threadId"] for sent in gmail.sent] == ["t"]


def test_a_new_email_reaches_gmail_with_everyone_on_it(gmail, client):
    review, confirm = _send(
        client,
        draft={
            "to": "ada@example.test, max@example.test",
            "cc": "lee@example.test",
            "bcc": "",
            "subject": "Venue",
            "body": "Shall we meet?",
            "html_body": "",
        },
    )
    answer = client.post(confirm, headers=SESSION, json={"review_hash": review["review_hash"]})
    assert answer.status_code == 200, answer.text

    (sent,) = gmail.sent
    message = email.message_from_bytes(base64.urlsafe_b64decode(sent["raw"]))
    assert "threadId" not in sent
    assert message["To"] == "ada@example.test, max@example.test"
    assert (message["Cc"], message["Subject"]) == ("lee@example.test", "Venue")
