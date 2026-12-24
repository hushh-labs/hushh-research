"""65 deterministic evidence and model-contract cases. See test_mail_hard_qualification for 35 more.

These exercise validation, attribution and projection of synthetic model replies.
Live extraction accuracy requires a separate run against the selected provider.
"""

from datetime import datetime, timezone

import pytest
from fastapi import HTTPException

from hushh_mcp.services.email_delegated_read import _validate_extracted_findings
from hushh_mcp.services.email_mail_brief import MailAnalysisWireAnswer, mail_analysis_outcome
from hushh_mcp.services.gmail_metadata_reader import _share_body_budget
from hushh_mcp.services.mail_summary_once import say_once
from hushh_mcp.services.pod_mail_followups import (
    Completion,
    Tracked,
    eligible_replies,
    reply_changes,
    verified_match,
)

CATEGORIES = ["security_alerts", "action_items"]
NOW = datetime(2026, 12, 21, 10, tzinfo=timezone.utc)
DUE = "2026-12-21T11:00:00+00:00"
LATER = "2026-12-22T16:00:00+00:00"


def finding(detail, **kwargs):
    return dict(
        dict(
            detail=detail, source_ref="mail:1", category="action_items", state="active", due_at=DUE
        ),
        **kwargs,
    )


def project(rows, wire, coverage=None, failed=None):
    issues = []
    found = _validate_extracted_findings(
        {"findings": wire}, rows=rows, requested_categories=CATEGORIES, rejected_items=issues
    )
    return mail_analysis_outcome(
        rows=rows,
        analyzed=len(rows),
        findings=found,
        failed=failed or [],
        requested=CATEGORIES,
        reader_coverage={**(coverage or {}), **dict.fromkeys(issues, True)},
        plan_source="planner",
        checked_at=NOW,
    )


@pytest.mark.parametrize(
    "prefix",
    ["archive " * 380, "काम पूरा हुआ। " * 300, "✅ " * 2000, "old records\n" * 1510, "資料 " * 4400],
)
@pytest.mark.parametrize(
    "first,second",
    [
        ("Sign the permit in one hour", "Return the loading plan tomorrow"),
        ("Approve PO by 11", "Send the vendor form tomorrow"),
        ("नीली फ़ाइल पर हस्ताक्षर करें", "Confirm the flight tomorrow"),
        ("Choose A or B for shipment", "Confirm the invoice address"),
        ("Get release approval", "Upload the final assets"),
    ],
)
def test_buried_requests(prefix, first, second):
    warning = "Do not send until approved"
    rows = [
        dict(source_ref="mail:1", body=f"{prefix}\n{first}\n{second}\n{warning}"),
        dict(source_ref="mail:2", body="New login"),
    ] + [dict(source_ref=f"mail:{i}", body="FYI") for i in range(3, 26)]
    assert not _share_body_budget(rows, 60000)
    assert warning in rows[0]["body"] and first in rows[0]["body"] and second in rows[0]["body"]
    summary = say_once(f"{first}\n- Prepare materials\n- Check customs\n- {warning}")
    assert warning in summary
    out = project(
        rows,
        [
            finding(
                "New login",
                category="security_alerts",
                source_ref="mail:2",
                event_at=NOW.isoformat(),
                due_at=None,
            ),
            finding(second, due_at=LATER),
            finding(first, impact="critical"),
        ],
    )
    assert [(it["detail"], it.get("due_at")) for it in out.brief["items"][:2]] == [
        (first, DUE),
        (second, LATER),
    ]
    assert "#one-mail-read-1" in out.text and first in out.text and second in out.text


@pytest.mark.parametrize(
    "event",
    [
        "prerequisite",
        "delay",
        "fulfilled",
        "split",
        "two_asks",
        "partial",
        "wrong_thread",
        "old",
        "auto",
        "draft",
        "trash",
        "spam",
        "truncated",
        "unrelated",
        "repeat",
        "cc",
        "missing",
        "quoted",
        "wrong_sender",
        "promise",
    ],
)
def test_replies(event):
    debtor = "lab@example.test"
    owner = "owner@example.test"
    first = "Your reference is BQ-711."
    ask = "Confirm your address."
    second = "Send your PO number."
    text = {
        "delay": "I will send it by Friday.",
        "promise": "I can send it tomorrow.",
        "prerequisite": second,
        "quoted": "> " + ask,
        "partial": "Half ready. " + ask,
        "fulfilled": first,
        "unrelated": "Thanks.",
    }.get(event, first + " " + ask + " " + second)
    selection = Tracked(
        source="ms1." + "A" * 30,
        account="box",
        connection="slot",
        quote="I will send the reference.",
        fulfilment="Booking reference",
        debtor=debtor,
        document=None,
    )
    headers = {
        "from": debtor if event != "wrong_sender" else "other@example.test",
        "to": owner if event != "cc" else "other@example.test",
        "auto_submitted": "auto-replied" if event == "auto" else "",
        "labels": [event.upper()],
    }
    reply = dict(
        received_at=NOW.isoformat() if event == "old" else DUE,
        headers_metadata=headers,
        body=text,
        body_truncated=event == "truncated",
        source_ref="mail:2",
    )
    candidates = eligible_replies(
        [dict(received_at=NOW.isoformat()), reply],
        ["a", "b"],
        ["thread", "other" if event == "wrong_thread" else "thread"],
        "a",
        debtor,
    )
    if event in (
        "old",
        "wrong_thread",
        "auto",
        "draft",
        "trash",
        "spam",
        "truncated",
        "wrong_sender",
    ):
        assert not candidates
        return

    def action(quote):
        return dict(ref="mail:2", quote=quote, title=quote)

    next_step = None
    if event in ("prerequisite", "delay", "promise"):
        next_step = {
            **action(text),
            "waiting_on": "owner" if event == "prerequisite" else "participant",
        }
    asks = (
        [action(ask)]
        if event in ("split", "partial", "repeat", "two_asks", "cc", "quoted", "missing")
        else []
    )
    if event == "two_asks":
        asks.append(action(second))
    if event == "repeat":
        asks *= 2
    if event == "missing":
        asks[0]["ref"] = "mail:99"
    match = dict(ref="mail:2", quote=first) if event in ("fulfilled", "split", "two_asks") else None
    answer = Completion(match=match, next=next_step, asks=asks)

    def replay():
        return reply_changes(
            answer,
            candidates,
            selection,
            "thread",
            lambda identity: "ms1." + identity * 28,
            lambda: owner,
        )

    if event in ("missing", "quoted"):
        with pytest.raises(HTTPException):
            replay()
        return
    change = replay()
    assert change == replay()
    assert bool(verified_match(answer.match, candidates, None)) == (
        event in ("fulfilled", "split", "two_asks")
    )
    assert len(change.get("asks", [])) == {
        "two_asks": 2,
        "split": 1,
        "repeat": 1,
        "partial": 1,
    }.get(event, 0)
    if next_step:
        assert change["next"]["waiting_on"] == next_step["waiting_on"]
    for item in change.get("asks", []):
        assert item["debtor"] == owner and item["source"] == "ms1." + "b" * 28


@pytest.mark.parametrize(
    "bad",
    [
        None,
        {},
        1,
        False,
        [],
        {"findings": None},
        {"findings": {}},
        {"findings": [{}]},
        {"findings": [finding("a", due_at="yesterday")]},
        {"findings": [finding("b", source_ref="mail:2")]},
        {"findings": [finding("c", update_refs=["mail:1"])]},
        {"findings": [finding("d", state="unknown")]},
        {"findings": [finding(str(i)) for i in range(61)]},
    ],
)
def test_invalid_payloads(bad):
    assert "maxItems" not in MailAnalysisWireAnswer.model_json_schema()["properties"]["findings"]
    with pytest.raises(ValueError):
        _validate_extracted_findings(
            bad, requested_categories=CATEGORIES, rows=[{"source_ref": "mail:1"}]
        )


@pytest.mark.parametrize(
    "reason",
    [
        "empty",
        "analysis_failed",
        "items_omitted",
        "matches_beyond_page",
        "content_shortened",
        "truncated",
        "invalid_findings",
    ],
)
def test_incomplete(reason):
    rows = [{"source_ref": "mail:1"}] if reason != "empty" else []
    wire = [finding("good"), {}] if reason == "invalid_findings" else []
    out = project(
        rows,
        wire,
        {reason: True} if reason not in ("empty", "invalid_findings", "analysis_failed") else {},
        CATEGORIES if reason == "analysis_failed" else [],
    )
    assert out.coverage["may_be_partial"] == (reason != "empty")
    if reason != "empty":
        assert reason in out.coverage["partial_reasons"]
        assert "Nothing urgent" not in out.text
