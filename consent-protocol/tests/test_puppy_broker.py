"""The in-pod Puppy broker: one socket per device, one request at a time, fenced.

K3 lives here: a replaced link is never written to again, a fenced incarnation
dispatches nothing, and a stalled or abandoned request tells the device to stop.
"""

from __future__ import annotations

import asyncio
import hashlib

import pytest

from hushh_mcp.services import puppy_broker as pb

KEY = ("ha1_owner", "tdv_mac_1")


class _Socket:
    def __init__(self) -> None:
        self.sent: list[dict] = []
        self.closed: list[tuple[int, str]] = []

    async def send(self, frame: dict) -> None:
        self.sent.append(frame)

    async def close(self, code: int, reason: str) -> None:
        self.closed.append((code, reason))


class _Lease:
    def __init__(self, answer) -> None:
        self.answer = answer
        self.calls = 0

    async def is_current(self, *, force: bool = False):
        self.calls += 1
        return self.answer


async def _link(broker: pb.PuppyBroker, socket: _Socket, key=KEY, **kw) -> pb.DeviceLink:
    return await broker.register(key, send=socket.send, close=socket.close, epoch=1, **kw)


def _request(request_id="r1", device=KEY[1]) -> dict:
    # These lifecycle tests exercise the device's current local default. An
    # explicitly pinned model is separately gated by its sealed catalog.
    return {
        "type": "inference.request",
        "requestId": request_id,
        "deviceId": device,
        "model": "local",
    }


async def _collect(broker: pb.PuppyBroker, frame: dict, **kw) -> list[dict]:
    return [f async for f in broker.dispatch(KEY, frame, **kw)]


async def test_context_window_is_validated_and_expires_with_the_link():
    broker = pb.PuppyBroker()
    link = await _link(broker, _Socket())
    version = hashlib.sha256(b'{"defaultModel":"m","models":["m"]}').hexdigest()
    frame = {
        "type": "model.catalog",
        "status": "available",
        "models": [{"id": "m"}],
        "defaultModel": "m",
        "catalogVersion": version,
        "observedAt": 1000,
    }
    for invalid in ([], {"m": True}, {"m": 0}, {"m": 1048577}, {"other": 1024}):
        with pytest.raises(ValueError, match="context window"):
            await broker.deliver(KEY, {**frame, "loadedContextTokens": invalid})
    assert await broker.context_tokens(KEY, "local", "") is None
    reported = {**frame, "loadedContextTokens": {"m": 65536}}
    await broker.deliver(KEY, reported)
    assert await broker.context_tokens(KEY, "local", "") == 65536
    await broker.deliver(KEY, frame)
    assert await broker.context_tokens(KEY, "m", version) is None
    await broker.deliver(KEY, reported)
    await _link(broker, _Socket())
    await broker.deliver(KEY, reported, expected_link=link)
    assert await broker.context_tokens(KEY, "m", version) is None


async def test_a_new_socket_replaces_the_old_one_which_is_closed_and_never_written_to():
    broker = pb.PuppyBroker()
    old, new = _Socket(), _Socket()
    first = await _link(broker, old)
    second = await _link(broker, new)

    assert old.closed == [(1012, "replaced")]
    assert second.generation > first.generation and first.replaced is True
    # A request dispatched now goes to the NEW socket; the old one sees nothing.
    task = asyncio.create_task(_collect(broker, _request()))
    await asyncio.sleep(0)
    await broker.deliver(KEY, {"type": "inference.done", "requestId": "r1", "text": "ok"})
    frames = await task
    assert [f["type"] for f in frames] == ["inference.done"]
    assert new.sent[0]["type"] == "inference.request" and old.sent == []


async def test_dispatch_streams_frames_for_its_request_only_and_ends_on_a_terminal():
    broker = pb.PuppyBroker()
    socket = _Socket()
    await _link(broker, socket)
    task = asyncio.create_task(_collect(broker, _request()))
    await asyncio.sleep(0)
    await broker.deliver(KEY, {"type": "inference.delta", "requestId": "r1", "text": "he"})
    await broker.deliver(KEY, {"type": "inference.delta", "requestId": "other", "text": "no"})
    await broker.deliver(KEY, {"type": "inference.result", "requestId": "r1", "text": "hello"})
    frames = await task
    assert [f["type"] for f in frames] == ["inference.delta", "inference.result"]
    assert all(f["requestId"] == "r1" for f in frames)
    status = await broker.status(KEY)
    assert status["busy"] is False and status["connected"] is True
    assert socket.sent[-1]["type"] == "inference.request"  # no cancel after a clean finish


async def test_a_busy_device_answers_busy_without_sending_a_second_request():
    broker = pb.PuppyBroker()
    socket = _Socket()
    await _link(broker, socket)
    first = asyncio.create_task(_collect(broker, _request("r1")))
    await asyncio.sleep(0)
    second = await _collect(broker, _request("r2"))
    assert second == [{"type": "inference.error", "requestId": "r2", "code": "PUPPY_BUSY"}]
    assert [f["requestId"] for f in socket.sent] == ["r1"]
    await broker.deliver(KEY, {"type": "inference.done", "requestId": "r1"})
    await first
    await broker.deliver(KEY, {"type": "relay.status", "status": "busy"})
    assert await broker.available(KEY) is True
    assert await _collect(broker, _request("r3")) == [
        {"type": "inference.error", "requestId": "r3", "code": "PUPPY_BUSY"}
    ]
    assert [frame["requestId"] for frame in socket.sent] == ["r1"]


async def test_an_unlinked_device_is_offline_and_a_mismatched_binding_is_refused():
    broker = pb.PuppyBroker()
    with pytest.raises(pb.PuppyBrokerOffline):
        await _collect(broker, _request())
    await _link(broker, _Socket())
    with pytest.raises(ValueError):
        await _collect(broker, _request(device="tdv_other"))
    with pytest.raises(ValueError):
        await _collect(broker, {"type": "inference.delta", "requestId": "r1", "deviceId": KEY[1]})


async def test_an_offline_report_refuses_dispatch_until_the_same_link_reports_ready():
    broker = pb.PuppyBroker()
    socket = _Socket()
    await _link(broker, socket)
    await broker.deliver(KEY, {"type": "relay.status", "status": "offline"})
    assert broker.is_linked(KEY) is False and await broker.available(KEY) is False
    assert (await broker.catalog(KEY))["status"] == "offline"
    with pytest.raises(pb.PuppyBrokerOffline):
        await _collect(broker, _request())
    assert socket.sent == []
    await broker.deliver(KEY, {"type": "relay.status", "status": "ready"})
    assert broker.is_linked(KEY) is True and await broker.available(KEY) is True
    task = asyncio.create_task(_collect(broker, _request()))
    await asyncio.sleep(0)
    await broker.deliver(KEY, {"type": "inference.done", "requestId": "r1"})
    assert (await task)[0]["type"] == "inference.done"
    assert socket.sent[0]["type"] == "inference.request"


async def test_a_fenced_or_uncertain_incarnation_dispatches_nothing():
    broker = pb.PuppyBroker()
    socket = _Socket()
    await _link(broker, socket)
    for answer in (False, None):
        with pytest.raises(pb.PuppyBrokerFenced):
            await _collect(broker, _request(), incarnation=_Lease(answer))
    assert socket.sent == []
    held = _Lease(True)
    task = asyncio.create_task(_collect(broker, _request(), incarnation=held))
    await asyncio.sleep(0)
    await broker.deliver(KEY, {"type": "inference.done", "requestId": "r1"})
    assert [f["type"] for f in await task] == ["inference.done"]
    assert held.calls >= 2  # before the send and before each yield


async def test_a_fence_that_lands_mid_stream_stops_publication():
    broker = pb.PuppyBroker()
    socket = _Socket()
    await _link(broker, socket)
    lease = _Lease(True)
    seen = []

    async def consume():
        async for frame in broker.dispatch(KEY, _request(), incarnation=lease):
            seen.append(frame)

    task = asyncio.create_task(consume())
    await asyncio.sleep(0)
    await broker.deliver(KEY, {"type": "inference.delta", "requestId": "r1", "text": "a"})
    await asyncio.sleep(0)
    lease.answer = False
    await broker.deliver(KEY, {"type": "inference.delta", "requestId": "r1", "text": "b"})
    with pytest.raises(pb.PuppyBrokerFenced):
        await task
    assert [f["text"] for f in seen] == ["a"]


async def test_an_inter_frame_stall_times_out_and_cancels_at_the_device(monkeypatch):
    monkeypatch.setattr(pb, "INTER_FRAME_TIMEOUT_SECONDS", 0.05)
    broker = pb.PuppyBroker()
    socket = _Socket()
    await _link(broker, socket)
    task = asyncio.create_task(_collect(broker, _request()))
    await asyncio.sleep(0)
    await broker.deliver(KEY, {"type": "inference.delta", "requestId": "r1", "text": "hello"})
    frames = await task
    assert frames[-1] == {"type": "inference.error", "requestId": "r1", "code": "PUPPY_TIMEOUT"}
    assert socket.sent[-1] == {"type": "inference.cancel", "requestId": "r1"}
    assert (await broker.status(KEY))["busy"] is False


async def test_prefill_has_a_fixed_first_frame_budget_and_empty_frames_do_not_extend_it(
    monkeypatch,
):
    from types import SimpleNamespace

    clock = [0.0]
    waits = []
    real_timeout = asyncio.timeout

    def observe_timeout(seconds):
        waits.append(seconds)
        return real_timeout(seconds)

    monkeypatch.setattr(pb, "time", SimpleNamespace(monotonic=lambda: clock[0]))
    monkeypatch.setattr(pb.asyncio, "timeout", observe_timeout)
    broker = pb.PuppyBroker()
    socket = _Socket()
    await _link(broker, socket)
    stream = broker.dispatch(KEY, _request())

    async def receive(frame):
        pending = asyncio.create_task(anext(stream))
        await asyncio.sleep(0)
        await broker.deliver(KEY, frame)
        return await pending

    try:
        await receive({"type": "inference.delta", "requestId": "r1", "text": ""})
        assert waits[-1] == 95.0
        clock[0] = 25.0
        await receive({"type": "inference.delta", "requestId": "r1", "text": "hello"})
        assert waits[-1] == 70.0
        clock[0] = 35.0
        await receive({"type": "inference.delta", "requestId": "r1", "text": ""})
        assert waits[-1] == 55.0
        clock[0] = 75.0
        await receive({"type": "inference.delta", "requestId": "r1", "reasoning": "working"})
        assert waits[-1] == 15.0  # Empty data did not restart the 65-second stall budget.
        clock[0] = 80.0
        await receive({"type": "inference.delta", "requestId": "r1", "text": "answer"})
        assert waits[-1] == 40.0  # Absolute 120-second turn bound still wins.
        await receive({"type": "inference.done", "requestId": "r1"})
    finally:
        await stream.aclose()


@pytest.mark.parametrize("deadline", [0.0, 0.05])
async def test_the_request_deadline_bounds_a_device_that_keeps_streaming(monkeypatch, deadline):
    monkeypatch.setattr(pb, "REQUEST_DEADLINE_SECONDS", deadline)
    monkeypatch.setattr(pb, "INTER_FRAME_TIMEOUT_SECONDS", 10.0)
    broker = pb.PuppyBroker()
    socket = _Socket()
    await _link(broker, socket)

    async def feeder():
        for _ in range(20):
            await asyncio.sleep(0.01)
            await broker.deliver(KEY, {"type": "inference.delta", "requestId": "r1", "text": "x"})

    feed = asyncio.create_task(feeder())
    try:
        frames = await _collect(broker, _request())
    finally:
        feed.cancel()
        await asyncio.gather(feed, return_exceptions=True)
    assert frames[-1]["code"] == "PUPPY_TIMEOUT"
    assert socket.sent[-1]["type"] == "inference.cancel"


@pytest.mark.parametrize("delivery", [True, False])
async def test_an_abandoned_consumer_requires_confirmed_stop_delivery(monkeypatch, delivery):
    broker = pb.PuppyBroker()
    socket = _Socket()
    await _link(broker, socket)

    async def consume():
        # The transport closes its stream when the turn stops reading; closing the
        # broker's generator is what carries the cancel to the device.
        stream = broker.dispatch(KEY, _request())
        first = await anext(stream)
        await stream.aclose()
        return first

    task = asyncio.create_task(consume())
    await asyncio.sleep(0)
    await broker.deliver(KEY, {"type": "inference.delta", "requestId": "r1", "text": "a"})
    if not delivery:

        async def failed_send(_frame):
            raise ConnectionError("synthetic closed socket")

        link = await broker.get(KEY)
        monkeypatch.setattr(link, "send", failed_send)
    if delivery:
        assert (await task)["text"] == "a"
        assert socket.sent[-1] == {"type": "inference.cancel", "requestId": "r1"}
    else:
        with pytest.raises(pb.PuppyBrokerOffline):
            await task
    assert (await broker.status(KEY))["busy"] is False


async def test_removing_a_link_fails_its_pending_request_as_offline():
    broker = pb.PuppyBroker()
    socket = _Socket()
    link = await _link(broker, socket)
    task = asyncio.create_task(_collect(broker, _request()))
    await asyncio.sleep(0)
    await broker.remove(KEY, link)
    frames = await task
    assert frames == [{"type": "inference.error", "requestId": "r1", "code": "PUPPY_OFFLINE"}]
    assert await broker.available(KEY) is False
    assert broker.is_linked(KEY) is False


async def test_close_subject_closes_every_link_for_the_device_and_fails_its_requests():
    broker = pb.PuppyBroker()
    socket = _Socket()
    await _link(broker, socket)
    task = asyncio.create_task(_collect(broker, _request()))
    await asyncio.sleep(0)
    closed = await broker.close_subject(KEY[1])
    assert closed == 1 and socket.closed == [(1008, "revoked")]
    assert (await task)[0]["code"] == "PUPPY_REVOKED"
    assert await broker.close_subject("tdv_nobody") == 0


async def test_heartbeat_and_status_frames_update_the_link_and_unknown_frames_refuse():
    broker = pb.PuppyBroker()
    await _link(broker, _Socket())
    await broker.deliver(KEY, {"type": "relay.status", "status": "busy"})
    assert (await broker.status(KEY))["state"] == "busy"
    await broker.deliver(KEY, {"type": "relay.heartbeat", "status": "nonsense"})
    assert (await broker.status(KEY))["state"] == "offline"
    with pytest.raises(ValueError):
        await broker.deliver(KEY, {"type": "inference.request", "requestId": "r9"})
    with pytest.raises(ValueError):
        await broker.deliver(KEY, {"type": "inference.delta"})
    await broker.deliver(("ha1_owner", "tdv_ghost"), {"type": "inference.delta", "requestId": "x"})


async def test_the_report_carries_shape_only():
    broker = pb.PuppyBroker()
    await _link(
        broker,
        _Socket(),
        model="qwen3-8b-mlx",
        capabilities=("tool_calling", "streaming"),
    )
    report = await broker.report("ha1_owner")
    assert report["links"] == [
        {
            "deviceId": "tdv_mac_1",
            "state": "ready",
            "busy": False,
            "model": "qwen3-8b-mlx",
            "capabilities": ["tool_calling", "streaming"],
            "generation": 1,
            "epoch": 1,
        }
    ]
    assert (await broker.report("ha1_someone_else"))["links"] == []


def test_the_redaction_filter_knows_the_new_secrets():
    from mcp_modules.log_redaction import REDACTED, redact_log_value

    out = redact_log_value(
        {
            "session": "pst1.abc.def",
            "nonce": "n",
            "proof": "p",
            "relay_ticket": "t",
            "signing_payload": "{}",
            "pod_session_token": "x",
            "deviceId": "tdv_mac_1",
        }
    )
    for key in (
        "session",
        "nonce",
        "proof",
        "relay_ticket",
        "signing_payload",
        "pod_session_token",
    ):
        assert out[key] == REDACTED, key
    assert out["deviceId"] == "tdv_mac_1"
    assert redact_log_value("bearer pst1.eyJzaWQiOiJ4In0.c2ln") == "bearer [REDACTED]"
    assert redact_log_value("pst1.eyJzaWQiOiJ4In0.c2ln") == REDACTED


@pytest.mark.parametrize("timeout", [False, True])
@pytest.mark.parametrize("broken_close", [False, True])
async def test_failed_stop_retires_only_the_failed_link(monkeypatch, timeout, broken_close):
    broker = pb.PuppyBroker()
    original, replacement = _Socket(), _Socket()
    link = await _link(broker, original)

    async def send(frame):
        if frame["type"] == "inference.cancel":
            raise ConnectionError("stop lost")
        await original.send(frame)
        if not timeout:
            await broker.deliver(KEY, {"type": "inference.delta", "requestId": "r1", "text": "x"})

    async def close(code, reason):
        await original.close(code, reason)
        assert await broker.get(KEY) is None
        await _link(broker, replacement)
        if broken_close:
            raise ConnectionError("socket already closed")

    monkeypatch.setattr(link, "send", send)
    monkeypatch.setattr(link, "close", close)
    if timeout:
        monkeypatch.setattr(pb, "REQUEST_DEADLINE_SECONDS", 0)
        assert (await _collect(broker, _request()))[-1]["code"] == "PUPPY_TIMEOUT"
    else:
        stream = broker.dispatch(KEY, _request())
        assert (await anext(stream))["text"] == "x"
        with pytest.raises(pb.PuppyBrokerOffline):
            await stream.aclose()
    assert len(original.closed) == 1
    assert link.replaced and not link.pending and link.busy_request_id is None
    assert await broker.get(KEY) is not link and broker.is_linked(KEY)
    assert replacement.closed == [] and replacement.sent == []


async def test_a_burst_of_small_deltas_reaches_the_reader_in_order():
    """One network read can hold more frames than the buffer, before the reader runs."""
    broker = pb.PuppyBroker()
    await _link(broker, _Socket())
    reply = asyncio.create_task(_collect(broker, _request()))
    await asyncio.sleep(0)
    await asyncio.sleep(0)

    for index in range(pb.MAX_PENDING_FRAMES * 6):
        await broker.deliver(
            KEY, {"type": "inference.delta", "requestId": "r1", "text": str(index)}
        )
    await broker.deliver(KEY, {"type": "inference.done", "requestId": "r1"})

    frames = await asyncio.wait_for(reply, timeout=2)
    assert [f["text"] for f in frames[:-1]] == [str(i) for i in range(pb.MAX_PENDING_FRAMES * 6)]
    assert frames[-1]["type"] == "inference.done"


async def test_losing_the_link_with_a_full_buffer_fails_the_reply_at_once():
    broker = pb.PuppyBroker()
    link = await _link(broker, _Socket())
    reply = broker.dispatch(KEY, _request())
    first = asyncio.ensure_future(anext(reply))
    await asyncio.sleep(0)
    await asyncio.sleep(0)
    for _ in range(pb.MAX_PENDING_FRAMES):
        await broker.deliver(KEY, {"type": "inference.delta", "requestId": "r1", "text": "x"})

    await broker.remove(KEY, link)

    frames = [await asyncio.wait_for(first, timeout=1)]
    async with asyncio.timeout(1):
        frames += [frame async for frame in reply]
    assert frames[-1]["code"] == "PUPPY_OFFLINE"


async def test_a_reader_that_stops_reading_fails_its_reply_and_keeps_the_link(monkeypatch):
    monkeypatch.setattr(pb, "BUFFER_WAIT_SECONDS", 0.02)
    broker, socket = pb.PuppyBroker(), _Socket()
    link = await _link(broker, socket)
    reply = broker.dispatch(KEY, _request())
    first = asyncio.ensure_future(anext(reply))
    await asyncio.sleep(0)
    await asyncio.sleep(0)
    for _ in range(pb.MAX_PENDING_FRAMES + 2):
        await broker.deliver(KEY, {"type": "inference.delta", "requestId": "r1", "text": "x"})

    await first
    async with asyncio.timeout(1):
        rest = [frame async for frame in reply]
    assert rest[-1]["code"] == "PUPPY_TIMEOUT"
    assert {"type": "inference.cancel", "requestId": "r1"} in socket.sent
    assert await broker.get(KEY) is link and socket.closed == []
