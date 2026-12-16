"""Source checks at the isolated chat task boundary."""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from hushh_mcp.one_adk.chat_task import run_chat_task


@pytest.mark.parametrize(
    ("supplied", "cited", "outcome", "valid"),
    [
        (["m1", "m2"], ["m2"], "answer", True),
        (["m1"], [], "answer", False),
        (["m1"], ["m1", "other"], "answer", False),
        (["m1"], ["m1", "m1"], "answer", False),
        (["m1", "m1"], ["m1"], "answer", False),
        (["invalid id"], ["invalid id"], "answer", False),
        (["m1"], [], "unsupported", True),
        ([], [], "answer", True),
        ([], ["m1"], "answer", False),
    ],
)
async def test_chat_task_sources(monkeypatch, supplied, cited, outcome, valid):
    turn = SimpleNamespace(
        structured_output={"outcome": outcome, "text": "Draft", "source_message_ids": cited}
    )
    monkeypatch.setattr(
        "hushh_mcp.hushh_adk.turn.run_specialist_adk_turn", AsyncMock(return_value=turn)
    )
    result = run_chat_task(
        owner_id="owner",
        model="gemini-2.5-flash",
        request="Summarize",
        excerpts={"messages": [{"message_id": mid, "text": "Example"} for mid in supplied]},
        scope="read_chat",
        check=AsyncMock(),
    )
    if valid:
        assert (await result).source_message_ids == cited
    else:
        with pytest.raises(ValueError, match="Unverified task result|source_message_ids"):
            await result
