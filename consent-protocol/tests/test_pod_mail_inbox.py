"""The Inbox on the owner's own agent: pages of conversations, and changes that can be undone.

Everything runs through the real routes, the real sealed log and ``run_mail``. Only Gmail is
made up: a small mailbox that answers the same HTTP calls, so what is asserted is what Gmail
was asked and what the owner is told.
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
from dataclasses import replace
from typing import Any
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from api.routes.one import (
    pod_actions,
    pod_mail_followups,
    pod_session,
    pod_turn,
)
from hushh_mcp.services import pod_connector_credentials as credentials
from hushh_mcp.services.gmail_metadata_reader import CONVERSATION_PAGE_SIZE
from hushh_mcp.services.mail_source_identity import seal_source_id
from hushh_mcp.services.pod_session_authority import (
    LOCAL_TOKEN_PREFIX,
    SCOPE_PKM_READ,
    SCOPE_POD_ACT,
)
from tests import pod_connector_harness as h

SESSION = {"Authorization": "Bearer pod-session-fixture"}
KEY = b"k" * 32
ACCOUNT = "b" * 32
GRANT = "55555555-2222-4333-8444-555555555555"
INBOX = "/api/one/pod/gmail/followups/inbox"
CHANGE = "/api/one/pod/actions/gmail/mailbox"


class Gmail:
    """One made-up mailbox behind Gmail's own HTTP calls."""

    def __init__(self) -> None:
        self.threads: dict[str, list[dict[str, Any]]] = {}
        self.requests: list[httpx.Request] = []
        self.broken: dict[tuple[str, str], Any] = {}
        self.expired_pages = False
        self.total: Any = 2341
        self.unread: Any = 12
        self.sent: list[dict[str, Any]] = []
        self.own_labels: list[dict[str, Any]] = []

    def add(self, thread_id: str, *messages: dict[str, Any]) -> None:
        self.threads[thread_id] = [
            {
                "id": f"{thread_id}m{index}",
                "threadId": thread_id,
                "internalDate": str(1_765_000_000_000 + index * 1000),
                "labelIds": ["INBOX"],
                "snippet": f"Preview {index}",
                "payload": {
                    "mimeType": "text/plain",
                    "headers": [
                        {"name": "From", "value": f"Ada {index} <ada{index}@example.test>"},
                        {"name": "Subject", "value": f"Subject {index}"},
                    ],
                },
                **message,
            }
            for index, message in enumerate(messages or ({},), 1)
        ]

    def labels(self, thread_id: str) -> list[set[str]]:
        return [set(message["labelIds"]) for message in self.threads[thread_id]]

    def writes(self) -> list[str]:
        return [
            r.url.path.removeprefix("/gmail/v1/users/me")
            for r in self.requests
            if r.method == "POST"
        ]

    def lists(self) -> list[dict[str, list[str]]]:
        return [h.query(r) for r in self.requests if r.url.path.endswith("/me/threads")]

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        path = request.url.path.removeprefix("/gmail/v1/users/me")
        fault = self.broken.get((request.method, path))
        if isinstance(fault, Exception):
            raise fault
        if callable(fault):
            return fault(request)
        if isinstance(fault, int):
            return self._json({"error": {}}, fault)
        return self._json(*self._answer(request, path))

    @staticmethod
    def _json(payload: Any, status: int = 200) -> httpx.Response:
        return httpx.Response(status, stream=httpx.ByteStream(json.dumps(payload).encode()))

    def _answer(self, request: httpx.Request, path: str) -> tuple[Any, int]:
        asked = h.query(request)
        if path == "/profile":
            return {"emailAddress": "b@example.test", "historyId": "1"}, 200
        if re.fullmatch(r"/labels/(INBOX|SENT|DRAFT|STARRED|SPAM|TRASH|Label_\w+)", path):
            return {"threadsTotal": self.total, "threadsUnread": self.unread}, 200
        if path == "/messages/send":
            self.sent.append(h.body(request))
            return {"id": f"sent{len(self.sent)}", "threadId": self.sent[-1].get("threadId")}, 200
        if path == "/labels":
            names = ("INBOX", "STARRED", "TRASH", "SPAM")
            system = [{"id": n, "name": n, "type": "system"} for n in names]
            return {"labels": system + self.own_labels}, 200
        if path == "/messages":
            wanted = asked.get("labelIds")
            every = [m for messages in self.threads.values() for m in messages]
            found = [m for m in every if set(wanted or []) <= set(m["labelIds"])]
            start, size = int(asked.get("pageToken", ["0"])[0]), int(asked["maxResults"][0])
            more = {"nextPageToken": str(start + size)} if start + size < len(found) else {}
            rows = [{"id": m["id"], "threadId": m["threadId"]} for m in found[start : start + size]]
            return {"messages": rows, **more}, 200
        if path == "/messages/batchModify":
            change = h.body(request)
            for message in (m for messages in self.threads.values() for m in messages):
                if message["id"] in change["ids"]:
                    kept = set(message["labelIds"]) - set(change.get("removeLabelIds", []))
                    message["labelIds"] = sorted(kept | set(change.get("addLabelIds", [])))
            return {}, 200
        if path == "/threads":
            start = int(asked.get("pageToken", ["0"])[0])
            if start and self.expired_pages:
                return {"error": {"errors": [{"location": "pageToken"}]}}, 400
            size = int(asked["maxResults"][0])
            # Every asked label must be on one message, and the search leaves promotions out itself.
            wanted = set(asked.get("labelIds", []))
            if "-category:promotions" in asked.get("q", [""])[0]:
                kept = [
                    t
                    for t in self.threads
                    if not any("CATEGORY_PROMOTIONS" in m for m in self.labels(t))
                ]
            else:
                kept = list(self.threads)
            ids = [t for t in kept if any(wanted <= labels for labels in self.labels(t))]
            more = {"nextPageToken": str(start + size)} if start + size < len(ids) else {}
            return {"threads": [{"id": i} for i in ids[start : start + size]], **more}, 200
        kind, identity, verb = re.fullmatch(r"/(\w+)/(\w+)(?:/(\w+))?", path).groups()
        found = [
            m
            for messages in self.threads.values()
            for m in messages
            if identity in (m["id"], m["threadId"])
        ]
        if not found:
            return {"error": {}}, 404
        if request.method == "GET":
            return ({"id": identity, "messages": found} if kind == "threads" else found[0]), 200
        change = h.body(request) or {}
        if verb == "trash":
            change = {"addLabelIds": ["TRASH"], "removeLabelIds": ["INBOX", "SPAM"]}
        if verb == "untrash":
            change = {"removeLabelIds": ["TRASH"]}
        for message in found:
            kept = set(message["labelIds"]) - set(change.get("removeLabelIds", []))
            message["labelIds"] = sorted(kept | set(change.get("addLabelIds", [])))
        return {"id": identity}, 200


class _Session:
    def local_token(self, _claims: dict) -> str:
        return LOCAL_TOKEN_PREFIX + "fixture"

    def local_verifier(self, _claims: dict) -> Any:
        async def verify(_token: str, *, expected_scope: str) -> Any:
            from hushh_mcp.services.pod_consent_client import ConsentVerdict

            return ConsentVerdict(True, True, h.OWNER_UID, h.OWNER_HUSHH, expected_scope)

        return verify

    async def require_held(self) -> None:
        return None


def _login(**changes: Any) -> credentials.ConnectorCredential:
    login = h.credential(
        "gmail",
        h.SCOPES["gmail_manage"],
        account_id=ACCOUNT,
        subject="google-b",
        credential_id=GRANT,
    )
    return replace(login, account_email="b@example.test", **changes)


def _connect(login: credentials.ConnectorCredential) -> None:
    credentials.set_active_connector_credentials({f"gmail:{ACCOUNT}": login})


@pytest.fixture
def gmail(monkeypatch, tmp_path):
    h.install(monkeypatch, tmp_path, connectors={})
    _connect(_login())
    mailbox = Gmail()
    monkeypatch.setattr(h.FakeGoogle, "__call__", lambda _self, request: mailbox(request))
    monkeypatch.setattr(pod_turn, "pod_mode", lambda: True)
    monkeypatch.setattr(pod_turn, "pod_turn_enabled", lambda: True)
    monkeypatch.setattr(
        pod_session,
        "verified_session",
        lambda *_args, **_kwargs: (
            _Session(),
            {"role": "app", "scopes": [SCOPE_POD_ACT, SCOPE_PKM_READ], "user_id": h.OWNER_UID},
        ),
    )
    for module in (
        "hushh_mcp.services.byoc_key_custody",
        "hushh_mcp.services.pod_mail_followups",
    ):
        monkeypatch.setattr(f"{module}.resolve_pod_log_key", lambda: KEY)
    monkeypatch.setattr("hushh_mcp.services.gmail_metadata_reader._RETRY_DELAY_SECONDS", 0)
    yield mailbox
    h.uninstall()


@pytest.fixture
def client():
    app = FastAPI()
    app.include_router(pod_mail_followups.router)
    app.include_router(pod_actions.router)
    with TestClient(app, raise_server_exceptions=False) as opened:
        yield opened


def _source(message_id: str, lineage: str = GRANT) -> str:
    return seal_source_id(
        key=KEY, owner_user_id=h.OWNER_UID, account=lineage, message_id=message_id
    )


def _page(client, folder: str = "inbox", **terms: Any) -> httpx.Response:
    body = {"account": ACCOUNT, "connection": GRANT, "folder": folder, **terms}
    return client.post(INBOX, headers=SESSION, json=body)


def _prepare(client, action: str, *sources: str) -> httpx.Response:
    body = {"account": ACCOUNT, "connection": GRANT, "action": action, "sources": list(sources)}
    return client.post(CHANGE, headers=SESSION, json=body)


def _confirm(client, prepared: httpx.Response) -> httpx.Response:
    assert prepared.status_code == 200, prepared.text
    proposal = prepared.json()["proposal_id"]
    return client.post(f"/api/one/pod/actions/{proposal}/confirm", headers=SESSION)


def _change(client, action: str, *sources: str) -> dict[str, Any]:
    answer = _confirm(client, _prepare(client, action, *sources))
    assert answer.status_code == 200, answer.text
    return answer.json()["result"]


def test_a_page_is_fifty_conversations_from_exactly_one_listing(gmail, client):
    for index in range(CONVERSATION_PAGE_SIZE + 3):
        gmail.add(f"t{index}")

    first = _page(client)
    assert first.status_code == 200, first.text
    page = first.json()
    assert len(page["items"]) == 50 and page["total"] == 2341
    (listed,) = gmail.lists()
    assert listed["maxResults"] == ["50"] and listed["labelIds"] == ["INBOX"]
    assert listed["includeSpamTrash"] == ["false"]
    assert page["items"][0]["source"] == _source("t0m1")
    assert not re.search(r"\bt\d+(m\d)?\b", first.text), "Gmail's own ids never leave the agent"

    second = _page(client, cursor=page["next_cursor"]).json()
    assert [row["source"] for row in second["items"]] == [_source(f"t{i}m1") for i in (50, 51, 52)]
    assert second["next_cursor"] is None
    assert gmail.lists()[1]["pageToken"] == ["50"]


def test_a_first_screenful_and_the_rest_are_the_same_page_and_read_nothing_twice(gmail, client):
    for index in range(CONVERSATION_PAGE_SIZE + 3):
        gmail.add(f"t{index}")

    first = _page(client, limit=12).json()
    rest = _page(client, limit=38, cursor=first["next_cursor"]).json()
    assert [row["source"] for row in first["items"] + rest["items"]] == [
        _source(f"t{i}m1") for i in range(CONVERSATION_PAGE_SIZE)
    ]
    assert first["total"] == 2341
    assert [listed["maxResults"] for listed in gmail.lists()] == [["12"], ["38"]]
    after = _page(client, cursor=rest["next_cursor"]).json()
    assert [row["source"] for row in after["items"]] == [_source(f"t{i}m1") for i in (50, 51, 52)]
    for wrong in (0, 51):
        assert _page(client, limit=wrong).status_code == 422


def test_a_long_conversation_is_one_row_told_by_its_newest_message(gmail, client):
    gmail.add("long", {"labelIds": ["INBOX", "UNREAD"]}, {"labelIds": ["STARRED"]}, {}, {})
    (row,) = _page(client).json()["items"]
    assert row.pop("thread_ref")
    assert row == {
        "source": _source("longm4"),
        "subject": "Subject 4",
        "sender": "Ada 4",
        "sender_address": "ada4@example.test",
        "preview": "Preview 4",
        "received_at": "2025-12-06T05:46:44+00:00",
        "unread": True,
        "starred": True,
        "has_attachment": False,
        "message_count": 4,
        "inbox_source": _source("longm4"),
        "to": None,
        "draft": False,
    }


def _at(minute: int, *labels: str) -> dict[str, Any]:
    return {"internalDate": str(1_765_000_000_000 + minute * 60_000), "labelIds": list(labels)}


def test_the_inbox_tells_a_conversation_by_the_newest_message_that_is_in_it(gmail, client):
    gmail.add("first", _at(50, "INBOX"))
    gmail.add("answered", _at(40, "INBOX", "UNREAD"), _at(60, "SENT", "STARRED"))
    gmail.add("last", _at(30, "INBOX"))

    rows = _page(client).json()["items"]
    assert [row["source"] for row in rows] == [
        _source(identity) for identity in ("firstm1", "answeredm1", "lastm1")
    ]
    answered = rows[1]
    assert (answered["sender"], answered["preview"]) == ("Ada 1", "Preview 1")
    # The count and the marks are still those of the whole conversation, and so is a change.
    assert (answered["message_count"], answered["starred"], answered["unread"]) == (2, True, True)
    assert _change(client, "archive", answered["source"])["failed"] == []
    assert not any("INBOX" in labels for labels in gmail.labels("answered"))


def test_important_and_promotions_are_parts_of_the_inbox(gmail, client):
    gmail.add("plain", _at(50, "INBOX"))
    gmail.add("bill", _at(40, "INBOX", "IMPORTANT"), _at(60, "SENT"))
    gmail.add("sale", _at(30, "INBOX", "IMPORTANT", "CATEGORY_PROMOTIONS"))
    gmail.add("archived", _at(20, "IMPORTANT"))

    pages = {name: _page(client, name).json() for name in ("inbox", "important", "promotions")}
    assert {name: [row["source"] for row in page["items"]] for name, page in pages.items()} == {
        # Nothing is ever missing from the Inbox itself.
        "inbox": [_source("plainm1"), _source("billm1"), _source("salem1")],
        "important": [_source("billm1")],
        "promotions": [_source("salem1")],
    }
    assert [page["total"] for page in pages.values()] == [2341, None, None]
    assert [page["unread"] for page in pages.values()] == [12, None, None]
    assert [sorted(listed["labelIds"]) for listed in gmail.lists()] == [
        ["INBOX"],
        ["IMPORTANT", "INBOX"],
        ["CATEGORY_PROMOTIONS", "INBOX"],
    ]


@pytest.mark.parametrize("folder", ["important", "promotions"])
def test_a_mailbox_without_the_label_has_an_empty_section(gmail, client, folder):
    gmail.add("one")
    gmail.broken[("GET", "/threads")] = lambda _request: gmail._json(
        {"error": {"code": 400, "message": "Invalid label: IMPORTANT"}}, 400
    )
    page = _page(client, folder)
    assert (page.status_code, page.json()["items"]) == (200, [])
    # Any other refusal is still a failure, and so is one of the Inbox.
    gmail.broken[("GET", "/threads")] = 400
    assert _page(client, folder).status_code == 503


def test_receipts_are_a_search_of_all_mail_the_agent_words_itself(gmail, client):
    from hushh_mcp.services.gmail_metadata_reader import RECEIPTS_QUERY

    gmail.add("archived", _at(20, "IMPORTANT"))
    page = _page(client, "receipts").json()
    assert ([row["source"] for row in page["items"]], page["total"]) == ([_source("archivedm1")], None)  # fmt: skip
    (listed,) = gmail.lists()
    assert listed["q"] == [RECEIPTS_QUERY] and "labelIds" not in listed


def test_sent_and_drafts_are_told_by_what_the_owner_wrote(gmail, client):
    to = {
        "payload": {
            "mimeType": "text/plain",
            "headers": [{"name": "To", "value": "Bo <bo@x.test>"}],
        }
    }
    gmail.add("asked", {**_at(10, "SENT"), **to}, _at(20, "INBOX"))
    gmail.add("reply", _at(30, "INBOX"), {**_at(40, "DRAFT"), **to})

    (sent,) = _page(client, "sent").json()["items"]
    assert (sent["source"], sent["to"], sent["draft"]) == (_source("askedm1"), "Bo", False)
    draft = _page(client, "all", query="in:drafts").json()["items"][0]
    assert (draft["source"], draft["to"], draft["draft"]) == (_source("replym2"), "Bo", True)


@pytest.mark.parametrize(
    ("folder", "query", "label"),
    [
        ("sent", "", "SENT"),
        ("all", "in:drafts", "DRAFT"),
        ("all", "is:starred", "STARRED"),
        ("all", "in:spam", "SPAM"),
        ("all", "in:trash", "TRASH"),
    ],
)
def test_a_whole_label_has_a_total_asked_for_once(gmail, client, folder, query, label):
    for index in range(3):
        # The newest message is not in the label, so the row is told by the one that is.
        gmail.add(f"t{index}", _at(10 + index, label), _at(40, "INBOX"))

    def asked():
        return [r for r in gmail.requests if r.url.path.endswith(f"/labels/{label}")]

    first = _page(client, folder, query=query, limit=2).json()
    assert (first["total"], first["unread"]) == (2341, None)
    assert first["items"][0]["source"] == _source("t1m1")
    after = _page(client, folder, query=query, limit=2, cursor=first["next_cursor"]).json()
    assert after["total"] is None and len(asked()) == 1
    narrowed = _page(client, folder, query=query, filters={"unread": True}).json()
    assert narrowed["total"] is None and len(asked()) == 1


def test_an_own_label_lists_its_mail_and_nothing_else_can_be_named(gmail, client):
    gmail.add("trip", _at(10, "Label_7"), _at(20, "INBOX"))
    gmail.add("other", _at(30, "INBOX"))
    page = _page(client, "label", label="Label_7", filters={"unread": True}).json()
    assert [row["source"] for row in page["items"]] == [_source("tripm2")]
    (listed,) = gmail.lists()
    assert listed["labelIds"] == ["Label_7"] and listed["q"] == ["is:unread"]
    assert _page(client, "label", label="Label_7").json()["total"] == 2341
    asked = len(gmail.requests)
    for folder, terms in (
        ("label", {}),
        ("label", {"label": "TRASH"}),
        ("label", {"label": "Label_7 in:trash"}),
        ("inbox", {"label": "Label_7"}),
    ):
        assert _page(client, folder, **terms).status_code == 422
    assert len(gmail.requests) == asked


def test_a_position_in_one_label_never_opens_in_another(gmail, client):
    for index in range(51):
        gmail.add(f"t{index}", _at(index, "Label_1", "Label_2"))
    cursor = _page(client, "label", label="Label_1").json()["next_cursor"]
    refused = _page(client, "label", label="Label_2", cursor=cursor)
    assert refused.json()["detail"]["code"] == "MAIL_PAGE_TOKEN_EXPIRED"


def _menu(client) -> dict[str, Any]:
    body = {"account": ACCOUNT, "connection": GRANT, "mail_menu": True}
    path = INBOX.replace("inbox", "account")
    return client.post(path, headers=SESSION, json=body).json()["menu"]


def test_the_menu_counts_receipts_to_five_hundred_and_names_the_owners_labels(gmail, client):
    gmail.own_labels = [
        {"id": "Label_2", "name": "Trips", "type": "user"},
        {"id": "Label_1", "name": "bills", "type": "user"},
        {"id": "Label_3", "name": "Old", "type": "user", "labelListVisibility": "labelHide"},
    ]
    for index in range(500):
        gmail.add(f"t{index}")
    gmail.broken[("GET", "/labels/Label_2")] = 500
    menu = _menu(client)
    assert menu["receipts"] == {"count": 500, "more": False}
    assert menu["labels"] == [
        {"id": "Label_1", "name": "bills", "count": 2341},
        {"id": "Label_2", "name": "Trips", "count": None},
    ]
    gmail.add("one-more")
    assert _menu(client)["receipts"] == {"count": 500, "more": True}
    gmail.broken[("GET", "/threads")] = 500
    assert _menu(client)["receipts"] is None


def test_a_choice_names_up_to_five_hundred_conversations_without_reading_them(gmail, client):
    gmail.add("long", _at(9, "INBOX"), _at(8, "INBOX", "UNREAD"))
    gmail.add("sent", _at(7, "SENT"))
    for index in range(500):
        gmail.add(f"t{index}")
    choice = _page(client, choose=True).json()
    assert choice["more"] is True and len(choice["items"]) == 500
    assert choice["items"][0]["source"] == _source("longm1") and choice["items"][0]["unread"]
    assert [row["unread"] for row in choice["items"][1:3]] == [False, False]
    assert len({row["thread_ref"] for row in choice["items"]}) == 500
    asked = {r.url.path.rsplit("/", 1)[-1] for r in gmail.requests if r.method == "GET"}
    assert asked == {"messages"}
    # The same names a change takes.
    assert _change(client, "mark_read", choice["items"][0]["source"])["failed"] == []


def test_a_draft_says_when_it_is_to_the_same_people(gmail, client):
    def draft(to: str) -> dict[str, Any]:
        headers = [{"name": "To", "value": to}, {"name": "Subject", "value": "Hello"}]
        return {"labelIds": ["DRAFT"], "payload": {"mimeType": "text/plain", "headers": headers}}

    gmail.add("a", draft("Maya <maya@example.com>, Lee <lee@example.com>"))
    gmail.add("b", draft("lee@example.com, MAYA@example.com"))
    gmail.add("c", draft("Maya <maya@example.com>, Sam <sam@example.com>"))
    rows = _page(client, "all", query="in:drafts").json()["items"]
    first, second, third = (row["recipients"] for row in rows)
    assert first == second != third


def test_a_search_is_told_by_the_newest_message_and_ordered_by_the_time_shown(gmail, client):
    gmail.add("older", _at(20, "INBOX"))
    gmail.add("answered", _at(10, "INBOX"), _at(60, "SENT"))
    gmail.add("archived", _at(30, "IMPORTANT"))

    rows = _page(client, "all", query="ada").json()["items"]
    assert [row["source"] for row in rows] == [
        _source(identity) for identity in ("answeredm2", "archivedm1", "olderm1")
    ]
    # A snooze made here is about the message the Inbox shows, so both lists agree on it.
    assert [row["inbox_source"] for row in rows] == [
        _source("answeredm1"),
        None,
        _source("olderm1"),
    ]


def test_an_unsent_draft_or_a_trashed_reply_never_speaks_for_the_conversation(gmail, client):
    gmail.add("mixed", {}, {"labelIds": ["TRASH", "UNREAD"]}, {"labelIds": ["DRAFT"]})
    (row,) = _page(client).json()["items"]
    assert (row["source"], row["unread"], row["message_count"]) == (_source("mixedm1"), False, 1)


def test_a_file_counts_as_an_attachment_and_a_picture_in_the_text_does_not(gmail, client):
    def parts(kind: str, mime: str, name: str) -> dict[str, Any]:
        child = {"mimeType": mime, "filename": name}
        return {"payload": {"mimeType": kind, "headers": [], "parts": [child]}}

    gmail.add("file", parts("multipart/mixed", "application/pdf", "plan.pdf"), {})
    gmail.add("logo", parts("multipart/related", "image/png", "logo.png"))
    rows = _page(client).json()["items"]
    assert [row["has_attachment"] for row in rows] == [True, False]


@pytest.mark.parametrize("fault", [404, 500, httpx.ReadTimeout("slow")])
def test_one_unreadable_conversation_does_not_cost_the_page(gmail, client, fault):
    gmail.add("good")
    gmail.add("bad")
    gmail.broken[("GET", "/threads/bad")] = fault
    page = _page(client)
    assert page.status_code == 200, page.text
    assert [row["source"] for row in page.json()["items"]] == [_source("goodm1")]


def test_a_page_where_nothing_could_be_read_is_a_failure_not_an_empty_inbox(gmail, client):
    gmail.add("bad")
    gmail.broken[("GET", "/threads/bad")] = 500
    assert _page(client).status_code == 503


def test_a_revoked_login_fails_the_page(gmail, client):
    gmail.add("good")
    gmail.add("bad")
    gmail.broken[("GET", "/threads/bad")] = 401
    page = _page(client)
    assert (page.status_code, page.json()["detail"]["code"]) == (409, "MAIL_RECONNECT_REQUIRED")


@pytest.mark.parametrize(
    ("query", "everywhere"),
    [
        ("from:ada", "false"),
        ("from:ada -in:trash", "false"),
        ("plain-in:trash", "false"),
        ("in:trash from:ada", "true"),
        ("In:Spam", "true"),
        ("(in:anywhere ada)", "true"),
    ],
)
def test_spam_and_trash_are_searched_only_when_asked_for(gmail, client, query, everywhere):
    gmail.add("one")
    page = _page(client, "all", query=query).json()
    (listed,) = gmail.lists()
    assert listed["q"] == [query] and "labelIds" not in listed
    assert listed["includeSpamTrash"] == [everywhere]
    assert page["total"] is None, "Gmail only guesses how many a search found"


@pytest.mark.parametrize(
    ("folder", "query", "filters", "asked"),
    [
        ("sent", "", {"newer_than_days": 7}, "newer_than:7d"),
        ("sent", "", {"has_attachment": True, "to": "Bo Li"}, 'has:attachment to:"Bo Li"'),
        ("sent", "", {"to": " bo@x.test "}, 'to:"bo@x.test"'),
        ("sent", "", {"to": ["bo@x.test", "bo@y.test"]}, '{to:"bo@x.test" to:"bo@y.test"}'),
        ("sent", "", {"to": ["bo@x.test"]}, 'to:"bo@x.test"'),
        ("all", "in:drafts", {"has_attachment": True}, "has:attachment in:drafts"),
        ("all", "plan OR lease", {"unread": True}, "is:unread plan OR lease"),
        ("all", "", {"from": "me"}, "from:me -in:drafts"),
        # What looks like search words stays the name of a person.
        ("sent", "", {"to": "x OR in:trash (is:spam)"}, 'to:"x OR in:trash (is:spam)"'),
        ("sent", "", {}, None),
    ],
)
def test_filters_are_put_into_gmails_words_here(gmail, client, folder, query, filters, asked):
    gmail.add("one", _at(10, "SENT"))
    page = _page(client, folder, query=query, filters=filters)
    assert page.status_code == 200, page.text
    (listed,) = gmail.lists()
    assert listed.get("q", [None]) == [asked]
    assert listed["includeSpamTrash"] == ["false"]
    assert (page.json()["total"] is None) is bool(asked)


@pytest.mark.parametrize(
    "filters",
    [
        {"to": 'bo" OR in:trash'},
        {"to": "bo\\"},
        {"from": "bo\nli"},
        {"from": " "},
        {"to": []},
        {"to": ["bo@x.test", 'bo" OR in:trash']},
        {"to": [f"bo{index}@x.test" for index in range(6)]},
        {"from": "()"},
        {"to": "b" * 161},
        {"newer_than_days": 8},
        {"newer_than_days": "7d OR in:trash"},
        {"has_attachment": "yes"},
        {"q": "in:trash"},
    ],
)
def test_a_filter_that_is_not_one_is_refused_before_gmail_is_asked(gmail, client, filters):
    page = _page(client, "sent", filters=filters)
    assert (page.status_code, page.json()["detail"]["code"]) == (422, "INVALID_MAIL_REQUEST")
    assert gmail.lists() == []


def test_the_attachment_filter_shows_only_rows_with_a_file_in_full_pages(gmail, client):
    def carrying(kind: str, mime: str, name: str) -> dict[str, Any]:
        child = {"mimeType": mime, "filename": name}
        return {"payload": {"mimeType": kind, "headers": [], "parts": [child]}}

    # Gmail finds both kinds. Every third one only has a logo inside its text.
    for index in range(30):
        logo = index % 3 == 0
        gmail.add(
            f"t{index}",
            carrying("multipart/related", "image/png", "logo.png")
            if logo
            else carrying("multipart/mixed", "application/pdf", "plan.pdf"),
        )
    asked = {"filters": {"has_attachment": True}, "limit": 10}
    first = _page(client, "all", **asked).json()
    second = _page(client, "all", cursor=first["next_cursor"], **asked).json()
    rows = first["items"] + second["items"]
    assert all(row["has_attachment"] for row in rows)
    assert len(first["items"]) == 10
    assert second["next_cursor"] is None
    # Nothing is missed or listed twice between the pages.
    assert sorted(row["source"] for row in rows) == sorted(
        _source(f"t{index}m1") for index in range(30) if index % 3
    )


def test_the_attachment_filter_keeps_what_it_read_when_the_refill_fails(gmail, client):
    file = {"mimeType": "application/pdf", "filename": "plan.pdf"}
    gmail.add("logo")
    gmail.add("file", {"payload": {"mimeType": "multipart/mixed", "headers": [], "parts": [file]}})
    gmail.add("later")
    answer = gmail._answer

    def once(request, path):
        if path == "/threads" and "pageToken" in h.query(request):
            return {"error": {}}, 404
        return answer(request, path)

    gmail._answer = once
    page = _page(client, "all", filters={"has_attachment": True}, limit=2).json()
    assert [row["source"] for row in page["items"]] == [_source("filem1")]
    assert page["next_cursor"]


def test_a_filtered_list_has_its_own_pages(gmail, client):
    for index in range(CONVERSATION_PAGE_SIZE + 1):
        gmail.add(f"t{index}", _at(index, "SENT"))
    week = {"newer_than_days": 7}
    cursor = _page(client, "sent", filters=week).json()["next_cursor"]
    second = _page(client, "sent", filters=week, cursor=cursor)
    assert (second.status_code, len(second.json()["items"])) == (200, 1)
    for other in ({}, {"newer_than_days": 30}):
        assert _page(client, "sent", filters=other, cursor=cursor).status_code == 409


def test_a_position_works_only_for_the_list_it_came_from(gmail, client):
    for index in range(CONVERSATION_PAGE_SIZE + 1):
        gmail.add(f"t{index}")
    cursor = _page(client, "all", query="from:ada").json()["next_cursor"]
    others = [
        _page(client, "all", query="from:bo", cursor=cursor),
        _page(client, "inbox", query="from:ada", cursor=cursor),
        _page(client, "all", query="from:ada", cursor=cursor[:-4] + "AAAA"),
    ]
    _connect(_login(gmail_mailbox_lineage="another-mailbox"))
    others.append(_page(client, "all", query="from:ada", cursor=cursor))
    for refused in others:
        assert (refused.status_code, refused.json()["detail"]["code"]) == (
            409,
            "MAIL_PAGE_TOKEN_EXPIRED",
        )
    assert len(gmail.lists()) == 1


def test_an_expired_gmail_position_says_so(gmail, client):
    for index in range(CONVERSATION_PAGE_SIZE + 1):
        gmail.add(f"t{index}")
    cursor = _page(client).json()["next_cursor"]
    gmail.expired_pages = True
    page = _page(client, cursor=cursor)
    assert (page.status_code, page.json()["detail"]["code"]) == (409, "MAIL_PAGE_TOKEN_EXPIRED")


def test_search_words_and_mail_never_reach_the_logs(gmail, client, caplog):
    caplog.set_level(logging.DEBUG)
    gmail.add("good", {"snippet": "secret preview"})
    gmail.add("bad")
    gmail.broken[("GET", "/threads/bad")] = 500
    _page(client, "all", query="secretword", filters={"from": "secretperson"})
    _page(client, "all", filters={"from": 'secret"person'})
    _change(client, "archive", _source("goodm1"))
    ours = " ".join(r.getMessage() for r in caplog.records if not r.name.startswith("httpx"))
    assert "left_out" in ours
    assert not re.search(r"secret|Ada|goodm1|Subject", ours)


@pytest.mark.parametrize(
    ("action", "undo", "before", "after"),
    [
        ("archive", "unarchive", [{"INBOX"}, {"INBOX"}], [set(), set()]),
        # The owner's own reply was never in the Inbox, and mail archived long ago stays archived.
        ("archive", "unarchive", [{"INBOX"}, {"SENT"}], [set(), {"SENT"}]),
        ("trash", "untrash", [{"INBOX"}, {"SENT"}], [{"TRASH"}, {"SENT", "TRASH"}]),
        ("archive", "unarchive", [set(), {"SENT"}], [set(), {"SENT"}]),
        ("star", "unstar", [set(), set()], [set(), {"STARRED"}]),
        ("mark_read", "mark_unread", [{"UNREAD"}, {"UNREAD"}], [set(), set()]),
        ("trash", "untrash", [{"INBOX"}, {"INBOX"}], [{"TRASH"}, {"TRASH"}]),
        ("trash", "untrash", [set(), set()], [{"TRASH"}, {"TRASH"}]),
    ],
)
def test_every_change_reaches_the_whole_conversation_and_can_be_undone(
    gmail, client, action, undo, before, after
):
    gmail.add("t", *({"labelIds": sorted(labels)} for labels in before))
    source = _source("tm2")
    assert _change(client, action, source) == {
        "status": "executed",
        "action": action,
        "done": [source],
        "failed": [],
        "unknown": [],
    }
    assert gmail.labels("t") == after
    assert _change(client, undo, source)["done"] == [source]
    assert gmail.labels("t") == before


@pytest.mark.parametrize("action", ["archive", "trash"])
def test_doing_it_twice_can_still_be_undone(gmail, client, action):
    gmail.add("t", {"labelIds": ["INBOX"]})
    source = _source("tm1")
    _change(client, action, source)
    _change(client, action, source)
    _change(client, f"un{action}", source)
    assert "INBOX" in gmail.labels("t")[0]


def test_unstar_clears_a_star_on_an_older_message(gmail, client):
    gmail.add("t", {"labelIds": ["STARRED"]}, {})
    _change(client, "unstar", _source("tm2"))
    assert gmail.labels("t") == [set(), {"INBOX"}]


def test_a_change_waits_for_one_confirmation_and_never_runs_twice(gmail, client):
    gmail.add("t")
    prepared = _prepare(client, "trash", _source("tm1"))
    assert gmail.writes() == []
    assert _confirm(client, prepared).status_code == 200
    again = _confirm(client, prepared)
    assert (again.status_code, again.json()["detail"]["code"]) == (
        409,
        "GMAIL_MAILBOX_PROPOSAL_UNAVAILABLE",
    )
    assert gmail.writes() == ["/threads/t/trash"]


def test_a_partial_failure_names_what_changed_and_what_did_not(gmail, client):
    for name in ("done", "gone", "refused"):
        gmail.add(name)
    del gmail.threads["gone"]
    gmail.broken[("POST", "/threads/refused/modify")] = 404
    result = _change(client, "archive", *(_source(f"{n}m1") for n in ("done", "gone", "refused")))
    assert result["done"] == [_source("donem1")]
    assert sorted(result["failed"]) == sorted([_source("gonem1"), _source("refusedm1")])
    assert result["status"] == "executed" and result["unknown"] == []


def test_conversations_that_are_all_gone_need_no_confirmation(gmail, client):
    prepared = _prepare(client, "archive", _source("gonem1"))
    assert prepared.json() == {"status": "no_match", "action": "archive"}


@pytest.mark.parametrize("fault", [500, httpx.ReadTimeout("lost"), httpx.ReadError("lost")])
def test_a_lost_answer_is_unknown_and_never_sent_again(gmail, client, fault):
    gmail.add("sure")
    gmail.add("lost")
    gmail.broken[("POST", "/threads/lost/modify")] = fault
    prepared = _prepare(client, "archive", _source("surem1"), _source("lostm1"))
    result = _confirm(client, prepared).json()["result"]
    assert result["status"] == "outcome_unknown"
    assert (result["done"], result["unknown"]) == ([_source("surem1")], [_source("lostm1")])
    assert _confirm(client, prepared).status_code == 409
    assert sorted(gmail.writes()) == ["/threads/lost/modify", "/threads/sure/modify"]


def test_recovered_but_not_put_back_in_the_inbox_is_unknown(gmail, client):
    gmail.add("t")
    _change(client, "trash", _source("tm1"))
    gmail.broken[("POST", "/messages/batchModify")] = 404
    assert _change(client, "untrash", _source("tm1"))["status"] == "outcome_unknown"


def test_a_connection_that_never_opened_changed_nothing(gmail, client):
    gmail.add("t")
    gmail.broken[("POST", "/threads/t/modify")] = httpx.ConnectError("offline")
    result = _change(client, "archive", _source("tm1"))
    assert (result["status"], result["failed"]) == ("executed", [_source("tm1")])


@pytest.mark.parametrize("when", ["before", "refused_by_gmail"])
def test_missing_permission_to_change_mail_is_named(gmail, client, when):
    gmail.add("t")
    if when == "before":
        _connect(_login(granted_scopes=("openid", "email", *h.SCOPES["gmail"])))
        answer = _prepare(client, "archive", _source("tm1"))
    else:
        gmail.broken[("POST", "/threads/t/modify")] = 403
        answer = _confirm(client, _prepare(client, "archive", _source("tm1")))
    assert (answer.status_code, answer.json()["detail"]["code"]) == (
        403,
        "GMAIL_MODIFY_PERMISSION_REQUIRED",
    )
    assert gmail.labels("t") == [{"INBOX"}]


def test_a_busy_gmail_is_not_taken_for_missing_permission(gmail, client):
    gmail.add("t")
    busy = {"error": {"errors": [{"reason": "rateLimitExceeded"}]}}
    gmail.broken[("POST", "/threads/t/modify")] = lambda request: httpx.Response(403, json=busy)
    result = _change(client, "archive", _source("tm1"))
    assert (result["status"], result["failed"]) == ("executed", [_source("tm1")])


def test_a_source_from_another_mailbox_is_refused(gmail, client):
    gmail.add("t")
    refused = _prepare(client, "archive", _source("tm1"), _source("tm1", "another-mailbox"))
    assert (refused.status_code, refused.json()["detail"]["code"]) == (409, "MAIL_ACCOUNT_CHANGED")
    assert gmail.requests == []


@pytest.mark.parametrize(
    ("changes", "code"),
    [
        ({"credential_id": "66666666-2222-4333-8444-555555555555"}, "CONNECTION_CHANGED"),
        ({"account_subject": "google-c"}, "CONNECTION_CHANGED"),
        ({"gmail_mailbox_lineage": "another-mailbox"}, "CONNECTION_CHANGED"),
        ({"status": credentials.STATUS_NEEDS_REAUTH}, "CONNECTION_CHANGED"),
    ],
)
def test_an_account_changed_before_the_confirmation_changes_nothing(gmail, client, changes, code):
    gmail.add("t")
    prepared = _prepare(client, "trash", _source("tm1"))
    _connect(replace(_login(), **changes))
    refused = _confirm(client, prepared)
    assert (refused.status_code, refused.json()["detail"]["code"]) == (409, "GMAIL_MAILBOX_" + code)
    _connect(_login())
    assert _confirm(client, prepared).status_code == 409, "a refused change is used up"
    assert gmail.writes() == []


def test_a_login_revoked_while_the_token_is_fetched_changes_nothing(gmail, client, monkeypatch):
    from hushh_mcp.services.pod_gmail_local import PodGmailConnection

    gmail.add("t")
    prepared = _prepare(client, "archive", _source("tm1"))

    async def token(*_args: Any, **_kwargs: Any) -> str:
        _connect(_login(status=credentials.STATUS_NEEDS_REAUTH))
        return "late"

    monkeypatch.setattr(PodGmailConnection, "get_modify_access_token", token)
    assert _confirm(client, prepared).status_code == 409
    assert gmail.writes() == []


def test_google_out_of_reach_does_not_ask_for_permission_again(gmail, client, monkeypatch):
    from hushh_mcp.services import pod_connector_tokens

    gmail.add("t")
    prepared = _prepare(client, "archive", _source("tm1"))
    pod_connector_tokens._SOURCE.refuse["gmail"] = pod_connector_tokens.PROVIDER_UNREACHABLE
    refused = _confirm(client, prepared)
    assert refused.json()["detail"]["code"] == "GMAIL_MAILBOX_NOT_STARTED"
    assert gmail.writes() == []


def test_fifty_conversations_change_in_one_request_and_fifty_one_do_not(gmail, client):
    for index in range(51):
        gmail.add(f"t{index}")
    sources = [_source(f"t{index}m1") for index in range(51)]
    assert _prepare(client, "archive", *sources).status_code == 422
    assert _change(client, "archive", *sources[:50])["done"] == sources[:50]


def test_the_page_and_the_change_open_only_for_the_owners_session(gmail, client, monkeypatch):
    monkeypatch.setattr(
        "hushh_mcp.services.pod_consent_client.verify_consent", AsyncMock(return_value=None)
    )
    for path in (INBOX, CHANGE):
        refused = client.post(path, headers={"X-Consent-Token": "hub-consent"}, json={})
        assert refused.status_code in {401, 403}
    assert gmail.requests == []


async def _ask_one(client, action: str, context: Any = None, **terms: Any) -> dict[str, Any]:
    """One prepares the change in chat, and the owner confirms the card."""
    from hushh_mcp.agents.email.mailbox_tools import propose_gmail_mailbox_change

    context = context or h.tool_context()
    context.state["hussh:mail_read_offer"] = terms.pop("offer", None)
    answer = await propose_gmail_mailbox_change(context, action=action, **terms)
    card = context.state.get("hussh:pending_directive:gmail_mailbox")
    if card is None:
        return answer
    proposal = card["payload"]["proposalId"]
    confirmed = client.post(f"/api/one/pod/actions/{proposal}/confirm", headers=SESSION)
    assert confirmed.status_code == 200, confirmed.text
    return confirmed.json()["result"]


@pytest.mark.parametrize(
    ("action", "undo", "before", "after"),
    [
        ("archive", "unarchive", {"INBOX"}, set()),
        ("star", "unstar", {"INBOX"}, {"INBOX", "STARRED"}),
        ("mark_read", "mark_unread", {"INBOX", "UNREAD"}, {"INBOX"}),
    ],
)
async def test_one_can_make_and_undo_the_same_changes_in_chat(
    gmail, client, action, undo, before, after
):
    credentials.set_active_connector_credentials({"gmail": _login(account_id="")})
    gmail.add("t", {"labelIds": sorted(before)})
    assert (await _ask_one(client, action, query="from:ada"))["status"] == "executed"
    assert gmail.labels("t") == [after]
    undone = await _ask_one(client, undo, query="from:ada", mailbox="anywhere")
    assert undone["status"] == "executed"
    assert gmail.labels("t") == [before]


@pytest.mark.parametrize("action", ["archive", "trash", "mark_read", "star", "spam"])
async def test_undo_in_chat_puts_back_exactly_what_changed(gmail, client, action):
    credentials.set_active_connector_credentials({"gmail": _login(account_id="")})
    before = [
        {"INBOX", "UNREAD"},
        {"INBOX", "STARRED"},
        {"IMPORTANT"},  # Already out of the Inbox and read, so Undo must leave it that way.
    ]
    gmail.add("t", *({"labelIds": sorted(labels)} for labels in before))
    label = "add_label" if action == "spam" else action
    terms = {"label": "Spam"} if action == "spam" else {}
    done = await _ask_one(client, label, query="from:ada", **terms)
    assert done["status"] == "executed"
    assert gmail.labels("t") != before

    path = f"/api/one/pod/actions/{done['undo']['proposal_id']}/confirm"
    undone = client.post(path, headers=SESSION)
    assert undone.status_code == 200, undone.text
    assert undone.json()["result"]["status"] == "executed"
    assert "undo" not in undone.json()["result"]
    assert gmail.labels("t") == before
    assert client.post(path, headers=SESSION).status_code == 409, "Undo works once"


def test_undoing_trashed_spam_puts_it_back_in_spam():
    from hushh_mcp.services.pod_gmail_mailbox import undo_steps

    before = {"a": ["SPAM"], "b": ["INBOX", "UNREAD"], "c": []}
    assert undo_steps("trash", None, ["a", "b", "c"], before) == [
        {"ids": ["b"], "add": ["INBOX"], "remove": []},
        {"ids": ["a"], "add": ["SPAM"], "remove": []},
    ]


async def test_a_clean_up_leaves_out_what_still_matters(gmail, client):
    from hushh_mcp.services import pod_mail_saved_findings as findings

    held = _login(account_id="")
    credentials.set_active_connector_credentials({"gmail": held})
    for thread in ("open", "a", "b", "c"):
        gmail.add(thread)
    store = findings.state.resolve_store(h.OWNER_UID, require_durable=True)
    ledger = await findings._ledger(h.OWNER_UID, held)
    ledger.put("open", "s", 1, [{"id": "card", "title": "Sign it"}], [])
    ledger.put("a", "s", 1, [], [])
    await store.save(ledger)
    assert (await _ask_one(client, "archive", limit=2))["count"] == 2
    asked = [h.query(r) for r in gmail.requests if r.url.path.endswith("/me/messages")]
    assert "-is:starred -is:important" in asked[0]["q"][0]
    assert [gmail.labels(t) for t in ("open", "a", "b", "c")] == [
        [{"INBOX"}],
        [set()],
        [set()],
        [{"INBOX"}],
    ]
    # The newest emails, when the owner asks for those in words, are still the newest emails.
    assert (await _ask_one(client, "archive", limit=1, newest=True))["count"] == 1
    assert gmail.labels("open") == [set()]


@pytest.mark.parametrize("limit", [-1, 0, 26, "26", 26.0, 5.0, True, None])
async def test_a_clean_up_checks_how_many_before_it_reads(gmail, client, limit):
    """Review of PR 12587: a limit of -1 put two of three emails up for confirmation."""
    from hushh_mcp.services import gmail_mailbox_actions as actions
    from hushh_mcp.services.gmail_metadata_reader import GmailMetadataError

    credentials.set_active_connector_credentials({"gmail": _login(account_id="")})
    for thread in ("a", "b", "c"):
        gmail.add(thread)
    for action in ("archive", "trash"):
        asked = await _ask_one(client, action, limit=limit)
        assert asked["status"] == "invalid_argument" and "1 and 25" in asked["message"]
        with pytest.raises(GmailMetadataError, match="invalid_argument"):
            await actions.get_gmail_mailbox_actions().propose(
                user_id=h.OWNER_UID,
                action=action,
                query="",
                mailbox="inbox",
                limit=limit,
                label="",
                require_access=AsyncMock(),
                spare=True,
            )
    assert not [r for r in gmail.requests if r.url.path.endswith("/me/messages")]


def _followup(message_id: str, thread: str | None, **changes: Any) -> dict[str, Any]:
    return {
        "connection": GRANT,
        "source": _source(message_id),
        "quotes": [["Please sign it", ""]],
        "title": "Sign it",
        "person": "Ada",
        "owed": True,
        "holds": False,
        **({"thread": _source(thread)} if thread else {}),
        **changes,
    }


@pytest.mark.parametrize("action", ["trash", "archive"])
@pytest.mark.parametrize(
    ("sent", "left", "known"),
    [
        ("new app", 1, True),
        ("another mailbox", 3, True),
        # The one this app could not send may be about any email here.
        ("new app with more", 1, False),
        ("another mailbox with more", 3, False),
        ("older app", 2, False),
        # It sent every follow-up it has, and none of them is in this mailbox.
        ("older app, another mailbox", 3, True),
        ("older app, another mailbox, as many as fit", 3, False),
        ("nothing", 3, False),
    ],
)
async def test_a_clean_up_leaves_out_the_owners_own_follow_ups(
    gmail, client, action, sent, left, known
):
    """Review of PR 12587: a request the owner tracks by hand was put up for Trash."""
    from hushh_mcp.agents.email.mailbox_tools import propose_gmail_mailbox_change
    from hushh_mcp.one_adk.email_review_contract import valid_gmail_review
    from hushh_mcp.one_adk.email_specialist_context import STATE_MAIL_CHOICES, admit_mail_choices

    credentials.set_active_connector_credentials({"gmail": _login(account_id="")})
    gmail.add("tracked", {}, {})
    gmail.add("other")
    context = h.tool_context()
    if sent != "nothing":
        # Its newer email is in the same conversation, so that one stays too.
        item = _followup("trackedm1", None if "older" in sent else "tracked")
        if "another" in sent:
            other = "66666666-2222-4333-8444-555555555555"
            item |= {"connection": other, "source": _source("trackedm1", other)}
        choices = {"hidden": [], "followed": [], "tracked": [], "followups": [item]}
        if "as many" in sent:
            choices["followups"] *= 200
        if "more" in sent:
            choices["moreFollowups"] = True
        context.state[STATE_MAIL_CHOICES] = admit_mail_choices({"mailChoices": choices})
    answer = await propose_gmail_mailbox_change(context, action=action, limit=10)
    proposed = context.state.get("hussh:pending_directive:gmail_mailbox")
    assert gmail.writes() == []
    if action == "trash" and not known:
        assert answer["status"] == "followups_unchecked" and proposed is None
        assert "couldn’t check all your follow-ups" in answer["message"]
        # Emails the owner names are theirs to choose.
        named = await propose_gmail_mailbox_change(context, action="trash", query="from:ada")
        assert named["status"] == "confirmation_required"
        return
    card = proposed["payload"]
    assert answer["count"] == len(card["messages"]) == left
    # An archived email is still there, so the owner is told before they confirm.
    assert ("couldn’t check all your follow-ups" in card["summary"]) is not known
    assert answer.get("follow_ups_not_checked", False) is not known
    assert valid_gmail_review(card)


@pytest.mark.parametrize(
    ("before", "back"),
    [
        ([{"INBOX"}, {"TRASH"}, {"SPAM"}, {"TRASH", "UNREAD"}], 2),
        ([{"INBOX", "UNREAD"}, {"IMPORTANT"}], 2),
        ([{"TRASH"}, {"TRASH", "UNREAD"}], None),
    ],
)
async def test_undo_leaves_what_was_already_in_trash_there(gmail, client, before, back):
    """Review of PR 12587: Undo took emails out of Trash that the owner had put there before."""
    credentials.set_active_connector_credentials({"gmail": _login(account_id="")})
    gmail.add("t", *({"labelIds": sorted(labels)} for labels in before))
    done = await _ask_one(client, "trash", query="from:ada", mailbox="anywhere")
    assert done["status"] == "executed" and all("TRASH" in labels for labels in gmail.labels("t"))
    if back is None:
        assert "undo" not in done
        return
    path = f"/api/one/pod/actions/{done['undo']['proposal_id']}/confirm"
    undone = client.post(path, headers=SESSION).json()["result"]
    assert undone["status"] == "executed" and undone["count"] == back
    assert gmail.labels("t") == before


def _day_offer(*message_ids: str, **changes: Any) -> Any:
    """The day's brief numbers its emails from 41 and does not say their conversations."""
    from hushh_mcp.services.email_delegated_read import make_mail_read_offer

    return make_mail_read_offer(
        {
            "account": "google-b",
            "mailbox": "inbox",
            "message_ids": list(message_ids),
            "first": 41,
            **changes,
        },
        owner_id=h.OWNER_UID,
        conversation_id="conv-l6",
    )


def _reads(gmail, kind: str) -> int:
    return sum(f"/me/{kind}/" in r.url.path and r.method == "GET" for r in gmail.requests)


@pytest.mark.parametrize("threads", ["not known", "known", "only some"])
async def test_a_whole_conversation_is_changed_whole(gmail, client, threads):
    """Review of PR 12587: only the email that was picked reached the card."""
    credentials.set_active_connector_credentials({"gmail": _login(account_id="")})
    gmail.add("t", {}, {}, {})
    gmail.add("u", {}, {})
    gmail.add("other")
    known = {"not known": [], "known": ["t", "u"], "only some": ["t"]}[threads]
    offer = _day_offer("tm2", "um1", thread_ids=known)
    done = await _ask_one(client, "star", offer=offer, ordinals=[41, 42], scope="thread")
    assert done["status"] == "executed" and done["count"] == 5
    assert all("STARRED" in labels for t in ("t", "u") for labels in gmail.labels(t))
    assert gmail.labels("other") == [{"INBOX"}]
    # Conversations that are already known are not looked up again.
    assert _reads(gmail, "messages") == 5 + (0 if threads == "known" else 2)
    assert _reads(gmail, "threads") == 2


async def test_one_email_of_a_conversation_is_changed_alone(gmail, client):
    credentials.set_active_connector_credentials({"gmail": _login(account_id="")})
    gmail.add("t", {}, {}, {})
    done = await _ask_one(client, "star", offer=_day_offer("tm2"), ordinals=[41])
    assert done["count"] == 1
    assert ["STARRED" in labels for labels in gmail.labels("t")] == [False, True, False]


@pytest.mark.parametrize("action", ["star", "trash", "untrash"])
@pytest.mark.parametrize(
    "broken", ["email", "email gone", "conversation", "wrong conversation", "bad answer"]
)
async def test_a_conversation_that_cannot_be_read_whole_is_not_changed(
    gmail, client, action, broken
):
    """Review of PR 12587: a failed lookup quietly changed the one email instead."""
    credentials.set_active_connector_credentials({"gmail": _login(account_id="")})
    gmail.add("t", {}, {}, {})
    gmail.add("other")
    known = ["other"] if broken == "wrong conversation" else []
    if broken.startswith("email"):
        gmail.broken["GET", "/messages/tm2"] = 404 if "gone" in broken else 500
    elif broken == "conversation":
        gmail.broken["GET", "/threads/t"] = 500
    elif broken == "bad answer":
        gmail.broken["GET", "/threads/t"] = lambda _r: gmail._json({"id": "t"})
    terms = {"confirmed": True} if action == "untrash" else {}
    answer = await _ask_one(
        client,
        action,
        offer=_day_offer("tm2", thread_ids=known),
        ordinals=[41],
        scope="thread",
        **terms,
    )
    assert answer["status"] == "failed" and "nothing was prepared" in answer["message"]
    assert gmail.writes() == []


@pytest.mark.parametrize(("size", "asked"), [(25, True), (26, False)])
async def test_a_conversation_too_long_for_the_card_is_not_cut(gmail, client, size, asked):
    credentials.set_active_connector_credentials({"gmail": _login(account_id="")})
    gmail.add("t", *({} for _ in range(size)))
    answer = await _ask_one(client, "star", offer=_day_offer("tm2"), ordinals=[41], scope="thread")
    if asked:
        assert answer["count"] == 25
    else:
        assert answer["status"] == "too_many" and "26 emails" in answer["message"]
        assert gmail.writes() == []


async def test_a_conversation_the_card_cannot_list_is_not_cut(gmail, client):
    """Long subjects fill the card before every email is on it."""
    credentials.set_active_connector_credentials({"gmail": _login(account_id="")})
    headers = [
        {"name": "From", "value": "Ada <ada@example.test>"},
        {"name": "Subject", "value": "ж" * 320},
    ]
    gmail.add(
        "t", *({"payload": {"mimeType": "text/plain", "headers": headers}} for _ in range(25))
    )
    answer = await _ask_one(client, "star", offer=_day_offer("tm2"), ordinals=[41], scope="thread")
    assert answer["status"] == "failed" and gmail.writes() == []


async def test_a_whole_conversation_in_another_mailbox_is_refused(gmail, client):
    credentials.set_active_connector_credentials({"gmail": _login(account_id="")})
    gmail.add("t", {}, {})
    gmail.add("u", {}, {})
    offer = _day_offer("tm1", "um1", ordinal_accounts=["default", "work"])
    for action in ("star", "trash", "untrash"):
        answer = await _ask_one(
            client, action, offer=offer, ordinals=[41, 42], scope="thread", confirmed=True
        )
        assert answer["status"] == "invalid_argument"
        assert "another connected mailbox" in answer["message"]
    assert gmail.requests == []


@pytest.mark.parametrize(
    "terms", [{"scope": "thread", "query": "from:ada"}, {"scope": "chat", "ordinals": [41]}]
)
async def test_a_scope_that_cannot_be_honored_is_refused(gmail, client, terms):
    credentials.set_active_connector_credentials({"gmail": _login(account_id="")})
    gmail.add("t", {}, {})
    for action in ("star", "untrash"):
        answer = await _ask_one(client, action, offer=_day_offer("tm1"), **terms)
        assert answer["status"] == "invalid_argument"
    assert gmail.requests == []


async def test_a_whole_conversation_comes_back_from_trash(gmail, client):
    credentials.set_active_connector_credentials({"gmail": _login(account_id="")})
    gmail.add("t", {"labelIds": ["TRASH"]}, {"labelIds": ["TRASH"]}, {"labelIds": ["INBOX"]})
    chat = h.tool_context()
    terms = {"context": chat, "offer": _day_offer("tm1"), "ordinals": [41], "scope": "thread"}
    assert (await _ask_one(client, "untrash", **terms))["count"] == 2
    assert await _ask_one(client, "untrash", **terms, confirmed=True) == {
        "status": "untrashed",
        "count": 2,
    }
    assert not any("TRASH" in labels for labels in gmail.labels("t"))
    assert (await _ask_one(client, "untrash", **terms))["status"] == "no_match"


@pytest.mark.parametrize(
    "now",
    [["TRASH", "TRASH"], ["INBOX", "INBOX"], ["INBOX", "TRASH"]],
    ids=["one more", "none left", "another one"],
)
async def test_a_restore_covers_only_the_emails_that_were_confirmed(gmail, client, now):
    """Review of PR 12587: an email put in Trash after the question came back with the rest."""
    credentials.set_active_connector_credentials({"gmail": _login(account_id="")})
    gmail.add("t", {"labelIds": ["TRASH"]}, {"labelIds": ["INBOX"]})
    chat = h.tool_context()
    terms = {"context": chat, "offer": _day_offer("tm1"), "ordinals": [41], "scope": "thread"}
    assert (await _ask_one(client, "untrash", **terms))["count"] == 1
    for message, label in zip(gmail.threads["t"], now, strict=True):
        message["labelIds"] = [label]
    again = await _ask_one(client, "untrash", **terms, confirmed=True)
    assert gmail.writes() == []
    if "TRASH" not in now:
        assert again["status"] == "no_match"
        return
    assert again["status"] == "confirmation_required" and again["count"] == now.count("TRASH")
    assert "not the emails they were asked about" in again["message"]
    done = await _ask_one(client, "untrash", **terms, confirmed=True)
    assert done == {"status": "untrashed", "count": now.count("TRASH")}


async def test_a_restore_needs_a_yes_of_its_own(gmail, client):
    """One cannot answer its own question, and a yes is good for one restore in one mailbox."""
    credentials.set_active_connector_credentials({"gmail": _login(account_id="")})
    gmail.add("t", {"labelIds": ["TRASH"]}, {"labelIds": ["TRASH"]})
    chat = h.tool_context()
    chat.invocation_id = "first"
    terms = {"context": chat, "offer": _day_offer("tm1"), "ordinals": [41]}
    for confirmed in (True, False, True):
        asked = await _ask_one(client, "untrash", **terms, confirmed=confirmed)
        assert asked["status"] == "confirmation_required" and gmail.writes() == []
    chat.invocation_id = "second"
    # A yes to one email is not a yes to the one now in its place, or to another mailbox.
    for offer in (_day_offer("tm2"), _day_offer("tm1", account="google-z")):
        held = dict(chat.state)
        other = await _ask_one(client, "untrash", **{**terms, "offer": offer}, confirmed=True)
        assert other["status"] == "confirmation_required" and gmail.writes() == []
        chat.state.clear()
        chat.state.update(held)
    assert (await _ask_one(client, "untrash", **terms, confirmed=True))["status"] == "untrashed"
    used = await _ask_one(client, "untrash", **terms, confirmed=True)
    assert used["status"] == "confirmation_required" and len(gmail.writes()) == 1


async def test_a_restore_goes_only_to_the_mailbox_it_was_asked_about(gmail, client):
    credentials.set_active_connector_credentials({"gmail": _login(account_id="")})
    gmail.add("t", {"labelIds": ["TRASH"]})
    terms = {"context": h.tool_context(), "offer": _day_offer("tm1", account="google-z")}
    await _ask_one(client, "untrash", **terms, ordinals=[41])
    answer = await _ask_one(client, "untrash", **terms, ordinals=[41], confirmed=True)
    assert answer["status"] == "failed" and gmail.writes() == []


@pytest.mark.parametrize(
    ("faults", "status", "count", "says"),
    [
        ([None, 429], "partially_executed", 1, "Recovered 1 of 2"),
        ([None, 500], "outcome_unknown", 1, "may or may not"),
        ([429, 500], "outcome_unknown", 0, "may or may not"),
        ([429, 429], "failed", None, "Nothing was changed"),
    ],
)
async def test_a_restore_says_how_far_it_got(gmail, client, faults, status, count, says):
    """Review of PR 12587: one email was back and One said that the restore had failed."""
    credentials.set_active_connector_credentials({"gmail": _login(account_id="")})
    gmail.add("t", {"labelIds": ["TRASH"]}, {"labelIds": ["TRASH"]})
    for n, fault in enumerate(faults, 1):
        if fault:
            gmail.broken["POST", f"/messages/tm{n}/untrash"] = fault
    offer = _day_offer("tm1", "tm2")
    terms = {"context": h.tool_context(), "offer": offer, "ordinals": [41, 42]}
    await _ask_one(client, "untrash", **terms)
    answer = await _ask_one(client, "untrash", **terms, confirmed=True)
    assert (answer["status"], answer.get("count")) == (status, count)
    assert says in answer["message"]
    assert ["TRASH" in labels for labels in gmail.labels("t")] == [bool(f) for f in faults]


async def test_one_can_move_to_trash_and_recover_in_chat(gmail, client):
    from hushh_mcp.services.email_delegated_read import make_mail_read_offer

    credentials.set_active_connector_credentials({"gmail": _login(account_id="")})
    gmail.add("t")
    assert (await _ask_one(client, "trash", query="from:ada"))["status"] == "executed"
    assert gmail.labels("t") == [{"TRASH"}]
    offer = make_mail_read_offer(
        {"account": "google-b", "mailbox": "anywhere", "message_ids": ["tm1"]},
        owner_id=h.OWNER_UID,
        conversation_id="conv-l6",
    )
    terms = {"context": h.tool_context(), "offer": offer, "ordinals": [1]}
    asked = await _ask_one(client, "untrash", **terms)
    assert asked["status"] == "confirmation_required" and gmail.labels("t") == [{"TRASH"}]
    done = await _ask_one(client, "untrash", **terms, confirmed=True)
    assert done == {"status": "untrashed", "count": 1}
    assert "TRASH" not in gmail.labels("t")[0]


@pytest.mark.parametrize("operation", ["inbox", "account"])
def test_read_only_mail_uses_only_selected_cached_grant(gmail, client, monkeypatch, operation):
    from unittest.mock import Mock

    from hushh_mcp.services import pod_connector_tokens as tokens
    from hushh_mcp.services import pod_custody_port as custody

    path = "/api/one/pod/read-only/gmail/followups/" + operation
    body = {"account": ACCOUNT, "connection": GRANT}
    gmail.add("one")
    source = tokens.PodGoogleTokenSource(clock=lambda: 100)
    refresh = AsyncMock(side_effect=AssertionError("must not renew"))
    monkeypatch.setattr(source, "_refresh", refresh)
    monkeypatch.setattr(tokens, "_SOURCE", source)
    forget = Mock(side_effect=AssertionError("must not evict"))
    monkeypatch.setattr(source, "forget", forget)
    provision = Mock(side_effect=AssertionError("must not provision"))
    monkeypatch.setattr(custody.GcpKmsCustodyAdapter, "resolve_log_key", provision)
    monkeypatch.setattr(custody, "_log_key_cache", {})
    if operation == "inbox":
        body["folder"] = "inbox"
        assert client.post(path, headers=SESSION, json=body).status_code == 503
        provision.assert_not_called()
        identity = custody.cacheable_custody_identity(custody.resolve_key_custody_port())
        custody._log_key_cache[identity] = KEY
    assert client.post(path, headers=SESSION, json=body).status_code == 503
    assert not gmail.requests
    scopes = tokens.required_scopes("gmail", "read", _login().granted_scopes)
    source._cache[f"gmail:{ACCOUNT}", scopes] = (GRANT, 1, "warm", 500)
    response = client.post(path, headers=SESSION, json=body)
    assert response.status_code == 200, response.text
    assert response.headers["cache-control"] == "private, no-store"
    assert gmail.requests and not gmail.writes()
    if operation == "account":
        from types import SimpleNamespace

        from hushh_mcp.services import pod_memory_service, pod_session_authority

        counts = {**body, "folder_counts": True}
        log = pod_memory_service._resolve_log()
        fallback = Mock(side_effect=AssertionError("no lazy storage"))
        monkeypatch.setattr(pod_memory_service, "_resolve_log", fallback)
        assert client.post(path, headers=SESSION, json=counts).status_code == 503
        fallback.assert_not_called()
        authority = _Session()
        monkeypatch.setattr(authority, "_store", SimpleNamespace(_log=log), raising=False)
        monkeypatch.setattr(pod_session_authority, "active_session_authority", lambda: authority)
        gmail.broken["GET", "/labels/DRAFT"] = lambda _: gmail._json({"threadsTotal": 2})
        result = client.post(path, headers=SESSION, json=counts)
        assert result.status_code == 200, result.text
        assert result.json()["counts"]["drafts"] == 2
        # The menu and the Inbox say the same unread number.
        assert result.json()["counts"]["inbox"] == _page(client).json()["unread"] == gmail.unread
        gmail.broken["GET", "/profile"] = 401
        assert client.post(path, headers=SESSION, json=body).status_code != 200
    _connect(_login(generation=2))
    assert client.post(path, headers=SESSION, json=body).status_code == 503
    refresh.assert_not_awaited()
    forget.assert_not_called()
    provision.assert_not_called()
    assert (
        client.post(
            "/api/one/pod/read-only/gmail/followups/brief", headers=SESSION, json=body
        ).status_code
        == 404
    )


def test_recent_people_are_names_and_addresses_from_headers_only(gmail, client):
    def mail(label: str, **headers: str) -> dict[str, Any]:
        named = [{"name": name, "value": value} for name, value in headers.items()]
        return {"labelIds": [label], "payload": {"headers": named}}

    gmail.add("a", mail("SENT", From="b@example.test", To="lee@example.test, B <b@example.test>"))
    gmail.add("b", mail("SENT", From="b@example.test", To="Ada Ray <Ada@example.test>", Cc="kim@x"))
    gmail.add("c", mail("INBOX", From="Lee Fox <lee@example.test>", To="zoe@example.test"))
    gmail.add("d", mail("INBOX", From="Sam <sam@example.test>"))
    gmail.broken["GET", "/messages/dm1"] = 404

    answer = client.post(
        "/api/one/pod/gmail/followups/people",
        headers=SESSION,
        json={"account": ACCOUNT, "connection": GRANT},
    )
    assert answer.status_code == 200, answer.text
    assert answer.json() == {
        "people": [
            {"name": "Lee Fox", "address": "lee@example.test"},
            {"name": "Ada Ray", "address": "ada@example.test"},
            {"name": "", "address": "kim@x"},
        ]
    }
    asked = [h.query(r) for r in gmail.requests if "/messages" in r.url.path]
    assert len(asked) == 6
    assert all(row.get("format", ["metadata"]) == ["metadata"] for row in asked)
    assert all(int(row.get("maxResults", ["50"])[0]) <= 50 for row in asked)


def _undo(client, action: str, *sources: str) -> dict[str, Any]:
    body = {"account": ACCOUNT, "connection": GRANT, "action": action, "sources": list(sources)}
    prepared = client.post(CHANGE, headers=SESSION, json={**body, "undo": True})
    answer = _confirm(client, prepared)
    assert answer.status_code == 200, answer.text
    return answer.json()["result"]


@pytest.mark.parametrize(
    ("action", "before"),
    [
        # Thrown away one by one long ago, beside mail that is still in the Inbox.
        ("trash", [{"TRASH"}, {"INBOX"}, {"SENT"}]),
        ("trash", [{"INBOX"}, {"SENT"}]),
        ("trash", [{"SPAM"}, {"SPAM"}]),
        # The same the other way: what was never in Trash does not go there.
        ("untrash", [{"TRASH"}, {"INBOX"}, {"SENT"}]),
        ("untrash", [{"TRASH"}, {"SENT", "TRASH"}]),
    ],
)
def test_undo_moves_back_only_what_the_change_moved(gmail, client, action, before):
    gmail.add("t", *({"labelIds": sorted(labels)} for labels in before))
    source = _source("tm2")
    assert _change(client, action, source)["done"] == [source]
    assert all(("TRASH" in labels) is (action == "trash") for labels in gmail.labels("t"))
    back = "untrash" if action == "trash" else "trash"
    assert _undo(client, back, source)["done"] == [source]
    assert gmail.labels("t") == before


def test_restore_brings_back_the_whole_conversation_and_its_inbox_again(gmail, client):
    gmail.add("t", {"labelIds": ["TRASH"]}, {"labelIds": ["INBOX"]})
    source = _source("tm2")
    _change(client, "trash", source)
    # Restore in the Trash folder is not an Undo: nothing of the conversation stays behind.
    _change(client, "untrash", source)
    assert gmail.labels("t") == [set(), {"INBOX"}]
    _undo(client, "trash", source)
    _change(client, "untrash", source)
    assert gmail.labels("t") == [set(), {"INBOX"}]


def test_undo_of_a_whole_conversation_is_one_request_and_of_a_part_names_each(gmail, client):
    gmail.add("whole", {"labelIds": ["SENT"]}, {"labelIds": ["SENT"]})
    gmail.add("part", {"labelIds": ["TRASH"]}, {"labelIds": ["SENT"]}, {"labelIds": ["SENT"]})
    sources = [_source("wholem1"), _source("partm2")]
    _change(client, "trash", *sources)
    start = len(gmail.writes())
    _undo(client, "untrash", *sources)
    assert sorted(gmail.writes()[start:]) == [
        "/messages/partm2/untrash",
        "/messages/partm3/untrash",
        "/threads/whole/untrash",
    ]


def test_a_restore_that_did_not_go_through_can_be_tried_again_in_full(gmail, client):
    gmail.add("t")
    source = _source("tm1")
    _change(client, "trash", source)
    gmail.broken["POST", "/threads/t/untrash"] = 404
    assert _change(client, "untrash", source)["failed"] == [source]
    gmail.broken.clear()
    _change(client, "untrash", source)
    assert gmail.labels("t") == [{"INBOX"}]


@pytest.mark.parametrize("gone", [False, True])
def test_undo_of_a_restore_leaves_mail_that_came_since(gmail, client, gone):
    gmail.add("t", {"labelIds": ["INBOX"]}, {"labelIds": ["SENT"]})
    source = _source("tm1")
    _change(client, "trash", source)
    _change(client, "untrash", source)
    reply = {**gmail.threads["t"][0], "id": "tm3", "labelIds": ["INBOX", "UNREAD"]}
    gmail.threads["t"].append(reply)
    if gone:
        # Deleted for good in Gmail since, so there is nothing of it to move.
        del gmail.threads["t"][1]
    assert _undo(client, "trash", source)["done"] == [source]
    assert gmail.labels("t")[-1] == {"INBOX", "UNREAD"}
    assert all("TRASH" in labels for labels in gmail.labels("t")[:-1])
    # A reply can also come while it runs, so Gmail is never asked to move the conversation.
    assert gmail.writes().count("/threads/t/trash") == 1


@pytest.mark.parametrize("beside", [False, True])
def test_undo_follows_the_change_gmail_made_not_one_it_refused(gmail, client, beside):
    """Review of PR 12587: a refused Delete was noted over the one that did go through."""
    gmail.add("t")
    gmail.add("other")
    source = _source("tm1")
    _change(client, "trash", source)
    gmail.threads["t"].append({**gmail.threads["t"][0], "id": "tm2", "labelIds": ["INBOX"]})
    gmail.broken["POST", "/threads/t/trash"] = 404
    also = [_source("otherm1")] if beside else []
    assert _change(client, "trash", source, *also)["failed"] == [source]
    _undo(client, "untrash", source)
    assert gmail.labels("t") == [{"INBOX"}, {"INBOX"}]


@pytest.mark.parametrize("lost", [False, True])
def test_restore_puts_back_the_inbox_of_every_delete_before_it(gmail, client, lost):
    gmail.add("t")
    source = _source("tm1")
    _change(client, "trash", source)
    reply = {**gmail.threads["t"][0], "id": "tm2", "labelIds": ["INBOX"]}
    gmail.threads["t"].append(reply)
    if lost:

        def made_but_unanswered(request):
            reply["labelIds"] = ["TRASH"]
            raise httpx.ReadTimeout("lost")

        gmail.broken["POST", "/threads/t/trash"] = made_but_unanswered
    _change(client, "trash", source)
    gmail.broken.clear()
    assert gmail.labels("t") == [{"TRASH"}, {"TRASH"}]
    _change(client, "untrash", source)
    assert gmail.labels("t") == [{"INBOX"}, {"INBOX"}]


def test_undo_of_a_second_delete_leaves_the_first_one_deleted(gmail, client):
    gmail.add("t")
    source = _source("tm1")
    _change(client, "trash", source)
    gmail.threads["t"].append({**gmail.threads["t"][0], "id": "tm2", "labelIds": ["INBOX"]})
    _change(client, "trash", source)
    _undo(client, "untrash", source)
    assert gmail.labels("t") == [{"TRASH"}, {"INBOX"}]


@pytest.mark.parametrize(
    ("fault", "first"), [(404, "failed"), (httpx.ReadTimeout("lost"), "no answer")]
)
def test_only_what_was_restored_loses_its_way_back_to_the_inbox(gmail, client, fault, first):
    gmail.add("a")
    gmail.add("b")
    both = [_source("am1"), _source("bm1")]
    _change(client, "trash", *both)
    gmail.broken["POST", "/threads/b/untrash"] = fault
    result = _change(client, "untrash", *both)
    assert result["done"] == both[:1]
    assert result["failed" if first == "failed" else "unknown"] == both[1:]
    assert "changed_threads" not in result
    gmail.broken.clear()
    assert _change(client, "untrash", both[1])["done"] == both[1:]
    assert gmail.labels("a") == gmail.labels("b") == [{"INBOX"}]
    # The one that did come back is no longer waiting for its old place.
    gmail.threads["a"][0]["labelIds"] = ["TRASH"]
    _change(client, "untrash", both[0])
    assert gmail.labels("a") == [set()]


async def test_running_out_of_time_leaves_no_more_half_made_than_are_open_at_once(monkeypatch):
    from hushh_mcp.services import gmail_conversation_changes as changes

    monkeypatch.setattr(changes, "_SECONDS", 0.25)

    async def slow(request: httpx.Request) -> httpx.Response:
        await asyncio.sleep(0.04)
        return httpx.Response(200, json={})

    items = [{"message_id": f"m{n}", "thread_id": f"t{n}", "inbox": [f"m{n}"]} for n in range(50)]
    made = await changes.change_conversations(
        "token", "untrash", items, transport=httpx.MockTransport(slow)
    )
    states = list(made.values())
    assert states.count("unknown") <= changes._CONCURRENCY
    assert states.count("done") and states.count("failed"), "the rest were never asked for"


@pytest.mark.parametrize(
    ("faults", "status", "where"),
    [
        ({"tm2": 404}, "outcome_unknown", "unknown"),
        ({"tm2": 404, "tm3": 404}, "executed", "failed"),
        ({"tm3": httpx.ReadTimeout("lost")}, "outcome_unknown", "unknown"),
    ],
)
def test_undo_of_a_part_never_claims_more_than_gmail_confirmed(
    gmail, client, faults, status, where
):
    gmail.add("t", {"labelIds": ["TRASH"]}, {"labelIds": ["SENT"]}, {"labelIds": ["SENT"]})
    source = _source("tm2")
    _change(client, "trash", source)
    for message, fault in faults.items():
        gmail.broken["POST", f"/messages/{message}/untrash"] = fault
    result = _undo(client, "untrash", source)
    assert (result["status"], result[where]) == (status, [source])
