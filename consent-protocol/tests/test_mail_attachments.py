"""Files the owner attaches to a reply: held privately, bounded, reviewed by digest, then sent."""

from __future__ import annotations

import base64
import json
from email import message_from_bytes, policy
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest

from hushh_mcp.services import pod_connector_credentials as credentials
from hushh_mcp.services.gmail_delivery_service import GmailReplyContext
from hushh_mcp.services.gmail_receipts_service import GmailApiError
from hushh_mcp.services.mail_attachment_staging import (
    MAX_FILE_BYTES,
    MAX_MESSAGE_BYTES,
    MAX_MESSAGE_FILES,
    AttachmentRefused,
    AttachmentStaging,
    clean_mime,
    clean_name,
)
from hushh_mcp.services.pod_gmail_mailbox import PodGmailMailboxActions
from hushh_mcp.services.pod_mail_followups import Reconcile, Source

PDF = b"%PDF-1.4 synthetic" + b"0" * 64


def _stage(staging: AttachmentStaging, owner: str = "owner", name: str = "Plan.pdf", content=PDF):
    return staging.stage(owner=owner, name=name, declared_mime="application/pdf", content=content)


def _ref(meta):
    return {"id": meta.id, "size": meta.size, "sha256": meta.sha256}


def test_a_staged_file_is_named_by_digest_and_bytes_never_leave_the_store():
    staging = AttachmentStaging()
    meta = _stage(staging)
    assert meta.public().keys() == {"id", "name", "mime", "size", "sha256"}
    assert meta.size == len(PDF) and len(meta.sha256) == 64
    assert PDF not in json.dumps(meta.public()).encode()
    assert staging.take(owner="owner", refs=[_ref(meta)]) == [("Plan.pdf", "application/pdf", PDF)]


def test_names_are_cleaned_and_dangerous_or_unusable_files_are_refused():
    staging = AttachmentStaging()
    assert clean_name("../../etc/passwd") == "etc passwd"
    assert clean_name("a\r\nBcc: x@example.test.pdf") == "a Bcc x@example.test.pdf"
    assert len(clean_name("x" * 400 + ".pdf")) <= 120 and clean_name("x" * 400 + ".pdf").endswith(
        ".pdf"
    )
    assert clean_mime("text/html; charset=utf-8", "a.html") == "text/html"
    assert clean_mime("multipart/mixed", "a.pdf") == "application/pdf"
    assert clean_mime("", "noextension") == "application/octet-stream"
    for name, code in [
        ("run.exe", "GMAIL_ATTACHMENT_TYPE_REFUSED"),
        ("archive.pdf.js", "GMAIL_ATTACHMENT_TYPE_REFUSED"),
        ("   ", "GMAIL_ATTACHMENT_INVALID"),
    ]:
        with pytest.raises(AttachmentRefused) as refused:
            _stage(staging, name=name)
        assert refused.value.code == code
    with pytest.raises(AttachmentRefused) as empty:
        _stage(staging, content=b"")
    assert empty.value.code == "GMAIL_ATTACHMENT_EMPTY"
    with pytest.raises(AttachmentRefused) as big:
        _stage(staging, content=b"0" * (MAX_FILE_BYTES + 1))
    assert (big.value.code, big.value.status) == ("GMAIL_ATTACHMENT_TOO_LARGE", 413)


def test_a_file_is_this_owners_unchanged_and_within_the_message_limits():
    staging = AttachmentStaging()
    meta = _stage(staging)
    with pytest.raises(AttachmentRefused) as other:
        staging.check(owner="someone-else", refs=[_ref(meta)])
    assert other.value.code == "GMAIL_ATTACHMENT_EXPIRED"
    with pytest.raises(AttachmentRefused) as wrong:
        staging.check(owner="owner", refs=[{**_ref(meta), "sha256": "0" * 64}])
    assert wrong.value.code == "GMAIL_ATTACHMENT_CHANGED"
    with pytest.raises(AttachmentRefused) as twice:
        staging.check(owner="owner", refs=[_ref(meta), _ref(meta)])
    assert twice.value.code == "GMAIL_ATTACHMENT_INVALID"
    with pytest.raises(AttachmentRefused) as invented:
        staging.check(
            owner="owner", refs=[{"id": "att_" + "A" * 24, "sha256": meta.sha256, "size": 1}]
        )
    assert invented.value.code == "GMAIL_ATTACHMENT_EXPIRED"
    with pytest.raises(AttachmentRefused) as many:
        staging.check(owner="owner", refs=[_ref(meta)] * (MAX_MESSAGE_FILES + 1))
    assert many.value.code == "GMAIL_ATTACHMENT_TOO_MANY"
    halves = [
        _stage(staging, name=f"part{i}.pdf", content=bytes([i]) * (MAX_MESSAGE_BYTES // 2 + 1))
        for i in range(2)
    ]
    with pytest.raises(AttachmentRefused) as total:
        staging.check(owner="owner", refs=[_ref(item) for item in halves])
    assert total.value.code == "GMAIL_ATTACHMENT_TOO_LARGE"


def test_files_expire_are_discarded_and_the_store_is_bounded():
    now = [0.0]
    staging = AttachmentStaging(clock=lambda: now[0])
    meta = _stage(staging)
    assert staging.discard(owner="intruder", ids=[meta.id]) == 0
    assert staging.held_count() == 1
    now[0] += 6 * 3600 + 1
    assert staging.held_count() == 0, "an expired file is dropped"
    with pytest.raises(AttachmentRefused) as gone:
        staging.take(owner="owner", refs=[_ref(meta)])
    assert gone.value.code == "GMAIL_ATTACHMENT_EXPIRED"
    kept = _stage(staging)
    assert staging.discard(owner="owner", ids=[kept.id, "att_unknown"]) == 1
    assert staging.held_count() == 0
    for index in range(20):
        _stage(staging, name=f"f{index}.pdf", content=bytes([index]) * 10)
    with pytest.raises(AttachmentRefused) as full:
        _stage(staging, name="one-more.pdf")
    assert (full.value.code, full.value.status) == ("GMAIL_ATTACHMENT_STORE_FULL", 503)
    _stage(staging, owner="another-owner", name="theirs.pdf")


async def test_the_email_carries_the_reviewed_files_in_the_thread_with_no_extra_part():
    sent: list[dict] = []

    def gmail(request: httpx.Request) -> httpx.Response:
        sent.append(json.loads(request.content))
        return httpx.Response(200, json={"id": "sent-1", "threadId": "thread-1"})

    service = PodGmailMailboxActions("owner", transport=httpx.MockTransport(gmail))
    result = await service.deliver_thread_reply(
        "token",
        {"to": ["lab@example.test"], "subject": "Re: Agreement", "body": "Signed copy attached."},
        {
            "thread_id": "thread-1",
            "in_reply_to": "<a@example.test>",
            "references": "<a@example.test>",
        },
        files=[("Plan.pdf", "application/pdf", PDF), ("notes.csv", "text/csv", b"a,b\n1,2\n")],
    )
    assert result["status"] == "sent" and sent[0]["threadId"] == "thread-1"
    mime = message_from_bytes(base64.urlsafe_b64decode(sent[0]["raw"]), policy=policy.default)
    assert mime["In-Reply-To"] == "<a@example.test>" and mime["Subject"] == "Re: Agreement"
    names = [part.get_filename() for part in mime.iter_attachments()]
    assert names == ["Plan.pdf", "notes.csv"]
    attached = list(mime.iter_attachments())
    assert attached[0].get_content_type() == "application/pdf"
    assert attached[0].get_payload(decode=True) == PDF
    assert mime.get_body(preferencelist=("plain",)).get_content().strip() == "Signed copy attached."


async def test_a_message_without_files_is_unchanged_and_gmail_size_refusal_is_a_clean_no():
    def too_big(request: httpx.Request) -> httpx.Response:
        return httpx.Response(413, json={"error": {"message": "x"}})

    service = PodGmailMailboxActions("owner", transport=httpx.MockTransport(too_big))
    with pytest.raises(GmailApiError) as refused:
        await service.deliver_thread_reply(
            "token",
            {"to": ["lab@example.test"], "subject": "Re: A", "body": "Hi"},
            {"thread_id": "t"},
            files=[("a.pdf", "application/pdf", PDF)],
        )
    assert refused.value.code == "GMAIL_ATTACHMENT_TOO_LARGE" and refused.value.status_code == 422


@pytest.mark.parametrize(
    ("status", "reason", "code", "asked"),
    [
        (403, "rateLimitExceeded", "GMAIL_BUSY", 3),
        (429, "rateLimitExceeded", "GMAIL_BUSY", 3),
        (403, "insufficientPermissions", "GMAIL_MODIFY_PERMISSION_REQUIRED", 1),
        (500, "backendError", "GMAIL_MAILBOX_OUTCOME_UNKNOWN", 1),
    ],
)
async def test_only_a_busy_gmail_is_asked_to_send_again(monkeypatch, status, reason, code, asked):
    monkeypatch.setattr("hushh_mcp.services.pod_gmail_mailbox._WAITS", (0, 0))
    answers: list[httpx.Response] = []

    def gmail(request: httpx.Request) -> httpx.Response:
        if len(answers) == asked:
            return httpx.Response(200, json={"id": "sent-1", "threadId": "t"})
        answers.append(httpx.Response(status, json={"error": {"errors": [{"reason": reason}]}}))
        return answers[-1]

    service = PodGmailMailboxActions("owner", transport=httpx.MockTransport(gmail))
    draft = {"to": ["lab@example.test"], "subject": "Re: A", "body": "Hi"}
    with pytest.raises(GmailApiError) as refused:
        await service.deliver_thread_reply("token", draft, {"thread_id": "t"})
    assert (refused.value.code, len(answers)) == (code, asked)
    if code == "GMAIL_BUSY":
        answers.pop()  # Gmail refuses once more, then takes it.
        result = await service.deliver_thread_reply("token", draft, {"thread_id": "t"})
        assert result["status"] == "sent"


def _scoped_service(monkeypatch, staging: AttachmentStaging):
    import hushh_mcp.services.pod_gmail_mailbox as module

    monkeypatch.setattr(module, "attachment_staging", lambda: staging)
    source = Source(account="mailbox-c", connection="credential-c", source="ms1.synthetic-source")
    held = SimpleNamespace(
        credential_id=source.connection,
        status=credentials.STATUS_CONNECTED,
        account_subject="google-c",
    )
    reply = SimpleNamespace(
        recipient_email="lab@example.test",
        subject="Re: Agreement",
        fingerprint="source-fingerprint",
        reply_context=GmailReplyContext(thread_id="thread-c", in_reply_to="<o@example.test>"),
    )
    connection = SimpleNamespace(get_modify_access_token=AsyncMock(return_value="fixture-token"))
    store = SimpleNamespace(
        issue=AsyncMock(
            return_value={"proposal_id": "gmod_fixture_", "expires_at_ms": 1800000000000}
        ),
        claim=AsyncMock(),
        settle=AsyncMock(),
    )
    monkeypatch.setattr(
        credentials, "connector_permissions", lambda _held: {"capabilities": {"manage": True}}
    )
    monkeypatch.setattr(credentials, "active_mail_account", lambda account: held)
    service = PodGmailMailboxActions("owner", connection=connection, store=store)
    monkeypatch.setattr(
        service, "_reply_envelope", AsyncMock(return_value=(reply, connection, held))
    )
    dispatch = AsyncMock(return_value={"status": "sent", "message_id": "sent-fixture"})
    monkeypatch.setattr(service, "deliver_thread_reply", dispatch)
    return service, source, store, dispatch


async def test_review_names_the_files_and_confirmation_sends_exactly_those_then_lets_go(
    monkeypatch,
):
    staging = AttachmentStaging()
    meta = _stage(staging, owner="owner")
    service, source, store, dispatch = _scoped_service(monkeypatch, staging)
    review = await service.propose_thread_reply(
        selection=source,
        body="Signed copy attached.",
        attachments=[_ref(meta)],
        require_access=AsyncMock(),
    )
    assert review["preview"]["attachments"] == [meta.public()]
    sealed = store.issue.await_args.kwargs["payload"]
    assert sealed["attachments"] == [meta.public()]
    assert PDF not in json.dumps(sealed).encode(), "the sealed log names files and never holds them"
    store.claim.side_effect = [sealed]
    done = await service.execute(
        user_id="owner", proposal_id="gmod_fixture_", require_access=AsyncMock()
    )
    assert done["status"] == "sent"
    assert dispatch.await_args.kwargs["files"] == [("Plan.pdf", "application/pdf", PDF)]
    assert staging.held_count() == 0, "a sent email releases its files"


async def test_a_file_that_expired_or_changed_stops_the_send_before_gmail_is_asked(monkeypatch):
    staging = AttachmentStaging()
    meta = _stage(staging, owner="owner")
    service, source, store, dispatch = _scoped_service(monkeypatch, staging)
    review = await service.propose_thread_reply(
        selection=source, body="Hi", attachments=[_ref(meta)], require_access=AsyncMock()
    )
    sealed = store.issue.await_args.kwargs["payload"]
    staging.discard(owner="owner", ids=[meta.id])
    store.claim.side_effect = [sealed]
    with pytest.raises(GmailApiError) as stopped:
        await service.execute(
            user_id="owner", proposal_id=review["proposal_id"], require_access=AsyncMock()
        )
    assert stopped.value.code == "GMAIL_ATTACHMENT_EXPIRED" and stopped.value.status_code == 409
    dispatch.assert_not_awaited()
    store.settle.assert_awaited_with(proposal_id=review["proposal_id"], status="failed")

    with pytest.raises(GmailApiError) as unreviewed:
        await service.propose_thread_reply(
            selection=source,
            body="Hi",
            attachments=[{**_ref(meta), "sha256": "1" * 64}],
            require_access=AsyncMock(),
        )
    assert unreviewed.value.status_code == 409


async def test_a_failed_send_keeps_the_files_for_a_retry(monkeypatch):
    staging = AttachmentStaging()
    meta = _stage(staging, owner="owner")
    service, source, store, dispatch = _scoped_service(monkeypatch, staging)
    dispatch.side_effect = httpx.ReadTimeout("slow")
    await service.propose_thread_reply(
        selection=source, body="Hi", attachments=[_ref(meta)], require_access=AsyncMock()
    )
    store.claim.side_effect = [store.issue.await_args.kwargs["payload"]]
    with pytest.raises(GmailApiError):
        await service.execute(
            user_id="owner", proposal_id="gmod_fixture_", require_access=AsyncMock()
        )
    assert staging.held_count() == 1, "an answer that never arrived must not lose the files"


def test_a_reconcile_counts_a_sent_email_only_when_it_carries_the_same_files():
    plain = Reconcile(account="a", connection="c", source="ms1." + "x" * 16, body="Hi", since=5)
    assert plain.files == []
    with_files = Reconcile.model_validate(
        {
            "account": "a",
            "connection": "c",
            "source": "ms1." + "x" * 16,
            "body": "Hi",
            "since": 5,
            "files": [{"name": "Plan.pdf", "size": 82}],
        }
    )
    assert with_files.files[0].name == "Plan.pdf"
    with pytest.raises(ValueError):
        Reconcile.model_validate(
            {
                "account": "a",
                "connection": "c",
                "source": "ms1." + "x" * 16,
                "body": "Hi",
                "since": 5,
                "files": [{"name": "x", "size": 0}],
            }
        )
