"""Drafts that live in Gmail, written in One's own mail window, through the real routes.

Only Gmail is made up, and it keeps drafts the way Google documents it: a draft's id never changes,
its message gets a new id on every edit, and sending it removes it from Drafts.
"""

from __future__ import annotations

import base64
import email
import re
from email import policy
from email.message import EmailMessage
from typing import Any

import httpx
import pytest

from hushh_mcp.services.mail_attachment_staging import attachment_staging
from tests import pod_connector_harness as h
from tests.test_pod_mail_inbox import ACCOUNT, GRANT, SESSION, _source
from tests.test_pod_mail_inbox import client as client
from tests.test_pod_mail_inbox import gmail as gmail
from tests.test_pod_mail_reply_window import BOX, PROPOSE, _message

OPEN = "/api/one/pod/actions/gmail/draft"
ATTACH = "/api/one/pod/actions/gmail/attachments"


class Drafts:
    def __init__(self, gmail: Any) -> None:
        self.gmail, self.held, self.count, self.lose = gmail, {}, 0, False
        self.deletes, self.delete_works = 0, True
        self._others = gmail._answer
        gmail._answer = self.answer

    def put(self, raw: bytes, thread: str | None = None, draft_id: str | None = None) -> str:
        self.count += 1
        draft_id = draft_id or f"r-{self.count}"
        message_id = f"dm{self.count}"
        self.held[draft_id] = {
            "id": message_id,
            "threadId": thread or f"dt{self.count}",
            "raw": base64.urlsafe_b64encode(raw).decode(),
        }
        return draft_id

    def read(self, draft_id: str) -> EmailMessage:
        return _parsed(self.held[draft_id]["raw"])

    def answer(self, request: httpx.Request, path: str) -> tuple[Any, int]:
        if not path.startswith("/drafts"):
            return self._others(request, path)
        body, draft_id = h.body(request), path.removeprefix("/drafts").strip("/")
        if request.method == "GET" and not draft_id:
            rows = [
                {"id": key, "message": {"id": m["id"], "threadId": m["threadId"]}}
                for key, m in reversed(self.held.items())
            ]
            return {"drafts": rows}, 200
        if draft_id == "send":
            held = self.held.pop(body["id"], None)
            if held is None:
                return {"error": {}}, 404
            message = {"threadId": held["threadId"], **body["message"]}
            self.gmail.sent.append(message)
            return {"id": f"sent{len(self.gmail.sent)}", "threadId": message["threadId"]}, 200
        if request.method == "DELETE":
            self.deletes += 1
            found = self.held.get(draft_id)
            if self.delete_works:
                self.held.pop(draft_id, None)
            if self.lose:
                raise httpx.ReadTimeout("lost", request=request)
            return ({}, 204) if found else ({"error": {}}, 404)
        if request.method == "GET":
            held = self.held.get(draft_id)
            return ({"id": draft_id, "message": dict(held)}, 200) if held else ({"error": {}}, 404)
        if request.method == "PUT" and draft_id not in self.held:
            return {"error": {}}, 404
        message = body["message"]
        thread = message.get("threadId") or self.held.get(draft_id, {}).get("threadId")
        saved = self.put(base64.urlsafe_b64decode(message["raw"]), thread, draft_id or None)
        if self.lose:
            raise httpx.ReadTimeout("lost", request=request)
        held = self.held[saved]
        return {"id": saved, "message": {"id": held["id"], "threadId": held["threadId"]}}, 200


@pytest.fixture
def drafts(gmail):
    yield Drafts(gmail)
    attachment_staging()._held.clear()


def _parsed(raw: str) -> EmailMessage:
    return email.message_from_bytes(base64.urlsafe_b64decode(raw), policy=policy.default)


def _written(text: str = "Which hall?", html: str | None = None, files=(), **headers: str) -> bytes:
    message = EmailMessage()
    named = {"To": "Ada <ada@example.test>", "Subject": "Venue", "From": "B <b@example.test>"}
    for name, value in {**named, **headers}.items():
        if value:
            message[name.replace("_", "-")] = value
    message.set_content(text)
    if html:
        message.add_alternative(html, subtype="html")
    for name, content in files:
        message.add_attachment(content, maintype="application", subtype="pdf", filename=name)
    return message.as_bytes()


def _open(client, source: str) -> httpx.Response:
    terms = {"account": ACCOUNT, "connection": GRANT, "source": source}
    return client.post(OPEN, headers=SESSION, json=terms)


def _opened(client, source: str) -> dict[str, Any]:
    answer = _open(client, source)
    assert answer.status_code == 200, answer.text
    return answer.json()


def _refs(files: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [{key: file[key] for key in ("id", "sha256", "size")} for file in files]


def _propose(client, action: str, opened: dict | None, *, tried=None, reply=None, **changes: Any):
    base = opened or {"to": "", "cc": "", "bcc": "", "subject": "", "body": "", "attachments": []}
    draft = {key: base[key] for key in ("to", "cc", "bcc", "subject", "body")}
    draft |= {"attachments": _refs(base["attachments"]), **changes}
    saved = {key: opened[key] for key in ("draft", "source")} if opened else {}
    body = {"action": action, "mailbox": BOX, "draft": draft, "saved": saved}
    if tried:
        body["saved"]["tried"] = [tried]
    if reply:
        body["reply"] = {"account": ACCOUNT, "connection": GRANT, "source": reply}
    return client.post(PROPOSE, headers=SESSION, json=body)


def _confirm(client, prepared: httpx.Response) -> httpx.Response:
    assert prepared.status_code == 200, prepared.text
    review = prepared.json()
    return client.post(
        f"/api/one/pod/actions/{review['proposal_id']}/confirm",
        headers=SESSION,
        json={"review_hash": review["review_hash"]} if "review_hash" in review else {},
    )


def _code(answer: httpx.Response) -> tuple[int, str]:
    return answer.status_code, answer.json()["detail"]["code"]


def _propose_delete(client, opened: dict, **changes: Any) -> httpx.Response:
    saved = {key: opened[key] for key in ("draft", "source")}
    body = {"action": "delete_draft", "mailbox": BOX, "draft": {}, "saved": saved, **changes}
    return client.post(PROPOSE, headers=SESSION, json=body)


def _reply_in_thread(gmail, drafts, **more: Any) -> str:
    gmail.add(
        "t",
        _message("Ada <ada@example.test>", "Which hall?", Message_ID="<one@example.test>"),
    )
    headers = {"In_Reply_To": "<one@example.test>", "References": "<one@example.test>"}
    return drafts.put(_written(Subject="Re: Venue", **headers, **more), "t")


def test_a_draft_opens_with_everything_in_it(gmail, drafts, client):
    drafts.put(
        _written(
            "First line\n\nSecond line",
            files=[("plan.pdf", b"plan")],
            Cc="Lee Fox <lee@example.test>, max@example.test",
            Bcc="kim@example.test",
        )
    )
    answer = _open(client, _source("dm1"))
    opened = answer.json()

    assert answer.status_code == 200, answer.text
    (file,) = opened.pop("attachments")
    assert (file["name"], file["mime"], file["size"]) == ("plan.pdf", "application/pdf", 4)
    assert opened.pop("draft").startswith("ms1.") and opened.pop("source") == _source("dm1")
    assert opened == {
        "to": "ada@example.test",
        "cc": "lee@example.test, max@example.test",
        "bcc": "kim@example.test",
        "subject": "Venue",
        "body": "First line\n\nSecond line",
        "formatted": False,
        "read_only": None,
        "reply": False,
        "answers": None,
        "scheduled": None,
    }
    assert not re.search(r"\b(r-\d+|dm\d+|dt\d+)\b", answer.text), "Gmail's own ids stay here"


def test_a_reply_draft_is_found_from_its_conversation_and_names_the_email_it_answers(
    gmail, drafts, client
):
    _reply_in_thread(gmail, drafts)
    # The Drafts list tells a conversation by its newest message, which need not be the draft.
    opened = _opened(client, _source("tm1"))
    assert (opened["reply"], opened["answers"]) == (True, _source("tm1"))
    assert opened["source"] == _source("dm1")


def test_saving_changes_that_same_draft_and_keeps_its_files_and_thread(gmail, drafts, client):
    draft_id = _reply_in_thread(gmail, drafts, files=[("plan.pdf", b"plan")])
    opened = _opened(client, _source("dm1"))
    answer = _confirm(client, _propose(client, "save_draft", opened, body="The small one."))

    assert answer.status_code == 200, answer.text
    assert answer.json()["result"]["status"] == "saved"
    assert list(drafts.held) == [draft_id], "never a second draft"
    saved = drafts.read(draft_id)
    assert drafts.held[draft_id]["threadId"] == "t"
    assert saved["In-Reply-To"] == saved["References"] == "<one@example.test>"
    assert saved.get_body(("plain",)).get_content().strip() == "The small one."
    assert [(p.get_filename(), p.get_content()) for p in saved.iter_attachments()] == [
        ("plan.pdf", b"plan")
    ]
    assert gmail.sent == []


def test_a_draft_is_sent_once_in_its_thread_and_leaves_drafts(gmail, drafts, client):
    _reply_in_thread(gmail, drafts, files=[("plan.pdf", b"plan")])
    opened = _opened(client, _source("dm1"))
    first = _propose(client, "send_email", opened, body="The small one.", cc="lee@example.test")
    second = _propose(client, "send_email", opened, body="The small one, please.")

    assert _confirm(client, first).status_code == 200
    assert _confirm(client, first).status_code == 409
    # Even other words, prepared before, cannot go out as a second copy of it.
    assert _code(_confirm(client, second)) == (409, "GMAIL_DRAFT_GONE")
    assert _code(_propose(client, "send_email", opened)) == (409, "GMAIL_DRAFT_GONE")

    (sent,) = gmail.sent
    message = _parsed(sent["raw"])
    assert (sent["threadId"], drafts.held) == ("t", {})
    assert (message["To"], message["Cc"]) == ("Ada <ada@example.test>", "lee@example.test")
    assert message["In-Reply-To"] == "<one@example.test>"
    assert [part.get_filename() for part in message.iter_attachments()] == ["plan.pdf"]
    assert "/messages/send" not in gmail.writes()


@pytest.mark.parametrize("action", ["save_draft", "send_email"])
def test_a_draft_changed_in_gmail_meanwhile_is_left_alone(gmail, drafts, client, action):
    draft_id = drafts.put(_written())
    opened = _opened(client, _source("dm1"))
    prepared = _propose(client, action, opened, body="From One")
    drafts.put(_written("From Gmail"), draft_id=draft_id)

    assert _code(_confirm(client, prepared)) == (409, "GMAIL_DRAFT_CHANGED")
    assert _code(_propose(client, action, opened, body="Again")) == (409, "GMAIL_DRAFT_CHANGED")
    assert "From Gmail" in drafts.read(draft_id).get_content()
    assert gmail.sent == []


def test_a_save_whose_answer_was_lost_can_be_tried_again_on_the_same_draft(gmail, drafts, client):
    draft_id = drafts.put(_written())
    opened = _opened(client, _source("dm1"))
    drafts.lose = True
    prepared = _propose(client, "save_draft", opened, body="From One")
    assert _confirm(client, prepared).status_code >= 409
    drafts.lose = False

    again = _propose(
        client, "save_draft", opened, body="From One, longer", tried=prepared.json()["content"]
    )
    assert _confirm(client, again).status_code == 200
    assert list(drafts.held) == [draft_id]
    assert "From One, longer" in drafts.read(draft_id).as_string()


BOLD = '<div dir="ltr">Which <b>hall</b>?</div>'


def test_formatting_is_named_and_only_a_change_to_the_words_removes_it(gmail, drafts, client):
    draft_id = drafts.put(_written(html=BOLD))
    opened = _opened(client, _source("dm1"))
    assert (opened["formatted"], opened["read_only"]) == (True, None)

    assert _confirm(client, _propose(client, "save_draft", opened, subject="Hall")).is_success
    kept = drafts.read(draft_id)
    assert kept["Subject"] == "Hall"
    assert "<b>hall</b>" in kept.get_body(("html",)).get_content()

    opened = _opened(client, _source("dm2"))
    assert _confirm(client, _propose(client, "save_draft", opened, body="Which\n\none?")).is_success
    assert "<b>" not in drafts.read(draft_id).get_body(("html",)).get_content()


@pytest.mark.parametrize(
    "markup",
    [
        '<div dir="ltr">Which hall?<br></div>',
        '<div dir="ltr"><p>See <a href="https://example.test/a">https://example.test/a</a></p></div>',
    ],
)
def test_what_gmail_adds_by_itself_is_not_called_formatting(gmail, drafts, client, markup):
    drafts.put(_written(html=markup))
    assert _opened(client, _source("dm1"))["formatted"] is False


def _with_a_picture() -> bytes:
    message = EmailMessage()
    message["To"], message["Subject"] = "ada@example.test", "Venue"
    message.set_content("Look")
    message.add_alternative('<p>Look <img src="cid:one"></p>', subtype="html")
    message.get_payload()[1].add_related(b"picture", "image", "png", cid="<one>")
    return message.as_bytes()


@pytest.mark.parametrize(
    ("raw", "why"),
    [
        (_with_a_picture(), "pictures"),
        (_written(files=[("big.pdf", b"x" * (3 * 1024 * 1024 + 1))]), "files"),
        (_written(files=[("run.exe", b"x")]), "files"),
        (_written("word " * 3000), "long"),
        (_written(From="Desk <desk@example.test>"), "sender"),
    ],
    ids=["pictures", "large file", "refused file", "long", "sender"],
)
def test_what_cannot_be_edited_safely_opens_read_only(gmail, drafts, client, raw, why):
    draft_id = drafts.put(raw)
    opened = _opened(client, _source("dm1"))
    assert (opened["read_only"], opened["to"]) == (why, "ada@example.test")
    assert attachment_staging().held_count() == 0
    refused = _propose(client, "save_draft", {**opened, "attachments": []}, body="Short")
    assert _code(refused) == (409, "GMAIL_DRAFT_READ_ONLY")
    assert _parsed(drafts.held[draft_id]["raw"]).as_bytes()
    assert list(drafts.held) == [draft_id]


def test_a_draft_from_the_owners_default_address_stays_writable(gmail, drafts, client, monkeypatch):
    others = drafts.answer
    usual = {"sendAsEmail": "Desk@example.test", "isDefault": True}
    monkeypatch.setattr(
        gmail,
        "_answer",
        lambda request, path: (
            ({"sendAs": [{"sendAsEmail": "b@example.test"}, usual]}, 200)
            if path == "/settings/sendAs"
            else others(request, path)
        ),
    )
    drafts.put(_written(From="Desk <desk@example.test>"))
    assert _opened(client, _source("dm1"))["read_only"] is None
    drafts.put(_written(From="Other <other@example.test>"))
    assert _opened(client, _source("dm2"))["read_only"] == "sender"


def _refusal(reason: str) -> dict[str, Any]:
    return {"error": {"errors": [{"reason": reason}]}}


@pytest.mark.parametrize(
    ("refused", "times", "opens"),
    [
        (({"error": {}}, 429), 2, True),
        (({"error": {}}, 503), 1, True),
        ((_refusal("userRateLimitExceeded"), 403), 1, True),
        (({"error": {}}, 429), 3, False),
        ((_refusal("insufficientPermissions"), 403), 1, False),
        (({"error": {}}, 400), 1, False),
    ],
)
def test_a_draft_opens_when_gmail_was_only_busy(
    gmail, drafts, client, monkeypatch, refused, times, opens
):
    monkeypatch.setattr("hushh_mcp.services.pod_mail_saved_drafts._WAITS", (0, 0))
    left, others = [refused] * times, gmail._answer
    monkeypatch.setattr(
        gmail,
        "_answer",
        lambda request, path: (
            left.pop() if left and path.startswith("/drafts") else others(request, path)
        ),
    )
    drafts.put(_written())
    assert (_open(client, _source("dm1")).status_code == 200) is opens
    assert not left


def test_an_unfinished_reply_is_saved_in_its_thread_and_opens_again(gmail, drafts, client):
    gmail.add(
        "t", _message("Ada <ada@example.test>", "Which hall?", Message_ID="<one@example.test>")
    )
    file = client.post(
        ATTACH, headers=SESSION, json={"name": "plan.pdf", "mime": "", "content": "cGxhbg=="}
    ).json()["attachment"]
    terms = {"to": "ada@example.test", "subject": "Re: Venue", "body": "Half a thought"}
    prepared = _propose(
        client, "save_draft", None, reply=_source("tm1"), attachments=_refs([file]), **terms
    )
    assert _confirm(client, prepared).status_code == 200

    ((draft_id, held),) = drafts.held.items()
    assert held["threadId"] == "t"
    assert drafts.read(draft_id)["In-Reply-To"] == "<one@example.test>"
    opened = _opened(client, _source("tm1"))
    assert {key: opened[key] for key in terms} == terms
    assert (opened["reply"], opened["answers"]) == (True, _source("tm1"))
    assert [item["name"] for item in opened["attachments"]] == ["plan.pdf"]


def test_a_new_draft_whose_answer_was_lost_is_not_made_twice(gmail, drafts, client):
    drafts.put(_written("Another draft"))
    drafts.lose = True
    # Nobody to send it to yet is no reason to lose it.
    prepared = _propose(client, "save_draft", None, body="Half a thought")
    assert _confirm(client, prepared).status_code >= 409
    drafts.lose = False
    tried = prepared.json()["content"]
    again = _propose(client, "save_draft", None, body="A whole thought", tried=tried)
    assert _confirm(client, again).status_code == 200
    assert len(drafts.held) == 2
    assert "A whole thought" in drafts.read("r-2").as_string()
    assert "Another draft" in drafts.read("r-1").as_string()


def _two_conversations(gmail) -> None:
    for thread in ("one", "two"):
        words = _message(
            "Ada <ada@example.test>", "Which hall?", Message_ID=f"<{thread}@example.test>"
        )
        gmail.add(thread, words)


SAME = {"to": "ada@example.test", "subject": "Re: Venue", "body": "The small one."}


def test_a_save_names_exactly_the_draft_it_made(gmail, drafts, client):
    _two_conversations(gmail)
    for message, draft_id in (("onem1", "r-1"), ("twom1", "r-2")):
        prepared = _propose(client, "save_draft", None, reply=_source(message), **SAME)
        answer = _confirm(client, prepared)
        assert answer.status_code == 200, answer.text
        named = answer.json()["result"]["saved"]
        terms = {"account": ACCOUNT, "connection": GRANT, **named}
        opened = client.post(OPEN, headers=SESSION, json=terms).json()
        assert {key: opened[key] for key in named} == named
        assert opened["answers"] == _source(message)
        assert named["source"] == _source(drafts.held[draft_id]["id"])


def test_a_lost_reply_never_takes_over_the_same_words_in_another_conversation(
    gmail, drafts, client
):
    _two_conversations(gmail)
    first = _propose(client, "save_draft", None, reply=_source("onem1"), **SAME)
    assert _confirm(client, first).status_code == 200
    # The second save never reached Gmail. The words are the same, so their digest is too.
    tried = _propose(client, "save_draft", None, reply=_source("twom1"), **SAME).json()["content"]
    again = _propose(client, "save_draft", None, reply=_source("twom1"), tried=tried, **SAME)
    assert _confirm(client, again).status_code == 200
    assert [held["threadId"] for held in drafts.held.values()] == ["one", "two"]
    assert drafts.read("r-1")["In-Reply-To"] == "<one@example.test>"
    # Tried once more, it is found in its own conversation and not made again.
    again = _propose(client, "save_draft", None, reply=_source("twom1"), tried=tried, **SAME)
    assert _confirm(client, again).status_code == 200
    # A new email with these words is not that reply either.
    fresh = _propose(client, "save_draft", None, tried=tried, **SAME)
    assert _confirm(client, fresh).status_code == 200
    assert len(drafts.held) == 3


def test_two_drafts_that_could_both_be_the_lost_one_are_left_alone(gmail, drafts, client):
    for _ in range(2):
        prepared = _propose(client, "save_draft", None, **SAME)
        assert _confirm(client, prepared).status_code == 200
    tried = prepared.json()["content"]
    again = _propose(client, "save_draft", None, tried=tried, **{**SAME, "body": "Longer."})
    assert _confirm(client, again).status_code == 200
    bodies = [drafts.read(key).get_content().strip() for key in drafts.held]
    assert bodies == ["The small one.", "The small one.", "Longer."]


def test_a_draft_that_was_deleted_or_sent_elsewhere_says_so(gmail, drafts, client):
    assert _code(_open(client, _source("dm9"))) == (409, "GMAIL_DRAFT_GONE")
    draft_id = drafts.put(_written())
    opened = _opened(client, _source("dm1"))
    del drafts.held[draft_id]
    assert _code(_propose(client, "save_draft", opened, body="x")) == (409, "GMAIL_DRAFT_GONE")
    assert drafts.held == {}


def test_a_message_is_never_taken_for_a_draft_handle(gmail, drafts, client):
    drafts.put(_written())
    opened = _opened(client, _source("dm1"))
    forged = {**opened, "draft": opened["source"]}
    assert _propose(client, "save_draft", forged, body="x").status_code in {409, 422}


def test_a_new_email_carries_the_reviewed_files_once(gmail, client):
    file = client.post(
        ATTACH, headers=SESSION, json={"name": "plan.pdf", "mime": "", "content": "cGxhbg=="}
    ).json()["attachment"]
    draft = {"to": "ada@example.test", "subject": "Venue", "body": "The plan."}
    body = {
        "action": "send_email",
        "mailbox": BOX,
        "draft": {**draft, "attachments": _refs([file])},
    }
    prepared = client.post(PROPOSE, headers=SESSION, json=body)
    assert prepared.status_code == 200, prepared.text
    assert prepared.json()["preview"]["attachments"] == [file]
    assert _confirm(client, prepared).status_code == 200
    assert _confirm(client, prepared).status_code == 409

    (sent,) = gmail.sent
    (part,) = _parsed(sent["raw"]).iter_attachments()
    assert (part.get_filename(), part.get_content()) == ("plan.pdf", b"plan")
    # Let go once sent, and a file that is gone is refused before Gmail is asked.
    assert _code(client.post(PROPOSE, headers=SESSION, json=body)) == (
        409,
        "GMAIL_ATTACHMENT_EXPIRED",
    )


def test_deleting_removes_that_one_draft_and_nothing_else(gmail, drafts, client):
    kept = _reply_in_thread(gmail, drafts)
    draft_id = drafts.put(_written("Another reply"), "t")
    opened = _opened(client, _source("dm2"))
    prepared = _propose_delete(client, opened)
    assert draft_id in drafts.held, "nothing is deleted before the owner confirms"

    answer = _confirm(client, prepared)
    assert answer.status_code == 200, answer.text
    assert answer.json()["result"]["status"] == "executed"
    assert list(drafts.held) == [kept]
    assert _confirm(client, prepared).status_code == 409
    assert drafts.deletes == 1
    assert not re.search(r"\b(r-\d+|dm\d+|dt\d+)\b", answer.text + prepared.text)


def test_a_draft_that_cannot_be_edited_here_can_still_be_deleted(gmail, drafts, client):
    drafts.put(_with_a_picture())
    opened = _opened(client, _source("dm1"))
    assert opened["read_only"] == "pictures"
    assert _confirm(client, _propose_delete(client, opened)).status_code == 200
    assert drafts.held == {}


def test_a_message_or_another_mailbox_is_never_deleted_as_a_draft(gmail, drafts, client):
    draft_id = drafts.put(_written())
    opened = _opened(client, _source("dm1"))
    assert _propose_delete(client, {**opened, "draft": opened["source"]}).status_code in {409, 422}
    other = {**BOX, "address": "someone@else.test"}
    assert _propose_delete(client, opened, mailbox=other).status_code in {409, 422}
    assert _propose_delete(client, opened, saved={}).status_code == 422
    assert _propose_delete(client, opened, draft={"body": "x"}).status_code == 422
    assert (drafts.deletes, list(drafts.held)) == (0, [draft_id])


def test_a_draft_changed_in_gmail_is_not_deleted(gmail, drafts, client):
    draft_id = drafts.put(_written())
    opened = _opened(client, _source("dm1"))
    prepared = _propose_delete(client, opened)
    drafts.put(_written("From Gmail"), draft_id=draft_id)
    assert _code(_confirm(client, prepared)) == (409, "GMAIL_DRAFT_CHANGED")
    assert _code(_propose_delete(client, opened)) == (409, "GMAIL_DRAFT_CHANGED")
    assert drafts.deletes == 0


@pytest.mark.parametrize("works", [True, False], ids=["deleted", "still there"])
def test_after_a_lost_delete_the_agent_looks_and_says_what_is_true(gmail, drafts, client, works):
    drafts.put(_written())
    opened = _opened(client, _source("dm1"))
    drafts.lose, drafts.delete_works = True, works
    answer = _confirm(client, _propose_delete(client, opened))
    if works:
        assert (answer.status_code, answer.json()["result"]["status"]) == (200, "executed")
    else:
        assert _code(answer) == (409, "GMAIL_DRAFT_NOT_DELETED")
    assert drafts.deletes == 1, "asked once, never repeated by itself"


def test_a_draft_opens_again_by_its_own_handle_after_it_changed(gmail, drafts, client):
    draft_id = drafts.put(_written())
    opened = _opened(client, _source("dm1"))
    drafts.put(_written("From Gmail"), draft_id=draft_id)
    terms = {"account": ACCOUNT, "connection": GRANT, "source": opened["source"]}
    again = client.post(OPEN, headers=SESSION, json={**terms, "draft": opened["draft"]})
    assert again.status_code == 200, again.text
    assert (again.json()["body"], again.json()["draft"]) == ("From Gmail", opened["draft"])
    assert again.json()["source"] == _source("dm2")
    forged = client.post(OPEN, headers=SESSION, json={**terms, "draft": opened["source"]})
    assert forged.status_code in {409, 422}


@pytest.mark.parametrize("action", ["save_draft", "send_email"])
def test_saving_and_sending_keep_the_names_of_the_people_on_a_draft(gmail, drafts, client, action):
    draft_id = drafts.put(
        _written(
            To='"Lovelace, Ada" <Ada@example.test>',
            Cc="Zoë Fox <zoe@example.test>, max@example.test",
        )
    )
    opened = _opened(client, _source("dm1"))
    assert opened["to"] == "ada@example.test"
    changed = {"body": "New words", "cc": "zoe@example.test, new@example.test"}
    assert _confirm(client, _propose(client, action, opened, **changed)).status_code == 200
    kept = drafts.read(draft_id) if action == "save_draft" else _parsed(gmail.sent[0]["raw"])
    assert [(a.display_name, a.addr_spec) for a in kept["To"].addresses] == [
        ("Lovelace, Ada", "ada@example.test")
    ]
    assert [(a.display_name, a.addr_spec) for a in kept["Cc"].addresses] == [
        ("Zoë Fox", "zoe@example.test"),
        ("", "new@example.test"),
    ]
