"""Source-bound tracking and delivery contracts, using synthetic messages only."""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from hushh_mcp.services import pod_mail_followups as mail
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
    else:
        result = await check()
        assert bool(result["source"]) == completed
        assert result["filename"] == (model_match if completed else None)
    if auto:
        gene.assert_not_awaited()


async def _check_with_attachment(monkeypatch, *, mime, parser, content=b"%PDF fixture"):
    """A reply that carries the promised file, checked with the given reader behaviour."""
    rows = [
        row("mail:1", REQUEST["quote"], "2026-11-19T11:00:00Z"),
        row(
            "mail:2", "Signed agreement attached.", "2026-11-20T11:00:00Z", files=("agreement.pdf",)
        ),
    ]
    held = SimpleNamespace(
        credential_id="slot-c", account_subject="subject-c", account_id="mail-c", status="connected"
    )
    monkeypatch.setattr(
        mail.credentials, "active_mail_account", lambda slot: held if slot == "mail-c" else None
    )
    monkeypatch.setattr(mail, "resolve_pod_log_key", lambda: KEY)

    def reader(**kwargs):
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
                }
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
async def test_a_file_that_cannot_be_read_here_completes_for_the_owner_to_review(monkeypatch):
    async def unavailable(content, mime_type):
        raise RuntimeError("no reader is reachable from this pod")

    result = await _check_with_attachment(monkeypatch, mime="application/pdf", parser=unavailable)
    assert result["source"] and result["filename"] == "agreement.pdf"
    assert result["review"] is True


@pytest.mark.asyncio
async def test_the_real_reader_is_not_configured_in_a_uat_pod_so_the_owner_reviews(monkeypatch):
    """A claimed UAT pod gets HUSHH_DEPLOY_ENV and ENVIRONMENT from activation and nothing sets the
    attachment worker origin, so the real parser refuses before any network call. Before this was
    handled, that refusal reached the route as an unknown error and the check answered 503."""
    from hushh_mcp.services.mail_attachment_parser import parse_mail_attachment

    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "uat")
    monkeypatch.setenv("ENVIRONMENT", "uat")
    monkeypatch.delenv("HUSHH_EMAIL_ATTACHMENT_WORKER_ORIGIN", raising=False)
    result = await _check_with_attachment(
        monkeypatch, mime="application/pdf", parser=parse_mail_attachment
    )
    assert result["source"] and result["filename"] == "agreement.pdf"
    assert result["review"] is True


@pytest.mark.asyncio
async def test_a_file_type_that_is_not_read_completes_for_the_owner_to_review(monkeypatch):
    parser = AsyncMock()
    result = await _check_with_attachment(
        monkeypatch,
        mime="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        parser=parser,
    )
    assert result["source"] and result["review"] is True
    parser.assert_not_awaited()


@pytest.mark.asyncio
async def test_a_file_that_is_read_and_confirmed_carries_no_review_flag(monkeypatch):
    async def readable(content, mime_type):
        return SimpleNamespace(pages=("Agreement executed by Lab Contact",), truncated=False)

    result = await _check_with_attachment(monkeypatch, mime="application/pdf", parser=readable)
    assert result["source"] and "review" not in result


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
    held = SimpleNamespace(account_subject="subject-c", credential_id="slot-c", status="connected")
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
        assert delivery.await_args.args[1] == DRAFT
        assert delivery.await_args.args[2]["thread_id"] == "cafe"
        assert (
            mail.open_source_id(
                row["last_run"]["sent_source"], key=KEY, owner_user_id="owner"
            ).account
            == "slot-c"
        )


async def _scheduled_send(monkeypatch, *, before_send=None, delivery_error=None):
    """Run the scheduled send with a step that fails before, or at, the Gmail send."""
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
    monkeypatch.setattr(
        scheduled,
        "resolve_scheduled_model",
        AsyncMock(return_value=model, side_effect=before_send),
    )
    monkeypatch.setattr(scheduled, "resolve_request_secret", lambda _: "synthetic")
    monkeypatch.setattr(scheduled, "run_mail", AsyncMock(return_value={"source": None}))
    held = SimpleNamespace(account_subject="subject-c", credential_id="slot-c", status="connected")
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
    )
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
    if summarize:
        assert result["summary"] == gene.return_value["answer"]
        assert gene.await_args.kwargs["gene_id"] == "agent_email_read_interpreter"
        assert gene.await_args.kwargs["model"] is model
    else:
        gene.assert_not_awaited()
        assert "summary" not in result


@pytest.mark.asyncio
async def test_progressive_brief_freezes_window_and_assesses_split_threads_together(monkeypatch):
    import json

    from hushh_mcp.services import private_mail_brief_batches as batches

    threads = {str(i): str(i) for i in range(24)}
    threads["6"] = "0"
    reads, packets = [], []

    async def fetch(ids):
        reads.append(ids)
        return [
            dict(
                message_id=i,
                thread_id=threads[i],
                subject="Fixture",
                received_at="2026-11-29T11:00:00Z",
                text="Synthetic question",
            )
            for i in ids
        ]

    async def gene(prompt, *args, **kwargs):
        messages = json.loads(prompt)["messages"]
        packets.append(messages)
        first = messages[0]
        return {
            "attention": [
                {
                    "thread": first["thread"],
                    "kind": "reply",
                    "evidence": [{"ref": first["ref"], "quote": "Synthetic question"}],
                    "title": "Reply to the question",
                    "reason": "A question is pending.",
                }
            ],
            "updates": [],
        }

    reader = SimpleNamespace(
        brief_listing_all=AsyncMock(return_value=threads), brief_has_more=True, brief_batch=fetch
    )
    monkeypatch.setattr(batches.brief, "_run_gene", gene)
    stream = batches.brief_batches(
        lambda: reader, AsyncMock(), "owner", "slot", "grant", KEY, "consent", object
    )
    first = await anext(stream)
    assert first["scan"] == {"checked": 6, "total": 24, "complete": False}
    assert len(first["attention"]) == 1
    assert len(reads) == 1
    assert all(m["ref"] != "m1" for m in packets[0])
    remaining = [frame async for frame in stream]
    assert [frame["scan"]["checked"] for frame in remaining] == [12, 18, 24]
    assert remaining[-1]["scan"]["complete"]
    assert remaining[-1]["coverage"]["may_be_partial"]
    assert len(remaining[-1]["attention"]) == 4
    assert first["attention"][0]["id"] in {item["id"] for item in remaining[-1]["attention"]}
    assert [i for batch in reads for i in batch] == list(threads)
    assert {m["ref"] for m in packets[1] if m["thread"] == "t1"} == {"m1", "m7"}
    assert sum(map(len, packets)) == 24
    reader.brief_listing_all.assert_awaited_once()


@pytest.mark.asyncio
async def test_brief_retries_only_failed_batch_and_stops_on_revocation():
    from hushh_mcp.services import private_mail_brief_batches as batches
    from hushh_mcp.services.gmail_metadata_reader import GmailMetadataError

    ids = [str(i) for i in range(18)]
    reader = SimpleNamespace(
        brief_listing_all=AsyncMock(return_value={i: i for i in ids}),
        brief_batch=AsyncMock(side_effect=[[], GmailMetadataError("retryable"), [], []]),
        brief_has_more=False,
    )
    check = AsyncMock()
    stream = batches.brief_batches(
        lambda: reader, check, "owner", "slot", "grant", KEY, "consent", object
    )
    assert (await anext(stream))["scan"]["checked"] == 6
    assert (await anext(stream))["scan"]["checked"] == 12
    check.side_effect = HTTPException(409)
    with pytest.raises(HTTPException):
        await anext(stream)
    assert [c.args[0] for c in reader.brief_batch.await_args_list] == [
        ids[:6],
        ids[6:12],
        ids[6:12],
        ids[12:],
    ]


@pytest.mark.asyncio
async def test_a_dropped_model_call_is_retried_instead_of_ending_the_scan(monkeypatch):
    from hushh_mcp.services import private_mail_brief_batches as batches
    from hushh_mcp.services.mail_overview import MailOverviewError

    monkeypatch.setattr(batches, "_MODEL_RETRY_PAUSE_SECONDS", 0)
    calls = []

    async def gene(prompt, *args, **kwargs):
        calls.append(prompt)
        if len(calls) == 1:
            raise MailOverviewError("BRIEF_UNAVAILABLE", "One can't check right now.", 503)
        return {"attention": [], "updates": []}

    monkeypatch.setattr(batches.brief, "_run_gene", gene)
    ids = [str(i) for i in range(6)]

    async def fetch(batch):
        return [
            dict(
                message_id=i,
                thread_id=i,
                subject="Fixture",
                received_at="2026-11-29T11:00:00Z",
                text="Synthetic note",
            )
            for i in batch
        ]

    reader = SimpleNamespace(
        brief_listing_all=AsyncMock(return_value={i: i for i in ids}),
        brief_batch=fetch,
        brief_has_more=False,
    )
    frames = [
        frame
        async for frame in batches.brief_batches(
            lambda: reader, AsyncMock(), "owner", "slot", "grant", KEY, "consent", object
        )
    ]
    assert [frame["scan"]["complete"] for frame in frames] == [True]
    assert len(calls) == 2


@pytest.mark.asyncio
async def test_a_model_call_that_keeps_failing_or_times_out_is_not_retried_forever(monkeypatch):
    from hushh_mcp.services import private_mail_brief_batches as batches
    from hushh_mcp.services.mail_overview import MailOverviewError

    monkeypatch.setattr(batches, "_MODEL_RETRY_PAUSE_SECONDS", 0)

    async def fetch(batch):
        return [
            dict(
                message_id=i,
                thread_id=i,
                subject="Fixture",
                received_at="2026-11-29T11:00:00Z",
                text="Synthetic note",
            )
            for i in batch
        ]

    def reader():
        return SimpleNamespace(
            brief_listing_all=AsyncMock(return_value={"0": "0"}),
            brief_batch=fetch,
            brief_has_more=False,
        )

    for code, expected_calls in (("BRIEF_UNAVAILABLE", 3), ("BRIEF_TIMEOUT", 1)):
        calls = []

        async def gene(prompt, *args, _code=code, _calls=calls, **kwargs):
            _calls.append(prompt)
            raise MailOverviewError(_code, "Not now.", 503)

        monkeypatch.setattr(batches.brief, "_run_gene", gene)
        shared = reader()
        with pytest.raises(MailOverviewError) as failure:
            _ = [
                frame
                async for frame in batches.brief_batches(
                    lambda shared=shared: shared,
                    AsyncMock(),
                    "owner",
                    "slot",
                    "grant",
                    KEY,
                    "consent",
                    object,
                )
            ]
        assert failure.value.code == code
        assert len(calls) == expected_calls


@pytest.fixture(autouse=True)
def _forget_assessed_mail():
    from hushh_mcp.services import private_mail_brief_batches as batches

    batches.forget_assessments()
    yield
    batches.forget_assessments()


def _period(ids, *, threads=None, reads=None, fail_at=None):
    """A reader over `ids` (newest first). `threads` maps a message to its conversation."""
    threads = threads or {i: i for i in ids}
    calls = []

    async def fetch(batch):
        calls.append(list(batch))
        if fail_at is not None and len(calls) == fail_at:
            from hushh_mcp.services.gmail_metadata_reader import GmailMetadataError

            raise GmailMetadataError("invalid_response")
        if reads is not None:
            reads.append(list(batch))
        return [
            dict(
                message_id=i,
                thread_id=threads[i],
                subject="Fixture",
                received_at="2026-11-29T11:00:00Z",
                text="Synthetic question",
            )
            for i in batch
        ]

    return SimpleNamespace(
        brief_listing_all=AsyncMock(return_value=threads), brief_has_more=False, brief_batch=fetch
    )


def _asks_about_every_conversation(prompts):
    import json

    async def gene(prompt, *args, **kwargs):
        messages = json.loads(prompt)["messages"]
        prompts.append(messages)
        first = {}
        for message in messages:
            first.setdefault(message["thread"], message)
        return {
            "attention": [
                {
                    "thread": message["thread"],
                    "kind": "reply",
                    "evidence": [{"ref": message["ref"], "quote": "Synthetic question"}],
                    "title": "Reply to the question",
                    "reason": "A question is pending.",
                }
                for message in first.values()
            ],
            "updates": [],
        }

    return gene


async def _check(batches, reader):
    return [
        frame
        async for frame in batches.brief_batches(
            lambda: reader, AsyncMock(), "owner", "slot", "grant", KEY, "consent", object
        )
    ]


@pytest.mark.asyncio
async def test_a_whole_period_is_read_with_no_cap_on_messages_or_items(monkeypatch):
    from hushh_mcp.services import private_mail_brief_batches as batches

    prompts = []
    monkeypatch.setattr(batches.brief, "_run_gene", _asks_about_every_conversation(prompts))
    ids = [f"m{n:03d}" for n in range(60)]
    frames = await _check(batches, _period(ids))

    last = frames[-1]
    assert last["scan"] == {"checked": 60, "total": 60, "complete": True}
    assert last["coverage"]["messages"] == 60
    # More than the old 24 messages, more than the old 8 attention items.
    assert len(last["attention"]) == 60
    assert sum(len(p) for p in prompts) == 60
    assert len(frames) == 10


@pytest.mark.asyncio
async def test_a_repeat_check_sends_only_new_or_changed_conversations_to_the_model(monkeypatch):
    from hushh_mcp.services import private_mail_brief_batches as batches

    prompts = []
    monkeypatch.setattr(batches.brief, "_run_gene", _asks_about_every_conversation(prompts))
    ids = [f"m{n:03d}" for n in range(12)]
    first = (await _check(batches, _period(ids)))[-1]
    assert len(prompts) == 2

    reads = []
    again = (await _check(batches, _period(ids, reads=reads)))[-1]
    assert len(prompts) == 2 and reads == []
    assert again["scan"] == {"checked": 12, "total": 12, "complete": True}
    assert [i["id"] for i in again["attention"]] == [i["id"] for i in first["attention"]]
    assert all("_sort" not in i and "_thread" not in i for i in again["attention"])

    # A new conversation arrives and an old one gets a second message: those two, and only those.
    grown = ["new001", *ids, "m003b"]
    threads = {i: i for i in grown}
    threads["m003b"] = "m003"
    reads = []
    after = (await _check(batches, _period(grown, threads=threads, reads=reads)))[-1]
    assert sorted(i for batch in reads for i in batch) == ["m003", "m003b", "new001"]
    assert len(prompts) == 3
    assert len(after["attention"]) == 13
    assert after["scan"] == {"checked": 14, "total": 14, "complete": True}


@pytest.mark.asyncio
async def test_a_scan_that_was_cut_off_carries_on_from_what_it_had_assessed(monkeypatch):
    from hushh_mcp.services import private_mail_brief_batches as batches
    from hushh_mcp.services.gmail_metadata_reader import GmailMetadataError

    prompts = []
    monkeypatch.setattr(batches.brief, "_run_gene", _asks_about_every_conversation(prompts))
    ids = [f"m{n:03d}" for n in range(18)]
    with pytest.raises(GmailMetadataError):
        await _check(batches, _period(ids, fail_at=3))
    assert sum(len(p) for p in prompts) == 12

    reads = []
    frames = await _check(batches, _period(ids, reads=reads))
    assert reads == [ids[12:]]
    assert sum(len(p) for p in prompts) == 18
    assert len(frames[-1]["attention"]) == 18


@pytest.mark.asyncio
async def test_a_different_model_choice_forgets_what_was_assessed(monkeypatch):
    from hushh_mcp.services import private_mail_brief_batches as batches

    prompts = []
    monkeypatch.setattr(batches.brief, "_run_gene", _asks_about_every_conversation(prompts))
    ids = [f"m{n:03d}" for n in range(6)]
    revision = {"now": 1}
    monkeypatch.setattr(batches, "ai_selection_revision", lambda: revision["now"])
    await _check(batches, _period(ids))
    await _check(batches, _period(ids))
    assert len(prompts) == 1
    revision["now"] = 2
    await _check(batches, _period(ids))
    assert len(prompts) == 2


@pytest.mark.asyncio
async def test_a_conversation_that_could_not_be_verified_is_assessed_again(monkeypatch):
    import json

    from hushh_mcp.services import private_mail_brief_batches as batches

    prompts = []

    async def gene(prompt, *args, **kwargs):
        messages = json.loads(prompt)["messages"]
        prompts.append(messages)
        return {
            "attention": [
                {
                    "thread": message["thread"],
                    "kind": "reply",
                    # Not in the message, so verification refuses it.
                    "evidence": [{"ref": message["ref"], "quote": "Something nobody wrote"}],
                    "title": "Reply to the question",
                    "reason": "A question is pending.",
                }
                for message in messages
            ],
            "updates": [],
        }

    monkeypatch.setattr(batches.brief, "_run_gene", gene)
    ids = ["m001", "m002"]
    last = (await _check(batches, _period(ids)))[-1]
    assert last["incomplete"] == ["attention"] and last["attention"] == []
    await _check(batches, _period(ids))
    assert len(prompts) == 2


@pytest.mark.asyncio
async def test_draft_model_authorization_is_distinct_from_mailbox_access(monkeypatch):
    message = row("mail:1", "Please confirm collection.", "2026-05-01T00:00:00Z")
    reader = SimpleNamespace(
        account="c",
        read_threads=AsyncMock(return_value={"untrusted_external_content": [message]}),
        offered_message_ids=lambda: ("abcd",),
        reply_source=AsyncMock(return_value={}),
        require_current=AsyncMock(),
    )
    from hushh_mcp.services import gmail_reply_source_service

    monkeypatch.setattr(
        gmail_reply_source_service,
        "reply_source_from_message",
        lambda **kwargs: SimpleNamespace(recipient_email="lab@example.test", subject="Re: Kit"),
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
    selection = mail.Source(**{key: REQUEST[key] for key in ("account", "connection", "source")})
    bounded = SimpleNamespace(
        read_threads=AsyncMock(
            return_value={"untrusted_external_content": [selected], "truncated": True}
        ),
        offered_message_ids=lambda: ("not-selected",),
    )
    exact = SimpleNamespace(
        read_threads=AsyncMock(
            return_value={"untrusted_external_content": [selected], "truncated": False}
        ),
        offered_message_ids=lambda: ("abcd",),
        require_current=AsyncMock(),
    )
    readers = iter((bounded, exact))
    result = await mail.assess_mail(
        "thread",
        selection,
        owner="owner",
        new_reader=lambda: next(readers),
        credential_id=selection.connection,
        key_resolver=lambda: KEY,
        owner_address=None,
        consent_token=None,
        model_factory=None,
    )
    assert result["truncated"] is True
    assert result["items"][0]["body"] == "The selected message."
    exact.read_threads.assert_awaited_once_with(message_ids=["abcd"], whole_thread=False)
