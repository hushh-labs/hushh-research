"""History trimming keeps the model request prefix byte-stable between blocks.

Simulates a long One conversation through the real request callback
(``compact_horizon_before_model``) and the real post-turn digest writer
(``persist_rolling_horizon_post_turn``). Each request must begin with the
previous request byte for byte, except on the turns where a whole block of old
history leaves (which are also the turns old tool output is compacted).
"""

from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace
from typing import Any

from google.genai import types as genai_types

from hushh_mcp.one_adk.rolling_horizon import (
    HISTORY_CACHE_BLOCK_TURNS,
    OLD_TOOL_RESPONSE_KEEP_VERBATIM_TURNS,
    VERBATIM_USER_TURN_HORIZON,
    compact_horizon_before_model,
    persist_rolling_horizon_post_turn,
)


def _user(i: int) -> genai_types.Content:
    return genai_types.Content(
        role="user", parts=[genai_types.Part.from_text(text=f"Question {i} about my week")]
    )


def _finished_turn(i: int) -> list[genai_types.Content]:
    return [
        _user(i),
        genai_types.Content(
            role="model",
            parts=[
                genai_types.Part(
                    function_call=genai_types.FunctionCall(
                        id=f"call-{i}", name="search_mail", args={"query": f"q{i}"}
                    )
                )
            ],
        ),
        genai_types.Content(
            role="user",
            parts=[
                genai_types.Part(
                    function_response=genai_types.FunctionResponse(
                        id=f"call-{i}",
                        name="search_mail",
                        response={"status": "ok", "count": 3, "rows": "r" * 2400},
                    )
                )
            ],
        ),
        genai_types.Content(
            role="model", parts=[genai_types.Part.from_text(text=f"Answer {i}: three threads.")]
        ),
    ]


def _event(content: genai_types.Content, inv: str) -> SimpleNamespace:
    author = "user" if content.role == "user" else "one"
    return SimpleNamespace(author=author, invocation_id=inv, content=content, actions=None)


class _SessionService:
    def __init__(self) -> None:
        self.session = SimpleNamespace(events=[], state={})

    async def get_session(self, **_: Any) -> Any:
        return self.session

    async def append_event(self, session: Any, event: Any) -> None:
        session.state.update(event.actions.state_delta)


def _request_bytes(contents: list[genai_types.Content]) -> list[bytes]:
    return [
        json.dumps(c.model_dump(mode="json", exclude_none=True), sort_keys=True).encode()
        for c in contents
    ]


def _simulate(turns: int) -> list[list[bytes]]:
    service = _SessionService()
    requests: list[list[bytes]] = []
    for t in range(turns):
        history = [c for i in range(t) for c in _finished_turn(i)] + [_user(t)]
        request = SimpleNamespace(contents=[c.model_copy(deep=True) for c in history])
        compact_horizon_before_model(SimpleNamespace(state=dict(service.session.state)), request)
        requests.append(_request_bytes(request.contents))
        service.session.events.extend(_event(c, f"inv-{t}") for c in _finished_turn(t))
        asyncio.run(
            persist_rolling_horizon_post_turn(service, app_name="one", user_id="u", session_id="s")
        )
    return requests


def _prefix_breaks(requests: list[list[bytes]]) -> list[int]:
    """1-based user turn numbers whose request does not start with the previous one."""
    breaks = []
    for t in range(1, len(requests)):
        previous, current = requests[t - 1], requests[t]
        if current[: len(previous)] != previous:
            breaks.append(t + 1)
    return breaks


def test_history_cut_and_tool_compaction_move_on_the_same_turns() -> None:
    window_gap = VERBATIM_USER_TURN_HORIZON - OLD_TOOL_RESPONSE_KEEP_VERBATIM_TURNS
    assert window_gap % HISTORY_CACHE_BLOCK_TURNS == 0


def test_consecutive_requests_share_a_byte_identical_prefix_between_blocks() -> None:
    breaks = _prefix_breaks(_simulate(60))
    expected = [
        n
        for n in range(2, 61)
        if n > OLD_TOOL_RESPONSE_KEEP_VERBATIM_TURNS
        and (n - OLD_TOOL_RESPONSE_KEEP_VERBATIM_TURNS) % HISTORY_CACHE_BLOCK_TURNS == 0
    ]
    assert breaks == expected
    # Over 60 turns the prefix moves 7 times (turns 12, 20, ..., 60), not every 4 turns.
    assert breaks == [12, 20, 28, 36, 44, 52, 60]


def test_three_consecutive_turns_inside_a_block_keep_the_same_prefix() -> None:
    requests = _simulate(31)
    turn_28, turn_29, turn_30 = requests[27], requests[28], requests[29]
    assert turn_29[: len(turn_28)] == turn_28
    assert turn_30[: len(turn_29)] == turn_29


def test_history_leaves_in_whole_blocks_and_keeps_the_digest() -> None:
    requests = _simulate(VERBATIM_USER_TURN_HORIZON + HISTORY_CACHE_BLOCK_TURNS)
    last = requests[-1]
    first = json.loads(last[0])
    texts = [part.get("text", "") for part in first["parts"]]
    assert texts[0].startswith("[EARLIER_THREAD_CONTEXT_DIGEST")
    assert "Question 0 about my week" in texts[0]
    assert texts[1] == f"Question {HISTORY_CACHE_BLOCK_TURNS} about my week"
    # Below one full block of overflow nothing is cut.
    shorter = requests[VERBATIM_USER_TURN_HORIZON + HISTORY_CACHE_BLOCK_TURNS - 2]
    assert json.loads(shorter[0])["parts"][0]["text"] == "Question 0 about my week"
