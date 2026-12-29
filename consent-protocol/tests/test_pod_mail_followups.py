"""Source-bound tracking and delivery contracts, using synthetic messages only."""

import base64
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from hushh_mcp.services import mail_group_read
from hushh_mcp.services import pod_mail_followups as mail
from hushh_mcp.services.gmail_metadata_reader import (
    _extract_attachment_details,
    _public_attachment_details,
)
from hushh_mcp.services.gmail_reply_source_service import reply_source_from_message
from hushh_mcp.services.mail_source_identity import seal_source_id
from hushh_mcp.services.pod_scheduled_contracts import ScheduleRefused, ScheduleRequest
from hushh_mcp.services.pod_scheduled_mail import CAPABILITY, ScheduledMailFollowup

KEY = b"x" * 32
SOURCE = seal_source_id(key=KEY, owner_user_id="owner", account="slot-c", message_id="abcd")
REQUEST = dict(
    account="mail-c",
    connection="slot-c",
    source=SOURCE,
    debtor="lab@example.test",
    quote="I will send the signed agreement.",
    fulfilment="Signed agreement",
    document="agreement",
)
DRAFT = dict(
    to="lab@example.test", subject="Re: Agreement", body="Please send the signed agreement."
)


def row(ref, body, date, *, files=(), auto=""):
    return dict(
        source_ref=ref,
        body=body,
        body_truncated=False,
        received_at=date,
        headers_metadata={"from": "lab@example.test", "auto_submitted": auto},
        attachment_details=[{"filename": name, "size_bytes": 100} for name in files],
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "body,files,auto,model_match,completed",
    [
        ("Thanks!", (), "", None, False),
        ("Out of office", (), "auto-replied", None, False),
        ("The brochure is attached.", ("brochure.pdf",), "", None, False),
        ("Signed agreement attached.", ("brochure.pdf",), "", "agreement.pdf", False),
        ("Signed agreement attached.", ("agreement.pdf",), "", "agreement.pdf", True),
        ("See attached.", ("agreement.pdf",), "", "agreement.pdf", False),
    ],
)
async def test_exact_request_and_received_attachment(
    monkeypatch, body, files, auto, model_match, completed
):
    rows = [
        row("mail:1", REQUEST["quote"], "2026-11-19T11:00:00Z"),
        row("mail:2", body, "2026-11-20T11:00:00Z", files=files, auto=auto),
    ]
    held = SimpleNamespace(
        credential_id="slot-c", account_subject="subject-c", account_id="mail-c", status="connected"
    )
    monkeypatch.setattr(
        mail.credentials, "active_mail_account", lambda slot: held if slot == "mail-c" else None
    )
    monkeypatch.setattr(mail, "resolve_pod_log_key", lambda: KEY)

    def reader(**kwargs):
        assert kwargs["expect_account"] == held.account_subject
        return SimpleNamespace(
            get_attachment_bytes=AsyncMock(
                return_value={
                    "status": "ok",
                    "filename": "agreement.pdf",
                    "mime_type": "text/plain",
                    "content": b"Agreement executed by Lab Contact"
                    if completed
                    else b"Blank agreement form",
                    "attachments": [{"filename": "agreement.pdf"}],
                }
            ),
            read_threads=AsyncMock(
                return_value={"untrusted_external_content": rows, "truncated": False}
            ),
            offered_message_ids=lambda: ("abcd", "ef01"),
            offered_thread_ids=lambda: ("cafe", "cafe"),
            require_current=AsyncMock(),
            search_hybrid=AsyncMock(return_value={"untrusted_external_content": []}),
        )

    monkeypatch.setattr(mail, "GmailMetadataReader", reader)
    gene = AsyncMock(
        return_value={
            "match": {"ref": "mail:2", "quote": body, "filename": model_match}
            if model_match
            else None
        }
    )
    if model_match in files:
        gene.side_effect = [gene.return_value, {"evidence": "executed by Lab Contact"}]
    monkeypatch.setattr(mail, "run_email_gene", gene)
    token = "fixture"

    async def check():
        return await mail.run_mail(
            "check",
            mail.Tracked(**REQUEST),
            owner="owner",
            check=AsyncMock(),
            consent_token=token,
            model_factory=lambda: object(),
        )

    if model_match and model_match not in files:
        with pytest.raises(HTTPException):
            await check()
        asked = gene.await_count
        assert (await check())["source"] is None
        assert gene.await_count == asked  # The same refused claim is not paid for twice.
    else:
        result = await check()
        assert bool(result["source"]) == completed
        assert result["filename"] == (model_match if completed else None)
    if auto:
        gene.assert_not_awaited()


@pytest.fixture(autouse=True)
def _forget_judged_replies():
    mail._CHECKED.clear()
    mail._SEARCHED.clear()
    mail._SAVED_FINDINGS.clear()
    yield
    mail._CHECKED.clear()
    mail._SEARCHED.clear()


@pytest.mark.asyncio
async def test_replies_that_did_not_settle_a_promise_are_judged_once_until_something_new_arrives(
    monkeypatch,
):
    rows = [
        row("mail:1", REQUEST["quote"], "2026-11-19T11:00:00Z"),
        row("mail:2", "Working on it.", "2026-11-20T11:00:00Z"),
    ]
    held = SimpleNamespace(
        credential_id="slot-c", account_subject="subject-c", account_id="mail-c", status="connected"
    )
    monkeypatch.setattr(mail.credentials, "active_mail_account", lambda slot: held)
    monkeypatch.setattr(mail, "resolve_pod_log_key", lambda: KEY)
    reads = SimpleNamespace(count=0)

    def reader(**kwargs):
        reads.count += 1
        return SimpleNamespace(
            read_threads=AsyncMock(
                return_value={"untrusted_external_content": rows, "truncated": False}
            ),
            offered_message_ids=lambda: ("abcd", *(f"ef0{n}" for n in range(1, len(rows)))),
            offered_thread_ids=lambda: ("cafe",) * len(rows),
            require_current=AsyncMock(),
            search_hybrid=AsyncMock(return_value={"untrusted_external_content": []}),
        )

    monkeypatch.setattr(mail, "GmailMetadataReader", reader)
    gene = AsyncMock(return_value={"match": None})
    monkeypatch.setattr(mail, "run_email_gene", gene)
    token = "fixture"

    async def check():
        return await mail.run_mail(
            "check",
            mail.Tracked(**REQUEST),
            owner="owner",
            check=AsyncMock(),
            consent_token=token,
            model_factory=lambda: object(),
        )

    for _ in range(3):
        assert (await check())["source"] is None
    assert gene.await_count == 1  # three watch ticks, one judgement

    rows.append(row("mail:3", "Here is a status update.", "2026-11-21T11:00:00Z"))
    assert (await check())["source"] is None
    assert gene.await_count == 2  # a new reply is judged, with the first one


@pytest.mark.asyncio
async def test_a_request_found_in_a_reply_is_reported_again_without_asking_again(monkeypatch):
    def reply(number, body):
        found = row(f"mail:{number}", body, f"2026-11-{18 + number}T11:00:00Z")
        found["headers_metadata"] |= {"to": "owner@example.test"}
        return found

    rows = [reply(1, REQUEST["quote"]), reply(2, "Please send the signed form by Friday.")]
    held = SimpleNamespace(
        credential_id="slot-c",
        account_subject="subject-c",
        account_id="mail-c",
        status="connected",
    )
    monkeypatch.setattr(mail.credentials, "active_mail_account", lambda slot: held)
    monkeypatch.setattr(mail, "resolve_pod_log_key", lambda: KEY)

    def reader(**kwargs):
        kwargs["gmail"]._email = "owner@example.test"  # as a real read leaves it
        return SimpleNamespace(
            read_threads=AsyncMock(
                return_value={"untrusted_external_content": rows, "truncated": False}
            ),
            offered_message_ids=lambda: ("abcd", *(f"ef0{n}" for n in range(1, len(rows)))),
            offered_thread_ids=lambda: ("cafe",) * len(rows),
            require_current=AsyncMock(),
            search_hybrid=AsyncMock(return_value={"untrusted_external_content": []}),
        )

    monkeypatch.setattr(mail, "GmailMetadataReader", reader)
    # The model words its answer differently each time it is asked.
    quotes = ["Please send the signed form by Friday.", "send the signed form by Friday"]

    async def answer(**kwargs):
        quote = quotes[(gene.await_count - 1) % 2]
        ask = {"ref": "mail:2", "quote": quote, "title": "Send the signed form"}
        return {"match": None, "next": None, "asks": [ask]}

    gene = AsyncMock(side_effect=answer)
    monkeypatch.setattr(mail, "run_email_gene", gene)
    token = "fixture"

    async def check():
        return await mail.run_mail(
            "check",
            mail.Tracked(**REQUEST),
            owner="owner",
            check=AsyncMock(),
            consent_token=token,
            model_factory=lambda: object(),
        )

    first = await check()
    assert [ask["quote"] for ask in first["asks"]] == [quotes[0]]
    # The app may have failed to save it, so it is reported again, word for word.
    assert [await check() for _ in range(3)] == [first] * 3
    assert gene.await_count == 1

    rows.append(reply(3, "Any news?"))
    await check()
    assert gene.await_count == 2  # a new reply is judged


@pytest.mark.asyncio
async def test_a_file_seen_elsewhere_never_hides_a_newer_request(monkeypatch):
    def reply(number, body):
        found = row(f"mail:{number}", body, f"2026-11-{18 + number}T11:00:00Z")
        found["headers_metadata"] |= {"to": "owner@example.test"}
        return found

    rows = [reply(1, REQUEST["quote"]), reply(2, "Please send the form.")]
    held = SimpleNamespace(
        credential_id="slot-c", account_subject="subject-c", account_id="mail-c", status="connected"
    )
    monkeypatch.setattr(mail.credentials, "active_mail_account", lambda slot: held)
    monkeypatch.setattr(mail, "resolve_pod_log_key", lambda: KEY)

    def reader(**kwargs):
        kwargs["gmail"]._email = "owner@example.test"
        return SimpleNamespace(
            read_threads=AsyncMock(
                return_value={"untrusted_external_content": rows, "truncated": False}
            ),
            offered_message_ids=lambda: ("abcd", *(f"ef0{n}" for n in range(1, len(rows)))),
            offered_thread_ids=lambda: ("cafe",) * len(rows),
            require_current=AsyncMock(),
        )

    monkeypatch.setattr(mail, "GmailMetadataReader", reader)
    # The same person's unrelated file, in another conversation, at every look.
    other = {"mail:9": ("zz99", row("mail:9", "Our brochure.", "2026-11-22T11:00:00Z"))}
    monkeypatch.setattr(mail, "arrivals_elsewhere", AsyncMock(return_value=other))

    async def answer(**kwargs):
        replies = json.loads(kwargs["prompt"])["untrusted_replies"]
        asks = [
            {"ref": reply["ref"], "quote": reply["body"], "title": reply["body"]}
            for reply in replies
            if reply["body"].startswith("Please")
        ]
        return {"match": None, "next": None, "asks": asks}

    monkeypatch.setattr(mail, "run_email_gene", AsyncMock(side_effect=answer))
    token = "fixture"

    async def asked():
        mail._SEARCHED.clear()  # The next look in other conversations is due.
        result = await mail.run_mail(
            "check",
            mail.Tracked(**REQUEST),
            owner="owner",
            check=AsyncMock(),
            consent_token=token,
            model_factory=lambda: object(),
        )
        return [ask["quote"] for ask in result["asks"]]

    assert await asked() == ["Please send the form."]
    rows.append(reply(3, "Please sign the lease."))
    for _ in range(2):
        assert await asked() == ["Please send the form.", "Please sign the lease."]


async def _check_with_attachment(
    monkeypatch,
    *,
    mime,
    parser,
    content=b"%PDF fixture",
    body="Signed agreement attached.",
    asks=(),
):
    """A reply that carries the promised file, checked with the given reader behaviour."""
    rows = [
        row("mail:1", REQUEST["quote"], "2026-11-19T11:00:00Z"),
        row("mail:2", body, "2026-11-20T11:00:00Z", files=("agreement.pdf",)),
    ]
    rows[1]["headers_metadata"]["to"] = "owner@example.test"
    held = SimpleNamespace(
        credential_id="slot-c", account_subject="subject-c", account_id="mail-c", status="connected"
    )
    monkeypatch.setattr(
        mail.credentials, "active_mail_account", lambda slot: held if slot == "mail-c" else None
    )
    monkeypatch.setattr(mail, "resolve_pod_log_key", lambda: KEY)

    def reader(**kwargs):
        kwargs["gmail"]._email = "owner@example.test"
        return SimpleNamespace(
            get_attachment_bytes=AsyncMock(
                return_value={
                    "status": "ok",
                    "filename": "agreement.pdf",
                    "mime_type": mime,
                    "content": content,
                    "attachments": [{"filename": "agreement.pdf"}],
                }
            ),
            read_threads=AsyncMock(
                return_value={"untrusted_external_content": rows, "truncated": False}
            ),
            offered_message_ids=lambda: ("abcd", "ef01"),
            offered_thread_ids=lambda: ("cafe", "cafe"),
            require_current=AsyncMock(),
            search_hybrid=AsyncMock(return_value={"untrusted_external_content": []}),
        )

    monkeypatch.setattr(mail, "GmailMetadataReader", reader)
    monkeypatch.setattr("hushh_mcp.services.mail_attachment_parser.parse_mail_attachment", parser)
    gene = AsyncMock(
        side_effect=[
            {
                "match": {
                    "ref": "mail:2",
                    "quote": "Signed agreement attached.",
                    "filename": "agreement.pdf",
                },
                "asks": list(asks),
            },
            {"evidence": "executed by Lab Contact"},
        ]
    )
    monkeypatch.setattr(mail, "run_email_gene", gene)
    token = "fixture"
    return await mail.run_mail(
        "check",
        mail.Tracked(**REQUEST),
        owner="owner",
        check=AsyncMock(),
        consent_token=token,
        model_factory=lambda: object(),
    )


@pytest.mark.asyncio
async def test_a_file_that_cannot_be_read_here_stays_pending_for_the_owner_to_review(monkeypatch):
    async def unavailable(content, mime_type):
        raise RuntimeError("no reader is reachable from this pod")

    result = await _check_with_attachment(monkeypatch, mime="application/pdf", parser=unavailable)
    # Not settled: no source, no completion. The file is reported as arrived.
    assert result["source"] is None and result["filename"] is None
    assert result["arrived"]["filename"] == "agreement.pdf" and result["arrived"]["source"]
    assert "review" not in result


@pytest.mark.asyncio
async def test_the_real_reader_in_a_uat_pod_is_the_isolated_in_pod_parser_not_the_retired_worker(
    monkeypatch,
):
    """A claimed UAT pod used to refuse every PDF because it called the retired Drive worker. The
    reader is now the pod's own isolated parser: no worker, no virus-scanner socket, bounded input."""
    from hushh_mcp.services import drive_document_processor as processor
    from hushh_mcp.services.drive_document_parser import ParsedText
    from hushh_mcp.services.email_oss import attachment_worker
    from hushh_mcp.services.mail_attachment_parser import parse_mail_attachment

    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "uat")
    monkeypatch.setenv("ENVIRONMENT", "uat")
    seen = []

    async def parse(self, *, content, mime_type, live=False, raw_prefix=False):
        seen.append((content, mime_type, live))
        return ParsedText(("Agreement executed by Lab Contact",), False)

    async def forbidden(*args, **kwargs):
        raise AssertionError("the retired worker or the scanner socket must not be used")

    monkeypatch.setattr(processor.IsolatedDocumentParser, "parse", parse)
    monkeypatch.setattr(processor.ClamAvScanner, "scan", forbidden)
    monkeypatch.setattr(attachment_worker.WorkerAttachmentParser, "__call__", forbidden)
    result = await _check_with_attachment(
        monkeypatch, mime="application/pdf", parser=parse_mail_attachment
    )
    assert result["source"] and "review" not in result and "arrived" not in result
    assert seen == [(b"%PDF fixture", "application/pdf", True)]


@pytest.mark.asyncio
@pytest.mark.parametrize("code", ["no_extractable_text", "invalid_document", "file_too_large"])
async def test_a_protected_scanned_or_damaged_pdf_stays_open_for_the_owner_to_review(
    monkeypatch, code
):
    from hushh_mcp.services import drive_document_processor as processor
    from hushh_mcp.services.google_drive_adapter import DriveReadError
    from hushh_mcp.services.mail_attachment_parser import parse_mail_attachment

    async def refuse(self, *, content, mime_type, live=False, raw_prefix=False):
        raise DriveReadError(code)

    monkeypatch.setattr(processor.IsolatedDocumentParser, "parse", refuse)
    result = await _check_with_attachment(
        monkeypatch, mime="application/pdf", parser=parse_mail_attachment
    )
    # Not read, so not settled: the file is reported as arrived and the obligation stays open.
    assert result["source"] is None and result["arrived"]["filename"] == "agreement.pdf"


@pytest.mark.asyncio
async def test_the_reader_refuses_a_file_it_does_not_read_or_one_that_is_too_large_before_parsing():
    from hushh_mcp.services.google_drive_adapter import DriveReadError
    from hushh_mcp.services.mail_attachment_parser import (
        MAX_ATTACHMENT_BYTES,
        InPodAttachmentParser,
    )

    parser = InPodAttachmentParser()
    assert parser.available is True
    with pytest.raises(DriveReadError):
        await parser(content=b"x", mime_type="application/zip")
    with pytest.raises(DriveReadError):
        await parser(content=b"", mime_type="application/pdf")
    with pytest.raises(DriveReadError):
        await parser(content=b"x" * (MAX_ATTACHMENT_BYTES + 1), mime_type="application/pdf")


@pytest.mark.asyncio
async def test_an_arrived_file_is_reported_again_without_the_replies_being_judged_again(
    monkeypatch,
):
    async def unavailable(content, mime_type):
        raise RuntimeError("no reader is reachable from this pod")

    first = await _check_with_attachment(monkeypatch, mime="application/pdf", parser=unavailable)
    token = "fixture"
    again = await mail.run_mail(
        "check",
        mail.Tracked(**REQUEST),
        owner="owner",
        check=AsyncMock(),
        consent_token=token,
        model_factory=lambda: object(),
    )
    # The model was set up for two answers; a third call would raise. The owner is told again.
    assert again == first and again["source"] is None


@pytest.mark.asyncio
@pytest.mark.parametrize("readable", [True, False])
async def test_a_request_beside_the_wrong_or_an_unreadable_file_is_reported_again(
    monkeypatch, readable
):
    async def parser(content, mime_type):
        if not readable:
            raise RuntimeError("no reader is reachable from this pod")
        return SimpleNamespace(pages=("Blank agreement form",), truncated=False)

    first = await _check_with_attachment(
        monkeypatch,
        mime="application/pdf",
        parser=parser,
        body="Signed agreement attached. Please send the signed form.",
        asks=[{"ref": "mail:2", "quote": "Please send the signed form.", "title": "Send the form"}],
    )
    assert first["source"] is None and ("arrived" in first) is not readable
    assert [ask["title"] for ask in first["asks"]] == ["Send the form"]
    token = "fixture"
    again = await mail.run_mail(
        "check",
        mail.Tracked(**REQUEST),
        owner="owner",
        check=AsyncMock(),
        consent_token=token,
        model_factory=lambda: object(),
    )
    # The model was set up for two answers; a third call would raise.
    assert again == first


@pytest.mark.asyncio
async def test_a_file_type_that_is_not_read_stays_pending_for_the_owner_to_review(monkeypatch):
    parser = AsyncMock()
    result = await _check_with_attachment(
        monkeypatch,
        mime="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        parser=parser,
    )
    assert result["source"] is None and result["arrived"]["filename"] == "agreement.pdf"
    parser.assert_not_awaited()


@pytest.mark.asyncio
async def test_a_file_that_is_read_and_confirmed_completes_with_nothing_left_to_review(
    monkeypatch,
):
    async def readable(content, mime_type):
        return SimpleNamespace(pages=("Agreement executed by Lab Contact",), truncated=False)

    result = await _check_with_attachment(monkeypatch, mime="application/pdf", parser=readable)
    assert result["source"] and "review" not in result and "arrived" not in result


@pytest.mark.asyncio
async def test_a_file_that_is_read_and_is_not_the_document_does_not_complete(monkeypatch):
    async def readable(content, mime_type):
        return SimpleNamespace(pages=("Blank agreement form",), truncated=False)

    result = await _check_with_attachment(monkeypatch, mime="application/pdf", parser=readable)
    assert result == {"source": None, "filename": None}


def test_request_identity_and_approval_bind_time_account_and_once():
    key = mail.obligation_key("slot-c", SOURCE, REQUEST["quote"])
    assert key != mail.obligation_key("slot-c", SOURCE, "I will send pricing.")
    assert key != mail.obligation_key("slot-a", SOURCE, REQUEST["quote"])
    params = dict(**REQUEST, due=1800000000, address="c@example.test", draft=DRAFT)
    schedule = ScheduleRequest(
        request_id=key,
        title="Mail",
        capability=CAPABILITY,
        parameters=params,
        first_run_at=params["due"],
        timezone="UTC",
        authorization_expires_at=params["due"] + 300,
        confirmed=True,
    )
    ScheduledMailFollowup.validate_request(schedule)
    for different in (
        {"repeat": "daily"},
        {"first_run_at": params["due"] + 1},
        {"request_id": "another-key"},
    ):
        with pytest.raises(ScheduleRefused):
            ScheduledMailFollowup.validate_request(schedule.model_copy(update=different))


def test_sent_request_uses_original_addressee_and_private_custody():
    message = {
        "id": "abcd",
        "threadId": "beef",
        "labelIds": ["SENT"],
        "payload": {
            "headers": [
                {"name": "From", "value": "c@example.test"},
                {"name": "To", "value": "lab@example.test"},
                {"name": "Subject", "value": "Agreement"},
            ]
        },
    }
    target = reply_source_from_message(
        message=message,
        account="subject-c",
        owner_email="c@example.test",
        followup_to_sent=True,
        fingerprint_key=KEY,
    )
    assert target.recipient_email == "lab@example.test"
    assert target.reply_context.thread_id == "beef"


@pytest.mark.asyncio
@pytest.mark.parametrize("already_received", [True, False])
async def test_claim_checks_for_reply_before_confirmed_thread_delivery(
    monkeypatch, already_received
):
    from contextlib import nullcontext
    from unittest.mock import Mock

    from hushh_mcp.services import pod_scheduled_mail as scheduled
    from hushh_mcp.services.gmail_delivery_service import GmailReplyContext

    request = {**REQUEST, "due": 1800000000, "address": "c@example.test", "draft": DRAFT}
    row = {
        "repeat": "once",
        "first_run_at": request["due"],
        "next_run_at": request["due"],
        "revision": 2,
        "last_run": {},
        "terms": {"request": request, "fingerprint": "source-proof", "model": {"id": "bound"}},
    }

    async def change(edit, **_kwargs):
        return edit({"scheduled": row})

    lease = SimpleNamespace(
        claimed=row,
        check=AsyncMock(),
        _current=lambda rows: rows["scheduled"],
        journal=SimpleNamespace(change=change, check_horizon=AsyncMock()),
    )
    grants = SimpleNamespace(
        owner_id="owner",
        authority=SimpleNamespace(hushh_id="pod"),
        invocation=lambda _: SimpleNamespace(bind=lambda: nullcontext("reference")),
    )
    runtime = ScheduledMailFollowup(grants, object(), AsyncMock())
    model = SimpleNamespace(
        binding=SimpleNamespace(model_dump=lambda: {"id": "bound"}), build=Mock()
    )
    monkeypatch.setattr(scheduled, "resolve_scheduled_model", AsyncMock(return_value=model))
    monkeypatch.setattr(scheduled, "resolve_request_secret", lambda _: "synthetic")
    reader = AsyncMock(return_value={"source": "received" if already_received else None})
    monkeypatch.setattr(scheduled, "run_mail", reader)
    held = SimpleNamespace(
        account_subject="subject-c",
        credential_id="slot-c",
        gmail_mailbox_id="mailbox-lineage-c",
        status="connected",
    )
    monkeypatch.setattr(
        mail.credentials, "active_mail_account", lambda slot: held if slot == "mail-c" else None
    )
    token_port = AsyncMock(return_value="synthetic")
    connection = SimpleNamespace(_email="c@example.test", get_modify_access_token=token_port)
    envelope = SimpleNamespace(
        fingerprint="source-proof",
        recipient_email=DRAFT["to"],
        reply_context=GmailReplyContext("cafe"),
    )
    monkeypatch.setattr(runtime, "envelope", AsyncMock(return_value=(envelope, connection, held)))
    monkeypatch.setattr(scheduled, "resolve_pod_log_key", lambda: KEY)
    delivery = AsyncMock(return_value={"status": "sent", "message_id": "c0ffee"})
    monkeypatch.setattr(
        scheduled,
        "PodGmailMailboxActions",
        lambda owner, connection: SimpleNamespace(deliver_thread_reply=delivery),
    )
    outcome = await runtime.run_claimed(lease)
    assert reader.await_args.args[0] == "check"
    if already_received:
        assert outcome == "cancelled"
        delivery.assert_not_awaited()
        assert not row["last_run"]
    else:
        assert outcome == "completed"
        token_port.assert_awaited_once_with(user_id="owner", expected_google_sub="subject-c")
        # The approved envelope is sent as approved: the person replied to, and no one added.
        assert delivery.await_args.args[1] == {**DRAFT, "cc": [], "bcc": []}
        assert delivery.await_args.args[2]["thread_id"] == "cafe"
        assert (
            mail.open_source_id(
                row["last_run"]["sent_source"], key=KEY, owner_user_id="owner"
            ).account
            == "mailbox-lineage-c"
        )


async def _scheduled_send(monkeypatch, *, before_send=None, delivery_error=None, files=None):
    """Run the scheduled send with a step that fails before, or at, the Gmail send."""
    from contextlib import nullcontext
    from unittest.mock import Mock

    from hushh_mcp.services import pod_scheduled_mail as scheduled
    from hushh_mcp.services.gmail_delivery_service import GmailReplyContext

    request = {**REQUEST, "due": 1800000000, "address": "c@example.test", "draft": DRAFT}
    kept = {"files": "kept"} if files else {}
    if files:
        request["attachments"] = files
    row = {
        "repeat": "once",
        "first_run_at": request["due"],
        "next_run_at": request["due"],
        "revision": 2,
        "last_run": {},
        "terms": {
            "request": request,
            "fingerprint": "source-proof",
            "model": {"id": "bound"},
            **kept,
        },
    }

    async def change(edit, **_kwargs):
        return edit({"scheduled": row})

    lease = SimpleNamespace(
        claimed=row,
        check=AsyncMock(),
        _current=lambda rows: rows["scheduled"],
        journal=SimpleNamespace(change=change, check_horizon=AsyncMock()),
    )
    grants = SimpleNamespace(
        owner_id="owner",
        authority=SimpleNamespace(hushh_id="pod"),
        invocation=lambda _: SimpleNamespace(bind=lambda: nullcontext("reference")),
    )
    runtime = ScheduledMailFollowup(grants, object(), AsyncMock())
    model = SimpleNamespace(
        binding=SimpleNamespace(model_dump=lambda: {"id": "bound"}), build=Mock()
    )
    monkeypatch.setattr(
        scheduled,
        "resolve_scheduled_model",
        AsyncMock(return_value=model, side_effect=before_send),
    )
    monkeypatch.setattr(scheduled, "resolve_request_secret", lambda _: "synthetic")
    monkeypatch.setattr(scheduled, "run_mail", AsyncMock(return_value={"source": None}))
    held = SimpleNamespace(
        account_subject="subject-c",
        credential_id="slot-c",
        gmail_mailbox_id="mailbox-lineage-c",
        status="connected",
    )
    monkeypatch.setattr(
        mail.credentials, "active_mail_account", lambda slot: held if slot == "mail-c" else None
    )
    connection = SimpleNamespace(
        _email="c@example.test", get_modify_access_token=AsyncMock(return_value="synthetic")
    )
    envelope = SimpleNamespace(
        fingerprint="source-proof",
        recipient_email=DRAFT["to"],
        reply_context=GmailReplyContext("cafe"),
    )
    monkeypatch.setattr(runtime, "envelope", AsyncMock(return_value=(envelope, connection, held)))
    monkeypatch.setattr(scheduled, "resolve_pod_log_key", lambda: KEY)
    delivery = AsyncMock(
        return_value={"status": "sent", "message_id": "c0ffee"}, side_effect=delivery_error
    )
    monkeypatch.setattr(
        scheduled,
        "PodGmailMailboxActions",
        lambda owner, connection: SimpleNamespace(deliver_thread_reply=delivery),
    )
    return runtime, lease, delivery


@pytest.mark.asyncio
async def test_a_step_that_fails_before_the_send_leaves_nothing_uncertain(monkeypatch, caplog):
    runtime, lease, delivery = await _scheduled_send(
        monkeypatch, before_send=ScheduleRefused("SCHEDULE_MODEL_UNAVAILABLE")
    )
    with caplog.at_level("WARNING"):
        assert await runtime.run_claimed(lease) == "needs_review"
    delivery.assert_not_awaited()
    assert "mail_followup_send_not_sent reason=ScheduleRefused" in caplog.text
    assert "SCHEDULE_MODEL_UNAVAILABLE" not in caplog.text


@pytest.mark.asyncio
async def test_a_failure_at_the_send_itself_stays_uncertain(monkeypatch):
    runtime, lease, delivery = await _scheduled_send(
        monkeypatch, delivery_error=ConnectionError("synthetic reset after the request left")
    )
    with pytest.raises(ConnectionError):
        await runtime.run_claimed(lease)
    delivery.assert_awaited_once()


def test_hub_does_not_register_mail_followup_content_routes():
    from api.routes.one._hub_router import router

    assert not any(route.path.startswith("/api/one/mail/followups") for route in router.routes)


@pytest.mark.parametrize(
    ("wording", "expected"),
    [
        ("on the 29th", ("2026-11-29", None)),
        ("29 November at 3 pm", ("2026-11-29", "15:00")),
        ("before the end of term", (None, None)),
        ("31 November", (None, None)),
    ],
)
def test_promise_due_is_anchored_to_email_and_preserves_precision(wording, expected):
    assert mail.promise_deadline(wording, "2026-11-25T12:00:00Z", "") == expected


async def test_wrong_mailbox_cannot_settle_the_obligation():
    reader = SimpleNamespace(read_threads=AsyncMock())
    with pytest.raises(HTTPException) as rejected:
        await mail.assess_mail(
            "check",
            mail.Tracked(**REQUEST),
            owner="owner",
            new_reader=lambda: reader,
            credential_id="slot-b",
            key_resolver=lambda: KEY,
            owner_address=lambda: "b@example.test",
            consent_token=None,
            model_factory=lambda: None,
        )
    assert rejected.value.status_code == 409
    reader.read_threads.assert_not_called()


def _part(mime, name, size):
    return {"mimeType": mime, "filename": name, "body": {"attachmentId": "a1", "size": size}}


LOGO = {"mimeType": "multipart/related", "parts": [_part("image/png", "logo.png", 900)]}
PDF = _part("application/pdf", "plan.pdf", 100)


def details_of(*parts):
    """The file list the mail reader gives for an email made of these parts."""
    payload = {"mimeType": "multipart/mixed", "parts": list(parts)}
    return _public_attachment_details(_extract_attachment_details(payload))


@pytest.mark.parametrize(
    "parts,named",
    [
        ([PDF], ["plan.pdf"]),
        ([_part("application/pdf", "plan.pdf", None)], ["plan.pdf"]),
        ([_part("application/pdf", "plan.pdf", 0)], []),
        ([_part("image/jpeg", "scan.jpg", None)], ["scan.jpg"]),
        ([LOGO], []),
        ([LOGO, PDF], ["plan.pdf"]),
        ([], []),
    ],
    ids=["file", "unknown-size", "empty", "attached-picture", "logo", "logo-and-file", "none"],
)
async def test_a_step_on_an_attached_file_needs_a_file_on_the_email(monkeypatch, parts, named):
    quote = "Please review the attached plan."
    message = row("mail:1", quote, "2026-11-26T11:00:00Z")
    message["attachment_details"] = details_of(*parts)
    promise = dict(
        title="Review the plan",
        reason="The plan needs your review.",
        participant="Lab",
        debtor="lab@example.test",
        waiting_on="owner",
        quote=quote,
        fulfilment="Review the plan",
        needs_attached_file=True,
    )
    gene = AsyncMock(return_value={"promise": promise})
    monkeypatch.setattr(mail, "run_email_gene", gene)
    reader = SimpleNamespace(
        read_threads=AsyncMock(return_value={"untrusted_external_content": [message]}),
        offered_message_ids=lambda: ("abcd",),
        offered_thread_ids=lambda: ("cafe",),
        require_current=AsyncMock(),
    )

    async def track():
        return await mail.assess_mail(
            "track",
            mail.Track(account="c", connection="slot-c", source=SOURCE, expectation="anything"),
            owner="owner",
            new_reader=lambda: reader,
            credential_id="slot-c",
            key_resolver=lambda: KEY,
            owner_address=lambda: "c@example.test",
            consent_token=None,
            model_factory=lambda: object(),
        )

    if not named:
        with pytest.raises(HTTPException) as refused:
            await track()
        assert refused.value.detail == {"code": "MAIL_ATTACHMENT_MISSING"}
    else:
        assert "needs_attached_file" not in await track()
    asked = json.loads(gene.await_args.kwargs["prompt"])["untrusted_message"]["attached_files"]
    assert asked == named


def test_a_logo_in_the_text_is_never_the_promised_document():
    reply = row("r1", "Here it is.", "2026-11-26T11:00:00Z")
    reply["attachment_details"] = details_of(LOGO)
    candidates = {"r1": ("m1", reply)}
    logo = mail.Match(ref="r1", quote="Here it is.", filename="logo.png")
    assert mail.verified_match(logo, candidates, "plan") is None
    assert mail_group_read.file_from(candidates) is None

    reply["attachment_details"] = details_of(LOGO, PDF)
    plan = mail.Match(ref="r1", quote="Here it is.", filename="plan.pdf")
    assert mail.verified_match(plan, candidates, "plan") == "m1"
    assert mail_group_read.file_from(candidates) == ("m1", "plan.pdf")


async def test_professor_promise_preserves_source_due_day_and_no_time(monkeypatch):
    quote = "I will send the signed document on the 29th."
    message = row("mail:1", quote, "2026-11-26T11:00:00Z")
    message["headers_metadata"]["from"] = "Professor <professor@example.test>"
    response = {
        "promise": {
            "title": "Receive signed document",
            "reason": "The professor promised a signed document.",
            "participant": "Professor",
            "debtor": "professor@example.test",
            "waiting_on": "participant",
            "quote": quote,
            "fulfilment": "Receive the signed document from the professor.",
            "promised_wording": "on the 29th",
            "document": "signed document",
        }
    }
    monkeypatch.setattr(mail, "run_email_gene", AsyncMock(return_value=response))
    reader = SimpleNamespace(
        read_threads=AsyncMock(return_value={"untrusted_external_content": [message]}),
        offered_message_ids=lambda: ("abcd",),
        offered_thread_ids=lambda: ("cafe",),
        require_current=AsyncMock(),
        search_hybrid=AsyncMock(return_value={"untrusted_external_content": []}),
    )
    finding = await mail.assess_mail(
        "track",
        mail.Track(account="c", connection="slot-c", source=SOURCE, expectation="signed document"),
        owner="owner",
        new_reader=lambda: reader,
        credential_id="slot-c",
        key_resolver=lambda: KEY,
        owner_address=lambda: "c@example.test",
        consent_token=None,
        model_factory=lambda: object(),
    )
    assert finding["source"] == SOURCE
    assert finding["debtor"] == "professor@example.test"
    assert finding["fulfilment"] == response["promise"]["fulfilment"]
    assert (finding["promised_wording"], finding["due_date"], finding["due_time"]) == (
        "on the 29th",
        "2026-11-29",
        None,
    )


@pytest.mark.parametrize("summarize", [False, True])
async def test_open_selected_email_read_only_summary_and_original(monkeypatch, summarize):
    message = row("mail:1", "Upload A by June 2. Ask Sam for B.", "2026-05-01T00:00:00Z")
    message.update(subject="Review", sender="Reviewer", body_truncated=True)
    reader = SimpleNamespace(
        read_threads=AsyncMock(return_value={"untrusted_external_content": [message]}),
        offered_message_ids=lambda: ("abcd",),
        require_current=AsyncMock(),
        search_hybrid=AsyncMock(return_value={"untrusted_external_content": []}),
    )
    reader.message_html = {"abcd": "<b>Upload A</b>"}.get
    model = object()
    gene = AsyncMock(
        return_value={"answer": "Upload A by June 2. Ask Sam for B.", "source_refs": ["mail:1"]}
    )
    monkeypatch.setattr(mail, "run_email_gene", gene)
    result = await mail.assess_mail(
        "open",
        mail.OpenMessage(account="c", connection="slot-c", source=SOURCE, summarize=summarize),
        owner="owner",
        new_reader=lambda: reader,
        credential_id="slot-c",
        key_resolver=lambda: KEY,
        owner_address=lambda: "",
        consent_token=None,
        model_factory=lambda: model,
    )
    reader.read_threads.assert_awaited_once_with(
        message_ids=["abcd"], whole_thread=False, include_headers=True
    )
    reader.require_current.assert_awaited_once()
    assert result["body_truncated"] is True
    assert result.get("html") == (None if summarize else "<b>Upload A</b>")
    if summarize:
        assert "<b>" not in gene.await_args.kwargs["prompt"]
        assert result["summary"] == gene.return_value["answer"]
        assert gene.await_args.kwargs["gene_id"] == "agent_email_read_interpreter"
        assert gene.await_args.kwargs["model"] is model
    else:
        gene.assert_not_awaited()
        assert "summary" not in result


async def test_an_opened_email_lists_its_attachments_by_name_and_size():
    message = row("mail:1", "Timesheet attached.", "2026-05-01T00:00:00Z", files=("Timesheet.pdf",))
    message["attachment_details"].append({"filename": "Invoice.xlsx", "size_bytes": None})
    reader = SimpleNamespace(
        read_threads=AsyncMock(return_value={"untrusted_external_content": [message]}),
        offered_message_ids=lambda: ("abcd",),
        message_html=lambda identity: "",
        require_current=AsyncMock(),
        search_hybrid=AsyncMock(return_value={"untrusted_external_content": []}),
    )
    result = await mail.assess_mail(
        "open",
        mail.OpenMessage(account="c", connection="slot-c", source=SOURCE, summarize=False),
        owner="owner",
        new_reader=lambda: reader,
        credential_id="slot-c",
        key_resolver=lambda: KEY,
        owner_address=lambda: "",
        consent_token=None,
        model_factory=lambda: object(),
    )
    assert result["files"] == ["Timesheet.pdf", "Invoice.xlsx"]
    assert result["file_details"] == [
        {"name": "Timesheet.pdf", "size": 100, "type": None, "index": None},
        {"name": "Invoice.xlsx", "size": None, "type": None, "index": None},
    ]


@pytest.mark.parametrize(
    ("second", "listed"),
    [(b"same bytes", [1, 3]), (b"other byte", [1, 2, 3]), (None, [1, 2, 3])],
)
async def test_a_file_attached_twice_is_listed_once_and_a_second_file_never_hides(second, listed):
    files = [
        {"index": n, "filename": name, "mime_type": "application/pdf", "size_bytes": size}
        for n, name, size in ((1, "Plan.pdf", 10), (2, "Plan.pdf", 10), (3, "Plan.pdf", 11))
    ]
    stored = {1: b"same bytes", 2: second}

    async def content(*, message_id, attachment_index):
        assert message_id == "abcd"
        if stored[attachment_index] is None:
            raise mail.GmailMetadataError("retryable")
        return {"status": "ok", "content": stored[attachment_index]}

    found = await mail.files_once(
        [{"attachment_details": files}],
        ("abcd",),
        lambda: SimpleNamespace(get_attachment_bytes=content),
    )
    assert [file["index"] for file in found["abcd"]] == listed


@pytest.mark.parametrize(
    ("headers", "others"),
    [
        ({"from": "Alex <alex@example.test>", "to": "Me@example.test"}, False),
        ({"from": "Alex <alex@example.test>", "to": "me@example.test, Jo <jo@example.test>"}, True),
        ({"from": "alex@example.test", "to": "me@example.test", "cc": "jo@example.test"}, True),
        ({"from": "me@example.test", "to": "alex@example.test"}, False),
        ({}, False),
    ],
)
def test_reply_all_is_offered_only_when_it_reaches_someone_else(headers, others):
    assert mail._has_others({"headers_metadata": headers}, "me@example.test") is others


async def test_files_with_one_name_open_by_their_place():
    asked = AsyncMock(
        return_value={
            "status": "ok",
            "filename": "Plan.pdf",
            "content": b"second",
            "attachments": [{"filename": "Plan.pdf"}, {"filename": "Plan.pdf"}],
        }
    )
    reader = SimpleNamespace(get_attachment_bytes=asked, require_current=AsyncMock())

    def document(**place):
        return mail.assess_mail(
            "document",
            mail.Document(
                account="c", connection="slot-c", source=SOURCE, filename="Plan.pdf", **place
            ),
            owner="owner",
            new_reader=lambda: reader,
            credential_id="slot-c",
            key_resolver=lambda: KEY,
            owner_address=lambda: "",
            consent_token=None,
            model_factory=lambda: None,
        )

    assert base64.b64decode((await document(index=2))["content"]) == b"second"
    asked.assert_awaited_once_with(message_id="abcd", attachment_index=2)
    with pytest.raises(HTTPException):
        await document()


@pytest.mark.asyncio
async def test_draft_model_authorization_is_distinct_from_mailbox_access(monkeypatch):
    message = row("mail:1", "Please confirm collection.", "2026-05-01T00:00:00Z")
    reader = SimpleNamespace(
        account="c",
        read_threads=AsyncMock(return_value={"untrusted_external_content": [message]}),
        offered_message_ids=lambda: ("abcd",),
        reply_source=AsyncMock(return_value={}),
        require_current=AsyncMock(),
        search_hybrid=AsyncMock(return_value={"untrusted_external_content": []}),
    )
    from hushh_mcp.services import gmail_reply_source_service

    monkeypatch.setattr(
        gmail_reply_source_service,
        "reply_source_from_message",
        lambda **kwargs: SimpleNamespace(
            recipient_email="lab@example.test", subject="Re: Kit", cc_list=()
        ),
    )
    refusal = RuntimeError()
    refusal.status_code = 401
    monkeypatch.setattr(mail, "run_email_gene", AsyncMock(side_effect=refusal))
    with pytest.raises(HTTPException) as error:
        await mail.assess_mail(
            "draft",
            mail.Track(
                account="c", connection="slot-c", source=SOURCE, expectation="Confirm receipt"
            ),
            owner="owner",
            new_reader=lambda: reader,
            credential_id="slot-c",
            key_resolver=lambda: KEY,
            owner_address=lambda: "me@example.test",
            consent_token=None,
            model_factory=object,
        )
    assert error.value.status_code == 503
    assert error.value.detail["code"] == "MAIL_DRAFT_MODEL_ACCESS_UNAVAILABLE"
    reader.reply_source.assert_awaited_once()


@pytest.mark.asyncio
async def test_overview_thread_retains_selected_source_after_thread_truncation():
    selected = row("mail:1", "The selected message.", "2026-11-19T11:00:00Z")
    newest = row("mail:1", "The newest.", "2026-11-21T11:00:00Z")
    selection = mail.Source(**{key: REQUEST[key] for key in ("account", "connection", "source")})
    bounded = SimpleNamespace(
        read_threads=AsyncMock(
            return_value={"untrusted_external_content": [newest], "truncated": True}
        ),
        offered_message_ids=lambda: ("beef",),
        message_html=lambda identity: "",
        left_out_messages=lambda: (
            ("abcd", {"subject": "Kit", "sender": "Lab", "received_at": None, "preview": "The"}),
            ("cafe", {"subject": "Kit", "sender": "Me", "received_at": None, "preview": "Yes"}),
        ),
    )
    exact = SimpleNamespace(
        read_threads=AsyncMock(
            return_value={"untrusted_external_content": [selected], "truncated": False}
        ),
        offered_message_ids=lambda: ("abcd",),
        require_current=AsyncMock(),
        search_hybrid=AsyncMock(return_value={"untrusted_external_content": []}),
    )
    exact.message_html = {"abcd": "<b>The selected message.</b>"}.get
    readers = iter((bounded, exact))
    result = await mail.assess_mail(
        "thread",
        selection,
        owner="owner",
        new_reader=lambda: next(readers),
        credential_id=selection.connection,
        key_resolver=lambda: KEY,
        owner_address=lambda: "",
        consent_token=None,
        model_factory=None,
    )
    assert result["truncated"] is True
    # The email that was opened leads, and the newer ones that fitted are kept beside it.
    assert [item["body"] for item in result["items"]] == ["The selected message.", "The newest."]
    assert result["items"][0]["source"] == SOURCE
    assert result["items"][0]["html"] == "<b>The selected message.</b>"
    assert "html" not in result["items"][1]
    # The rest are named by a sealed reference, never by Gmail's own id.
    assert [head["preview"] for head in result["earlier"]] == ["The", "Yes"]
    assert result["earlier"][0]["source"] == SOURCE
    assert all(head["source"].startswith("ms1.") for head in result["earlier"])
    assert not any(identity in json.dumps(result) for identity in ('"abcd"', '"cafe"', '"beef"'))
    exact.read_threads.assert_awaited_once_with(message_ids=["abcd"], whole_thread=False)


# --- the promised document arrives in another conversation -----------------------------------------


def elsewhere_row(
    ref="mail:1",
    *,
    sender="Lab Contact <lab@example.test>",
    body="Signed agreement attached.",
    date="2026-11-21T09:00:00Z",
    files=("agreement.pdf",),
    logo=False,
    truncated=False,
):
    return dict(
        source_ref=ref,
        subject="Scan you asked for",
        sender=sender,
        received_at=date,
        body=body,
        body_truncated=truncated,
        attachment_details=details_of(LOGO)
        if logo
        else [{"filename": name, "size_bytes": 100} for name in files],
    )


class Elsewhere:
    """A promise whose own conversation holds only the promise, and a mailbox that may hold the file."""

    def __init__(self, monkeypatch, found=(), *, thread="beef", search_error=None):
        self.found, self.thread, self.search_error = list(found), thread, search_error
        self.promise_rows = [row("mail:1", REQUEST["quote"], "2026-11-19T11:00:00Z")]
        held = SimpleNamespace(
            credential_id="slot-c",
            account_subject="subject-c",
            account_id="mail-c",
            status="connected",
        )
        monkeypatch.setattr(
            mail.credentials, "active_mail_account", lambda slot: held if slot == "mail-c" else None
        )
        monkeypatch.setattr(mail, "resolve_pod_log_key", lambda: KEY)
        self.search = AsyncMock(side_effect=self._search)
        self.readers = 0

        def reader(**kwargs):
            self.readers += 1
            return SimpleNamespace(
                get_attachment_bytes=AsyncMock(
                    return_value={
                        "status": "ok",
                        "filename": "agreement.pdf",
                        "mime_type": "text/plain",
                        "content": b"Agreement executed by Lab Contact",
                        "attachments": [{"filename": "agreement.pdf"}],
                    }
                ),
                read_threads=AsyncMock(
                    return_value={
                        "untrusted_external_content": self.promise_rows,
                        "truncated": False,
                    }
                ),
                search_hybrid=self.search,
                offered_message_ids=lambda: self._offered_ids(),
                offered_thread_ids=lambda: self._offered_threads(),
                require_current=AsyncMock(),
            )

        self._mode = "thread"
        self._reader_type = reader
        monkeypatch.setattr(mail, "GmailMetadataReader", reader)
        self.gene = AsyncMock(side_effect=lambda **kwargs: self._answer(kwargs["prompt"]))
        monkeypatch.setattr(mail, "run_email_gene", self.gene)
        self.answers = {}

    # the reader reports the promise's own conversation until a search has been made
    def _offered_ids(self):
        return ("zz99",) * len(self.found) if self._mode == "search" else ("abcd",)

    def _offered_threads(self):
        return (self.thread,) * len(self.found) if self._mode == "search" else ("cafe",)

    async def _search(self, **kwargs):
        self._mode = "search"
        if self.search_error:
            raise self.search_error
        self.query = kwargs
        return {"untrusted_external_content": self.found}

    def _answer(self, prompt):
        import json as _json

        data = _json.loads(prompt)
        if data["operation"] == "mail_verify_document":
            return {"evidence": "executed by Lab Contact"}
        refs = [reply["ref"] for reply in data["untrusted_replies"]]
        self.asked = refs
        return {
            "match": {
                "ref": refs[0],
                "quote": "Signed agreement attached.",
                "filename": "agreement.pdf",
            }
        }

    async def check(self, **over):
        self._mode = "thread"
        return await mail.run_mail(
            "check",
            mail.Tracked(**{**REQUEST, **over}),
            owner="owner",
            check=AsyncMock(),
            consent_token=None,
            model_factory=lambda: object(),
        )


@pytest.mark.asyncio
async def test_a_promised_document_that_arrives_in_another_conversation_is_shown_not_settled(
    monkeypatch,
):
    world = Elsewhere(monkeypatch, [elsewhere_row()])
    result = await world.check()
    # A look-alike in a different conversation (a thread fork, a new subject) never closes the promise by
    # itself: it is reported as arrived, for the owner to confirm. Only the exact expected mail in the
    # promise's own conversation, or a link the mailbox's ledger proved, settles it.
    assert result["source"] is None and result["filename"] is None
    assert result["arrived"]["filename"] == "agreement.pdf" and result["arrived"]["source"]
    # The search asks for exactly the debtor, a file, and the time after the promise.
    [query] = world.search.await_args.kwargs["queries"]
    assert query.startswith("from:lab@example.test has:attachment after:")
    assert world.search.await_args.kwargs["read_top_bodies"] == mail._ELSEWHERE_READ
    # Cloud mail search never hands the ranker a local embedding model.
    assert world.search.await_args.kwargs.get("embedding_client") is None
    # One question over the candidate, then the document itself read once.
    assert world.asked == ["other:1"] and world.gene.await_count == 2


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "candidate",
    [
        dict(sender="Lab Contact <lab@example.test.evil>"),
        dict(sender="lab-team@example.test"),
        dict(sender="Lab <lab@example.test>, Other <x@example.test>"),
        dict(date="2026-11-18T09:00:00Z"),
        dict(files=()),
        dict(logo=True),
        dict(truncated=True),
    ],
)
async def test_only_a_file_from_exactly_the_debtor_after_the_promise_is_ever_considered(
    monkeypatch, candidate
):
    world = Elsewhere(monkeypatch, [elsewhere_row(**candidate)])
    result = await world.check()
    assert result["source"] is None
    world.gene.assert_not_awaited()


@pytest.mark.asyncio
async def test_a_message_in_the_promises_own_conversation_is_not_an_arrival_elsewhere(monkeypatch):
    world = Elsewhere(monkeypatch, [elsewhere_row()], thread="cafe")
    assert (await world.check())["source"] is None
    world.gene.assert_not_awaited()


@pytest.mark.asyncio
async def test_the_search_is_made_once_in_a_while_and_what_was_judged_is_not_judged_again(
    monkeypatch,
):
    world = Elsewhere(monkeypatch, [elsewhere_row(files=("brochure.pdf",))])
    world.gene.side_effect = lambda **kwargs: {"match": None}
    for _ in range(4):
        assert (await world.check())["source"] is None
    assert world.search.await_count == 1 and world.gene.await_count == 1
    # Ten minutes on the search is made again, and the same candidate is not asked about again.
    for key in list(mail._SEARCHED):
        mail._SEARCHED[key] -= mail._ELSEWHERE_EVERY + 1
    assert (await world.check())["source"] is None
    assert world.search.await_count == 2 and world.gene.await_count == 1


@pytest.mark.asyncio
async def test_a_search_gmail_refuses_never_fails_the_check(monkeypatch):
    from hushh_mcp.services.gmail_metadata_reader import GmailMetadataError

    world = Elsewhere(monkeypatch, [], search_error=GmailMetadataError("rate_limited"))
    assert (await world.check())["source"] is None
    world.gene.assert_not_awaited()


@pytest.mark.asyncio
async def test_a_promise_that_names_no_document_never_searches_other_conversations(monkeypatch):
    world = Elsewhere(monkeypatch, [elsewhere_row()])
    assert (await world.check(document=None))["source"] is None
    world.search.assert_not_awaited()
    world.gene.assert_not_awaited()


@pytest.mark.asyncio
async def test_a_debtor_that_is_not_a_plain_address_is_never_put_in_a_search(monkeypatch):
    world = Elsewhere(monkeypatch, [elsewhere_row()])
    await world.check(debtor='lab@example.test" OR in:anywhere')
    world.search.assert_not_awaited()


@pytest.mark.asyncio
async def test_a_file_that_is_not_the_document_leaves_the_promise_open(monkeypatch):
    world = Elsewhere(monkeypatch, [elsewhere_row()])
    base = world.gene.side_effect
    world.gene.side_effect = lambda **kwargs: (
        {"evidence": None} if '"mail_verify_document"' in kwargs["prompt"] else base(**kwargs)
    )
    result = await world.check()
    assert result["source"] is None


def test_an_unexpected_failure_is_located_by_kind_and_line_and_never_by_its_message():
    from api.routes.one.pod_mail_followups import _failure_of

    def inner():
        raise KeyError("owner@example.com the private body of a message")

    try:
        try:
            inner()
        except KeyError as first:
            raise RuntimeError("a wrapped private note") from first
    except RuntimeError as exc:
        line = _failure_of(exc)
    assert line.startswith("error=RuntimeError<-KeyError at=test_pod_mail_followups.py:")
    assert "owner@example.com" not in line and "private" not in line


def _settled_elsewhere(monkeypatch, link):
    """A mailbox whose saved findings hold a link from a later email to the tracked request."""
    from hushh_mcp.services import pod_mail_sync_state as saved

    ledger = saved.MailboxLedger("slot-c", "subject-c", "fp")
    ledger.put("t-later", "s", 1.0, [], [], links=[link])

    class Store:
        async def load(self, *_args):
            return ledger

    monkeypatch.setattr(saved, "resolve_store", lambda owner: Store())
    monkeypatch.setattr(saved, "fingerprint", lambda identity: "fp")


async def _check_with_thanks_only(monkeypatch):
    rows = [
        row("mail:1", REQUEST["quote"], "2026-11-19T11:00:00Z"),
        row("mail:2", "Thanks!", "2026-11-20T11:00:00Z"),
    ]
    held = SimpleNamespace(
        credential_id="slot-c",
        gmail_mailbox_id="slot-c",
        account_subject="subject-c",
        account_id="mail-c",
        status="connected",
    )
    monkeypatch.setattr(
        mail.credentials, "active_mail_account", lambda slot: held if slot == "mail-c" else None
    )
    monkeypatch.setattr(mail, "resolve_pod_log_key", lambda: KEY)
    monkeypatch.setattr(
        mail,
        "GmailMetadataReader",
        lambda **kwargs: SimpleNamespace(
            read_threads=AsyncMock(
                return_value={"untrusted_external_content": rows, "truncated": False}
            ),
            offered_message_ids=lambda: ("abcd", "ef01"),
            offered_thread_ids=lambda: ("cafe", "cafe"),
            require_current=AsyncMock(),
            search_hybrid=AsyncMock(return_value={"untrusted_external_content": []}),
        ),
    )
    monkeypatch.setattr(mail, "run_email_gene", AsyncMock(return_value={"match": None}))
    return await mail.run_mail(
        "check",
        mail.Tracked(**REQUEST),
        owner="owner",
        check=AsyncMock(),
        consent_token=None,
        model_factory=lambda: object(),
    )


def _link(effect, **over):
    link = {
        "id": "lnk_1",
        "effect": effect,
        "on": "2026-11-24",
        "target": {"thread": "t-ask", "kind": "obligation", "key": SOURCE},
        "evidence": {
            "source_id": "ms1." + "L" * 20,
            "quote": "please disregard it",
            "on": "2026-11-24",
        },
    }
    link.update(over)
    return link


@pytest.mark.asyncio
async def test_a_request_a_later_email_withdrew_is_reported_with_the_email_that_did(monkeypatch):
    _settled_elsewhere(monkeypatch, {**_link("closes"), "outcome": "cancelled"})
    result = await _check_with_thanks_only(monkeypatch)
    assert result == {"source": "ms1." + "L" * 20, "filename": None, "outcome": "cancelled"}


@pytest.mark.asyncio
async def test_a_request_a_later_email_moved_is_reported_with_the_new_day(monkeypatch):
    _settled_elsewhere(monkeypatch, {**_link("revises"), "date": "2026-12-20"})
    result = await _check_with_thanks_only(monkeypatch)
    assert result["source"] is None
    assert result["due"] == {"due": "2026-12-20", "source": "ms1." + "L" * 20}


@pytest.mark.asyncio
async def test_a_link_to_a_different_request_changes_nothing_here(monkeypatch):
    other = _link("closes", target={"thread": "t", "kind": "obligation", "key": "ms1." + "Z" * 20})
    _settled_elsewhere(monkeypatch, {**other, "outcome": "completed"})
    assert await _check_with_thanks_only(monkeypatch) == {"source": None, "filename": None}


@pytest.mark.asyncio
async def test_unreadable_saved_findings_are_no_answer_and_never_fail_the_check(monkeypatch):
    from hushh_mcp.services import pod_mail_sync_state as saved

    class Broken:
        async def load(self, *_args):
            raise RuntimeError("the object store is away")

    monkeypatch.setattr(saved, "resolve_store", lambda owner: Broken())
    assert await _check_with_thanks_only(monkeypatch) == {"source": None, "filename": None}


@pytest.mark.asyncio
@pytest.mark.parametrize("saved_days", [1, 7, 30, 90, 21])
async def test_a_single_pass_brief_keeps_the_saved_window_even_for_an_old_tab(
    monkeypatch, saved_days
):
    from hushh_mcp.services import pod_mail_sync_state as saved

    store = saved.VolatileStore()
    monkeypatch.setattr(saved, "resolve_store", lambda owner, **_: store)
    ledger = await store.load("slot-c", "slot-c", saved.fingerprint(saved.model_identity()), 1.0)
    ledger.window = {"days": saved_days, "at": 1.0}
    assert await mail._brief_window_days("owner", "slot-c", None, 7) == saved_days


@pytest.mark.asyncio
async def test_a_single_pass_brief_saves_seven_days_for_a_new_mailbox(monkeypatch):
    from hushh_mcp.services import pod_mail_sync_state as saved

    store = saved.VolatileStore()
    monkeypatch.setattr(saved, "resolve_store", lambda owner, **_: store)

    assert await mail._brief_window_days("owner", "slot-c", None) == 7
    ledger = await store.load("slot-c", "slot-c", saved.fingerprint(saved.model_identity()), 1.0)
    assert ledger.window["days"] == 7


@pytest.mark.asyncio
async def test_a_single_pass_brief_fails_if_the_saved_window_cannot_be_read(monkeypatch):
    from hushh_mcp.services import pod_mail_sync_state as saved

    class Broken:
        async def load(self, *_args):
            raise RuntimeError("the object store is away")

    monkeypatch.setattr(saved, "resolve_store", lambda owner, **_: Broken())
    with pytest.raises(RuntimeError, match="object store is away"):
        await mail._brief_window_days("owner", "slot-c", None)


# --- the draft as a stream ---------------------------------------------------------------------


async def _events(run):
    from api.routes.one.pod_mail_followups import draft_events

    out = []
    async for frame in draft_events(run):
        event, _, data = frame.partition("\ndata: ")
        out.append((event.removeprefix("event: "), json.loads(data)))
    return out


@pytest.mark.asyncio
async def test_a_draft_stream_tells_the_stages_and_words_as_they_happen_then_the_answer():
    from hushh_mcp.services import pod_mail_draft as drafting

    async def run():
        drafting.report("stage", stage="writing", again=False)
        drafting.report("text", text="Hi Sharu,")
        drafting.report("text", text="Hi Sharu,\n\nThank you.")
        drafting.report("stage", stage="reviewing")
        return {"to": "a@example.test", "subject": "Re: Plan", "body": "Hi Sharu,\n\nThank you."}

    events = await _events(run)
    assert [kind for kind, _ in events] == [
        "stage",
        "stage",
        "text",
        "text",
        "stage",
        "stage",
        "draft",
    ]
    assert events[0][1] == {"stage": "reading"}
    # The pod's own account of where the time went comes with the end of the stream.
    assert events[-2][1]["stage"] == "ready"
    assert set(events[-2][1]["ms"]) == {"reading", "firstWords", "firstWrite", "total"}
    assert events[-2][1]["ms"]["total"] >= events[-2][1]["ms"]["reading"] >= 0
    assert events[-1][1]["body"] == "Hi Sharu,\n\nThank you."
    assert not drafting.watching()


@pytest.mark.asyncio
async def test_a_draft_stream_that_fails_ends_with_a_coded_error_never_a_half_draft():
    async def refused():
        raise HTTPException(status_code=409, detail="MAIL_CONNECTION_CHANGED")

    async def broken():
        raise RuntimeError("the model fell over with a private sentence in it")

    assert (await _events(refused))[-1] == ("error", {"code": "MAIL_CONNECTION_CHANGED"})
    last = (await _events(broken))[-1]
    assert last == ("error", {"code": "MAIL_FOLLOWUP_UNAVAILABLE"})
    assert "private sentence" not in json.dumps(last)


@pytest.mark.asyncio
async def test_closing_a_draft_stream_stops_the_work():
    import asyncio

    from api.routes.one.pod_mail_followups import draft_events

    stopped = asyncio.Event()

    async def slow():
        try:
            await asyncio.sleep(30)
        except asyncio.CancelledError:
            stopped.set()
            raise

    stream = draft_events(slow)
    assert (await stream.__anext__()).startswith("event: stage")
    await asyncio.sleep(0.05)  # the work has begun
    await stream.aclose()
    await asyncio.wait_for(stopped.wait(), 2)


@pytest.mark.parametrize(
    "counts,days,since",
    [
        (False, None, None),
        (True, None, None),
        (True, 30, None),
        (True, None, 1_700_000_123),
    ],
)
async def test_account_reads_only_requested_grant_projection(monkeypatch, counts, days, since):
    from api.routes.one.pod_mail_followups import REQUEST_TYPES
    from hushh_mcp.services import pod_mail_sync_state as sync

    now = 1_800_000_000
    box = {"account": "mail-c", "connection": "slot-c"}
    held = SimpleNamespace(
        account_id="mail-c",
        credential_id="slot-c",
        gmail_mailbox_id="lineage-c",
        account_subject="subject-c",
        status="connected",
    )
    ledger = sync.MailboxLedger(held.gmail_mailbox_id, held.account_subject, "version")
    ledger.start_window(now)
    if days or since:
        ledger.choose_history(now, days=days, since=since)
    load = AsyncMock(return_value=ledger)
    monkeypatch.setattr(mail, "time", SimpleNamespace(time=lambda: now))
    monkeypatch.setattr(mail.credentials, "active_mail_account", lambda slot: held)

    def store_for_counts(owner, *, require_durable, session_only):
        assert require_durable and not session_only
        return SimpleNamespace(load=load)

    monkeypatch.setattr(sync, "resolve_store", store_for_counts)
    profile = AsyncMock(return_value={"email_address": "maya@example.test"})
    floor = since or now - (days or 7) * 86400
    labels = AsyncMock(return_value={"inbox": 15, "drafts": 2, "inbox_after": floor})
    monkeypatch.setattr(
        mail,
        "GmailMetadataReader",
        lambda **kwargs: SimpleNamespace(
            get_profile_and_history=profile,
            folder_counts=labels,
        ),
    )
    selection = REQUEST_TYPES["account"].model_validate(
        {**box, **({"folder_counts": True} if counts else {})}
    )
    result = await mail.run_mail(
        "account",
        selection,
        owner="owner",
        check=AsyncMock(),
        consent_token=None,
        model_factory=None,
    )
    if counts:
        assert load.await_args.args[:2] == ("lineage-c", "subject-c")
        labels.assert_awaited_once_with(inbox_after=floor)
        assert result == {
            **box,
            "counts": {**labels.return_value, "inbox_days": None if since else days or 7},
        }
        profile.assert_not_awaited()

        # Even if the provider returns valid counts, a changed grant must discard them.
        def disconnect(**kwargs):
            monkeypatch.setattr(mail.credentials, "active_mail_account", lambda slot: None)
            return labels.return_value

        labels.side_effect = disconnect
        with pytest.raises(HTTPException) as error:
            await mail.run_mail(
                "account",
                selection,
                owner="owner",
                check=AsyncMock(),
                consent_token=None,
                model_factory=None,
            )
        assert error.value.detail["code"] == "MAIL_CONNECTION_CHANGED"
    else:
        assert result == {**box, "address": "maya@example.test"}
        profile.assert_awaited_once()
        labels.assert_not_awaited()
        load.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("mailbox", ["mailbox-c", "mailbox-other"])
async def test_unchecked_conversations_are_named_only_for_their_own_mailbox(monkeypatch, mailbox):
    held = SimpleNamespace(
        credential_id="slot-c",
        account_subject="subject-c",
        account_id="mail-c",
        gmail_mailbox_id="mailbox-c",
        status="connected",
    )
    monkeypatch.setattr(mail.credentials, "active_mail_account", lambda _slot: held)
    monkeypatch.setattr(mail, "resolve_pod_log_key", lambda: KEY)
    row = {
        "message_id": "aa02",
        "thread_id": "cafe01",
        "subject": "Lunch",
        "sender": "Maya",
        "received_at": "2026-12-18T00:00:00+00:00",
    }
    rows = AsyncMock(return_value=[row])
    monkeypatch.setattr(mail.GmailMetadataReader, "conversation_rows", rows)
    asked = mail.seal_source_id(
        key=KEY, owner_user_id="owner", account=mailbox, message_id="cafe01"
    )
    run = mail.run_mail(
        "recent",
        mail.RecentSelection.model_validate(
            {"account": "mail-c", "connection": "slot-c", "conversations": [asked]}
        ),
        owner="owner",
        check=AsyncMock(),
        consent_token=None,
        model_factory=None,
    )
    if mailbox != held.gmail_mailbox_id:
        with pytest.raises(HTTPException) as error:
            await run
        assert error.value.detail["code"] == "MAIL_ACCOUNT_CHANGED"
        return rows.assert_not_awaited()
    (item,) = (await run)["items"]
    rows.assert_awaited_once_with(["cafe01"])
    assert item["conversation"] == asked and item["sender"] == "Maya"
    assert "cafe01" not in str(item) and "aa02" not in str(item)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "operation,query,asked",
    # Recent is the Inbox without bulk and no-reply mail; a search covers all mail.
    [
        ("recent", {}, ("INBOX", mail._FROM_PEOPLE)),
        ("search", {"query": "priya"}, (None, "priya")),
    ],
)
async def test_lists_group_a_conversation_and_date_it_without_its_thread_id(
    monkeypatch, operation, query, asked
):
    held = SimpleNamespace(
        credential_id="slot-c",
        account_subject="subject-c",
        account_id="mail-c",
        gmail_mailbox_id="mailbox-c",
        status="connected",
    )
    monkeypatch.setattr(mail.credentials, "active_mail_account", lambda _slot: held)
    monkeypatch.setattr(mail, "resolve_pod_log_key", lambda: KEY)
    threads = {"aa01": "cafe01", "aa02": "beef02", "aa03": "cafe01"}
    listed = []

    async def get(_self, _client, _token, path, params, **_kwargs):
        if path == "/messages":
            listed.append((params.get("labelIds"), params.get("q")))
            return {"messages": [{"id": i, "threadId": t} for i, t in threads.items()]}
        identity = path.rsplit("/", 1)[1]
        return {
            "id": identity,
            "threadId": threads[identity],
            "internalDate": "1797606000000",
            "payload": {"headers": []},
        }

    async def session(_self, body, **_kwargs):
        return await body(None, "token")

    monkeypatch.setattr(mail.GmailMetadataReader, "_get", get)
    monkeypatch.setattr(mail.GmailMetadataReader, "_session", session)
    monkeypatch.setattr(mail.GmailMetadataReader, "require_current", AsyncMock())
    result = await mail.run_mail(
        operation,
        (mail.Search if query else mail.Selection)(account="mail-c", connection="slot-c", **query),
        owner="owner",
        check=AsyncMock(),
        consent_token=None,
        model_factory=lambda: object(),
    )
    assert listed == [asked]
    assert [item["thread_ref"] for item in result["items"]] == ["thread:1", "thread:2", "thread:1"]
    assert all(item["received_at"].startswith("2026-12-18") for item in result["items"])
    assert "cafe01" not in str(result) and "beef02" not in str(result)


@pytest.mark.asyncio
@pytest.mark.parametrize("readable", [True, False])
async def test_a_tracked_follow_up_goes_out_with_its_files_or_not_at_all(monkeypatch, readable):
    from hushh_mcp.services import mail_scheduled_files
    from hushh_mcp.services.mail_attachment_staging import AttachmentRefused

    refs = [{"id": "att_" + "a" * 24, "size": 3, "sha256": "0" * 64}]
    contents = [("Terms.pdf", "application/pdf", b"pdf")]
    take = AsyncMock(return_value=contents)
    if not readable:
        take.side_effect = AttachmentRefused("GMAIL_ATTACHMENT_EXPIRED", 409)
    drop = AsyncMock()
    monkeypatch.setattr(mail_scheduled_files, "take", take)
    monkeypatch.setattr(mail_scheduled_files, "drop", drop)
    runtime, lease, delivery = await _scheduled_send(monkeypatch, files=refs)
    if readable:
        assert await runtime.run_claimed(lease) == "completed"
        assert delivery.await_args.kwargs["files"] == contents
    else:
        assert await runtime.run_claimed(lease) == "needs_review"
        delivery.assert_not_awaited()
    assert take.await_args.kwargs == {"owner": "owner", "key": "kept", "refs": refs}
    drop.assert_awaited_once_with(runtime.log, "kept")


@pytest.mark.asyncio
async def test_disconnect_drops_only_this_mailbox_and_fences_late_rows(monkeypatch):
    """A disconnected Inbox must lose cached and in-flight rows without flushing its peers."""
    import asyncio
    from collections import OrderedDict

    from hushh_mcp.services import pod_mail_sync_state as sync

    monkeypatch.setattr(mail, "_rows", OrderedDict())
    monkeypatch.setattr(mail, "add_calendar_notices", AsyncMock())
    monkeypatch.setattr(sync, "resolve_store", lambda owner: sync.VolatileStore())
    started, finish = asyncio.Event(), asyncio.Event()

    async def read(owner, mailbox, *, pause=False, write=False):
        row = (f"digest-{owner}-{mailbox}", False, "INBOX", "thread", "1")
        seen = []

        async def page(*, known, **kwargs):
            seen.append(row in known)
            if pause:
                started.set()
                await finish.wait()
            if write:
                known[row] = {"subject": "synthetic"}
            return dict(conversations=[], unread_count=0, next_page_token="", total=0, unread=0)

        await mail._inbox_page(
            mail.InboxPage(account="a", connection="c", folder="inbox"),
            SimpleNamespace(conversation_page=page),
            {"owner_user_id": owner, "account": mailbox, "key": KEY},
            None,
        )
        return seen[0]

    for pair in (("one", "a"), ("two", "a"), ("one", "b")):
        assert not await read(*pair, write=True)
    late = asyncio.create_task(read("one", "a", pause=True, write=True))
    try:
        await asyncio.wait_for(started.wait(), timeout=5)
        await sync.forget_mailbox("one", "a")
        assert not await read("one", "a")
    finally:
        finish.set()
        await late
    assert not await read("one", "a")
    assert await read("two", "a")
    assert await read("one", "b")
