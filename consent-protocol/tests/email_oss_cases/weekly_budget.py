"""A busy week of mail must finish as a bounded answer, never a bare stop.

QA R207-04: asking One for a weekly mail summary ended with "Stopped before
replying". A week of newsletters with clean bodies overflowed the 256 KB read
gate, so the one admitted search page came back refused, and a summary that
fetched messages one by one tripped the tool budget, which aborted the whole
Email turn. These cases drive the real Email graph and Gmail execution with a
synthetic 150-message week.
"""

from __future__ import annotations

import json

import pytest
from langchain_core.messages import AIMessage, ToolMessage

from hushh_mcp.services.email_oss.gmail_execution import GmailExecution
from tests.email_oss_cases.gmail_execution import Resource, message
from tests.helpers.email_oss import Execution, call, make_runtime, turn

_WEEK = 150
_NEWSLETTER = "Weekly digest. " + "Market notes and product updates. " * 360  # ~12 KB


def _busy_week() -> Resource:
    resource = Resource()
    resource.messages = {
        f"w{index}": message(f"w{index}", thread=f"t{index}", text=_NEWSLETTER)
        for index in range(_WEEK)
    }

    def page(kwargs: dict) -> dict:
        size = kwargs["maxResults"]
        return {
            "messages": [{"id": f"w{index}"} for index in range(size)],
            "nextPageToken": "week-page-2",
            "resultSizeEstimate": _WEEK,
        }

    original = resource.respond

    def respond(family, operation, kwargs):
        if family == "messages" and operation == "list":
            return page(kwargs)
        return original(family, operation, kwargs)

    resource.respond = respond  # type: ignore[method-assign]
    return resource


@pytest.mark.asyncio
async def test_weekly_summary_page_fits_the_read_gate_with_shortened_bodies():
    weekly = {"q": "newer_than:7d -in:trash", "max_results": 50, "include_clean_body": True}
    runtime, model, _ = make_runtime(
        [
            AIMessage(content="", tool_calls=[call("search_threads", weekly, "week")]),
            AIMessage(content="Your week: 50 of 150 messages read, mostly newsletters."),
        ],
        execution=GmailExecution(_busy_week()),
    )
    result = await runtime.handle_turn(**turn(message="Summarize my mail this week"))

    page = next(
        json.loads(item.content)
        for item in model.seen[-1]
        if isinstance(item, ToolMessage) and item.tool_call_id == "week"
    )
    assert page.get("code") != "response_too_large"
    assert page["returned_count"] == 50
    assert all(row["body"].startswith("Weekly digest.") for row in page["messages"])
    assert any(row["body_truncated"] for row in page["messages"])
    assert len(json.dumps(page, ensure_ascii=False).encode()) < 256 * 1024
    assert result["status"] == "ok"
    assert result["response"] == "Your week: 50 of 150 messages read, mostly newsletters."
    reasons = result["structured"]["truncation_reasons"]
    assert "more_pages" in reasons and "shortened_body" in reasons


@pytest.mark.asyncio
async def test_small_page_keeps_full_bodies_negative_control():
    resource = Resource()
    result = await GmailExecution(resource).search_threads("invoice", include_clean_body=True)
    assert [row["body"] for row in result["messages"]] == ["Receipt total INR 12.50"] * 2
    assert not any(row["body_truncated"] for row in result["messages"])


@pytest.mark.asyncio
async def test_spent_tool_budget_lets_the_model_answer_with_partial_coverage():
    class WeekExecution(Execution):
        async def get_message(self, **kwargs):
            self.calls.append(("get_message", kwargs))
            return {"id": kwargs["message_id"], "subject": "Update", "body": "Short note."}

    reads = [
        call("get_message", {"message_id": f"w{index}"}, f"read-{index}") for index in range(30)
    ]
    runtime, model, execution = make_runtime(
        [
            AIMessage(content="", tool_calls=reads),
            AIMessage(content="I read 24 of the 30 messages; ask me to continue for the rest."),
        ],
        execution=WeekExecution(),
    )
    result = await runtime.handle_turn(**turn(message="Summarize my mail this week"))

    assert result["status"] == "ok"
    assert result["response"] == "I read 24 of the 30 messages; ask me to continue for the rest."
    assert len(execution.calls) == 24
    spent = [
        json.loads(item.content)
        for item in model.seen[-1]
        if isinstance(item, ToolMessage)
        and json.loads(item.content).get("code") == "tool_budget_spent"
    ]
    assert len(spent) == 6
    assert "source_limit" in result["structured"]["truncation_reasons"]
