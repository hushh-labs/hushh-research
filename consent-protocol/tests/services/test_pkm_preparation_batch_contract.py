# SPDX-FileCopyrightText: 2026 Hussh
# SPDX-License-Identifier: Apache-2.0
"""What a caller can rely on when it sends many facts in one preparation request.

The web app sends wiki facts in groups sized to this contract, and remembers a
fact as "nowhere to put it" only after a complete answer. A larger limit, or a
silent one, would break that.
"""

import re
from pathlib import Path
from unittest.mock import AsyncMock

import pytest

from hushh_mcp.services import pkm_agent_lab_service as lab
from hushh_mcp.services.pkm_preparation_contracts import (
    PKMAgentLabStructureRequest,
    PKMAgentLabStructureResponse,
)

PREPARED = {
    "agent_id": "fixture",
    "agent_name": "Fixture",
    "model": "fixture",
    "used_fallback": False,
    "candidate_payload": {"preferences": {"value": "saved"}},
    "structure_decision": {"target_domain": "food"},
    "write_mode": "can_save",
}
WEB = Path(__file__).resolve().parents[3] / "hushh-webapp"


@pytest.fixture(autouse=True)
def clear_preview_cache():
    lab._PREVIEW_CACHE.clear()
    yield
    lab._PREVIEW_CACHE.clear()


async def _prepare(monkeypatch, facts, *, downstream=None):
    service = lab.PKMAgentLabService()
    segmentation = {
        "segments": [{"source_text": fact, "confidence": 0.9, "reason": "Fact."} for fact in facts],
        "source_agent": "memory_segmentation_agent",
        "contract_version": 1,
        "has_more_candidates": False,
    }
    monkeypatch.setattr(service, "_run_agent_contract", AsyncMock(return_value=segmentation))
    single = AsyncMock(side_effect=downstream or (lambda **_: PREPARED))
    monkeypatch.setattr(service, "_generate_single_structure_preview", single)
    request = PKMAgentLabStructureRequest(
        user_id="fixture-owner",
        message="\n".join(f"- {fact}" for fact in facts),
        memory_profile="wiki_claim_projection_v1",
    )
    payload = await service.generate_structure_preview(
        user_id=request.user_id, message=request.message, memory_profile=request.memory_profile
    )
    # The wire model is what the app reads, so assert on that and not on the dict.
    return PKMAgentLabStructureResponse(**payload), single


def _facts(count):
    return [f"Synthetic preference number {index}" for index in range(100, 100 + count)]


@pytest.mark.asyncio
@pytest.mark.parametrize("count,returned,split", [(8, 8, False), (9, 8, True), (24, 8, True)])
async def test_facts_past_the_limit_are_not_prepared_and_the_answer_says_so(
    monkeypatch, count, returned, split
):
    response, single = await _prepare(monkeypatch, _facts(count))
    assert [card["source_text"] for card in response.preview_cards] == _facts(count)[:returned]
    assert single.await_count == returned
    # The top-level hint is the only sign on the wire that facts were left out.
    assert ("split_recommended" in response.validation_hints) is split
    assert response.used_fallback is False
    assert response.error is None


@pytest.mark.asyncio
async def test_one_failed_fact_marks_the_whole_answer_incomplete(monkeypatch):
    def downstream(*, message, **_):
        if message.endswith("103"):
            return {**PREPARED, "used_fallback": True, "error": "timeout"}
        return PREPARED

    response, _ = await _prepare(monkeypatch, _facts(8), downstream=downstream)
    assert len(response.preview_cards) == 8
    assert response.used_fallback is True
    assert "timeout" in response.error


def test_the_web_app_sends_no_more_facts_than_the_limit():
    source = (WEB / "lib/files/wiki/pkm-projection-sync.ts").read_text(encoding="utf-8")
    match = re.search(r"export const WIKI_CLAIMS_PER_PREPARATION = (\d+);", source)
    assert match, "The web app no longer declares how many facts it sends per request"
    assert int(match.group(1)) <= lab._MAX_PREVIEW_CARDS
