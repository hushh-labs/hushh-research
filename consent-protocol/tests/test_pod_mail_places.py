"""Chat opens an email in One: where it is, its files, and mail newer than the last check."""

from __future__ import annotations

import json
from dataclasses import replace

import pytest

from hushh_mcp.services import pod_connector_credentials as store
from hushh_mcp.services.mail_source_identity import open_source_id
from hushh_mcp.services.pod_gmail_local import PodLocalEmailReadPort
from hushh_mcp.services.pod_mail_new import NEW_SHOWN, new_mail
from tests import pod_connector_harness as h

KEY = b"\x11" * 32


async def _allowed() -> None:
    return None


@pytest.fixture
def agent(monkeypatch, tmp_path):
    login = replace(
        h.credential("gmail", h.SCOPES["gmail"]),
        account_email=h.EMAIL,
        gmail_mailbox_lineage="box-1",
    )
    _log, _tokens, google = h.install(monkeypatch, tmp_path, connectors={"gmail": login})
    monkeypatch.setattr(
        "hushh_mcp.services.byoc_key_custody.resolve_pod_log_key", lambda *_a, **_k: KEY
    )
    h.route_inbox(google)
    yield login, google
    h.uninstall()


def _with_files(google, message_id: str) -> None:
    parts = [
        {"mimeType": "text/html", "filename": "", "body": {"size": 40}},
        {
            "mimeType": "application/pdf",
            "filename": "Invoice 42.pdf",
            "body": {"size": 2048, "attachmentId": "provider-file-id"},
        },
    ]
    google.on(
        "GET",
        f"{h.GMAIL}/messages/{message_id}",
        {"id": message_id, "payload": {"mimeType": "multipart/mixed", "parts": parts}},
    )


async def test_an_email_in_an_answer_opens_where_the_mail_page_opens_it(agent):
    login, google = agent
    _with_files(google, "m1")
    port = PodLocalEmailReadPort(h.OWNER_UID, owner_session=True)
    first, second = await port.mail_places(
        user_id=h.OWNER_UID, require_access=_allowed, emails=[("default", "m1"), ("other", "m2")]
    )

    opened = open_source_id(first["source"], key=KEY, owner_user_id=h.OWNER_UID)
    assert (opened.account, opened.message_id) == (login.gmail_mailbox_id, "m1")
    assert first["account"] == store.public_account_id(login)
    assert (first["connection"], first["address"]) == (login.credential_id, h.EMAIL)
    assert [(f["name"], f["size"]) for f in first["files"]] == [("Invoice 42.pdf", 2048)]
    assert "provider-file-id" not in json.dumps(first) and '"m1"' not in json.dumps(first)
    assert second is None  # No login here opens that mailbox.


async def test_an_email_whose_files_were_not_read_does_not_claim_to_have_none(agent):
    _login, google = agent
    port = PodLocalEmailReadPort(h.OWNER_UID, owner_session=True)
    google.routes.pop(("GET", f"{h.GMAIL}/messages/m1"), None)
    [place] = await port.mail_places(
        user_id=h.OWNER_UID, require_access=_allowed, emails=[("default", "m1")]
    )
    assert place["source"] and "files" not in place


async def test_only_the_owners_own_session_is_told_where_mail_is(agent):
    port = PodLocalEmailReadPort(h.OWNER_UID)
    with pytest.raises(PermissionError):
        await port.mail_places(
            user_id=h.OWNER_UID, require_access=_allowed, emails=[("default", "m1")]
        )


async def test_no_mailbox_is_opened_before_access_is_checked(agent, monkeypatch):
    _login, google = agent
    _with_files(google, "m1")
    opened = []

    async def refused() -> None:
        raise PermissionError("access ended")

    async def read_login(*args):
        opened.append(args)

    monkeypatch.setattr(store, "read_login", read_login)
    port = PodLocalEmailReadPort(h.OWNER_UID, owner_session=True)
    with pytest.raises(PermissionError):
        await port.mail_places(
            user_id=h.OWNER_UID, require_access=refused, emails=[("default", "m1")]
        )
    assert opened == []


async def test_mail_newer_than_the_last_check_is_listed_by_sender_and_subject(agent):
    login, google = agent
    asked = []

    def threads(request):
        asked.append(h.query(request))
        return {"threads": [{"id": f"t-m{n}"} for n in range(1, NEW_SHOWN + 2)]}

    google.on("GET", f"{h.GMAIL}/threads", threads)
    for n in range(1, NEW_SHOWN + 2):
        message = {**h.gmail_message(f"m{n}"), "labelIds": ["INBOX"]}
        google.on("GET", f"{h.GMAIL}/threads/t-m{n}", {"messages": [message]})

    rows, more = await new_mail(h.OWNER_UID, login, _allowed, moment=1_798_000_000)
    assert asked[0]["q"] == ["after:1798000000"] and asked[0]["labelIds"] == ["INBOX"]
    assert len(rows) == NEW_SHOWN and more
    assert rows[0]["subject"] == "Hello" and rows[0]["message_id"].startswith("m")
    assert "body" not in rows[0] and "snippet" not in rows[0]


async def test_emails_one_lists_itself_open_here_too(agent, monkeypatch):
    """The same search asked for through One's own tool: rows, file names, no way out to Gmail."""
    from hushh_mcp.agents.email import chat_tools

    _login, google = agent
    _with_files(google, "m1")
    offer = {"message_ids": ["m1", "m2"], "account": h.SUBJECT, "mailbox": "anywhere"}
    context = h.tool_context()
    context.state[chat_tools._STATE_MAIL_READ_OFFER] = chat_tools.make_mail_read_offer(
        offer, owner_id=h.OWNER_UID, conversation_id="conv-l6"
    )
    monkeypatch.setattr(
        chat_tools,
        "get_gmail_receipts_service",
        lambda: PodLocalEmailReadPort(h.OWNER_UID)._connection,
    )
    monkeypatch.setattr(chat_tools, "_make_require_access", lambda *_a: _allowed)
    items = [
        {
            "source_ref": f"mail:{n}",
            "subject": "Hello",
            "gmail_web_link": "https://mail.google.com/x",
        }
        for n in (1, 2)
    ]

    async def rows(listed):
        return await chat_tools._with_mail_rows(
            {"status": "ok", "untrusted_external_content": listed},
            context,
            user_id=h.OWNER_UID,
            conversation_id="conv-l6",
        )

    result = await rows(items)
    assert [row["number"] for row in result["mail_rows"]] == [1, 2]
    first = result["untrusted_external_content"][0]
    assert first["attachments"] == ["Invoice 42.pdf"] and "gmail_web_link" not in first
    # Numbers that are not the ones on screen could open another email, so there are no rows.
    assert "mail_rows" not in await rows(items[:1])
    assert "mail_rows" not in await rows(items[::-1])
