"""Every private chat turn leaves one timing line, and the line holds no content."""

from __future__ import annotations

import asyncio
import logging
import re

import pytest
from fastapi import FastAPI
from fastapi.responses import StreamingResponse
from fastapi.testclient import TestClient

from hushh_mcp.one_adk import agui_turn_timing
from hushh_mcp.one_adk.agui_turn_timing import native_turn_timing
from hushh_mcp.services import pod_pkm_resolver

# The private chat fixture; pytest finds these by name in this module.
from tests.test_private_chat_always_starts import (  # noqa: F401
    OTHER_KEY,
    chat,
    hub_key,
    pod,
    pod_environment,
)

MARK = "one_agent_chat_turn_complete"


def _lines(caplog) -> list[str]:
    return [r.getMessage() for r in caplog.records if r.getMessage().startswith(MARK)]


def _value(line: str, name: str) -> str:
    return re.search(rf"\b{name}=(\S+)", line).group(1)


def test_a_private_reply_logs_one_line_with_its_timings(chat, caplog):  # noqa: F811
    with caplog.at_level(logging.INFO):
        assert "event: done" in chat("chat-timed")
    (line,) = _lines(caplog)
    assert _value(line, "outcome") == "finished"
    assert _value(line, "model_calls") == "1"
    for measured in ("first_visible_ms", "first_answer_token_ms", "session_ms", "elapsed_ms"):
        assert int(_value(line, measured)) >= 0
    assert int(_value(line, "tools_peak")) > 0
    # A slow turn shows where it went: setup, then each model step and tool call.
    assert re.fullmatch(r"turn_setup:\d+/1", _value(line, "stages_ms"))
    assert re.fullmatch(r"\d+", _value(line, "model_steps_ms"))
    for private in ("chat-timed", "uid-1", "search for a phone", "Here you go"):
        assert private not in line


def test_a_refused_turn_logs_the_failure(chat, caplog):  # noqa: F811
    chat("chat-old", key=OTHER_KEY)
    caplog.clear()
    with caplog.at_level(logging.INFO):
        assert "event: error" in chat("chat-old")
    (line,) = _lines(caplog)
    assert _value(line, "outcome") == "error"
    assert _value(line, "first_answer_token_ms") == "None"


def test_a_broken_measurement_never_breaks_the_reply(chat, monkeypatch):  # noqa: F811
    def broken(self):
        raise RuntimeError("measurement")

    monkeypatch.setattr(agui_turn_timing.TurnTiming, "log", broken)
    assert "event: done" in chat("chat-unmeasured")


def test_leaving_early_is_recorded_as_leaving(caplog):
    with caplog.at_level(logging.INFO), pytest.raises(GeneratorExit):
        with native_turn_timing("run-1"):
            raise GeneratorExit
    (line,) = _lines(caplog)
    assert _value(line, "outcome") == "client_disconnect"


def test_the_clock_starts_when_the_request_arrives(caplog):
    """A slow start before the reply stream opens is part of every reported total."""
    from api.middlewares.observability import observability_middleware

    app = FastAPI()
    app.middleware("http")(observability_middleware)

    @app.get("/turn")
    async def turn():
        await asyncio.sleep(0.2)

        async def reply():
            with native_turn_timing("run-1") as timing:
                timing.begin_agent()
                yield b"data: hi\n\n"

        return StreamingResponse(reply(), media_type="text/event-stream")

    with caplog.at_level(logging.INFO):
        assert TestClient(app).get("/turn").status_code == 200
    (line,) = _lines(caplog)
    for measured in ("pre_stream_ms", "session_ms", "elapsed_ms"):
        assert int(_value(line, measured)) >= 200
    # Only the time after stream creation can be unaccounted session time.
    # A pause there must not cause us to charge the pre-stream wait twice.
    session = int(_value(line, "session_ms"))
    pre_stream = int(_value(line, "pre_stream_ms"))
    assert int(_value(line, "session_other_ms")) == max(0, session - pre_stream)


def test_a_turn_without_a_request_starts_its_own_clock(caplog):
    with caplog.at_level(logging.INFO), native_turn_timing("run-1"):
        pass
    (line,) = _lines(caplog)
    assert _value(line, "pre_stream_ms") == "0"


def test_a_reply_never_waits_for_the_first_index_build(chat, pod, monkeypatch):  # noqa: F811
    """After a start, the saved-history read runs beside the chat, not in front of it."""
    started, finished = [], []

    async def build(owner, *, log):
        started.append(owner)
        await asyncio.sleep(3)
        finished.append(owner)

    pod_pkm_resolver.reset_for_tests()
    monkeypatch.setenv("POD_LOCAL_PKM_ENABLED", "1")
    monkeypatch.setattr(pod_pkm_resolver, "_initialize_pod_pkm_store", build)
    post = pod["client"].post

    def with_finance(url, **request):
        request["json"] = {**request["json"], "portfolioContext": True, "plaidContext": True}
        return post(url, **request)

    monkeypatch.setattr(pod["client"], "post", with_finance)
    try:
        assert "event: done" in chat("chat-cold")
        assert started and not finished
    finally:
        pod_pkm_resolver.reset_for_tests()
