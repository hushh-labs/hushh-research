"""Puppy inference is admitted only over the owner's direct BYOC pod broker."""

from __future__ import annotations

import asyncio

import pytest

from hushh_mcp.runtime_providers import factory
from hushh_mcp.runtime_providers import puppy_local_transport as local
from hushh_mcp.runtime_providers.puppy_transport import (
    PuppyRelayProtocolError,
    PuppyRelayUnavailable,
)
from hushh_mcp.runtime_providers.translate import NeutralMessage, NeutralRequest
from hushh_mcp.services import pod_config
from hushh_mcp.services import puppy_broker as pb

KEY = ("ha1_owner", "tdv_mac_1")


class _Socket:
    def __init__(self) -> None:
        self.sent: list[dict] = []

    async def send(self, frame: dict) -> None:
        self.sent.append(frame)

    async def close(self, code: int, reason: str) -> None:
        return None


def _request() -> NeutralRequest:
    return NeutralRequest(
        messages=(NeutralMessage(role="user", text="hello"),),
        system_instruction="be brief",
        temperature=0.2,
        max_output_tokens=64,
        tools=(),
    )


async def test_generate_rides_the_broker_and_normalises_the_result():
    broker = pb.PuppyBroker()
    socket = _Socket()
    await broker.register(KEY, send=socket.send, close=socket.close, epoch=1)
    transport = local.PuppyLocalBrokerTransport(hushh_id=KEY[0], device_id=KEY[1], broker=broker)

    async def device():
        while not socket.sent:
            await asyncio.sleep(0)
        request_id = socket.sent[0]["requestId"]
        await broker.deliver(
            KEY, {"type": "inference.delta", "requestId": request_id, "text": "hel"}
        )
        await broker.deliver(
            KEY,
            {
                "type": "inference.result",
                "requestId": request_id,
                "text": "lo",
                "functionCalls": [{"name": "load_memory", "args": {"query": "q"}, "id": "call_1"}],
            },
        )

    from google.genai import types

    feeder = asyncio.create_task(device())
    response = await transport.aio.models.generate_content(
        model="local",
        contents=[types.Content(role="user", parts=[types.Part.from_text(text="hello")])],
    )
    await feeder
    assert response.text == "hello"
    assert [c.name for c in response.function_calls] == ["load_memory"]
    sent = socket.sent[0]
    assert sent["type"] == "inference.request" and sent["deviceId"] == KEY[1]
    assert "model" not in sent and sent["messages"][0]["text"] == "hello"
    assert "Authorization" not in str(sent) and "pst1." not in str(sent)


@pytest.mark.parametrize("terminal_kind", ["inference.done", "inference.result"])
async def test_stream_yields_chunks_in_order(terminal_kind):
    broker = pb.PuppyBroker()
    socket = _Socket()
    await broker.register(KEY, send=socket.send, close=socket.close, epoch=1)
    transport = local.PuppyLocalBrokerTransport(hushh_id=KEY[0], device_id=KEY[1], broker=broker)

    async def device():
        while not socket.sent:
            await asyncio.sleep(0)
        request_id = socket.sent[0]["requestId"]
        for piece in ("a", "b"):
            await broker.deliver(
                KEY, {"type": "inference.delta", "requestId": request_id, "text": piece}
            )
        await broker.deliver(KEY, {"type": terminal_kind, "requestId": request_id})

    feeder = asyncio.create_task(device())
    chunks = [
        c
        async for c in await transport.aio.models.generate_content_stream(
            model="local", contents="x"
        )
    ]
    await feeder
    assert [c.text for c in chunks] == ["a", "b"]
    assert [frame["type"] for frame in socket.sent] == ["inference.request"]


async def test_closing_stream_stops_the_device_before_releasing_broker_work():
    broker = pb.PuppyBroker()
    socket = _Socket()
    link = await broker.register(KEY, send=socket.send, close=socket.close, epoch=1)
    transport = local.PuppyLocalBrokerTransport(hushh_id=KEY[0], device_id=KEY[1], broker=broker)

    async def device():
        while not socket.sent:
            await asyncio.sleep(0)
        await broker.deliver(
            KEY,
            {"type": "inference.delta", "requestId": socket.sent[0]["requestId"], "text": "a"},
        )

    feeder = asyncio.create_task(device())
    stream = await transport.aio.models.generate_content_stream(model="local", contents="x")
    assert (await anext(stream)).text == "a"
    await feeder
    await stream.aclose()
    assert [frame["type"] for frame in socket.sent] == ["inference.request", "inference.cancel"]
    assert socket.sent[1]["requestId"] == socket.sent[0]["requestId"]
    assert link.pending == {} and link.busy_request_id is None


async def test_explicit_model_requires_current_catalog_and_is_forwarded_with_version():
    import hashlib
    import json

    broker = pb.PuppyBroker()
    socket = _Socket()
    link = await broker.register(KEY, send=socket.send, close=socket.close, epoch=1)
    version = hashlib.sha256(
        json.dumps(
            {"defaultModel": "qwen3-8b-mlx", "models": ["qwen3-8b-mlx"]},
            separators=(",", ":"),
        ).encode()
    ).hexdigest()
    await broker.deliver(
        KEY,
        {
            "type": "model.catalog",
            "status": "available",
            "defaultModel": "qwen3-8b-mlx",
            "models": [{"id": "qwen3-8b-mlx"}],
            "catalogVersion": version,
            "observedAt": 1000,
        },
        expected_link=link,
    )
    stale = local.PuppyLocalBrokerTransport(
        hushh_id=KEY[0], device_id=KEY[1], catalog_version="0" * 64, broker=broker
    )
    from hushh_mcp.runtime_providers.puppy_transport import PuppyCatalogStale

    with pytest.raises(PuppyCatalogStale):
        await stale._generate(_request(), model="qwen3-8b-mlx")
    assert socket.sent == []

    selected = local.PuppyLocalBrokerTransport(
        hushh_id=KEY[0], device_id=KEY[1], catalog_version=version, broker=broker
    )

    async def device():
        while not socket.sent:
            await asyncio.sleep(0)
        request = socket.sent[0]
        await broker.deliver(
            KEY, {"type": "inference.result", "requestId": request["requestId"], "text": "ok"}
        )

    feeder = asyncio.create_task(device())
    response = await selected._generate(_request(), model="qwen3-8b-mlx")
    await feeder
    assert response.text == "ok"
    assert socket.sent[0]["model"] == "qwen3-8b-mlx"
    assert socket.sent[0]["catalogVersion"] == version


@pytest.mark.parametrize("code", ["PUPPY_TIMEOUT", "UNSUPPORTED"])
async def test_offline_fenced_and_refused_surface_as_the_typed_refusal_never_a_fallback(code):
    broker = pb.PuppyBroker()
    transport = local.PuppyLocalBrokerTransport(hushh_id=KEY[0], device_id=KEY[1], broker=broker)
    with pytest.raises(PuppyRelayUnavailable):
        await transport._generate(_request(), model="local")

    socket = _Socket()
    await broker.register(KEY, send=socket.send, close=socket.close, epoch=1)

    class _Fenced:
        async def is_current(self, *, force=False):
            return False

    fenced = local.PuppyLocalBrokerTransport(
        hushh_id=KEY[0], device_id=KEY[1], broker=broker, incarnation=_Fenced()
    )
    with pytest.raises(PuppyRelayUnavailable):
        await fenced._generate(_request(), model="local")
    assert socket.sent == []

    async def device_refuses():
        while not socket.sent:
            await asyncio.sleep(0)
        await broker.deliver(
            KEY,
            {
                "type": "inference.error",
                "requestId": socket.sent[0]["requestId"],
                "code": code,
            },
        )

    feeder = asyncio.create_task(device_refuses())
    with pytest.raises(PuppyRelayUnavailable) as refused:
        await transport._generate(_request(), model="local")
    await feeder
    from fastapi import HTTPException

    from api.routes.one import pod_turn

    wrapped = RuntimeError("private provider details")
    wrapped.__cause__ = refused.value
    public_code = pod_turn._puppy_model_refusal(wrapped)
    assert public_code == ("PUPPY_TIMEOUT" if code == "PUPPY_TIMEOUT" else "")
    response = pod_turn._stream_error(HTTPException(409, {"code": public_code}))
    assert response["code"] == ("PUPPY_TIMEOUT" if public_code else "PUPPY_BUSY")
    assert "private provider details" not in str(response)


@pytest.mark.parametrize("cut", ["sleep", "revoke", "busy"])
async def test_a_turn_the_device_cannot_finish_tells_the_owner_why(cut):
    from fastapi import HTTPException

    from api.routes.one import pod_turn

    broker = pb.PuppyBroker()
    socket = _Socket()
    link = await broker.register(KEY, send=socket.send, close=socket.close, epoch=1)
    transport = local.PuppyLocalBrokerTransport(hushh_id=KEY[0], device_id=KEY[1], broker=broker)

    async def device():
        while not socket.sent:
            await asyncio.sleep(0)
        if cut == "sleep":
            await broker.remove(KEY, link)
        elif cut == "revoke":
            await broker.close_subject(KEY[1])
        else:
            request_id = socket.sent[0]["requestId"]
            await broker.deliver(
                KEY, {"type": "inference.error", "requestId": request_id, "code": "DEVICE_BUSY"}
            )

    feeder = asyncio.create_task(device())
    with pytest.raises(PuppyRelayUnavailable) as refused:
        await transport._generate(_request(), model="local")
    await feeder
    code = pod_turn._puppy_model_refusal(refused.value)
    expected = {"sleep": "PUPPY_OFFLINE", "revoke": "PUPPY_REVOKED", "busy": "PUPPY_BUSY"}[cut]
    assert pod_turn._stream_error(HTTPException(409, {"code": code}))["code"] == code == expected


async def test_a_frame_for_another_request_is_a_protocol_error():
    broker = pb.PuppyBroker()
    socket = _Socket()
    await broker.register(KEY, send=socket.send, close=socket.close, epoch=1)
    transport = local.PuppyLocalBrokerTransport(hushh_id=KEY[0], device_id=KEY[1], broker=broker)

    async def rogue(request_id: str):
        await asyncio.sleep(0)
        # Bypass deliver's routing to plant a frame with the wrong id on the right queue.
        link = await broker.get(KEY)
        link.pending[request_id].put_nowait({"type": "inference.done", "requestId": "someone-else"})

    async def device():
        while not socket.sent:
            await asyncio.sleep(0)
        await rogue(socket.sent[0]["requestId"])

    feeder = asyncio.create_task(device())
    with pytest.raises(PuppyRelayProtocolError):
        await transport._generate(_request(), model="local")
    await feeder


def test_the_transport_needs_an_owner_and_a_device():
    with pytest.raises(ValueError):
        local.PuppyLocalBrokerTransport(hushh_id="", device_id="tdv_1", broker=pb.PuppyBroker())
    with pytest.raises(ValueError):
        local.PuppyLocalBrokerTransport(hushh_id="ha1", device_id="", broker=pb.PuppyBroker())


# -- selection --------------------------------------------------------------------------


@pytest.fixture
def pod_env(monkeypatch):
    monkeypatch.setenv("HUSSH_POD_MODE", "1")
    monkeypatch.setenv("HUSSH_ID", KEY[0])
    monkeypatch.delenv("PUPPY_INFERENCE_RELAY_URL", raising=False)
    pod_config.set_active_pod_config(None)
    yield
    pod_config.set_active_pod_config(None)
    pb.BROKER._links.clear()


def test_a_hub_process_refuses_puppy_even_when_a_hub_relay_is_configured(monkeypatch):
    monkeypatch.delenv("HUSSH_POD_MODE", raising=False)
    monkeypatch.setenv("PUPPY_INFERENCE_RELAY_URL", "wss://hub.example/api/one/puppy/relay")
    assert local.select_puppy_transport(device_id="tdv_mac_1") is None
    with pytest.raises(PuppyRelayUnavailable, match="private pod"):
        factory.build_runtime_client("puppy", "grant", puppy_device_id="tdv_mac_1")


def test_a_byoc_pod_refuses_until_the_device_has_a_direct_link(pod_env, monkeypatch):
    monkeypatch.setenv("PUPPY_INFERENCE_RELAY_URL", "wss://hub.example/api/one/puppy/relay")
    assert local.select_puppy_transport(device_id="tdv_mac_1") is None
    with pytest.raises(PuppyRelayUnavailable, match="private pod"):
        factory.build_runtime_client("puppy", "pod-session:sid", puppy_device_id="tdv_mac_1")


async def test_a_linked_device_wins_over_a_configured_hub_relay(pod_env, monkeypatch):
    monkeypatch.setenv("PUPPY_INFERENCE_RELAY_URL", "wss://hub.example/api/one/puppy/relay")
    socket = _Socket()
    await pb.BROKER.register(KEY, send=socket.send, close=socket.close, epoch=1)
    chosen = local.select_puppy_transport(device_id="tdv_mac_1")
    assert isinstance(chosen, local.PuppyLocalBrokerTransport)
    client = factory.build_runtime_client("puppy", "pod-session:sid", puppy_device_id="tdv_mac_1")
    assert isinstance(client, local.PuppyLocalBrokerTransport)


def test_the_owners_configuration_can_turn_the_broker_off(pod_env):
    pod_config.set_active_pod_config(pod_config.PodConfig(puppy_broker=False))
    assert local.select_puppy_transport(device_id="tdv_mac_1") is None


def test_selection_never_reads_a_new_environment_variable():
    from pathlib import Path

    source = Path(local.__file__).read_text(encoding="utf-8")
    names = {
        line.split('os.getenv("', 1)[1].split('"', 1)[0]
        for line in source.splitlines()
        if 'os.getenv("' in line
    }
    assert names <= {"PUPPY_INFERENCE_RELAY_URL", "HUSSH_ID"}


@pytest.mark.parametrize(
    ("capability", "expected"),
    [("json_schema", "json_schema"), ("unexpected", "requested capability")],
)
async def test_selected_runtime_capability_refusal_is_not_an_offline_device(capability, expected):
    broker = pb.PuppyBroker()
    socket = _Socket()

    async def refuse(frame):
        if frame["type"] == "inference.request":
            await broker.deliver(
                KEY,
                {
                    "type": "inference.error",
                    "requestId": frame["requestId"],
                    "code": "UNSUPPORTED_CAPABILITY",
                    "capability": capability,
                },
            )

    await broker.register(KEY, send=refuse, close=socket.close, epoch=1)
    transport = local.PuppyLocalBrokerTransport(hushh_id=KEY[0], device_id=KEY[1], broker=broker)
    stream = await transport.aio.models.generate_content_stream(model="local", contents="x")
    with pytest.raises(local.PuppyCapabilityUnsupported, match=expected):
        await anext(stream)
