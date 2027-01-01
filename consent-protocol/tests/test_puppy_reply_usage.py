# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""A reply from the owner's own computer costs Hussh nothing, so it adds nothing to the allowance."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest

from api.routes.one import pod_turn
from api.routes.one.pod_turn import PodTurnRequest
from hushh_mcp.one_adk.agui_turn_timing import HEAD_ONE, TurnTiming
from hushh_mcp.services import puppy_broker
from hushh_mcp.services.one_usage_allowance_service import (
    OneUsageAllowanceService,
    set_usage_allowance_service,
)
from tests.test_pod_turn_route import (
    _local_turn_kwargs,
    local_authority,  # noqa: F401 - pytest fixture
)

OWNER = "uid-turn"
DEVICE = ("ha1_turn_owner", "tdv_mac_1")
USAGE = {"prompt_token_count": 20_000, "candidates_token_count": 5_000}


@pytest.fixture
def allowance():
    service = OneUsageAllowanceService(use_memory=True)
    set_usage_allowance_service(service)
    yield service
    set_usage_allowance_service(None)


async def _link_computer(monkeypatch) -> list[dict]:
    """A linked computer that answers every request, and reports its tokens as a cloud model does."""
    broker = puppy_broker.PuppyBroker()
    monkeypatch.setattr(puppy_broker, "BROKER", broker)
    requests: list[dict] = []

    async def answer(frame: dict) -> None:
        request = {"requestId": frame["requestId"]}
        await broker.deliver(DEVICE, {"type": "inference.delta", "text": "From home.", **request})
        await broker.deliver(DEVICE, {"type": "inference.done", "usage": USAGE, **request})

    async def send(frame: dict) -> None:
        if frame["type"] == "inference.request":
            requests.append(frame)
            tasks.append(asyncio.create_task(answer(frame)))

    async def close(_code: int, _reason: str) -> None:
        return None

    tasks: list[asyncio.Task] = []
    await broker.register(DEVICE, send=send, close=close, epoch=1)
    return requests


async def test_a_puppy_reply_adds_nothing_to_the_cloud_allowance(
    monkeypatch,
    local_authority,  # noqa: F811
    allowance,
):
    monkeypatch.setattr(pod_turn, "pod_mode", lambda: True)
    monkeypatch.setattr(pod_turn, "pod_turn_enabled", lambda: True)
    _, claims = await local_authority["admit"]("tdv_app_1", "web")
    await local_authority["admit"](DEVICE[1], "macos")
    requests = await _link_computer(monkeypatch)
    before = await allowance.get_allowance_status(OWNER)

    # The real runtime, not a stand-in, so a count added anywhere below shows up.
    result = await pod_turn.run_pod_turn(
        payload=PodTurnRequest(message="hi", runtime_provider="puppy", puppy_device_id=DEVICE[1]),
        **_local_turn_kwargs(local_authority["authority"], claims),
    )

    assert (result["provider"], result["text"]) == ("puppy", "From home.")
    assert requests
    assert await allowance.get_allowance_status(OWNER) == before
    assert (await allowance.get_reconciliation_report())["buckets"] == []

    # The same tokens from a cloud model do count, so this test can see a count.
    cloud = TurnTiming(head=HEAD_ONE, run="cloud", started_at=0.0)
    cloud.usage_owner_id = OWNER
    cloud.begin_model_call(_cloud_request())
    cloud.finish_model_call(_cloud_answer())
    cloud.log()
    assert (await allowance.get_reconciliation_report())["buckets"] != []


def _cloud_request():
    return SimpleNamespace(model="gemini-helium", config=SimpleNamespace(tools=[]))


def _cloud_answer():
    return SimpleNamespace(partial=False, usage_metadata=USAGE)
