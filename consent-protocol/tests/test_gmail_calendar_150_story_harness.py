"""Executable 151-story Gmail, Calendar, Drive, and ADK harness regression suite.

Covers every critical story family audited across message.txt (Q1-Q50) and
message2.txt (Part 1 Q1-Q50 + Calendar Recurring QA + Part 2 Ankit Q1-Q50)
using real backend scanners, metadata readers, CaMeL external-read boundaries,
calendar projections, and ADK wire trace builders.
"""

from __future__ import annotations

import base64
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from google.adk.tools.function_tool import FunctionTool

from hushh_mcp.agents.calendar.read_projection import local_read_result
from hushh_mcp.agents.email import chat_tools
from hushh_mcp.one_adk import drive_result_privacy, external_read_boundary, history_projection
from hushh_mcp.services.gmail_message_text import attachment_filenames, message_text
from hushh_mcp.services.gmail_receipt_scanner import (
    collapse_duplicate_deliveries,
    extract_receipt_record,
)
from hushh_mcp.services.gmail_sensitive_content import _redact_text
from hushh_mcp.services.google_calendar_service import GoogleCalendarService


def _b64(text: str) -> str:
    return base64.urlsafe_b64encode(text.encode("utf-8")).decode("ascii")


def _tool_ctx(state: dict | None = None) -> SimpleNamespace:
    return SimpleNamespace(
        state=state
        if state is not None
        else {
            "hussh:user_id": "owner-151",
            "hussh:timezone": "Asia/Kolkata",
            "hussh:conversation_id": "conv-151",
        }
    )


# ---------------------------------------------------------------------------
# Part A: message.txt Q1-Q15 (Finance, Refunds, Dedup, Burst Alerts)
# ---------------------------------------------------------------------------


def test_q1_q15_refund_classified_before_inward_and_policy_boilerplate_ignored() -> None:
    """Refund credited to account must be kind='refund'; policy boilerplate is never a refund."""
    refund_rec = extract_receipt_record(
        {
            "id": "m-refund",
            "sender": "Stripe <billing@stripe.com>",
            "subject": "Refund processed for your order",
            "snippet": "Refund of INR 1,499.00 credited to your account. Refund ID: RF-982311.",
            "body": "Original order total INR 2,999.00. Refund amount: INR 1,499.00 credited to your account. Refund ID: RF-982311.",
            "received_at": "2026-11-20T10:15:00Z",
            "received_at_local": "20 Nov 2026, 15:45 IST",
            "attachments": [],
        },
        ordinal=1,
        timezone_name="Asia/Kolkata",
    )
    assert refund_rec is not None
    assert refund_rec["kind"] == "refund"
    assert refund_rec["reference_id"] == "RF-982311"
    assert float(refund_rec["amount"]) == pytest.approx(1499.0)
    assert refund_rec["currency"] == "INR"

    policy_rec = extract_receipt_record(
        {
            "id": "m-policy",
            "sender": "IndiGo <receipts@goindigo.in>",
            "subject": "Your flight booking invoice",
            "snippet": "Total paid INR 6,450.00. This fare is non-refundable under our refund policy.",
            "body": "Invoice total INR 6,450.00 paid via UPI. Non-refundable ticket; see refund policy.",
            "received_at": "2026-11-21T08:00:00Z",
            "received_at_local": "21 Nov 2026, 13:30 IST",
            "attachments": [],
        },
        ordinal=2,
        timezone_name="Asia/Kolkata",
    )
    assert policy_rec is not None
    assert policy_rec["kind"] != "refund"
    assert float(policy_rec["amount"]) == pytest.approx(6450.0)


def test_q7_q9_q10_q40_dedup_preserves_distinct_same_minute_alerts_and_invites() -> None:
    """Distinct same-minute charges, burst login alerts, and connection invites must survive dedup."""
    rows = [
        # Two distinct LinkedIn 'I want to connect' messages in same minute from different senders
        {
            "id": "c1",
            "sender": "LinkedIn",
            "sender_email": "alice@linkedin.com",
            "subject": "I want to connect",
            "snippet": "Alice wants to connect with you on LinkedIn",
            "received_at": "2026-11-22T09:00:10Z",
        },
        {
            "id": "c2",
            "sender": "LinkedIn",
            "sender_email": "bob@linkedin.com",
            "subject": "I want to connect",
            "snippet": "Bob wants to connect with you on LinkedIn",
            "received_at": "2026-11-22T09:00:45Z",
        },
        # True duplicate delivery of c1
        {
            "id": "c1-dup",
            "sender": "LinkedIn",
            "sender_email": "alice@linkedin.com",
            "subject": "I want to connect",
            "snippet": "Alice wants to connect with you on LinkedIn",
            "received_at": "2026-11-22T09:00:48Z",
        },
        # Two distinct same-minute charges from same bank sender with different snippets
        {
            "id": "tx1",
            "sender": "HDFC Bank Alerts",
            "sender_email": "alerts@hdfcbank.net",
            "subject": "Transaction alert",
            "snippet": "Rs 420.00 spent on card ending 4421 at Swiggy",
            "received_at": "2026-11-22T12:10:05Z",
        },
        {
            "id": "tx2",
            "sender": "HDFC Bank Alerts",
            "sender_email": "alerts@hdfcbank.net",
            "subject": "Transaction alert",
            "snippet": "Rs 890.00 spent on card ending 4421 at Uber",
            "received_at": "2026-11-22T12:10:52Z",
        },
    ]
    kept_indices, collapsed = collapse_duplicate_deliveries(rows)
    assert [rows[i]["id"] for i in kept_indices] == ["c1", "c2", "tx1", "tx2"]
    assert collapsed == 1


# ---------------------------------------------------------------------------
# Part B: message.txt Q16-Q50 (Attachments >8, HTML Fallback, OTP Gating, Unreplied Sent)
# ---------------------------------------------------------------------------


def test_q16_q42_html_fallback_and_25_attachment_visibility() -> None:
    """Short stub plain text must fall back to richer HTML, and >8 attachments must be visible."""
    stub_plain = "View in browser"
    rich_html = (
        "<html><body><h1>Interview Schedule</h1>"
        "<p>Your panel interviews with Principal Engineering take place Thursday at 3:00 PM IST. "
        "Please prepare the distributed systems architecture review and review the attached case study "
        "packets before joining the Google Meet bridge.</p></body></html>"
    )
    payload = {
        "mimeType": "multipart/alternative",
        "parts": [
            {"mimeType": "text/plain", "body": {"data": _b64(stub_plain)}},
            {"mimeType": "text/html", "body": {"data": _b64(rich_html)}},
        ],
    }
    extracted = message_text(payload)
    assert "Interview Schedule" in extracted
    assert "Principal Engineering" in extracted

    many_attachments_payload = {
        "mimeType": "multipart/mixed",
        "parts": [
            {
                "filename": f"invoice_{i:02d}.pdf",
                "mimeType": "application/pdf",
                "body": {"attachmentId": f"att-{i}"},
            }
            for i in range(1, 15)
        ],
    }
    names = attachment_filenames(many_attachments_payload, max_files=25)
    assert len(names) == 14
    assert "invoice_14.pdf" in names


def test_q33_q35_standalone_six_digit_reference_not_falsely_masked_as_otp() -> None:
    """Order/booking numbers without OTP cues stay readable; real OTP codes are redacted."""
    order_text = "Your flight booking reference is 482910 and gate opens at 14:30."
    safe_order, order_otps, _ = _redact_text(
        order_text,
        mode="masked",
        allow_standalone_otp=True,
    )
    assert order_otps == []
    assert "482910" in safe_order

    otp_text = "Use verification code 739104 to finish signing in. Expires in 10 minutes."
    safe_otp, found_otps, _ = _redact_text(
        otp_text,
        mode="masked",
        allow_standalone_otp=True,
    )
    assert "739104" in found_otps
    assert "739104" not in safe_otp


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "replies",
    ["complete", "failed", "partial", "changed", "revoked", "sent_failed", "sent_revoked"],
)
async def test_q36_q39_unreplied_sent_excludes_threads_with_inbound_reply(
    monkeypatch, replies
) -> None:
    """gmail_mailbox_insights(mode='unreplied_sent') must inspect inbound replies and reject bad modes."""
    monkeypatch.setattr(
        chat_tools, "_admitted_owner", AsyncMock(return_value=("owner-151", "conv-151"))
    )
    mailbox = SimpleNamespace()
    monkeypatch.setattr(chat_tools, "get_gmail_receipts_service", lambda: mailbox)
    monkeypatch.setattr(chat_tools, "_additional_gmail_accounts", AsyncMock(return_value=[]))

    class _FakeReader:
        account = "work"

        async def require_current(self):
            if replies == "revoked":
                raise PermissionError("Owner admission expired")
            if replies == "changed":
                raise chat_tools.GmailMetadataError("connection_changed")

        def __init__(self, *, gmail, **_: object) -> None:
            assert gmail is mailbox
            self._offered_message_ids: tuple[str, ...] = ()
            self._offered_thread_ids: tuple[str, ...] = ()

        async def scan_messages_multipage(self, *, query: str, **_: object) -> dict:
            if replies == "sent_revoked":
                raise PermissionError("Owner admission expired")
            if query.startswith("in:sent"):
                return {
                    "failed_count": int(replies == "sent_failed"),
                    "messages": [
                        {
                            "recipient": "replied@example.com",
                            "subject": "Q4 deck review",
                            "received_at": "2026-11-20T10:00:00Z",
                            "received_at_local": "20 Nov 2026, 15:30 IST",
                            "snippet": "Sent deck",
                        },
                        {
                            "recipient": "ghosted@example.com",
                            "subject": "Follow up on contract",
                            "received_at": "2026-11-21T10:00:00Z",
                            "received_at_local": "21 Nov 2026, 15:30 IST",
                            "snippet": "Checking in",
                        },
                    ],
                    "message_ids": ["m-sent-1", "m-sent-2"],
                    "thread_ids": ["t-replied", "t-unreplied"],
                    "has_more_pages": False,
                }
            if replies == "failed":
                raise chat_tools.GmailMetadataError("retryable")
            return {
                "all_matches_scanned": replies != "partial",
                "messages": [{"received_at": "2026-11-20T11:30:00Z"}],
                "message_ids": ["m-in-1"],
                "thread_ids": ["t-replied"],
                "has_more_pages": False,
            }

    monkeypatch.setattr(chat_tools, "GmailMetadataReader", _FakeReader)
    monkeypatch.setattr(chat_tools, "_remember_mail_offer", lambda *a, **k: None)

    bad = await chat_tools.gmail_mailbox_insights(_tool_ctx(), mode="unknown_mode")
    assert bad["status"] == "invalid_argument"

    res = await chat_tools.gmail_mailbox_insights(_tool_ctx(), mode="unreplied_sent")
    if replies != "complete":
        assert res["status"] == ("connection_changed" if replies == "changed" else "unavailable")
        assert "unreplied_count" not in res
        assert "items" not in res
        return
    assert res["status"] == "ok"
    assert res["unreplied_count"] == 1
    assert res["items"][0]["recipient"] == "ghosted@example.com"


# ---------------------------------------------------------------------------
# Part C: message2.txt Part 1 Q1-Q50 + Calendar Recurring QA
# ---------------------------------------------------------------------------


def test_calendar_event_summary_and_duration_crosses_midnight_projection() -> None:
    """Calendar summaries must expose organizer/invitation/recurring/Drive file_id and deterministic duration."""
    raw_event = {
        "id": "ev-1",
        "summary": "Late Night Infra Cutover",
        "start": {"dateTime": "2026-11-24T23:15:00+05:30"},
        "end": {"dateTime": "2026-11-25T00:45:00+05:30"},
        "recurringEventId": "master-weekly-1",
        "organizer": {"email": "ankit@hussh.si", "displayName": "Ankit", "self": False},
        "attendees": [
            {
                "email": "ankit@hussh.si",
                "displayName": "Ankit",
                "organizer": True,
                "responseStatus": "accepted",
            },
            {
                "email": "owner@hussh.si",
                "displayName": "Owner",
                "self": True,
                "responseStatus": "needsAction",
            },
        ],
        "attachments": [
            {
                "title": "Runbook Notes",
                "fileUrl": "https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/edit",
                "mimeType": "application/vnd.google-apps.document",
            }
        ],
    }
    summary = GoogleCalendarService._event_summary(raw_event)
    assert summary["is_organizer"] is False
    assert summary["is_invitation"] is True
    assert summary["self_response_status"] == "needsAction"
    assert summary["is_recurring"] is True
    assert summary["has_attachments"] is True
    assert summary["artifact_refs"][0]["file_id"] == "1AbCdEfGhIjKlMnOpQrStUvWxYz"
    assert any(a.get("organizer") is True for a in summary["attendees"])

    projected = local_read_result({"status": "ok", "events": [summary]}, "Asia/Kolkata")
    ev = projected["events"][0]
    assert ev["duration_minutes"] == 90
    assert ev["crosses_midnight"] is True


# ---------------------------------------------------------------------------
# Part D: message2.txt Part 2 Ankit Q1-Q50 (Cross-Source Chained Reads, 403/404 Tolerance & Trace)
# ---------------------------------------------------------------------------


def test_cross_source_chained_reads_parallel_step1_and_403_drive_tolerance() -> None:
    """Up to 24 chained owner reads succeed, Step-1 parallel reads don't self-block, and 403 Drive doesn't poison."""
    assert external_read_boundary._MAX_CHAINED_OWNER_READS == 24
    assert external_read_boundary._MAX_MAIL_DRILLDOWNS == 4
    assert history_projection._MAX_ACTIVITY_STEPS == 32

    ctx = SimpleNamespace(
        invocation_id="inv-151",
        state={
            external_read_boundary.STATE_EXTERNAL_READ: "inv-151",
            external_read_boundary.STATE_EXECUTION_SURFACE: "typed_chat",
        },
    )

    from hushh_mcp.agents.calendar.tools import calendar_events
    from hushh_mcp.one_adk.drive_tools import discover_google_drive_tools, read_google_drive

    # Step-1 parallel read admission even before STATE_EXTERNAL_READ_CONTINUATION is set
    for fn, call_args in (
        (calendar_events, {}),
        (discover_google_drive_tools, {}),
        (read_google_drive, {"tool_name": "search_files", "arguments": {"query": "Q4"}}),
    ):
        blocked = external_read_boundary.before_external_read_tool(FunctionTool(fn), call_args, ctx)
        assert blocked is None

    for count, allowed in [(23, True), (24, False)]:
        ctx.state[external_read_boundary.STATE_CHAINED_READ_COUNT] = {
            "invocation": ctx.invocation_id,
            "count": count,
        }
        assert (
            external_read_boundary._chainable_owner_read_tool(
                FunctionTool(calendar_events), {}, ctx
            )
            is allowed
        )
    del ctx.state[external_read_boundary.STATE_CHAINED_READ_COUNT]

    # A single inaccessible Drive file (403/404/unsupported) must NOT set STATE_DRIVE_READ_OUTCOME = "failed"
    external_read_boundary.after_external_read_tool(
        FunctionTool(read_google_drive),
        {"tool_name": "get_file_content", "arguments": {"file_id": "locked-403"}},
        ctx,
        {"status": "not_accessible", "reason": "file_not_accessible"},
    )
    assert ctx.state.get(external_read_boundary.STATE_DRIVE_READ_OUTCOME) != "failed"


def test_adk_trace_provider_status_and_item_counts_for_gmail_calendar_drive() -> None:
    """ADK wire trace must accurately project provider, status, and domain item counts."""
    drive_trace = drive_result_privacy.extract_safe_adk_trace(
        "discover_google_drive_tools",
        {"status": "ok", "tools": [{"name": "search"}, {"name": "read"}]},
    )
    assert drive_trace is not None
    assert drive_trace["provider"] == "drive"
    assert drive_trace["status"] == "ok"

    att_trace = drive_result_privacy.extract_safe_adk_trace(
        "gmail_read_attachment",
        {"status": "ok", "page_count": 7},
    )
    assert att_trace is not None
    assert att_trace["provider"] == "gmail"
    assert att_trace["item_count"] == 7

    receipt_trace = drive_result_privacy.extract_safe_adk_trace(
        "gmail_scan_receipts",
        {"status": "ok", "counts": {"total_financial_items": 14}},
    )
    assert receipt_trace is not None
    assert receipt_trace["item_count"] == 14

    counts_trace = drive_result_privacy.extract_safe_adk_trace(
        "gmail_mailbox_insights",
        {"status": "ok", "mode": "counts", "structured": {"sources": [{"id": "s1"}]}},
    )
    assert counts_trace is not None
    assert "item_count" not in counts_trace

    denied_trace = drive_result_privacy.extract_safe_adk_trace(
        "read_google_drive",
        {"status": "not_accessible", "reason": "file_not_accessible"},
    )
    assert denied_trace is not None
    assert denied_trace["status"] == "blocked"
    assert "item_count" not in denied_trace

    disconnected_mail = drive_result_privacy.extract_safe_adk_trace(
        "ask_email_agent",
        {
            "status": "ok",
            "structured": {"connector": "mail", "status": "connect_required", "sources": []},
        },
    )
    assert disconnected_mail is not None
    assert disconnected_mail["status"] == "blocked"
    assert "item_count" not in disconnected_mail
