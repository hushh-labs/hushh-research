"""A busy week of mail must finish as a bounded answer, never a bare stop.

QA R207-04: asking One for a weekly mail summary ended with "Stopped before
replying". A week of newsletters with clean bodies overflowed the 256 KB read
gate, so the one admitted search page came back refused, and a summary that
fetched messages one by one tripped the tool budget, which aborted the whole
Email turn. These cases drive the real Email graph and Gmail execution with a
synthetic 150-message week.
"""

from __future__ import annotations

import asyncio
import json
import time

import pytest
from langchain_core.messages import AIMessage, SystemMessage, ToolMessage

from hushh_mcp.services.email_oss.gmail_execution import GmailExecution
from hushh_mcp.services.email_oss.protocol import ANSWER_RESERVE_NOTE
from hushh_mcp.services.email_oss.runtime import EmailAgentRuntime
from tests.email_oss_cases.gmail_execution import Resource, message
from tests.helpers.email_oss import Execution, ToolModel, call, make_runtime, turn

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


# QA UAT-13 / R207-02: "brief me on my inbox" ended partly or as "temporarily
# unavailable" with Gmail connected. Reading ran until the model-call cap or the
# wall-clock deadline, so nothing was left to write the answer. These cases use
# a model that keeps reading whenever tools are allowed.


_HANG = AIMessage(content="", id="hang")


class _ReadingModel(ToolModel):
    """Keeps reading while allowed, answers when tools are off, hangs on _HANG."""

    answer: str = "Priorities: one reply needed. Next steps: reply to the invoice."

    async def _agenerate(self, messages, stop=None, run_manager=None, **kwargs):
        from langchain_core.outputs import ChatGeneration, ChatResult

        self.seen.append(messages)
        if self.tool_choices and self.tool_choices[-1] == "none":
            return ChatResult(generations=[ChatGeneration(message=AIMessage(self.answer))])
        response = self.responses[min(self.i, len(self.responses) - 1)]
        self.i += 1
        if response.id == _HANG.id:
            await asyncio.sleep(30)
        return ChatResult(generations=[ChatGeneration(message=response)])


class _SlowReadExecution(Execution):
    async def get_message(self, **kwargs):
        self.calls.append(("get_message", kwargs))
        await asyncio.sleep(30)
        return {"id": kwargs["message_id"], "subject": "Late", "body": "Never read."}


def _reading_runtime(responses, **kwargs):
    model = _ReadingModel(responses=responses)
    execution = _SlowReadExecution()
    runtime = EmailAgentRuntime(
        model_factory=lambda _ctx: model, execution_factory=lambda _ctx: execution, **kwargs
    )
    return runtime, model, execution


def _search(identity="search"):
    return AIMessage(
        content="",
        tool_calls=[call("search_threads", {"q": "in:inbox newer_than:1d"}, identity)],
    )


def _system_text(messages) -> str:
    return "".join(str(item.content) for item in messages if isinstance(item, SystemMessage))


@pytest.mark.asyncio
async def test_last_model_call_writes_the_brief_from_what_was_read():
    keep_reading = AIMessage(
        content="", tool_calls=[call("search_threads", {"q": "is:unread"}, "more")]
    )
    runtime, model, execution = _reading_runtime(
        [_search(), keep_reading, keep_reading], max_model_calls=3
    )
    result = await runtime.handle_turn(**turn(message="Brief me on my inbox"))

    assert result["status"] == "ok"
    assert result["response"] == model.answer
    assert model.tool_choices[-1] == "none"
    assert ANSWER_RESERVE_NOTE in _system_text(model.seen[-1])
    assert ANSWER_RESERVE_NOTE not in _system_text(model.seen[0])
    assert "source_limit" in result["structured"]["truncation_reasons"]
    assert result["structured"]["sources"]


@pytest.mark.asyncio
async def test_slow_gmail_read_stops_at_the_answer_reserve():
    read_more = AIMessage(content="", tool_calls=[call("get_message", {"message_id": "m1"}, "m1")])
    answer = AIMessage(content="Priorities: the invoice. Next steps: reply today.")
    runtime, model, execution = _reading_runtime(
        [_search(), read_more, answer], deadline_seconds=4.5, answer_reserve_seconds=3.0
    )
    started = time.monotonic()
    result = await runtime.handle_turn(**turn(message="Brief me on my inbox"))

    assert time.monotonic() - started < 4.5
    assert result["status"] == "ok"
    assert result["response"] == answer.content
    refused = [
        json.loads(item.content)
        for item in model.seen[-1]
        if isinstance(item, ToolMessage) and item.tool_call_id == "m1"
    ]
    assert refused[0]["code"] == "tool_budget_spent"
    assert ANSWER_RESERVE_NOTE in _system_text(model.seen[-1])
    assert "source_limit" in result["structured"]["truncation_reasons"]


@pytest.mark.parametrize("progress", ["streamed", "read_only", "nothing_read"])
@pytest.mark.asyncio
async def test_deadline_keeps_what_was_done_and_says_what_was_not(progress):
    streamed = "Two invoices need you."
    read_more = AIMessage(
        content=streamed if progress == "streamed" else "",
        tool_calls=[call("get_message", {"message_id": "m1"}, "m1")],
    )
    responses = [_HANG] if progress == "nothing_read" else [_search(), read_more, _HANG]
    # Real time: a loaded runner needs room to finish the first read.
    deadline, reserve = (0.9, 0.3) if progress == "nothing_read" else (3.0, 1.0)
    runtime, _model, _execution = _reading_runtime(
        responses, deadline_seconds=deadline, answer_reserve_seconds=reserve
    )
    events = [event async for event in runtime.stream_turn(**turn(message="Brief me on my inbox"))]
    result = events[-1]["result"]
    text = "".join(event["text"] for event in events if event["type"] == "text")

    if progress == "nothing_read":
        assert result["status"] == "unavailable"
        assert result["code"] == "email_deadline_exceeded"
        assert result["response"] == (
            "I ran out of time before I could read your mail. Please try again in a moment."
        )
        return
    assert result["status"] == "ok"
    assert result["response"] == text
    assert "source_limit" in result["structured"]["truncation_reasons"]
    assert result["structured"]["sources"]
    if progress == "streamed":
        assert text.startswith(streamed)
        assert text.endswith("Ask me to continue and I will pick up from here.")
    else:
        assert text == (
            "I read 1 email but ran out of time before writing the answer. "
            "Ask me to continue and I will finish it."
        )
