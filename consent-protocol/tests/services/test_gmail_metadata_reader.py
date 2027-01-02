"""Contract proof with actual HTTPX requests and synthetic Gmail metadata."""

from __future__ import annotations

import asyncio
import base64
import json
import logging
import ssl
import time
from copy import deepcopy
from datetime import datetime, timezone

import httpx
import pytest

import hushh_mcp.services.gmail_metadata_reader as metadata_reader_module
from hushh_mcp.services.gmail_message_text import message_html
from hushh_mcp.services.gmail_metadata_reader import GmailMetadataError, GmailMetadataReader
from hushh_mcp.services.gmail_receipts_service import GmailApiError, GmailReceiptsService
from hushh_mcp.services.mail_rules import machine_kind
from mcp_modules.log_redaction import SensitiveLogFilter, redact_log_value


class _Gmail(GmailReceiptsService):
    def __init__(self):
        self.row = {
            "status": "connected",
            "revoked": False,
            "google_sub": "synthetic-account",
            "google_email": "owner@example.com",
            "scope_csv": "https://www.googleapis.com/auth/gmail.readonly",
            "token_updated_at": "synthetic-version-1",
            "refresh_token_ciphertext": "synthetic-ciphertext",
            "refresh_token_iv": "synthetic-iv",
            "refresh_token_tag": "synthetic-tag",
        }
        self.marked = []

    def _fetch_connection_row(self, *, user_id):
        assert user_id == "owner"
        return deepcopy(self.row)

    async def _ensure_access_token(self, *, user_id):
        return "synthetic-access", deepcopy(self.row)

    def _mark_connection_needs_reauth(self, *, user_id, message, observed):
        if self._refresh_observation(self.row) != observed:
            raise GmailApiError("changed", status_code=409)
        self.marked.append(message)
        self.row["status"] = "error"
        self.row["revoked"] = True


class _Bytes(httpx.AsyncByteStream):
    def __init__(self, data):
        self.data = data

    async def __aiter__(self):
        yield self.data


def _response(payload, status=200, headers=None):
    return httpx.Response(
        status, stream=_Bytes(json.dumps(payload).encode()), headers=headers or {}
    )


def _message(identity="message-1", subject="Project plan", labels=None, to=None):
    headers = [
        {"name": "Subject", "value": subject},
        {"name": "From", "value": "Alice <alice@example.com>"},
    ]
    if to is not None:
        headers.append({"name": "To", "value": to})
    return {
        "id": identity,
        "threadId": "thread-1",
        "internalDate": str(int(datetime.now(timezone.utc).timestamp() * 1000)),
        "labelIds": ["INBOX"] if labels is None else labels,
        "payload": {
            "headers": headers,
            "body": {"data": "UNEXPECTED_BODY_MUST_NOT_LEAVE"},
        },
        "snippet": "UNEXPECTED_SNIPPET_MUST_NOT_LEAVE",
    }


async def _allowed():
    return None


def _reader(gmail, handler, require_access=_allowed, *, expose_message_links=False):
    return GmailMetadataReader(
        gmail=gmail,
        user_id="owner",
        require_access=require_access,
        transport=httpx.MockTransport(handler),
        expose_message_links=expose_message_links,
    )


async def test_search_is_one_page_metadata_only_and_drops_provider_ids_and_bodies():
    calls = []

    def respond(request):
        calls.append(request)
        assert request.url.host == "gmail.googleapis.com"
        assert request.method == "GET"
        if request.url.path.endswith("/messages"):
            assert request.url.params["labelIds"] == "INBOX"
            # The second list is ids only, to say how many match.
            assert request.url.params["maxResults"] in {"2", "500"}
            assert request.url.params["fields"] == "messages(id,threadId),nextPageToken"
            return _response({"messages": [{"id": "message-1"}], "nextPageToken": "private-next"})
        assert request.url.params["format"] == "metadata"
        assert request.url.params.get_list("metadataHeaders") == ["From", "Subject", "Date"]
        assert "body" not in request.url.params["fields"]
        return _response(_message())

    reader = _reader(_Gmail(), respond)
    result = await reader.read("search_inbox", {"query": "subject:plan", "limit": 2})
    assert len(calls) == 3
    assert result["truncated"] and result["metadata_only"] and result["one_page_only"]
    assert result["untrusted_external_content"][0]["subject"] == "Project plan"
    # Counted here, where the reader knows what it fetched and what survived.
    # Anything downstream would be counting a model's citations instead.
    assert result["coverage"] == {
        "operation": "search_inbox",
        "mailbox": "inbox",
        "scope": "search",
        "unit": "messages",
        "assessed": 1,
        "returned": 1,
        "matches_beyond_page": True,
        "items_omitted": False,
        "content_shortened": False,
        "content_depth": "metadata",
        "one_page_only": True,
        "more_to_show": True,
        "matches_total": 1,
        "matches_total_is_minimum": True,
    }
    serialized = json.dumps(result)
    assert all(
        secret not in serialized
        for secret in [
            "message-1",
            "thread-1",
            "private-next",
            "UNEXPECTED",
            "synthetic-access",
            "synthetic-account",
        ]
    )
    with pytest.raises(GmailMetadataError, match="read_already_used"):
        await reader.read("search_inbox", {"query": "other"})


async def test_email_specialist_search_keeps_thread_relationships_without_body_reads():
    calls = []

    def respond(request):
        calls.append(request)
        if request.url.path.endswith("/messages"):
            assert request.url.params["q"] == '"IIT Bombay" "E-Summit"'
            return _response({"messages": [{"id": "m-1"}, {"id": "m-2"}]})
        assert request.url.params["format"] == "metadata"
        message = _message(request.url.path.rsplit("/", 1)[-1])
        message["payload"]["headers"].append(
            {"name": "Message-ID", "value": f"<{message['id']}@example.test>"}
        )
        return _response(message)

    result = await _reader(_Gmail(), respond, expose_message_links=True).read(
        "search_inbox", {"query": '"IIT Bombay" "E-Summit"', "mailbox": "anywhere", "limit": 25}
    )
    first, second = result["untrusted_external_content"]
    assert len(calls) == 3
    assert result["metadata_only"] is True
    assert (first["thread_ref"], second["thread_ref"]) == ("thread:1", "thread:1")
    assert first["rfc822_message_id"] != second["rfc822_message_id"]
    assert "body" not in first and "body" not in second


async def test_needs_reply_does_not_fetch_invites_or_full_messages():
    calls = []

    def respond(request):
        calls.append(request)
        if request.url.path.endswith("/messages"):
            return _response({"messages": [{"id": "message-1", "threadId": "thread-1"}]})
        assert request.url.path.endswith("/threads/thread-1")
        assert request.url.params["format"] == "metadata"
        return _response({"id": "thread-1", "messages": [_message()]})

    result = await _reader(_Gmail(), respond).read("list_needs_reply", {})
    assert len(calls) == 2
    assert result["untrusted_external_content"][0]["sender"] == "Alice"
    # One row is one conversation here, not one message, so a spoken count built
    # on this must not say "messages". `assessed` is the number of threads the
    # nudge rule evaluated -- a floor, since the listing itself is capped at 25.
    assert result["coverage"]["unit"] == "threads"
    assert result["coverage"]["returned"] == 1
    assert result["coverage"]["assessed"] == 1
    # A filtered set, not the front of the mailbox: "your newest conversations"
    # would misdescribe threads chosen because they may need a reply.
    assert result["coverage"]["scope"] == "needs_reply"


async def test_list_recent_reads_newest_inbox_page_without_a_search_expression():
    calls = []

    def respond(request):
        calls.append(request)
        if request.url.path.endswith("/messages"):
            params = request.url.params
            assert "q" not in params
            assert params["labelIds"] == "INBOX"
            assert params["maxResults"] == "2"
            assert params["includeSpamTrash"] == "false"
            return _response(
                {"messages": [{"id": "message-1"}, {"id": "message-2"}], "nextPageToken": "n"}
            )
        assert request.url.params["format"] == "metadata"
        assert "body" not in request.url.params["fields"]
        identity = request.url.path.rsplit("/", 1)[-1]
        return _response(_message(identity))

    result = await _reader(_Gmail(), respond).read("list_recent", {"limit": 2})
    assert len(calls) == 3
    assert result["operation"] == "list_recent"
    assert [item["source_ref"] for item in result["untrusted_external_content"]] == [
        "mail:1",
        "mail:2",
    ]
    # The person asked for exactly the newest two; older mail is not an omission.
    assert result["truncated"] is False
    # Negative control for the needs-reply scope: an unfiltered read stays "newest".
    assert result["coverage"]["scope"] == "newest"
    serialized = json.dumps(result)
    assert "UNEXPECTED_BODY_MUST_NOT_LEAVE" not in serialized
    assert "message-1" not in serialized


async def test_analysis_reads_twelve_bodies_with_bounded_coverage_and_local_thread_refs():
    identities = [f"m-{index}" for index in range(1, 13)]
    calls = []

    def respond(request):
        calls.append(request)
        if request.url.path.endswith("/messages"):
            assert request.url.params["maxResults"] == "12"
            assert request.url.params["q"] == "after:1790395200"
            assert request.url.params["includeSpamTrash"] == "false"
            return _response(
                {
                    "messages": [{"id": identity} for identity in identities],
                    "nextPageToken": "PRIVATE-NEXT-PAGE",
                }
            )
        assert request.url.params["format"] == "full"
        identity = request.url.path.rsplit("/", 1)[-1]
        item = _message(identity)
        item["threadId"] = (
            "private-same-thread" if identity in {"m-1", "m-2"} else f"private-thread-{identity}"
        )
        item["payload"] = {
            "headers": item["payload"]["headers"],
            "mimeType": "text/plain",
            "body": {"data": base64.urlsafe_b64encode(f"Body of {identity}".encode()).decode()},
        }
        return _response(item)

    reader = _reader(_Gmail(), respond)
    result = await reader.read("analyze_mail", {"query": "after:1790395200", "limit": 12})
    rows = result["untrusted_external_content"]
    assert len(calls) == 13
    assert len(rows) == 12
    assert [row["source_ref"] for row in rows] == [f"mail:{n}" for n in range(1, 13)]
    assert rows[0]["body"] == "Body of m-1"
    assert rows[0]["thread_ref"] == rows[1]["thread_ref"] == "thread:1"
    assert rows[2]["thread_ref"] == "thread:2"
    assert reader.offered_message_ids() == tuple(identities)
    assert result["coverage"]["assessed"] == 12
    assert result["coverage"]["returned"] == 12
    assert result["coverage"]["matches_beyond_page"] is True
    assert result["coverage"]["content_depth"] == "message"
    assert result["metadata_only"] is False
    assert result["one_page_only"] is True
    assert "private-same-thread" not in json.dumps(result)
    assert "PRIVATE-NEXT-PAGE" not in json.dumps(result)
    with pytest.raises(GmailMetadataError, match="invalid_argument"):
        await _reader(_Gmail(), respond).read("analyze_mail", {"limit": 46})


async def test_unread_flag_comes_from_labels_without_widening_metadata():
    def respond(request):
        if request.url.path.endswith("/messages"):
            return _response({"messages": [{"id": "m-1"}, {"id": "m-2"}]})
        assert "labelIds" in request.url.params["fields"]
        assert request.url.params.get_list("metadataHeaders") == ["From", "Subject", "Date"]
        identity = request.url.path.rsplit("/", 1)[-1]
        labels = ["INBOX", "UNREAD"] if identity == "m-1" else ["INBOX"]
        return _response(_message(identity, labels=labels))

    result = await _reader(_Gmail(), respond).read("list_recent", {"limit": 2})
    assert [item["unread"] for item in result["untrusted_external_content"]] == [True, False]
    assert result["mailbox"] == "inbox"
    assert all("recipient" not in item for item in result["untrusted_external_content"])
    # Label names other than the unread bit never leave the reader.
    assert "INBOX" not in json.dumps(result["untrusted_external_content"])


@pytest.mark.parametrize("mailbox,label", [("sent", "SENT"), ("anywhere", None)])
async def test_mailbox_scope_sets_the_label_and_sent_mail_names_its_recipient(mailbox, label):
    def respond(request):
        if request.url.path.endswith("/messages"):
            assert request.url.params.get("labelIds") == label
            assert request.url.params["includeSpamTrash"] == "false"
            return _response({"messages": [{"id": "m-1"}]})
        headers = request.url.params.get_list("metadataHeaders")
        assert ("To" in headers) == (mailbox == "sent")
        return _response(
            _message("m-1", labels=[label or "INBOX"], to='"Bo" <bo@example.com>, cy@example.com')
        )

    result = await _reader(_Gmail(), respond).read(
        "search_inbox", {"query": "subject:plan", "mailbox": mailbox}
    )
    item = result["untrusted_external_content"][0]
    assert result["mailbox"] == mailbox
    if mailbox == "sent":
        assert item["recipient"] == "Bo (+1 more)"
    else:
        assert "recipient" not in item
    assert "bo@example.com" not in json.dumps(result)


@pytest.mark.parametrize("labels", ["UNREAD", [1], ["x"] * 101])
async def test_malformed_labels_are_not_read_as_state(labels):
    def respond(request):
        if request.url.path.endswith("/messages"):
            return _response({"messages": [{"id": "m-1"}]})
        return _response(_message("m-1", labels=labels))

    with pytest.raises(GmailMetadataError, match="invalid_response"):
        await _reader(_Gmail(), respond).read("list_recent", {})


async def test_list_recent_is_still_one_bounded_read_per_instance():
    reader = _reader(_Gmail(), lambda _: _response({"messages": []}))
    await reader.read("list_recent", {})
    with pytest.raises(GmailMetadataError, match="read_already_used"):
        await reader.read("list_recent", {})


@pytest.mark.parametrize("mutation", ["disconnect", "account", "reconnect", "refresh"])
async def test_late_result_suppressed_on_any_observation_change(mutation):
    gmail = _Gmail()

    def respond(_request):
        if mutation == "disconnect":
            gmail.row["status"] = "disconnected"
        elif mutation == "account":
            gmail.row["google_sub"] = "other-account"
        else:
            gmail.row["token_updated_at"] = "synthetic-version-2"
        return _response({"messages": []})

    with pytest.raises(GmailMetadataError, match="connection_changed"):
        await _reader(gmail, respond).read("search_inbox", {"query": "invoice"})


@pytest.mark.parametrize("expected", ["other-account", "synthetic-account"])
async def test_expected_account_fence_refuses_before_any_gmail_request(expected):
    calls = []

    def respond(request):
        calls.append(request)
        if request.url.path.endswith("/messages/m-1"):
            return _response(_full_message("m-1", [_part("text/plain", "hello")]))
        return _response({"messages": []})

    reader = GmailMetadataReader(
        gmail=_Gmail(),
        user_id="owner",
        require_access=_allowed,
        transport=httpx.MockTransport(respond),
        expect_account=expected,
    )
    arguments = {"message_ids": ["m-1"]}
    if expected == "other-account":
        # Ids resolved in another mailbox mean nothing here; no request may go out.
        with pytest.raises(GmailMetadataError, match="source_changed"):
            await reader.read("read_message_by_id", arguments)
        assert calls == []
        return
    # Negative control: the account the ids came from proceeds to Gmail.
    result = await reader.read("read_message_by_id", arguments)
    assert len(calls) == 1
    assert result["coverage"]["scope"] == "selected"


def _reply_payload():
    return {
        "id": "m-1",
        "threadId": "thread-1",
        "internalDate": "1790000000000",
        "labelIds": ["INBOX", "UNREAD"],
        "payload": {
            "headers": [
                {"name": "From", "value": "Alice <alice@example.com>"},
                {"name": "Reply-To", "value": "alice@example.com"},
                {"name": "Subject", "value": "Project plan"},
                {"name": "Message-ID", "value": "<plan-1@example.com>"},
                {"name": "References", "value": "<root@example.com>"},
            ]
        },
    }


@pytest.mark.parametrize("expected", ["other-account", "synthetic-account"])
async def test_reply_source_reads_only_routing_headers_in_the_offering_account(expected):
    calls = []

    def respond(request):
        calls.append(request)
        return _response(_reply_payload())

    reader = GmailMetadataReader(
        gmail=_Gmail(),
        user_id="owner",
        require_access=_allowed,
        transport=httpx.MockTransport(respond),
        expect_account=expected,
    )
    if expected == "other-account":
        # An id offered in one mailbox is never fetched from another.
        with pytest.raises(GmailMetadataError, match="source_changed"):
            await reader.reply_source("m-1")
        assert calls == []
        return
    # Negative control: the offering account makes exactly one metadata request,
    # for that message's routing headers and never its body.
    assert await reader.reply_source("m-1") == _reply_payload()
    assert len(calls) == 1
    request = calls[0]
    assert (request.method, request.url.host) == ("GET", "gmail.googleapis.com")
    assert request.url.path == "/gmail/v1/users/me/messages/m-1"
    assert request.url.params["format"] == "metadata"
    assert request.url.params.get_list("metadataHeaders") == [
        "From",
        "Reply-To",
        "To",
        "Subject",
        "Message-ID",
        "References",
    ]
    assert request.url.params["fields"] == "id,threadId,internalDate,labelIds,payload/headers"


@pytest.mark.parametrize(
    "message_id",
    ["", "../profile", "m-1/trash", "m 1", "m-1\n", "m" * 201, None, 7],
    ids=["empty", "path", "subpath", "space", "trailing_newline", "too_long", "none", "number"],
)
async def test_reply_source_refuses_an_unusable_id_before_any_request(message_id):
    reader = _reader(_Gmail(), lambda _: pytest.fail("provider called"))
    with pytest.raises(GmailMetadataError, match="invalid_argument"):
        await reader.reply_source(message_id)


@pytest.mark.parametrize(
    "provider,code",
    [
        (lambda: _response({"error": "private-provider-content"}, 404), "source_changed"),
        (lambda: _response({**_reply_payload(), "id": "m-2"}), "invalid_response"),
        (
            lambda: _response({k: v for k, v in _reply_payload().items() if k != "threadId"}),
            "invalid_response",
        ),
        (lambda: _response({**_reply_payload(), "threadId": "../thread"}), "invalid_response"),
    ],
    ids=["deleted", "another_message", "no_thread", "unusable_thread"],
)
async def test_reply_source_never_returns_a_message_other_than_the_one_requested(provider, code):
    with pytest.raises(GmailMetadataError, match=code):
        await _reader(_Gmail(), lambda _: provider()).reply_source("m-1")


async def test_read_can_be_revalidated_after_interpretation():
    gmail = _Gmail()
    reader = _reader(gmail, lambda _: _response({"messages": []}))
    await reader.read("search_inbox", {"query": "invoice"})
    gmail.row["revoked"] = True
    with pytest.raises(GmailMetadataError, match="connection_changed"):
        await reader.require_current()


async def test_a_search_gmail_answers_with_no_content_found_nothing():
    # Gmail answers a search that matches nothing with 204 and no body.
    reader = _reader(_Gmail(), lambda _: httpx.Response(204))
    found = await reader.read("search_inbox", {"query": "purple elephant"})
    assert (found["status"], found["untrusted_external_content"]) == ("ok", [])


async def test_the_mail_search_box_shows_no_results_when_gmail_sends_no_content():
    def respond(request):
        if request.url.path.endswith("/threads"):
            return httpx.Response(204)
        return _response({"messagesTotal": 1, "messagesUnread": 0})

    page = await _reader(_Gmail(), respond).conversation_page(folder="all", query="purple elephant")
    assert page["conversations"] == []


async def test_one_email_answered_with_no_content_is_not_an_empty_success():
    def respond(request):
        if request.url.path.endswith("/messages"):
            return _response({"messages": [{"id": "message-1", "threadId": "thread-1"}]})
        return httpx.Response(204)

    with pytest.raises(GmailMetadataError, match="retryable"):
        await _reader(_Gmail(), respond).read("search_inbox", {"query": "invoice"})


@pytest.mark.parametrize(
    "status,code",
    [
        (401, "reconnect_required"),
        (403, "permission_denied"),
        (404, "source_changed"),
        (429, "retryable"),
        (503, "retryable"),
        (302, "retryable"),
    ],
)
async def test_provider_failure_is_not_empty_success(status, code):
    gmail = _Gmail()
    reader = _reader(gmail, lambda _: _response({"error": "private-provider-content"}, status))
    with pytest.raises(GmailMetadataError, match=code) as failure:
        await reader.read("search_inbox", {"query": "invoice"})
    assert str(failure.value) == code
    assert bool(gmail.marked) == (status == 401)


@pytest.mark.parametrize("reason", ["rateLimitExceeded", "userRateLimitExceeded"])
async def test_documented_gmail_403_rate_limit_retries_one_get(reason, monkeypatch):
    monkeypatch.setattr(metadata_reader_module, "_RETRY_DELAY_SECONDS", 0)
    calls = []
    gmail = _Gmail()

    def respond(request):
        calls.append(request)
        if len(calls) == 1:
            return _response(
                {"error": {"errors": [{"reason": reason, "message": "PRIVATE provider text"}]}},
                403,
            )
        return _response({"messages": []})

    result = await _reader(gmail, respond).read("list_recent", {})

    assert result["untrusted_external_content"] == []
    assert len(calls) == 2
    assert all(request.method == "GET" for request in calls)
    assert gmail.marked == []


@pytest.mark.parametrize(
    ("reasons", "code"),
    [
        (["dailyLimitExceeded"], "quota_exceeded"),
        (["domainPolicy"], "domain_policy"),
        (["insufficientPermissions"], "reconnect_required"),
        (["rateLimitExceeded", "domainPolicy"], "permission_denied"),
        (["otherReason"], "permission_denied"),
    ],
)
async def test_gmail_403_reason_is_classified_without_provider_text_or_replay(reasons, code):
    calls = []
    gmail = _Gmail()

    def respond(request):
        calls.append(request)
        return _response(
            {"error": {"errors": [{"reason": reason, "message": "PRIVATE"} for reason in reasons]}},
            403,
        )

    with pytest.raises(GmailMetadataError, match=f"^{code}$") as caught:
        await _reader(gmail, respond).read("list_recent", {})

    assert "PRIVATE" not in str(caught.value)
    assert len(calls) == 1
    assert gmail.marked == []


@pytest.mark.parametrize("mode", ["message_only", "oversized", "compressed"])
async def test_untrusted_403_error_body_cannot_claim_rate_limit(mode):
    calls = []
    payload = {"error": {"errors": [{"message": "PRIVATE rateLimitExceeded"}]}}

    def respond(request):
        calls.append(request)
        if mode == "oversized":
            return httpx.Response(
                403,
                stream=_Bytes(
                    json.dumps({"error": {"errors": [{"reason": "rateLimitExceeded"}]}}).encode()
                    + b" " * metadata_reader_module._ERROR_BUDGET
                ),
            )
        return _response(
            {"error": {"errors": [{"reason": "rateLimitExceeded"}]}}
            if mode == "compressed"
            else payload,
            403,
            headers={"Content-Encoding": "gzip"} if mode == "compressed" else None,
        )

    with pytest.raises(GmailMetadataError, match="^permission_denied$"):
        await _reader(_Gmail(), respond).read("list_recent", {})
    assert len(calls) == 1


@pytest.mark.parametrize("short_deadline,retry_after", [(True, None), (False, "30")])
async def test_gmail_get_does_not_retry_past_session_deadline(
    monkeypatch, short_deadline, retry_after
):
    monkeypatch.setattr(metadata_reader_module, "_RETRY_DELAY_SECONDS", 0)
    if short_deadline:
        monkeypatch.setattr(metadata_reader_module, "_DEADLINE", 1.0)
    calls = []

    def respond(request):
        calls.append(request)
        return _response(
            {"error": {"errors": [{"reason": "rateLimitExceeded"}]}},
            403,
            headers={"Retry-After": retry_after} if retry_after else None,
        )

    with pytest.raises(GmailMetadataError, match="^retryable$"):
        await _reader(_Gmail(), respond).read("list_recent", {})
    assert len(calls) == 1


def _broken(kind):
    return {
        "tls": ssl.SSLError("[SSL: RECORD_LAYER_FAILURE] record layer failure"),
        "read": httpx.ReadError("closed"),
        "protocol": httpx.RemoteProtocolError("closed"),
    }[kind]


@pytest.mark.parametrize("kind", ["tls", "read", "protocol"])
async def test_a_dead_connection_is_replaced_once_and_the_read_succeeds(kind):
    """UAT failed whole mail reads on the first request after a quiet connection."""
    calls = []
    gmail = _Gmail()

    def respond(request):
        calls.append(request)
        if len(calls) == 1:
            raise _broken(kind)
        return _response({"messages": []})

    result = await _reader(gmail, respond).read("list_recent", {})

    assert result["untrusted_external_content"] == []
    assert len(calls) == 2
    assert gmail.marked == []


async def test_a_connection_that_keeps_failing_is_reported_as_retryable():
    calls = []

    def respond(request):
        calls.append(request)
        raise _broken("tls")

    with pytest.raises(GmailMetadataError, match="^retryable$"):
        await _reader(_Gmail(), respond).read("list_recent", {})
    assert len(calls) == 2


async def test_a_slow_answer_is_not_asked_for_again():
    calls = []

    def respond(request):
        calls.append(request)
        raise httpx.ReadTimeout("slow")

    with pytest.raises(GmailMetadataError, match="^retryable$"):
        await _reader(_Gmail(), respond).read("list_recent", {})
    assert len(calls) == 1


def test_the_shared_connection_is_dropped_before_the_proxy_ends_its_tunnel():
    from hushh_mcp.services.agent_sandbox import sentinel_proxy_server

    assert (
        metadata_reader_module._KEEPALIVE_EXPIRY_SECONDS
        < sentinel_proxy_server._CONNECT_TUNNEL_IDLE_TIMEOUT_S
    )


async def test_stale_provider_rejection_does_not_disable_new_connection():
    gmail = _Gmail()

    def respond(_request):
        gmail.row["token_updated_at"] = "new-connection"
        return _response({}, 401)

    with pytest.raises(GmailMetadataError, match="connection_changed"):
        await _reader(gmail, respond).read("search_inbox", {"query": "invoice"})
    assert not gmail.marked


@pytest.mark.parametrize(
    "operation,args",
    [
        ("send", {}),
        ("list_receipts", {}),
        ("search_inbox", {"query": ""}),
        ("search_inbox", {"query": "a" * 513}),
        ("search_inbox", {"query": "ok", "endpoint": "https://evil.invalid"}),
        ("list_needs_reply", {"limit": True}),
        ("list_needs_reply", {"limit": 26}),
        ("list_needs_reply", {"limit": -1}),
        # "Last N" is bounded exactly like the other reads and takes no query.
        ("list_recent", {"query": "from:anyone"}),
        ("list_recent", {"limit": 26}),
        ("list_recent", {"limit": 0}),
        ("list_recent", {"limit": "10"}),
        # Mailbox scope is a closed set, and needs-reply is inbox-only.
        ("list_recent", {"mailbox": "spam"}),
        ("search_inbox", {"query": "ok", "mailbox": "trash"}),
        ("list_needs_reply", {"mailbox": "sent"}),
        ("list_needs_reply", {"mailbox": "anywhere"}),
    ],
)
async def test_arbitrary_operations_arguments_and_limits_rejected_before_io(operation, args):
    def forbidden(_request):
        pytest.fail("Must not make a provider call")

    with pytest.raises(GmailMetadataError, match="invalid_argument"):
        await _reader(_Gmail(), forbidden).read(operation, args)


async def test_owner_authority_rechecked_and_refusal_never_reaches_provider():
    async def deny():
        raise PermissionError("owner_required")

    with pytest.raises(PermissionError, match="owner_required"):
        await _reader(_Gmail(), lambda _: pytest.fail("provider called"), deny).read(
            "list_needs_reply", {}
        )


@pytest.mark.parametrize(
    "row,code",
    [
        (None, "connect_required"),
        ({"status": "disconnected"}, "connect_required"),
        ({"status": "error", "revoked": True}, "reconnect_required"),
    ],
)
async def test_missing_and_rejected_grants_are_truthful(row, code):
    gmail = _Gmail()
    gmail.row = row
    with pytest.raises(GmailMetadataError, match=code):
        await _reader(gmail, lambda _: pytest.fail("provider called")).read("list_needs_reply", {})


async def test_transport_response_budget_and_encoding_fail_closed():
    with pytest.raises(GmailMetadataError, match="response_too_large"):
        await _reader(_Gmail(), lambda _: _response({"padding": "x" * (256 * 1024)})).read(
            "list_needs_reply", {}
        )
    with pytest.raises(GmailMetadataError, match="invalid_response"):
        await _reader(_Gmail(), lambda _: _response({}, headers={"content-encoding": "gzip"})).read(
            "list_needs_reply", {}
        )


async def test_provider_cannot_supply_a_path_or_cross_message_identity():
    for payload in ({"messages": [{"id": "../../profile"}]}, {"messages": "bad"}):
        with pytest.raises(GmailMetadataError, match="invalid_response"):
            await _reader(_Gmail(), lambda _, payload=payload: _response(payload)).read(
                "search_inbox", {"query": "invoice"}
            )


def test_gmail_log_redaction_handles_httpx_urls_and_structured_provider_identifiers():
    query_url = httpx.URL(
        "https://gmail.googleapis.com/gmail/v1/users/me/messages?q=private-inbox-query&pageToken=private-page"
    )
    private_url = httpx.URL(
        "https://gmail.googleapis.com/gmail/v1/users/me/messages/private-message/attachments/private-attachment"
    )
    record = logging.LogRecord(
        "httpx", logging.INFO, "fixture", 1, "HTTP %s %s", (query_url, private_url), None
    )
    SensitiveLogFilter().filter(record)
    message = record.getMessage()
    assert all(
        value not in message
        for value in [
            "private-inbox-query",
            "private-page",
            "private-message",
            "private-attachment",
        ]
    )
    assert redact_log_value(
        {"gmail_message_id": "private", "thread_id": "private", "query": "private"}
    ) == {"gmail_message_id": "[REDACTED]", "thread_id": "[REDACTED]", "query": "[REDACTED]"}


def test_gmail_log_redaction_hides_draft_ids_in_httpx_urls():
    # The drafts service reads users.drafts.get and sends users.drafts.send;
    # httpx logs both URLs at INFO, and a draft id is a handle to the owner's
    # unsent mail.
    draft_url = httpx.URL(
        "https://gmail.googleapis.com/gmail/v1/users/me/drafts/r-private-draft?format=full"
    )
    send_url = httpx.URL("https://gmail.googleapis.com/gmail/v1/users/me/drafts/send")
    list_url = httpx.URL("https://gmail.googleapis.com/gmail/v1/users/me/drafts?maxResults=10")
    record = logging.LogRecord(
        "httpx",
        logging.INFO,
        "fixture",
        1,
        "HTTP %s %s %s",
        (draft_url, send_url, list_url),
        None,
    )
    SensitiveLogFilter().filter(record)
    message = record.getMessage()
    assert "r-private-draft" not in message
    assert "/gmail/v1/users/me/drafts/[REDACTED]?format=full" in message
    # Negative control: the list URL names no draft, so it stays readable.
    assert "/gmail/v1/users/me/drafts?maxResults=10" in message


async def test_provider_over_return_cannot_exceed_requested_limit():
    def respond(_request):
        return _response({"messages": [{"id": "message-1"}, {"id": "message-2"}]})

    with pytest.raises(GmailMetadataError, match="invalid_response"):
        await _reader(_Gmail(), respond).read("search_inbox", {"query": "invoice", "limit": 1})


@pytest.mark.parametrize(
    "invalid",
    [
        {"payload": None},
        {"payload": {"headers": "bad"}},
        {"payload": {"headers": [None]}},
        {"internalDate": "9" * 100},
    ],
)
async def test_malformed_nested_metadata_fails_with_authored_error(invalid):
    def respond(request):
        if request.url.path.endswith("/messages"):
            return _response({"messages": [{"id": "message-1"}]})
        return _response({**_message(), **invalid})

    with pytest.raises(GmailMetadataError, match="invalid_response"):
        await _reader(_Gmail(), respond).read("search_inbox", {"query": "invoice"})


def _b64(text, encoding="utf-8"):
    import base64

    return base64.urlsafe_b64encode(text.encode(encoding)).decode().rstrip("=")


def _full_message(identity, parts, subject="Plan"):
    return {
        "id": identity,
        "threadId": "thread-1",
        "internalDate": "1790000000000",
        "labelIds": ["INBOX"],
        "payload": {
            "mimeType": "multipart/mixed",
            "headers": [
                {"name": "Subject", "value": subject},
                {"name": "From", "value": "Alice <alice@example.com>"},
            ]
            + [{"name": "Received", "value": "hop"}] * 30,
            "parts": parts,
        },
    }


def _part(mime, text, filename="", charset=None):
    headers = [{"name": "Content-Type", "value": f"{mime}; charset={charset}"}] if charset else []
    return {
        "mimeType": mime,
        "filename": filename,
        "headers": headers,
        "body": {"data": _b64(text, charset or "utf-8")},
    }


async def test_body_read_prefers_plain_text_skips_attachments_and_requests_full_format():
    def respond(request):
        if request.url.path.endswith("/messages"):
            assert request.url.params["q"] == "from:alice"
            assert request.url.params["maxResults"] == "1"
            return _response({"messages": [{"id": "m-1"}], "nextPageToken": "more"})
        assert request.url.params["format"] == "full"
        return _response(
            _full_message(
                "m-1",
                [
                    {
                        "mimeType": "multipart/alternative",
                        "parts": [
                            _part("text/plain", "Hi,\r\n\r\nThe plan is ready.", charset="utf-8"),
                            _part("text/html", "<p>HTML twin must not win</p>"),
                        ],
                    },
                    _part("text/plain", "ATTACHMENT_TEXT_MUST_NOT_LEAVE", filename="notes.txt"),
                ],
            )
        )

    result = await _reader(_Gmail(), respond).read(
        "read_message", {"query": "from:alice", "limit": 1}
    )
    item = result["untrusted_external_content"][0]
    assert item["body"] == "Hi,\n\nThe plan is ready."
    assert item["body_truncated"] is False
    assert result["metadata_only"] is False
    # The newest match was asked for; later matches are not an omission.
    assert result["truncated"] is False
    serialized = json.dumps(result)
    assert all(v not in serialized for v in ["ATTACHMENT_TEXT", "HTML twin", "m-1", "more"])


async def test_body_read_falls_back_to_html_text_and_caps_size():
    markup = (
        "<html><head><style>.x{}</style><script>steal()</script></head>"
        "<body><p>Café invoice</p><a href='https://evil.invalid'>pay</a>"
        + "<div>line</div>" * 5000
        + "</body></html>"
    )

    def respond(request):
        if request.url.path.endswith("/messages"):
            assert "q" not in request.url.params
            return _response({"messages": [{"id": "m-1"}]})
        return _response(_full_message("m-1", [_part("text/html", markup, charset="latin-1")]))

    result = await _reader(_Gmail(), respond).read("read_message", {})
    body = result["untrusted_external_content"][0]["body"]
    assert body.startswith("Café invoice\n")
    assert "steal" not in body and ".x" not in body and "evil.invalid" not in body
    assert len(body.encode("utf-8")) <= 12000
    assert result["untrusted_external_content"][0]["body_truncated"] is True
    assert result["truncated"] is True
    assert len(json.dumps(result).encode("utf-8")) <= 24000
    # `truncated` collapsed six different causes into one bool, so a clipped
    # body made One say matches might be missing when none were. Nothing was
    # left out here; one message was shortened.
    assert result["coverage"]["content_shortened"] is True
    assert result["coverage"]["matches_beyond_page"] is False
    assert result["coverage"]["items_omitted"] is False
    assert result["coverage"]["content_depth"] == "message"
    assert result["coverage"]["returned"] == 1


async def test_owner_bound_read_projects_safe_links_and_refuses_changed_mailbox_label():
    gmail = _Gmail()
    html_body = (
        '<p>Register <a href="https://summit.example/register">here</a>'
        '<a href="javascript:alert(1)">unsafe</a></p>'
    )

    def respond(request):
        if request.url.path.endswith("/messages"):
            return _response({"messages": [{"id": "m-1"}]})
        message = _full_message(
            "m-1",
            [
                _part(
                    "text/html",
                    html_body,
                ),
            ],
        )
        message["payload"]["headers"].append(
            {"name": "Message-ID", "value": "<event@example.test>"}
        )
        return _response(message)

    reader = _reader(gmail, respond, expose_message_links=True)
    result = await reader.read("read_message", {"query": "subject:Summit", "limit": 1})
    item = result["untrusted_external_content"][0]
    assert (
        item["gmail_web_link"]
        == "https://mail.google.com/mail/?authuser=owner%40example.com#all/thread-1"
    )
    assert item["rfc822_message_id"] == "<event@example.test>"
    assert item["extracted_links"] == [{"text": "here", "url": "https://summit.example/register"}]
    assert "[here](https://summit.example/register)" in item["body"]
    assert "javascript:" not in json.dumps(item)

    linked_notice = "Event information " * 10 + "booking closes 30 November 2026"
    html_body = f'<a href="https://summit.example/accommodation">{linked_notice}</a>'
    long_reader = _reader(gmail, respond, expose_message_links=True)
    long_result = await long_reader.read("read_message", {"query": "subject:Summit", "limit": 1})
    long_item = long_result["untrusted_external_content"][0]
    assert "booking closes 30 November 2026" in long_item["body"]
    assert long_item["body_truncated"] is False
    assert len(long_item["extracted_links"][0]["text"]) == 120
    assert long_item["extracted_links"][0]["url"] == "https://summit.example/accommodation"

    gmail.row["google_email"] = "other@example.com"
    with pytest.raises(GmailMetadataError, match="connection_changed"):
        await reader.require_current()


@pytest.mark.parametrize("budget", [None, 700])
async def test_a_read_email_names_its_files_and_gives_them_up_before_the_email(monkeypatch, budget):
    if budget:
        coverage = metadata_reader_module._COVERAGE_JSON_BYTES
        monkeypatch.setattr(metadata_reader_module, "_RESULT_JSON_BUDGET", budget + coverage)

    def respond(request):
        if request.url.path.endswith("/messages"):
            return _response({"messages": [{"id": "m-1"}]})
        files = [
            {"mimeType": "application/pdf", "filename": f"{index} {'plan' * 25}.pdf"}
            for index in range(7)
        ]
        return _response(_full_message("m-1", [_part("text/plain", "See the plan."), *files]))

    result = await _reader(_Gmail(), respond).read("read_message", {"query": "plan", "limit": 1})
    (item,) = result["untrusted_external_content"]
    assert item["body"] == "See the plan."
    assert len(item.get("attachments", [])) == (0 if budget else 5)
    assert result["coverage"]["content_shortened"] is True


async def test_long_tracking_links_are_dropped_before_an_email_is():
    ids = ["m-1", "m-2", "m-3"]
    links = "".join(
        f'<a href="https://track.example/{index}/{"x" * 450}">Open {index}</a>'
        for index in range(8)
    )

    def respond(request):
        if request.url.path.endswith("/messages"):
            return _response({"messages": [{"id": identity} for identity in ids]})
        identity = request.url.path.rsplit("/", 1)[-1]
        return _response(
            _full_message(
                identity, [_part("text/html", f"<p>News {identity} {'words ' * 700}</p>{links}")]
            )
        )

    result = await _reader(_Gmail(), respond, expose_message_links=True).read(
        "read_message", {"limit": 3}
    )
    items = result["untrusted_external_content"]
    assert [item["body"][:8] for item in items] == ["News m-1", "News m-2", "News m-3"]
    assert "extracted_links" not in items[-1]
    assert result["coverage"]["items_omitted"] is False
    assert result["coverage"]["content_shortened"] is True


async def test_thread_read_returns_each_message_body_in_thread_order():
    def respond(request):
        if request.url.path.endswith("/messages"):
            return _response({"messages": [{"id": "m-2", "threadId": "thread-1"}]})
        assert request.url.path.endswith("/threads/thread-1")
        assert request.url.params["format"] == "full"
        return _response(
            {
                "id": "thread-1",
                "messages": [
                    _full_message("m-1", [_part("text/plain", "First")], "Q"),
                    _full_message("m-2", [_part("text/plain", "Second")], "Re: Q"),
                ],
            }
        )

    result = await _reader(_Gmail(), respond).read("read_thread", {"query": "subject:Q"})
    items = result["untrusted_external_content"]
    assert [(i["source_ref"], i["body"]) for i in items] == [
        ("mail:1", "First"),
        ("mail:2", "Second"),
    ]


def _long_thread(count, broken=()):
    def respond(request):
        if request.url.path.endswith("/messages/m-1"):
            return _response({"id": "m-1", "threadId": "thread-1"})
        assert request.url.path.endswith("/threads/thread-1")
        messages = [
            {**_full_message(f"m-{n}", [_part("text/plain", f"Body {n}")]), "snippet": f"Line {n}"}
            for n in range(1, count + 1)
        ]
        for n in broken:
            messages[n - 1]["payload"]["parts"] = "not a list"
        return _response({"id": "thread-1", "messages": messages})

    return respond


async def test_reading_a_long_conversation_names_the_older_messages_that_did_not_fit():
    reader = _reader(_Gmail(), _long_thread(14))
    page = await reader.read_threads(message_ids=["m-1"], every_message=True)
    assert [i["body"] for i in page["untrusted_external_content"]] == [
        f"Body {n}" for n in range(5, 15)
    ]
    left_out = reader.left_out_messages()
    assert [identity for identity, _ in left_out] == ["m-1", "m-2", "m-3", "m-4"]
    head = left_out[0][1]
    assert set(head) == {"subject", "sender", "received_at", "preview"}
    assert (head["sender"], head["preview"]) == ("Alice", "Line 1")
    # Neither a provider id nor the older mail reaches the result a model could be shown.
    assert "m-1" not in json.dumps(page) and "Line 1" not in json.dumps(page)


@pytest.mark.parametrize(("opened", "shown"), [("m-1", [1, 4]), ("m-3", [1, 3, 4])])
async def test_an_open_conversation_shows_the_messages_its_list_counts(opened, shown):
    def respond(request):
        if "/messages/" in request.url.path:
            return _response({"id": opened, "threadId": "thread-1"})
        messages = [
            {**_full_message(f"m-{n}", [_part("text/plain", f"Body {n}")]), "labelIds": labels}
            for n, labels in enumerate((["INBOX"], ["DRAFT"], ["TRASH"], ["SENT"]), 1)
        ]
        return _response({"id": "thread-1", "messages": messages})

    page = await _reader(_Gmail(), respond).read_threads(message_ids=[opened], every_message=True)
    assert [i["body"] for i in page["untrusted_external_content"]] == [f"Body {n}" for n in shown]


async def test_the_formatted_body_is_for_the_owners_screen_and_never_in_the_result():
    page = "<table><tr><td>Total <b>15.00</b></td></tr></table><p style='display:none'>secret</p>"
    message = _full_message(
        "m-1",
        [
            {
                "mimeType": "multipart/alternative",
                "parts": [_part("text/plain", "Total 15.00"), _part("text/html", page)],
            },
            _part("text/html", "<b>attached</b>", filename="page.html"),
        ],
    )
    reader = _reader(_Gmail(), lambda request: _response(message))
    result = await reader.read_threads(message_ids=["m-1"], whole_thread=False)
    assert reader.message_html("m-1") == page
    assert reader.message_html("m-2") == ""
    # The result can be shown to a model, so neither the markup nor hidden words are in it.
    assert "<table>" not in json.dumps(result) and "secret" not in json.dumps(result)


def test_words_beside_the_formatted_part_are_kept_as_words():
    payload = {"parts": [_part("text/html", "<b>Hi</b>"), _part("text/plain", "Leave: <list>")]}
    assert message_html(payload) == (
        '<b>Hi</b><div style="white-space:pre-wrap">Leave: &lt;list&gt;</div>'
    )


def test_formatting_that_is_missing_too_large_or_unreadable_falls_back_to_text():
    assert message_html({"mimeType": "text/plain", "body": {"data": _b64("Hi")}}) == ""
    assert message_html(_part("text/html", "x" * 500_001)) == ""
    assert message_html({"parts": "not a list"}) == ""
    assert message_html(None) == ""


async def test_one_unreadable_message_keeps_its_place_only_when_the_owner_reads_the_conversation():
    page = await _reader(_Gmail(), _long_thread(3, broken=[2])).read_threads(
        message_ids=["m-1"], every_message=True
    )
    items = page["untrusted_external_content"]
    assert [(i["body"], i.get("unreadable")) for i in items] == [
        ("Body 1", None),
        ("", True),
        ("Body 3", None),
    ]
    # Checks and drafts still refuse a conversation they could not read in full.
    with pytest.raises(GmailMetadataError, match="invalid_response"):
        await _reader(_Gmail(), _long_thread(3, broken=[2])).read_threads(message_ids=["m-1"])


async def test_parallel_metadata_reads_are_bounded_and_keep_listing_order():
    import asyncio

    in_flight = 0
    peak = 0

    async def respond(request):
        nonlocal in_flight, peak
        if request.url.path.endswith("/messages"):
            return _response({"messages": [{"id": f"m-{n}"} for n in range(20)]})
        in_flight += 1
        peak = max(peak, in_flight)
        index = int(request.url.path.rsplit("-", 1)[-1])
        # Later messages answer first; the result must still follow the listing.
        await asyncio.sleep(0.001 * (20 - index))
        in_flight -= 1
        return _response(_message(f"m-{index}", subject=f"S{index}"))

    result = await _reader(_Gmail(), respond).read("list_recent", {"limit": 20})
    assert [i["subject"] for i in result["untrusted_external_content"]] == [
        f"S{n}" for n in range(20)
    ]
    assert 1 < peak <= 8


async def test_one_failed_parallel_read_fails_the_whole_page():
    def respond(request):
        if request.url.path.endswith("/messages"):
            return _response({"messages": [{"id": "m-1"}, {"id": "m-2"}]})
        if request.url.path.endswith("/m-2"):
            return _response({"error": "private"}, 503)
        return _response(_message("m-1"))

    with pytest.raises(GmailMetadataError, match="retryable"):
        await _reader(_Gmail(), respond).read("list_recent", {"limit": 2})


@pytest.mark.parametrize(
    "operation,args",
    [
        ("read_message", {"limit": 6}),
        ("read_message", {"query": "x\n"}),
        ("read_thread", {"limit": 2}),
        ("read_thread", {"mailbox": "trash"}),
    ],
)
async def test_body_read_arguments_are_bounded_before_io(operation, args):
    with pytest.raises(GmailMetadataError, match="invalid_argument"):
        await _reader(_Gmail(), lambda _: pytest.fail("provider called")).read(operation, args)


# --- Reviewed mailbox changes (archive, labels, read state, trash) ---------

_MODIFY = "https://www.googleapis.com/auth/gmail.modify"


class _ModifyGmail(_Gmail):
    def __init__(self, *, modify=True):
        super().__init__()
        if modify:
            self.row["scope_csv"] += f" {_MODIFY}"

    def is_configured(self):
        return True


class _ProposalDb:
    """In-memory stand-in for gmail_mailbox_action_proposals."""

    def __init__(self):
        self.rows = {}
        self.executed_receipts = []

    def execute_raw(self, sql, params):
        from types import SimpleNamespace

        if sql.lstrip().startswith("INSERT"):
            self.rows[params["proposal_id"]] = {**params, "status": "pending"}
            return SimpleNamespace(data=[])
        if "SET status = 'executing'" in sql:
            row = self.rows.get(params["proposal_id"])
            if not row or row["user_id"] != params["user_id"] or row["status"] != "pending":
                return SimpleNamespace(data=[])
            row["status"] = "executing"
            return SimpleNamespace(
                data=[
                    {
                        "action": row["action"],
                        "message_ids": json.loads(row["message_ids"]),
                        "label_id": row["label_id"],
                        "google_sub": row["google_sub"],
                    }
                ]
            )
        if "SET status = 'failed'" in sql:
            self.rows[params["proposal_id"]]["status"] = "failed"
        elif "SET status = 'executed'" in sql:
            self.rows[params["proposal_id"]]["status"] = "executed"
            self.executed_receipts.append(params["proposal_id"])
        elif "WHERE proposal_id" in sql:
            self.rows.pop(params["proposal_id"], None)
        return SimpleNamespace(data=[])


def _mailbox(gmail, db, handler):
    from hushh_mcp.services.gmail_mailbox_actions import GmailMailboxActions

    return GmailMailboxActions(gmail=gmail, db=db, transport=httpx.MockTransport(handler))


def _mailbox_provider(writes, labels=None):
    def respond(request):
        if request.method == "POST":
            writes.append(request)
            return httpx.Response(204 if request.url.path.endswith("batchModify") else 200)
        if request.url.path.endswith("/labels"):
            return _response({"labels": labels or []})
        if request.url.path.endswith("/messages"):
            return _response({"messages": [{"id": "m-1"}, {"id": "m-2"}]})
        return _response(_message(request.url.path.rsplit("/", 1)[-1]))

    return respond


@pytest.mark.parametrize(
    "action,label,add,remove",
    [
        ("archive", "", [], ["INBOX"]),
        ("mark_read", "", [], ["UNREAD"]),
        ("mark_unread", "", ["UNREAD"], []),
        ("add_label", "receipts", ["Label_7"], []),
        ("remove_label", "Receipts", [], ["Label_7"]),
        ("add_label", "Starred", ["STARRED"], []),
    ],
)
async def test_mailbox_change_runs_only_after_review_with_exact_labels(
    action, label, add, remove, monkeypatch
):
    # Opaque random proposals can legitimately contain a short provider-ID
    # substring. Reproduce that collision without making privacy depend on luck.
    ids = iter(("synthetic_m-1_m-2_confirmation", "synthetic_inverse"))
    monkeypatch.setattr(
        "hushh_mcp.services.gmail_mailbox_actions.secrets.token_urlsafe",
        lambda _: next(ids),
    )
    writes = []
    labels = [
        {"id": "Label_7", "name": "Receipts", "type": "user"},
        {"id": "STARRED", "name": "STARRED", "type": "system"},
        {"id": "TRASH", "name": "TRASH", "type": "system"},
    ]
    db = _ProposalDb()
    service = _mailbox(_ModifyGmail(), db, _mailbox_provider(writes, labels))

    proposal = await service.propose(
        user_id="owner",
        action=action,
        query="from:alice",
        mailbox="inbox",
        limit=2,
        label=label,
        require_access=_allowed,
    )
    # Proposing resolves and stores targets; Gmail is not changed yet.
    assert proposal["status"] == "confirmation_required"
    assert writes == []

    def assert_private_targets_absent(packet):
        serialized = json.dumps(packet)
        assert all(json.dumps(identity) not in serialized for identity in ["m-1", "m-2"])

    assert_private_targets_absent(proposal)
    # Negative control: a raw provider target in the public preview still fails.
    leaked = deepcopy(proposal)
    leaked["preview"]["message_ids"] = ["m-1", "m-2"]
    with pytest.raises(AssertionError):
        assert_private_targets_absent(leaked)

    result = await service.execute(user_id="owner", proposal_id=proposal["proposal_id"])
    if action == "archive":
        undo = result.pop("undo")
        assert undo["proposal_id"] != proposal["proposal_id"]
        reverse = db.rows[undo["proposal_id"]]
        assert reverse["action"] == "add_label" and reverse["label_id"] == "INBOX"
        assert json.loads(reverse["message_ids"]) == ["m-1", "m-2"]
    assert result == {"status": "executed", "action": action, "count": 2}
    assert db.executed_receipts == [proposal["proposal_id"]]
    assert len(writes) == 1
    assert writes[0].url.path.endswith("/messages/batchModify")
    assert json.loads(writes[0].content) == {
        "ids": ["m-1", "m-2"],
        "addLabelIds": add,
        "removeLabelIds": remove,
    }
    # Single use: the same confirmation cannot run twice.
    with pytest.raises(GmailApiError, match="no longer available"):
        await service.execute(user_id="owner", proposal_id=proposal["proposal_id"])
    assert len(writes) == 1


async def test_trash_moves_each_reviewed_message_to_trash_and_never_deletes():
    writes = []
    service = _mailbox(_ModifyGmail(), _ProposalDb(), _mailbox_provider(writes))
    proposal = await service.propose(
        user_id="owner",
        action="trash",
        query="",
        mailbox="inbox",
        limit=2,
        label="",
        require_access=_allowed,
    )
    await service.execute(user_id="owner", proposal_id=proposal["proposal_id"])
    assert sorted(w.url.path.rsplit("/messages/", 1)[-1] for w in writes) == [
        "m-1/trash",
        "m-2/trash",
    ]
    assert all(w.method == "POST" for w in writes)


@pytest.mark.parametrize(
    "failure_status,expected_status",
    [(400, "partially_executed"), (503, "outcome_unknown")],
)
async def test_trash_failure_reports_confirmed_prefix_and_consumes_review(
    failure_status, expected_status
):
    writes = []
    db = _ProposalDb()
    listing = _mailbox_provider([], [])

    def provider(request):
        if request.method != "POST":
            return listing(request)
        writes.append(request)
        return httpx.Response(200 if len(writes) == 1 else failure_status)

    service = _mailbox(_ModifyGmail(), db, provider)
    proposal = await service.propose(
        user_id="owner",
        action="trash",
        query="",
        mailbox="inbox",
        limit=2,
        label="",
        require_access=_allowed,
    )
    result = await service.execute(user_id="owner", proposal_id=proposal["proposal_id"])
    assert result == {"status": expected_status, "action": "trash", "count": 1, "total": 2}
    assert db.rows[proposal["proposal_id"]]["status"] == "executing"
    with pytest.raises(GmailApiError) as replay_refused:
        await service.execute(user_id="owner", proposal_id=proposal["proposal_id"])
    assert replay_refused.value.code == "GMAIL_MAILBOX_PROPOSAL_UNAVAILABLE"
    assert len(writes) == 2


async def test_batch_modify_503_is_unknown_and_cannot_be_replayed():
    writes = []
    db = _ProposalDb()
    listing = _mailbox_provider([], [])

    def provider(request):
        if request.method != "POST":
            return listing(request)
        writes.append(request)
        return httpx.Response(503)

    service = _mailbox(_ModifyGmail(), db, provider)
    proposal = await service.propose(
        user_id="owner",
        action="archive",
        query="from:alice",
        mailbox="inbox",
        limit=2,
        label="",
        require_access=_allowed,
    )
    result = await service.execute(user_id="owner", proposal_id=proposal["proposal_id"])
    assert result == {"status": "outcome_unknown", "action": "archive", "count": 0, "total": 2}
    with pytest.raises(GmailApiError) as replay_refused:
        await service.execute(user_id="owner", proposal_id=proposal["proposal_id"])
    assert replay_refused.value.code == "GMAIL_MAILBOX_PROPOSAL_UNAVAILABLE"
    assert len(writes) == 1


async def test_trash_timeout_is_bounded_and_review_cannot_be_replayed(monkeypatch):
    from hushh_mcp.services import gmail_mailbox_actions

    monkeypatch.setattr(gmail_mailbox_actions, "_TRASH_TIMEOUT_SECONDS", 0.01)
    writes = []
    db = _ProposalDb()
    listing = _mailbox_provider([], [])

    async def provider(request):
        if request.method != "POST":
            return listing(request)
        writes.append(request)
        await asyncio.sleep(0.1)
        return httpx.Response(200)

    service = _mailbox(_ModifyGmail(), db, provider)
    proposal = await service.propose(
        user_id="owner",
        action="trash",
        query="",
        mailbox="inbox",
        limit=2,
        label="",
        require_access=_allowed,
    )
    result = await service.execute(user_id="owner", proposal_id=proposal["proposal_id"])
    assert result["status"] == "outcome_unknown"
    assert result["count"] == 0
    assert db.rows[proposal["proposal_id"]]["status"] == "executing"
    with pytest.raises(GmailApiError) as replay_refused:
        await service.execute(user_id="owner", proposal_id=proposal["proposal_id"])
    assert replay_refused.value.code == "GMAIL_MAILBOX_PROPOSAL_UNAVAILABLE"
    assert len(writes) == 2


async def test_unapproved_or_foreign_proposals_never_reach_gmail():
    writes = []
    gmail = _ModifyGmail()
    db = _ProposalDb()
    service = _mailbox(gmail, db, _mailbox_provider(writes))
    proposal = await service.propose(
        user_id="owner",
        action="archive",
        query="from:alice",
        mailbox="inbox",
        limit=2,
        label="",
        require_access=_allowed,
    )
    # Negative control: no confirmation, a guessed id, or another owner's
    # confirmation never calls Gmail.
    for owner, proposal_id in [("owner", "gmod_guessed"), ("intruder", proposal["proposal_id"])]:
        with pytest.raises(GmailApiError, match="no longer available"):
            await service.execute(user_id=owner, proposal_id=proposal_id)
    # A different Gmail account connected since review cannot receive the IDs.
    gmail.row["google_sub"] = "another-account"
    with pytest.raises(GmailApiError, match="connection changed"):
        await service.execute(user_id="owner", proposal_id=proposal["proposal_id"])
    assert writes == []
    assert db.rows[proposal["proposal_id"]]["status"] == "failed"


async def test_mailbox_receipt_outage_preserves_provider_success_and_prevents_replay():
    class ReceiptOutage(_ProposalDb):
        def execute_raw(self, sql, params):
            if "SET status = 'executed'" in sql:
                raise RuntimeError("receipt unavailable")
            return super().execute_raw(sql, params)

    db = ReceiptOutage()
    writes = []
    service = _mailbox(_ModifyGmail(), db, _mailbox_provider(writes))
    proposal = await service.propose(
        user_id="owner",
        action="archive",
        query="from:alice",
        mailbox="inbox",
        limit=2,
        label="",
        require_access=_allowed,
    )
    assert (await service.execute(user_id="owner", proposal_id=proposal["proposal_id"]))[
        "status"
    ] == "executed"
    assert len(writes) == 1
    with pytest.raises(GmailApiError, match="no longer available"):
        await service.execute(user_id="owner", proposal_id=proposal["proposal_id"])
    assert len(writes) == 1


async def test_archive_fails_before_provider_write_if_undo_cannot_be_reserved(monkeypatch):
    from hushh_mcp.services.gmail_mailbox_actions import GmailApiError

    writes = []
    service = _mailbox(_ModifyGmail(), _ProposalDb(), _mailbox_provider(writes))
    review = await service.propose(
        user_id="owner",
        action="archive",
        query="from:alice",
        mailbox="inbox",
        limit=2,
        label="",
        require_access=_allowed,
    )

    async def unavailable(*args, **kwargs):
        raise RuntimeError("store unavailable")

    monkeypatch.setattr(service, "_restore_proposal", unavailable)
    with pytest.raises(GmailApiError) as error:
        await service.execute(user_id="owner", proposal_id=review["proposal_id"])
    assert error.value.code == "GMAIL_MAILBOX_PROPOSAL_UNAVAILABLE"
    assert not writes


async def test_mailbox_change_without_modify_grant_asks_for_it_before_any_read(monkeypatch):
    from hushh_mcp.agents.email.mailbox_tools import propose_gmail_mailbox_change
    from hushh_mcp.services import gmail_mailbox_actions

    service = _mailbox(
        _ModifyGmail(modify=False), _ProposalDb(), lambda _: pytest.fail("provider called")
    )
    context = _mailbox_context(monkeypatch)
    state = context.state
    original = gmail_mailbox_actions._service
    gmail_mailbox_actions._service = service
    try:
        result = await propose_gmail_mailbox_change(context, action="archive", query="from:a")
    finally:
        gmail_mailbox_actions._service = original
    assert result["status"] == "connection_required"
    payload = state["hussh:pending_directive:gmail_mailbox"]["payload"]
    assert payload == {
        "type": "gmail.connect",
        "purpose": "modify",
        "summary": payload["summary"],
        "confirmLabel": "Allow Gmail changes",
    }
    assert "directive" not in result


async def test_proposal_card_carries_subjects_but_the_model_result_does_not(monkeypatch):
    from hushh_mcp.agents.email.mailbox_tools import propose_gmail_mailbox_change
    from hushh_mcp.services import gmail_mailbox_actions

    writes = []
    service = _mailbox(_ModifyGmail(), _ProposalDb(), _mailbox_provider(writes))
    context = _mailbox_context(monkeypatch)
    state = context.state
    original = gmail_mailbox_actions._service
    gmail_mailbox_actions._service = service
    try:
        result = await propose_gmail_mailbox_change(
            context, action="mark_read", query="subject:plan", limit=2
        )
    finally:
        gmail_mailbox_actions._service = original
    payload = state["hussh:pending_directive:gmail_mailbox"]["payload"]
    assert payload["type"] == "gmail.execute_mailbox_proposal"
    assert payload["confirmLabel"] == "Mark as read"
    assert [m["subject"] for m in payload["messages"]] == ["Project plan", "Project plan"]
    assert result["status"] == "confirmation_required" and result["count"] == 2
    assert "Project plan" not in json.dumps(result)
    assert writes == []


def _mailbox_context(monkeypatch, *, sdk_owner="owner", authorized=True):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from hushh_mcp.one_adk import workspace_mcp_tools
    from hushh_mcp.one_adk.request_secrets import store_request_secret

    monkeypatch.setattr(workspace_mcp_tools, "pod_mode", lambda: False)
    monkeypatch.setattr(workspace_mcp_tools, "connector_feature_enabled", lambda *args: True)
    monkeypatch.setattr(
        workspace_mcp_tools, "validate_first_party_owner_token", AsyncMock(return_value=authorized)
    )
    return SimpleNamespace(
        user_id=sdk_owner,
        state={
            "hussh:user_id": "owner",
            "temp:one_execution_surface": "typed_chat",
            workspace_mcp_tools.WORKSPACE_CHAT_ADMISSION_STATE: True,
            "hussh:consent_token": store_request_secret("synthetic-owner-token"),
        },
    )


@pytest.mark.parametrize("case", ["query", "ordinal", "label_alias", "empty", "mixed", "replaced"])
async def test_archive_when_planning_is_unavailable_still_reviews_only_explicit_targets(
    monkeypatch, case
):
    """A timeout can neither block a scoped review nor broaden an offered selection."""
    from unittest.mock import AsyncMock

    from hushh_mcp.agents.email import mailbox_tools
    from hushh_mcp.one_adk import turn_dispatch as dispatch
    from hushh_mcp.services.email_delegated_read import make_mail_read_offer

    db, writes = _ProposalDb(), []
    service = _mailbox(_ModifyGmail(), db, _mailbox_provider(writes))
    monkeypatch.setattr(mailbox_tools, "get_gmail_mailbox_actions", lambda: service)
    context = _mailbox_context(monkeypatch)
    context.invocation_id = "turn"
    context.state["hussh:conversation_id"] = "chat"
    offer = make_mail_read_offer(
        {"account": "synthetic-account", "mailbox": "inbox", "message_ids": ["m-1", "m-2"]},
        owner_id="owner",
        conversation_id="chat",
    )
    assert offer
    context.state["hussh:mail_read_offer"] = offer
    monkeypatch.setattr(dispatch, "_read", AsyncMock(side_effect=TimeoutError))
    text = "Archive from Alice" + "x" * 6000 if case == "query" else "Archive the second one"
    from google.genai import types

    context.user_content = types.Content(role="user", parts=[types.Part(text=text)])
    assert (await dispatch._prepare(context, text))["unavailable"]
    if case == "replaced":
        offer["message_ids"].reverse()

    alias = case == "label_alias"
    answer = await mailbox_tools.propose_gmail_mailbox_change(
        context,
        action="remove_label" if alias else "archive",
        label="INBOX" if alias else "",
        query="from:alice" if case in {"query", "mixed"} else "",
        ordinals=None if case in {"query", "empty"} else [2],
    )
    card = context.state.get("hussh:pending_directive:gmail_mailbox")
    assert not writes
    if case in {"empty", "mixed", "replaced"}:
        assert answer["reason_code"] == "archive_scope_required"
        assert not card and not db.rows
        return
    assert answer["status"] == "confirmation_required"
    assert card["payload"]["action"] == "archive"
    saved = db.rows[card["payload"]["proposalId"]]
    assert saved["status"] == "pending"
    assert json.loads(saved["message_ids"]) == (["m-1", "m-2"] if case == "query" else ["m-2"])


@pytest.mark.parametrize("tool", ["propose_gmail_mailbox_change", "propose_gmail_todo"])
@pytest.mark.parametrize("sdk_owner,authorized", [("other", True), ("owner", False)])
async def test_mailbox_proposal_refuses_unbound_or_revoked_owner(
    monkeypatch, sdk_owner, authorized, tool
):
    from hushh_mcp.agents.email import mailbox_tools

    monkeypatch.setattr(
        mailbox_tools, "get_gmail_mailbox_actions", lambda: pytest.fail("service accessed")
    )
    context = _mailbox_context(monkeypatch, sdk_owner=sdk_owner, authorized=authorized)
    result = await getattr(mailbox_tools, tool)(
        context, **({"action": "archive"} if tool == "propose_gmail_mailbox_change" else {})
    )
    assert result["status"] == "unavailable"
    assert "hussh:pending_directive:gmail_mailbox" not in context.state


@pytest.mark.parametrize("reconnect", [False, True])
async def test_mailbox_execution_rechecks_account_after_token_refresh(monkeypatch, reconnect):
    gmail, writes = _ModifyGmail(), []
    service = _mailbox(gmail, _ProposalDb(), _mailbox_provider(writes))
    proposal = await service.propose(
        user_id="owner",
        action="archive",
        query="from:alice",
        mailbox="inbox",
        limit=2,
        label="",
        require_access=_allowed,
    )

    async def refresh(*, user_id):
        gmail.row["token_updated_at"] = "refreshed"
        if reconnect:
            gmail.row["google_sub"] = "another-account"
        return "synthetic-refreshed", deepcopy(gmail.row)

    monkeypatch.setattr(gmail, "_ensure_access_token", refresh)
    if reconnect:
        with pytest.raises(GmailApiError) as caught:
            await service.execute(user_id="owner", proposal_id=proposal["proposal_id"])
        assert caught.value.code == "GMAIL_MAILBOX_CONNECTION_CHANGED"
        assert writes == []
    else:
        assert (await service.execute(user_id="owner", proposal_id=proposal["proposal_id"]))[
            "status"
        ] == "executed"
        assert len(writes) == 1


@pytest.mark.parametrize("failure", ["lost_response", "partial_trash", "cleanup"])
async def test_mailbox_never_retries_an_ambiguous_or_completed_write(failure):
    writes, db = [], _ProposalDb()
    normal = _mailbox_provider(writes)

    def provider(request):
        if request.method == "POST":
            if failure == "lost_response":
                writes.append(request)
                raise httpx.ReadError("synthetic lost response", request=request)
            if failure == "partial_trash" and "/m-2/" in request.url.path:
                return httpx.Response(403)
        return normal(request)

    service = _mailbox(_ModifyGmail(), db, provider)
    proposal = await service.propose(
        user_id="owner",
        action="trash" if failure == "partial_trash" else "archive",
        query="from:alice",
        mailbox="inbox",
        limit=2,
        label="",
        require_access=_allowed,
    )
    if failure == "cleanup":
        execute_raw = db.execute_raw

        def unavailable_cleanup(sql, params):
            if sql.lstrip().startswith("DELETE") and "WHERE proposal_id" in sql:
                raise RuntimeError("synthetic receipt cleanup failure")
            return execute_raw(sql, params)

        db.execute_raw = unavailable_cleanup
        assert (await service.execute(user_id="owner", proposal_id=proposal["proposal_id"]))[
            "status"
        ] == "executed"
    else:
        result = await service.execute(user_id="owner", proposal_id=proposal["proposal_id"])
        assert result["status"] == (
            "outcome_unknown" if failure == "lost_response" else "partially_executed"
        )
        assert result["count"] == (0 if failure == "lost_response" else 1)
    count = len(writes)
    assert count > 0
    with pytest.raises(GmailApiError):
        await service.execute(user_id="owner", proposal_id=proposal["proposal_id"])
    assert len(writes) == count


async def test_gmail_todo_card_uses_opaque_ids_and_keeps_email_details_out_of_model_result(
    monkeypatch,
):
    from hushh_mcp.agents.email import mailbox_tools

    class Reader:
        def __init__(self, *, gmail, user_id, require_access):
            assert user_id == "owner"
            self.require_access = require_access

        async def read(self, operation, arguments):
            assert operation == "search_inbox"
            assert arguments == {
                "mailbox": "inbox",
                "limit": 2,
                "query": "subject:plan",
            }
            await self.require_access()
            return {
                "untrusted_external_content": [
                    {
                        "subject": "Project plan",
                        "sender": "Alice",
                        "received_at": "2026-10-09T08:30:00Z",
                    }
                ],
                "truncated": False,
            }

    monkeypatch.setattr(mailbox_tools, "GmailMetadataReader", Reader)
    monkeypatch.setattr(mailbox_tools, "get_gmail_receipts_service", lambda: object())
    context = _mailbox_context(monkeypatch)
    state = context.state

    result = await mailbox_tools.propose_gmail_todo(
        context,
        query="subject:plan",
        limit=2,
    )

    payload = state["hussh:pending_directive:gmail_mailbox:todo"]["payload"]
    assert payload["type"] == "gmail.create_todos"
    assert payload["confirmLabel"] == "Add to To-do list"
    assert payload["messages"] == [
        {
            "subject": "Project plan",
            "sender": "Alice",
            "receivedAt": "2026-10-09T08:30:00Z",
        }
    ]
    assert payload["todos"] == [
        {
            "id": f"{payload['proposalId']}:1",
            "title": "Follow up: Project plan",
        }
    ]
    assert "Project plan" not in json.dumps(result)
    assert "gmail-message-id" not in json.dumps(payload)

    # Only the private, owner-bound state delta can deliver this proposal to the app.
    from google.adk.events import Event, EventActions

    from hushh_mcp.one_adk.native_chat_output import _client_directive_frames

    key = "hussh:pending_directive:gmail_mailbox:todo"
    event = Event(author="one", actions=EventActions(state_delta={key: state[key]}))
    (frame,) = _client_directive_frames(event)
    assert json.loads(frame.split("data: ", 1)[1])["payload"] == payload
    event.actions.state_delta = {"hussh:pending_directive": state[key]}
    assert not _client_directive_frames(event)


@pytest.mark.parametrize("scope", ["", "https://www.googleapis.com/auth/gmail.send"])
async def test_missing_read_permission_refuses_before_token_refresh(scope):
    gmail = _Gmail()
    gmail.row["scope_csv"] = scope

    async def no_refresh(**kwargs):
        pytest.fail("a missing permission must not refresh credentials")

    gmail._ensure_access_token = no_refresh
    with pytest.raises(GmailMetadataError, match="reconnect_required"):
        await _reader(gmail, lambda _: pytest.fail("provider called")).read("list_recent", {})


async def test_toolbar_counts_are_conversations_like_the_lists():
    asked = []

    def respond(request):
        label = request.url.path.rsplit("/", 1)[-1]
        asked.append((label, request.url.params["fields"]))
        return _response(
            {"messagesTotal": 5, "threadsTotal": 3, "messagesUnread": 9, "threadsUnread": 4}
        )

    result = await _reader(_Gmail(), respond).folder_counts(inbox_after=1700000000)
    assert result == {"inbox": 4, "drafts": 3, "sent": 3, "inbox_after": 1700000000}
    assert sorted(asked) == [
        ("DRAFT", "threadsTotal"),
        ("INBOX", "threadsUnread"),
        ("SENT", "threadsTotal"),
    ]


@pytest.mark.parametrize("invalid", [None, False, -1, "9"])
async def test_toolbar_counts_omit_an_uncertain_unread_number(invalid):
    result = await _reader(
        _Gmail(), lambda _: _response({"threadsUnread": invalid, "threadsTotal": 5})
    ).folder_counts(inbox_after=1700000000)
    assert result == {"inbox": None, "drafts": 5, "sent": 5, "inbox_after": 1700000000}


@pytest.mark.parametrize("invalid", [None, False, -1, "9"])
async def test_toolbar_counts_missing_or_invalid_are_not_zero(invalid):
    with pytest.raises(GmailMetadataError, match="retryable"):
        await _reader(_Gmail(), lambda _: _response({"threadsTotal": invalid})).folder_counts(
            inbox_after=1700000000
        )


def _quoting_thread(count):
    """A real-shaped thread: each reply carries everything before it, quoted."""
    messages, history = [], ""
    for n in range(1, count + 1):
        own = f"Point {n}: " + f"the partners settled detail number {n} of the plan. " * 6
        quoted = "\n".join(f"> {line}" for line in history.split("\n")) if history else ""
        body = own + (f"\n\nOn day {n - 1} someone wrote:\n{quoted}" if quoted else "")
        message = _full_message(f"m-{n}", [_part("text/plain", body)])
        message["payload"]["headers"] += [
            {"name": "To", "value": "Priya <d@example.com>, Leo <t@example.com>"},
            {"name": "Cc", "value": "Owner <owner@example.com>"},
        ]
        messages.append(message)
        history = body
    messages[1]["labelIds"] = ["DRAFT"]
    return messages


async def _read_whole(messages, **kwargs):
    reader = _reader(
        _Gmail(),
        lambda _request: _response({"id": "thread-1", "messages": messages}),
        expose_message_links=True,
    )
    return await reader.read_threads(thread_ids=["thread-1"], **kwargs)


async def test_chat_reads_a_long_thread_whole_and_without_repeating_it():
    # UAT 26 Dec, items 14, 29 and 31: "read the full thread" gave six shortened messages.
    page = await _read_whole(_quoting_thread(24), long_thread=True)
    items = page["untrusted_external_content"]
    assert len(items) == 24 and not page["truncated"]
    for n, item in enumerate(items, 1):
        assert item["body"].startswith(f"Point {n}:") and not item["body_truncated"]
        assert item["body"].count("the partners settled") == 6


@pytest.mark.parametrize("references", [10, 80])
async def test_a_specialist_thread_that_cannot_fit_keeps_its_newest_messages(references):
    messages = _quoting_thread(40)
    for n, message in enumerate(messages, 1):
        message["payload"]["parts"] = [_part("text/plain", f"Point {n}: " + f"fact {n} " * 200)]
        message["payload"]["headers"].append({"name": "References", "value": "<r@x> " * references})

    def respond(request):
        if request.url.path.endswith("/messages"):
            return _response({"messages": [{"id": "m-40", "threadId": "thread-1"}]})
        return _response({"id": "thread-1", "messages": messages})

    reader = _reader(_Gmail(), respond, expose_message_links=True)
    page = await reader.read("read_thread", {"query": "subject:Plan", "mailbox": "anywhere"})
    items = page["untrusted_external_content"]
    assert items[-1]["body"].startswith("Point 40:") and page["coverage"]["items_omitted"]
    assert [i["source_ref"] for i in items] == [f"mail:{n}" for n in range(1, len(items) + 1)]
    assert reader.offered_message_ids()[-1] == "m-40"
    # The private agent refuses a larger result, so the whole read would fail.
    assert len(json.dumps(page).encode()) <= 24_000


async def test_a_thread_shortens_its_oldest_messages_first():
    messages = _quoting_thread(20)
    for n, message in enumerate(messages, 1):
        message["payload"]["parts"] = [_part("text/plain", f"Point {n}: " + "x" * 1500)]
    messages[3]["payload"]["parts"] = [{"mimeType": "text/plain", "body": {"data": "a"}}]

    def respond(request):
        if request.url.path.endswith("/messages"):
            return _response({"messages": [{"id": "m-20", "threadId": "thread-1"}]})
        return _response({"id": "thread-1", "messages": messages})

    page = await _reader(_Gmail(), respond).read(
        "read_thread", {"query": "subject:Plan", "mailbox": "anywhere"}
    )
    items = page["untrusted_external_content"]
    assert [item["body_truncated"] for item in items[-5:]] == [False] * 5
    assert items[0]["body_truncated"]
    # One message that cannot be decoded keeps its place instead of failing the thread.
    assert [n for n, item in enumerate(items) if item.get("unreadable")] == [3]
    chat = await _read_whole(messages, long_thread=True)
    assert chat["untrusted_external_content"][3]["unreadable"]


def test_the_oldest_messages_of_a_long_thread_are_shortened_but_never_emptied():
    from hushh_mcp.services.gmail_metadata_reader import _newest_first_budget

    assert _newest_first_budget([], 60000) is False
    for count, size, budget in ((40, 4000, 60000), (10, 25000, 60000), (10, 3000, 16000)):
        items = [{"received_at": f"2026-12-{n:03}", "body": "x" * size} for n in range(count)]
        assert _newest_first_budget(items, budget)
        kept = [len(item["body"]) for item in items]
        assert min(kept) >= budget // (2 * count) and sum(kept) <= budget
        assert kept[-1] == size  # The newest is whole.


async def test_two_emails_shown_newest_first_keep_the_original_whole():
    first, second = _quoting_thread(2)
    first["internalDate"], second["internalDate"] = "1000", "2000"
    by_id = {"m-1": first, "m-2": second}

    def respond(request):
        if request.url.path.endswith("/messages"):
            return _response(
                {"messages": [{"id": f"m-{n}", "threadId": "thread-1"} for n in (2, 1)]}
            )
        return _response(by_id[request.url.path.rsplit("/", 1)[-1]])

    page = await _reader(_Gmail(), respond).read(
        "read_message", {"limit": 2, "query": "from:someone", "mailbox": "anywhere"}
    )
    newer, older = (item["body"] for item in page["untrusted_external_content"])
    assert older.count("the partners settled") == 6
    assert newer.count("the partners settled") == 6 and newer.endswith("[repeats earlier messages]")


def test_the_owner_is_never_hidden_in_a_long_recipient_list():
    from hushh_mcp.services.gmail_metadata_reader import _recipient_label

    value = ", ".join(f"P{n} <p{n}@example.com>" for n in range(9)) + ", owner@example.com"
    assert "the mailbox owner (+2 more)" in _recipient_label(value, 8, "owner@example.com")


async def test_a_thread_says_which_message_is_a_draft_and_who_was_asked():
    # Items 14, 15 and 29: a draft was retold as sent, and someone else's task as the owner's.
    for kwargs in ({"long_thread": True}, {}):
        items = (await _read_whole(_quoting_thread(3), **kwargs))["untrusted_external_content"]
        assert [item.get("draft", False) for item in items] == [False, True, False]
        assert {(item["to"], item["cc"]) for item in items} == {("Priya, Leo", "the mailbox owner")}


async def test_a_list_marks_a_draft_too():
    draft = {**_message("m-1"), "labelIds": ["DRAFT"]}

    def respond(request):
        if request.url.path.endswith("/messages"):
            return _response({"messages": [{"id": "m-1", "threadId": "thread-1"}]})
        return _response(draft)

    reader = _reader(_Gmail(), respond)
    result = await reader.read("search_inbox", {"query": "plan", "mailbox": "anywhere"})
    assert result["untrusted_external_content"][0]["draft"] is True


@pytest.mark.parametrize(
    ("reply", "kept"),
    [
        # The quote goes, whatever marks it and however it was wrapped again.
        (
            "Yes.\n\nMaya a écrit :\n> The budget is ready for review\n> today by the whole team.",
            "Yes.",
        ),
        (
            "Yes.\n\nThe budget is ready for review today by the whole team.\n"
            "It was shared with everyone on Monday.",
            "Yes.",
        ),
        # One repeated line without a quote mark can be the answer.
        (
            "I read it.\n\nThe budget is ready for review today by the whole team.",
            "I read it.\n\nThe budget is ready",
        ),
        # Short words that happen to repeat stay, and so does an answer inside a quote.
        ("Thanks", "Thanks"),
        ("Approved.\nThanks", "Approved.\nThanks"),
        ("Hi,\n\nMaya a écrit :\n> The budget is ready for review today\n\nThanks", "Thanks"),
        ("Yes, the\nbudget is ready for review", "budget is ready for review"),
        (
            "> The budget is ready for review today by the whole team.\nApproved, send it.",
            "Approved, send it.",
        ),
        # A reply that is only a repeat is still what they wrote.
        (
            "The budget is ready for review today by the whole team.",
            "The budget is ready for review today by the whole team.",
        ),
    ],
)
def test_only_repeated_quotes_are_dropped_from_a_reply(reply, kept):
    from hushh_mcp.services.gmail_message_text import bare_text, without_repeated_tail

    earlier = (
        "The budget is ready for review today by the whole team.\n"
        "It was shared with everyone on Monday.\nThanks"
    )
    result = without_repeated_tail(
        reply, bare_text(earlier), set(map(bare_text, earlier.split("\n")))
    )
    assert kept in result
    if reply.startswith("Yes."):
        assert "budget" not in result and result.endswith("[repeats earlier messages]")
    else:
        assert result == reply


@pytest.mark.parametrize("sorted_into_tabs", [True, False])
async def test_an_unsent_draft_is_not_an_answer_and_a_request_names_who_was_asked(sorted_into_tabs):
    # UAT 26 Dec, item 32: Gmail matched nothing in Primary, so One said "0 threads".
    searches = []
    now = int(time.time() * 1000)
    asked = {**_message("m-1"), "internalDate": str(now - 60_000)}
    asked["payload"]["headers"] += [
        {"name": "To", "value": "Priya <d@example.com>"},
        {"name": "Cc", "value": "Owner <owner@example.com>"},
    ]
    draft = {**_message("m-2"), "internalDate": str(now), "labelIds": ["DRAFT"]}
    draft["payload"]["headers"] = [
        {"name": "From", "value": "Owner <owner@example.com>"},
        {"name": "Subject", "value": "Re: Project plan"},
    ]
    threads = {"thread-1": [asked, draft], "thread-2": [draft]}

    def respond(request):
        if request.url.path.endswith("/messages"):
            searches.append(request.url.params["q"])
            # Automated mail must not use up the 25 places.
            assert "-{from:noreply" in searches[-1]
            if "category:primary" in searches[-1] and not sorted_into_tabs:
                return httpx.Response(204)
            return _response(
                {"messages": [{"id": f"m-{n}", "threadId": f"thread-{n}"} for n in (1, 2)]}
            )
        assert {"To", "Cc"} <= set(request.url.params.get_list("metadataHeaders"))
        identity = request.url.path.rsplit("/", 1)[-1]
        return _response({"id": identity, "messages": threads[identity]})

    result = await _reader(_Gmail(), respond).read("list_needs_reply", {})
    (row,) = result["untrusted_external_content"]
    assert (row["sender"], row["to"], row["cc"]) == ("Alice", "Priya", "the mailbox owner")
    assert len(searches) == (1 if sorted_into_tabs else 2)
    # Primary can match Updates mail too, so the other tabs are left out by name every time.
    others = {"promotions", "social", "updates", "forums"}
    assert all(f"-category:{tab}" in search for search in searches for tab in others)
    assert "category:primary" not in searches[-1] or sorted_into_tabs


async def test_recent_mail_from_people_leaves_out_machines_and_still_fills_the_page():
    read = []

    def respond(request):
        if request.url.path.endswith("/messages"):
            assert request.url.params["maxResults"] == "36"
            return _response(
                {"messages": [{"id": f"m-{n}", "threadId": f"t-{n}"} for n in range(36)]}
            )
        number = int(request.url.path.rsplit("-", 1)[1])
        read.append(number)
        message = {**_message(f"m-{number}"), "threadId": f"t-{number}"}
        # Eight of the first twelve were sent by a machine, from addresses like a person's.
        if number < 8:
            message["payload"]["headers"] += [
                {"name": "List-Unsubscribe", "value": "<https://example.com/stop>"}
            ]
        # A discussion list has the same header, and people write to it.
        if number in {7, 8}:
            message["payload"]["headers"] += [
                {"name": "List-Post", "value": "<mailto:group@example.com>"}
            ]
        return _response(message)

    reader = _reader(_Gmail(), respond)
    page = await reader.recent_from_people("in:inbox", automated=machine_kind)
    assert reader.offered_message_ids() == tuple(f"m-{n}" for n in range(7, 19))
    assert len(page["untrusted_external_content"]) == 12
    assert len(read) == 24  # Bounded, and it stops once the page is full.


async def test_conversation_rows_leave_out_one_that_is_gone():
    def respond(request):
        identity = request.url.path.rsplit("/", 1)[-1]
        if identity == "t-gone":
            return httpx.Response(404, json={"error": {"code": 404}})
        messages = [
            {**_message("m-1"), "internalDate": "1000"},
            {**_message("m-2"), "internalDate": "2000"},
        ]
        return _response({"id": identity, "messages": messages})

    (row,) = await _reader(_Gmail(), respond).conversation_rows(["t-gone", "t-1"])
    assert (row["thread_id"], row["message_id"], row["sender"]) == ("t-1", "m-2", "Alice")
