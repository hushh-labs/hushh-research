"""Every private chat turn leaves one timing line, and the line holds no content."""

from __future__ import annotations

import logging
import re

import pytest

from hushh_mcp.one_adk import agui_turn_timing
from hushh_mcp.one_adk.agui_turn_timing import native_turn_timing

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
