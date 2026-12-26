"""Regression tests for multi-account Calendar resilience and bounded async timeouts."""

from __future__ import annotations

import asyncio
from contextlib import nullcontext
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from hushh_mcp.agents.calendar import tools as calendar_tools
from hushh_mcp.agents.portfolio_import import agent as portfolio_agent_mod
from hushh_mcp.agents.portfolio_import import tools as portfolio_tools_mod
from hushh_mcp.agents.portfolio_import.parsers import image_parser as image_parser_mod
from hushh_mcp.one_adk import scheduled_one_execution, text_runtime
from hushh_mcp.services.google_connection_service import GoogleConnectionError


class _HealthyCalendar:
    def __init__(self, title: str, start_dt: str) -> None:
        self._title = title
        self._start_dt = start_dt

    async def list_events(self, **_kwargs):
        return {
            "truncated": False,
            "events": [
                {
                    "title": self._title,
                    "start": {"dateTime": self._start_dt},
                    "end": {"dateTime": self._start_dt},
                    "status": "confirmed",
                    "attendees": [
                        {"email": "ari@example.test", "response_status": "declined"},
                        {"email": "owner@example.test", "self": True},
                    ],
                }
            ],
        }


@pytest.mark.asyncio
async def test_multi_account_calendar_isolates_slow_secondary_account_timeout(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(calendar_tools, "_ACCOUNT_READ_TIMEOUT_SECONDS", 0.05)

    class _HangingCalendar:
        async def list_events(self, **_kwargs):
            await asyncio.sleep(5.0)
            return {"truncated": False, "events": []}

    accounts = [
        {"account_id": "default", "account_email": "primary@example.test", "status": "connected"},
        {"account_id": "work-2", "account_email": "slow@example.test", "status": "connected"},
    ]
    monkeypatch.setattr(calendar_tools, "_read_accounts", AsyncMock(return_value=accounts))
    monkeypatch.setattr(calendar_tools, "_read_binding", AsyncMock(return_value="binding-1"))
    monkeypatch.setattr(calendar_tools, "_check_stable_binding", AsyncMock(return_value=None))
    monkeypatch.setattr(
        calendar_tools,
        "_calendar_service",
        lambda account_id, expected_email=None: _HangingCalendar(),
    )

    ctx = SimpleNamespace(state={})
    result = await calendar_tools._events_across_accounts(
        ctx,  # type: ignore[arg-type]
        "owner-1",
        _HealthyCalendar("Primary Standup", "2026-12-20T09:00:00Z"),
        start_at="2026-12-20T00:00:00Z",
        end_at="2026-12-21T00:00:00Z",
        query=None,
        limit=25,
    )

    assert result["status"] == "ok"
    assert result["complete"] is False
    [event] = result["events"]
    assert event["title"] == "Primary Standup"
    # Who declined survives a read of every calendar, and their address does not.
    assert event["guest_replies"] == {"a… (example.test)": "declined"}
    assert "attendees" not in event
    assert result["accounts"] == [
        {"account_id": "default", "account_email": "primary@example.test", "status": "checked"},
        {
            "account_id": "work-2",
            "account_email": "slow@example.test",
            "status": "unavailable",
            "reason_code": "account_read_timeout",
        },
    ]


@pytest.mark.asyncio
async def test_multi_account_calendar_isolates_crashing_and_expired_secondary_accounts(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class _ExpiredCalendar:
        async def list_events(self, **_kwargs):
            raise GoogleConnectionError(
                "Reconnect required", status_code=401, reason_code="needs_reauth"
            )

    class _CrashingCalendar:
        async def list_events(self, **_kwargs):
            raise RuntimeError("transient network failure")

    accounts = [
        {"account_id": "default", "account_email": "primary@example.test", "status": "connected"},
        {"account_id": "expired-1", "account_email": "expired@example.test", "status": "connected"},
        {"account_id": "crash-1", "account_email": "crash@example.test", "status": "connected"},
    ]
    monkeypatch.setattr(calendar_tools, "_read_accounts", AsyncMock(return_value=accounts))
    monkeypatch.setattr(calendar_tools, "_read_binding", AsyncMock(return_value="binding-1"))
    monkeypatch.setattr(calendar_tools, "_check_stable_binding", AsyncMock(return_value=None))
    monkeypatch.setattr(
        calendar_tools,
        "_calendar_service",
        lambda account_id, expected_email=None: (
            _ExpiredCalendar() if account_id == "expired-1" else _CrashingCalendar()
        ),
    )

    ctx = SimpleNamespace(state={})
    result = await calendar_tools._events_across_accounts(
        ctx,  # type: ignore[arg-type]
        "owner-1",
        _HealthyCalendar("Primary Review", "2026-12-20T10:00:00Z"),
        start_at="2026-12-20T00:00:00Z",
        end_at="2026-12-21T00:00:00Z",
        query=None,
        limit=25,
    )

    assert result["status"] == "ok"
    assert result["complete"] is False
    assert [ev["title"] for ev in result["events"]] == ["Primary Review"]
    assert result["accounts"] == [
        {"account_id": "default", "account_email": "primary@example.test", "status": "checked"},
        {
            "account_id": "expired-1",
            "account_email": "expired@example.test",
            "status": "unavailable",
            "reason_code": "needs_reauth",
        },
        {
            "account_id": "crash-1",
            "account_email": "crash@example.test",
            "status": "unavailable",
            "reason_code": "account_read_failed",
        },
    ]


@pytest.mark.asyncio
async def test_scheduled_one_execution_enforces_run_timeout(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(scheduled_one_execution, "_SCHEDULED_RUN_TIMEOUT_SECONDS", 0.05)

    segment = scheduled_one_execution._Segment.__new__(scheduled_one_execution._Segment)
    segment.owner = SimpleNamespace(owner="owner-1")
    segment.storage = SimpleNamespace(session_id="sess-1", invocation_id="inv-1")
    segment._message = AsyncMock(return_value="hello")
    segment._background_state_delta = AsyncMock(return_value=({}, []))
    segment.check = AsyncMock(return_value=None)
    segment.outcome = AsyncMock(return_value="completed")

    class _HangingRunner:
        async def run_async(self, **_kwargs):
            await asyncio.sleep(5.0)
            yield SimpleNamespace()

    with pytest.raises(TimeoutError):
        await segment.run(_HangingRunner(), "one_secret_ref:test", None)


@pytest.mark.asyncio
async def test_intro_text_turn_sets_max_llm_calls_and_enforces_timeout(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(text_runtime, "_INTRO_TURN_TIMEOUT_SECONDS", 0.05)
    seen_configs: list[object] = []

    class _HangingIntroRunner:
        def __init__(self, **_kwargs) -> None:
            pass

        async def run_async(self, *, run_config, **_kwargs):
            seen_configs.append(run_config)
            await asyncio.sleep(5.0)
            yield SimpleNamespace()

    monkeypatch.setattr(text_runtime, "Runner", _HangingIntroRunner)
    monkeypatch.setattr(text_runtime, "_runtime_model", lambda **_kwargs: "gemini-test")
    monkeypatch.setattr(
        text_runtime, "build_one_intro_text_agent", lambda *, model: ("one-intro", model)
    )

    with pytest.raises(TimeoutError):
        async for _ in text_runtime.stream_one_intro_text_turn(
            user_id="anonymous",
            message="What is One?",
            screen_context={"screen": "one_landing"},
            runtime_provider="gemini",
            runtime_model="gemini-flash",
            runtime_mode="hushh_managed_vertex",
            runtime_credential=None,
        ):
            pass

    assert len(seen_configs) == 1
    assert getattr(seen_configs[0], "max_llm_calls", None) == text_runtime._INTRO_MAX_LLM_CALLS
    assert text_runtime._INTRO_MAX_LLM_CALLS <= 16


class _HangingGeminiClient:
    def __init__(self) -> None:
        self.calls = 0
        self.aio = SimpleNamespace(models=SimpleNamespace(generate_content=self._generate))

    async def _generate(self, **_kwargs):
        self.calls += 1
        await asyncio.sleep(5.0)
        return SimpleNamespace(text="[]")


@pytest.mark.asyncio
async def test_portfolio_import_llm_calls_are_bounded_by_timeout(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(portfolio_agent_mod, "_LLM_EXTRACTION_TIMEOUT_SECONDS", 0.05)
    monkeypatch.setattr(image_parser_mod, "_LLM_EXTRACTION_TIMEOUT_SECONDS", 0.05)
    monkeypatch.setattr(portfolio_tools_mod, "_LLM_EXTRACTION_TIMEOUT_SECONDS", 0.05)

    # 1. PortfolioImportAgent._enhance_with_llm
    hanging_agent_client = _HangingGeminiClient()
    agent = portfolio_agent_mod.PortfolioImportAgent.__new__(
        portfolio_agent_mod.PortfolioImportAgent
    )
    agent._gemini_client = hanging_agent_client
    base_portfolio = portfolio_agent_mod.EnhancedPortfolio()
    enhanced = await agent._enhance_with_llm(
        base_portfolio, b"AAPL 10 shares", "csv", "statement.csv"
    )
    assert hanging_agent_client.calls == 1
    assert enhanced is base_portfolio

    # 2 & 3. ImageParser._extract_with_llm_text and _extract_with_llm_vision
    hanging_img_client = _HangingGeminiClient()
    parser = image_parser_mod.ImageParser()
    parser._gemini_client = hanging_img_client
    text_holdings = await parser._extract_with_llm_text("AAPL 10 shares", "fidelity")
    assert text_holdings == []
    vision_portfolio = await parser._extract_with_llm_vision(b"\x89PNG\r\n", "statement.png")
    assert vision_portfolio.holdings == []
    assert hanging_img_client.calls == 2

    # 4. portfolio_import.tools.extract_with_llm
    hanging_tool_client = _HangingGeminiClient()
    monkeypatch.setattr(
        portfolio_tools_mod, "build_managed_runtime_client", lambda *_a, **_kw: hanging_tool_client
    )
    monkeypatch.setattr(
        portfolio_tools_mod.HushhContext,
        "current",
        staticmethod(lambda: SimpleNamespace(user_id="owner-1")),
    )
    # Invoke underlying wrapped coroutine directly so HushhTool consent validation
    # is satisfied via mocked HushhContext without external token fixtures.
    raw_fn = getattr(portfolio_tools_mod.extract_with_llm, "__wrapped__", None) or getattr(
        portfolio_tools_mod.extract_with_llm, "func", portfolio_tools_mod.extract_with_llm
    )
    with nullcontext():
        tool_result = await raw_fn("AAPL 10 shares", "vanguard")
    assert hanging_tool_client.calls == 1
    assert "error" in tool_result
