"""The device door over a real WebSocket: admission, hello, sealing, refusal.

Driven through the ASGI app so the device sees what Puppy One will see. The key
material is a real X25519 pair on each side and every post-hello frame is sealed,
so a test that passed with plaintext frames would fail here.
"""

from __future__ import annotations

import base64
import json
import time

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from api.middlewares.pod_ingress import PodIngressPolicy
from api.routes.one import pod_puppy_relay
from hushh_mcp.consent import puppy_envelope as env
from hushh_mcp.consent import token_signing
from hushh_mcp.services import pod_config
from hushh_mcp.services import pod_session_authority as psa
from hushh_mcp.services import puppy_broker as pb
from hushh_mcp.services.pod_authority_store import (
    IncarnationLease,
    PodAuthorityStore,
    claim_incarnation,
)
from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog

OWNER = "ha1_owner"
DEK = b"W" * 32
KID = "hushh-consent-relay"


@pytest.fixture
def hub_key(monkeypatch):
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

    private = Ed25519PrivateKey.generate()
    seed = private.private_bytes(
        serialization.Encoding.Raw, serialization.PrivateFormat.Raw, serialization.NoEncryption()
    )
    public = private.public_key().public_bytes(
        serialization.Encoding.Raw, serialization.PublicFormat.Raw
    )
    monkeypatch.setenv("CONSENT_ED25519_PRIVATE_KEY", base64.b64encode(seed).decode())
    monkeypatch.setenv("CONSENT_ED25519_KID", KID)
    monkeypatch.setenv(
        "CONSENT_ED25519_PUBLIC_KEYS", json.dumps({KID: base64.b64encode(public).decode()})
    )
    token_signing.reset_caches()
    yield
    token_signing.reset_caches()


class Device:
    """Puppy One's side: a P-256 enrolment key and a fresh X25519 ephemeral per dial."""

    def __init__(self, subject_id="tdv_mac_1", platform="macos") -> None:
        from cryptography.hazmat.primitives import hashes, serialization
        from cryptography.hazmat.primitives.asymmetric import ec
        from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey

        self.subject_id, self.platform = subject_id, platform
        self._key = ec.generate_private_key(ec.SECP256R1())
        self._ec, self._hashes = ec, hashes
        self.public_key_b64 = base64.b64encode(
            self._key.public_key().public_bytes(
                serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo
            )
        ).decode()
        self.ephemeral = X25519PrivateKey.generate()
        self.ephemeral_public_b64 = base64.b64encode(
            self.ephemeral.public_key().public_bytes(
                serialization.Encoding.Raw, serialization.PublicFormat.Raw
            )
        ).decode()

    def sign(self, payload: str) -> str:
        return base64.b64encode(
            self._key.sign(payload.encode(), self._ec.ECDSA(self._hashes.SHA256()))
        ).decode()


@pytest.fixture
async def pod(tmp_path, monkeypatch, hub_key):
    monkeypatch.setenv("HUSSH_ID", OWNER)
    monkeypatch.delenv("HUSSH_POD_PRIVATE_KEY", raising=False)
    from hushh_mcp.services import pod_self_registration

    monkeypatch.setattr(pod_self_registration, "_STATE", None)
    keypair = pod_self_registration.pod_keypair()
    object_store = LocalObjectStore(str(tmp_path / "pod"))
    log = PodCommitLog(object_store, DEK, owner_id=OWNER)
    incarnation = await claim_incarnation(object_store, DEK, instance_id="rev-a")
    store = PodAuthorityStore(log, hushh_id=OWNER)
    await store.load()
    authority = psa.PodSessionAuthority(
        store=store,
        lease=IncarnationLease(object_store, incarnation),
        dek=DEK,
        pod_key_id=keypair.key_id,
        pod_public_key=keypair.public_key_b64,
        environment="dev",
    )
    psa.set_active_session_authority(authority)
    pod_config.set_active_pod_config(None)
    pb.BROKER._links.clear()

    app = FastAPI()
    app.include_router(pod_puppy_relay.router)
    app.add_middleware(PodIngressPolicy)

    async def admit(
        device: Device,
        *,
        scopes=None,
        version=1,
        deployment_target="user_gcp",
        url="https://pod.example",
    ):
        role = psa.role_for_platform(device.platform)
        now = int(time.time() * 1000)
        binding = {
            "kind": psa.BINDING_KIND,
            "hushh_id": OWNER,
            "user_id": "uid-1",
            "environment": "dev",
            "pod_key_id": keypair.key_id,
            "pod_public_key": keypair.public_key_b64,
            "url": url,
            "subject_id": device.subject_id,
            "subject_kind": role,
            "subject_public_key": device.public_key_b64,
            "platform": device.platform,
            "role": role,
            "scopes": list(
                scopes
                if scopes is not None
                else (psa.APP_SCOPES if role == "app" else psa.DEVICE_INFERENCE_SCOPES)
            ),
            "version": version,
            "issued_at_ms": now,
            "expires_at_ms": now + 86_400_000,
            "deployment_target": deployment_target,
        }
        signature = token_signing.sign_payload(
            psa.canonical_json(binding), hmac_key="x", require_asymmetric=True
        )
        challenge = authority.create_challenge(device.subject_id)
        token, claims = await authority.admit(
            binding=binding,
            signature=signature,
            challenge_id=challenge["challenge_id"],
            nonce=challenge["nonce"],
            proof=device.sign(challenge["signing_payload"]),
            epoch=authority.epoch,
        )
        return token, claims

    # Entered as a context so the client's portal exists: the tests use it to drive
    # the broker from the test thread while the app serves the socket.
    with TestClient(app, raise_server_exceptions=False) as client:
        yield dict(
            client=client, authority=authority, admit=admit, keypair=keypair, objects=object_store
        )
    psa.set_active_session_authority(None)
    pod_config.set_active_pod_config(None)
    pb.BROKER._links.clear()


def _hello(device: Device, **overrides) -> dict:
    frame = {
        "type": "relay.hello",
        "role": "device",
        "deviceId": device.subject_id,
        "deviceEphemeralPublicKey": device.ephemeral_public_b64,
        "model": "qwen3-8b-mlx",
        "capabilities": ["tool_calling", "streaming"],
    }
    frame.update(overrides)
    return frame


def _device_envelope(pod, device: Device, claims: dict) -> env.PuppyEnvelope:
    key = env.derive_frame_key_device_side(device.ephemeral, pod["keypair"].public_key_b64)
    return env.PuppyEnvelope(
        key,
        hushh_id=OWNER,
        device_id=device.subject_id,
        session_id=claims["sid"],
        epoch=pod["authority"].epoch,
    )


def _connect(pod, token: str):
    return pod["client"].websocket_connect(
        "/api/one/puppy/relay", headers={"Authorization": f"Bearer {token}"}
    )


async def test_a_device_session_and_a_matching_hello_open_a_sealed_link(pod):
    device = Device()
    token, claims = await pod["admit"](device)
    with _connect(pod, token) as ws:
        ws.send_json(_hello(device))
        ready = ws.receive_json()
        assert ready["type"] == "relay.ready" and ready["sealed"] is True
        assert ready["epoch"] == pod["authority"].epoch
        assert ready["podKeyId"] == pod["keypair"].key_id
        status = pod["client"].portal.call(pb.BROKER.status, (OWNER, device.subject_id))
        assert status["connected"] is True
        assert status["model"] == "qwen3-8b-mlx"
        assert status["capabilities"] == ["tool_calling", "streaming"]
        assert "pst1." not in json.dumps(ready)


async def test_no_bearer_an_app_session_and_a_hub_token_are_all_refused(pod):
    device = Device()
    await pod["admit"](device)
    app_token, _ = await pod["admit"](Device("tdv_web_1", "web"))
    hct = "HCT:" + base64.urlsafe_b64encode(b"u|a|s|1|2").decode() + ".abcd"
    for token in ("", app_token, hct):
        with pytest.raises(WebSocketDisconnect) as caught:
            with pod["client"].websocket_connect(
                "/api/one/puppy/relay",
                headers={"Authorization": f"Bearer {token}"} if token else {},
            ):
                pass
        assert caught.value.code == 1008


async def test_a_device_enrolled_without_the_inference_scope_is_refused(pod):
    device = Device()
    token, _ = await pod["admit"](device, scopes=[])
    with pytest.raises(WebSocketDisconnect) as caught:
        with _connect(pod, token):
            pass
    assert caught.value.code == 1008


async def test_a_puppy_scope_signed_for_a_non_byoc_pod_is_refused(pod):
    device = Device()
    with pytest.raises(psa.PodSessionRefused) as caught:
        await pod["admit"](device, deployment_target="gcp")

    assert caught.value.code == "non_byoc_puppy"


async def test_a_hello_for_another_device_or_another_role_closes_the_socket(pod):
    device = Device()
    token, _ = await pod["admit"](device)
    for bad in (_hello(device, deviceId="tdv_other"), _hello(device, role="pod")):
        with _connect(pod, token) as ws:
            ws.send_json(bad)
            with pytest.raises(WebSocketDisconnect) as caught:
                ws.receive_json()
            assert caught.value.code == 1008


async def test_the_broker_is_off_when_the_owner_says_so(pod):
    device = Device()
    token, _ = await pod["admit"](device)
    pod_config.set_active_pod_config(pod_config.PodConfig(puppy_broker=False))
    with pytest.raises(WebSocketDisconnect) as caught:
        with _connect(pod, token):
            pass
    assert caught.value.code == 1008


async def test_sealed_answers_reach_the_broker_and_a_request_from_the_device_closes(pod):
    device = Device()
    token, claims = await pod["admit"](device)
    with _connect(pod, token) as ws:
        ws.send_json(_hello(device))
        assert ws.receive_json()["type"] == "relay.ready"
        envelope = _device_envelope(pod, device, claims)
        key = (OWNER, device.subject_id)

        # A dispatched request travels to the device SEALED.
        async def dispatch():
            frames = []
            async for frame in pb.BROKER.dispatch(
                key, {"type": "inference.request", "requestId": "r1", "deviceId": device.subject_id}
            ):
                frames.append(frame)
            return frames

        import anyio

        portal = pod["client"].portal
        future = portal.start_task_soon(dispatch)
        sealed = ws.receive_json()
        assert sealed["type"] == "sealed" and sealed["dir"] == "p2d" and sealed["seq"] == 1
        request = envelope.open(sealed, expected_direction=env.DIR_POD_TO_DEVICE, expected_seq=1)
        assert request["type"] == "inference.request" and request["requestId"] == "r1"

        # The device answers, sealed, in sequence.
        ws.send_json(
            envelope.seal(
                {"type": "inference.delta", "requestId": "r1", "text": "hi"},
                direction=env.DIR_DEVICE_TO_POD,
                seq=1,
            )
        )
        ws.send_json(
            envelope.seal(
                {"type": "inference.done", "requestId": "r1"},
                direction=env.DIR_DEVICE_TO_POD,
                seq=2,
            )
        )
        frames = future.result(timeout=5)
        assert [f["type"] for f in frames] == ["inference.delta", "inference.done"]
        del anyio

        # A device that tries to REQUEST inference is disconnected.
        ws.send_json(
            envelope.seal(
                {"type": "inference.request", "requestId": "evil", "deviceId": device.subject_id},
                direction=env.DIR_DEVICE_TO_POD,
                seq=3,
            )
        )
        with pytest.raises(WebSocketDisconnect) as caught:
            ws.receive_json()
        assert caught.value.code == 1008


async def test_a_plaintext_or_out_of_sequence_frame_after_hello_closes_the_socket(pod):
    device = Device()
    token, claims = await pod["admit"](device)
    with _connect(pod, token) as ws:
        ws.send_json(_hello(device))
        assert ws.receive_json()["type"] == "relay.ready"
        ws.send_json({"type": "inference.delta", "requestId": "r1", "text": "plain"})
        with pytest.raises(WebSocketDisconnect) as caught:
            ws.receive_json()
        assert caught.value.code == 1008

    device2 = Device("tdv_mac_2")
    token2, claims2 = await pod["admit"](device2)
    with _connect(pod, token2) as ws:
        ws.send_json(_hello(device2))
        assert ws.receive_json()["type"] == "relay.ready"
        envelope = _device_envelope(pod, device2, claims2)
        ws.send_json(
            envelope.seal({"type": "relay.heartbeat"}, direction=env.DIR_DEVICE_TO_POD, seq=2)
        )
        with pytest.raises(WebSocketDisconnect) as caught:
            ws.receive_json()
        assert caught.value.code == 1008


async def test_a_revocation_at_the_pod_closes_the_link_on_the_next_frame(pod):
    device = Device()
    token, claims = await pod["admit"](device)
    with _connect(pod, token) as ws:
        ws.send_json(_hello(device))
        assert ws.receive_json()["type"] == "relay.ready"
        envelope = _device_envelope(pod, device, claims)
        pod["client"].portal.call(pod["authority"].revoke_subject, device.subject_id)
        ws.send_json(
            envelope.seal({"type": "relay.heartbeat"}, direction=env.DIR_DEVICE_TO_POD, seq=1)
        )
        with pytest.raises(WebSocketDisconnect) as caught:
            ws.receive_json()
        assert caught.value.code == 1008
    assert pb.BROKER.is_linked((OWNER, device.subject_id)) is False


@pytest.mark.parametrize("refusal", ["expired", "revoked", "replaced"])
async def test_outbound_dispatch_rechecks_authority_before_disclosing_a_request(
    pod, monkeypatch, refusal
):
    device = Device()
    token, claims = await pod["admit"](device)
    key = (OWNER, device.subject_id)
    with _connect(pod, token) as ws:
        ws.send_json(_hello(device))
        assert ws.receive_json()["type"] == "relay.ready"
        link = pod["client"].portal.call(pb.BROKER.get, key)
        request = {
            "type": "inference.request",
            "requestId": "guarded",
            "deviceId": device.subject_id,
        }
        # The same real send callback delivers a sealed request while authorized.
        pod["client"].portal.call(link.send, request)
        frame = _device_envelope(pod, device, claims).open(
            ws.receive_json(), expected_direction=env.DIR_POD_TO_DEVICE, expected_seq=1
        )
        assert frame == request
        if refusal == "expired":
            monkeypatch.setattr(pod["authority"], "_clock", lambda: claims["exp"])
        elif refusal == "revoked":
            pod["client"].portal.call(pod["authority"].revoke_subject, device.subject_id)
        else:
            await claim_incarnation(pod["objects"], DEK, instance_id="rev-b")
            await pod["authority"].lease.state(force=True)
        # No inbound heartbeat is sent between expiry/revocation and dispatch.
        with pytest.raises(psa.PodSessionRefused):
            pod["client"].portal.call(link.send, request)
        with pytest.raises(WebSocketDisconnect) as closed:
            ws.receive_json()
        assert closed.value.code == 1008
        assert not pb.BROKER.is_linked(key)


async def test_work_arriving_during_an_idle_wait_does_not_evict_a_live_device(monkeypatch):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    link = SimpleNamespace(last_work_monotonic=time.monotonic(), pending={})
    websocket = SimpleNamespace(close=AsyncMock())
    calls = 0

    async def frame(_websocket):
        nonlocal calls
        calls += 1
        if calls == 1:
            # A dispatch replaced the old idle deadline while receive waited.
            link.pending["active"] = object()
            link.last_work_monotonic = time.monotonic()
            raise TimeoutError
        return {"type": "relay.heartbeat"}

    monkeypatch.setattr(pod_puppy_relay, "_frame", frame)
    assert await pod_puppy_relay._next_frame(websocket, link, 600) == {"type": "relay.heartbeat"}
    websocket.close.assert_not_awaited()


async def test_a_silent_device_is_evicted_instead_of_held_forever(pod, monkeypatch):
    """A half-open socket used to leave the pod holding a corpse.

    A Mac that sleeps, a Wi-Fi drop and a NAT rebind all leave the TCP
    connection open as far as the pod is concerned, so `await _frame(...)`
    never returns. Before the deadline the link stayed registered forever:
    `BROKER.available()` kept answering True, the turn's admission check kept
    passing, and the person waited out the 65 s dispatch bound to be told
    PUPPY_TIMEOUT. Every later turn did the same, and the device never learnt
    it should re-dial, because from its side nothing had happened either.

    The eviction needs no reaper task. The frame loop's own `finally` removes
    the link, so the read deadline IS the reaper.
    """
    monkeypatch.setattr(pod_puppy_relay, "_DEVICE_SILENCE_SECONDS", 0.3)
    device = Device()
    token, _claims = await pod["admit"](device)
    with _connect(pod, token) as ws:
        ws.send_json(_hello(device))
        assert ws.receive_json()["type"] == "relay.ready"
        assert pb.BROKER.is_linked((OWNER, device.subject_id)) is True

        # Say nothing at all, which is exactly what a sleeping Mac does.
        #
        # Poll for the eviction rather than blocking on `receive_json`. Without
        # the deadline the pod never closes, so a blocking read would HANG the
        # lane instead of failing it, and a guard that hangs CI is a guard
        # somebody deletes. Measured: this fails in about two seconds when the
        # deadline is removed, where the blocking form ran past forty-five.
        deadline = time.monotonic() + 3.0
        while time.monotonic() < deadline:
            if not pb.BROKER.is_linked((OWNER, device.subject_id)):
                break
            time.sleep(0.05)
        assert pb.BROKER.is_linked((OWNER, device.subject_id)) is False, (
            "the pod is still holding a link to a device that stopped speaking"
        )

        with pytest.raises(WebSocketDisconnect) as caught:
            ws.receive_json()
        assert caught.value.code == 1001


async def test_a_device_inside_its_heartbeat_contract_is_never_evicted(pod, monkeypatch):
    """The negative control: quiet within contract is not gone.

    The device's relay clamps its heartbeat to at most 120 s, and the pod's
    bound sits above that with room for a missed beat. A guard that evicted a
    conforming device would be worse than no guard, because it would churn the
    link on every slow turn.
    """
    monkeypatch.setattr(pod_puppy_relay, "_DEVICE_SILENCE_SECONDS", 5.0)
    device = Device()
    token, claims = await pod["admit"](device)
    with _connect(pod, token) as ws:
        ws.send_json(_hello(device))
        assert ws.receive_json()["type"] == "relay.ready"
        envelope = _device_envelope(pod, device, claims)
        ws.send_json(
            envelope.seal({"type": "relay.heartbeat"}, direction=env.DIR_DEVICE_TO_POD, seq=1)
        )
        # Still linked: a beat arrived well inside the bound.
        assert pb.BROKER.is_linked((OWNER, device.subject_id)) is True


def test_model_and_capability_validation_is_strict():
    assert pod_puppy_relay.valid_model_name("qwen3-8b-mlx") == "qwen3-8b-mlx"
    assert pod_puppy_relay.valid_model_name("http://evil") == ""
    assert pod_puppy_relay.valid_model_name("two words") == ""
    assert pod_puppy_relay.valid_model_name("x" * 129) == ""
    assert pod_puppy_relay.valid_capabilities(["tool_calling", "BAD CAP", "json_schema"]) == (
        "tool_calling",
        "json_schema",
    )

    # THREE ANSWERS, NOT TWO. Absent is None, which the pre-dispatch gate reads
    # as its negative control and refuses nothing by. An empty list is a real
    # declaration of no capabilities. Anything the door cannot parse RAISES, so
    # the socket closes rather than the declaration being silently dropped.
    #
    # This used to return () for all three. The fork sends a dict today, written
    # for the hub, so a spec-compliant-looking device had its whole declaration
    # discarded here and every capability gate downstream switched itself off.
    assert pod_puppy_relay.valid_capabilities(None) is None
    assert pod_puppy_relay.valid_capabilities([]) == ()
    for malformed in ("tool_calling", {"tool_calling": True}, 7):
        with pytest.raises(ValueError):
            pod_puppy_relay.valid_capabilities(malformed)


def test_the_relay_is_on_the_app_surface_and_the_wall_still_covers_the_rest():
    from api.middlewares.pod_ingress import is_app_surface

    assert is_app_surface("/api/one/puppy/relay") is True
    assert is_app_surface("/api/one/puppy/status/tdv_1") is False
    assert is_app_surface("/api/one/pod/turn/stream") is True
    assert is_app_surface("/api/one/pod/puppy/models") is True
    assert is_app_surface("/api/one/pod/puppy/models/private") is False


async def test_sealed_model_catalog_is_bound_to_the_current_device_link(pod):
    import hashlib

    device = Device()
    token, claims = await pod["admit"](device)
    envelope = _device_envelope(pod, device, claims)
    material = json.dumps(
        {"defaultModel": "qwen3-8b-mlx", "models": ["qwen3-8b-mlx"]},
        separators=(",", ":"),
    ).encode()
    version = hashlib.sha256(material).hexdigest()
    with _connect(pod, token) as ws:
        ws.send_json(_hello(device))
        assert ws.receive_json()["type"] == "relay.ready"
        ws.send_json(
            envelope.seal(
                {
                    "type": "model.catalog",
                    "status": "available",
                    "defaultModel": "qwen3-8b-mlx",
                    "models": [{"id": "qwen3-8b-mlx"}],
                    "loadedContextTokens": {"qwen3-8b-mlx": 128217},
                    "catalogVersion": version,
                    "observedAt": 1000,
                },
                direction=env.DIR_DEVICE_TO_POD,
                seq=1,
            )
        )
        catalog = pod["client"].portal.call(pb.BROKER.catalog, (OWNER, device.subject_id))
        assert catalog["catalogVersion"] == version
        assert catalog["models"] == [{"id": "qwen3-8b-mlx"}]
        assert "loadedContextTokens" not in catalog
        key = (OWNER, device.subject_id)
        window = pb.BROKER.context_tokens
        assert pod["client"].portal.call(window, key, "qwen3-8b-mlx", version) == 128217
        assert pod["client"].portal.call(window, key, "qwen3-8b-mlx", "0" * 64) is None
        assert pod["client"].portal.call(window, key, "other", version) is None
        assert (
            pod["client"].portal.call(
                pb.BROKER.require_model, (OWNER, device.subject_id), "qwen3-8b-mlx", version
            )
            is None
        )
        assert (
            pod["client"].portal.call(
                pb.BROKER.require_model, (OWNER, device.subject_id), "qwen3-8b-mlx", "0" * 64
            )
            == "PUPPY_CATALOG_STALE"
        )
        assert (
            pod["client"].portal.call(
                pb.BROKER.require_model, (OWNER, device.subject_id), "other-model", version
            )
            == "PUPPY_MODEL_UNAVAILABLE"
        )


async def test_replaced_device_socket_cannot_publish_a_catalog():
    broker = pb.PuppyBroker()

    async def send(_frame):
        return None

    async def close(_code, _reason):
        return None

    key = (OWNER, "tdv_replaced")
    old = await broker.register(key, send=send, close=close, epoch=1)
    await broker.register(key, send=send, close=close, epoch=1)
    await broker.deliver(
        key,
        {
            "type": "model.catalog",
            "status": "unavailable",
            "defaultModel": "",
            "models": [],
            "catalogVersion": "",
            "observedAt": 1000,
        },
        expected_link=old,
    )
    assert (await broker.catalog(key))["receivedAt"] is None


@pytest.mark.parametrize("grace", [600, 900])
async def test_on_demand_relay_closes_after_idle_even_with_heartbeats(pod, monkeypatch, grace):
    monkeypatch.setenv("POD_IDLE_GRACE_SECONDS", str(grace))
    device = Device()
    token, claims = await pod["admit"](device)
    envelope = _device_envelope(pod, device, claims)
    with _connect(pod, token) as ws:
        ws.send_json(_hello(device))
        assert ws.receive_json()["idleGraceSeconds"] == grace

        # Advancing this link's work clock avoids changing event-loop time.
        async def idle():
            pb.BROKER._links[(OWNER, device.subject_id)].last_work_monotonic -= grace + 1

        pod["client"].portal.call(idle)
        ws.send_json(
            envelope.seal({"type": "relay.heartbeat"}, direction=env.DIR_DEVICE_TO_POD, seq=1)
        )
        with pytest.raises(WebSocketDisconnect) as closed:
            ws.receive_json()
        assert closed.value.code == 1000
        assert closed.value.reason == "Puppy relay idle"


@pytest.mark.parametrize(
    ("delta", "terminal", "state"),
    [
        ({"text": "OK"}, {"type": "inference.done"}, "ready"),
        ({"text": "OK"}, {"type": "inference.result"}, "ready"),
        ({"text": ""}, {"type": "inference.result", "text": "OK"}, "ready"),
        ({"reasoning": "thinking"}, {"type": "inference.result"}, "unavailable"),
        ({"text": "OK"}, {"type": "inference.error", "code": "PUPPY_TIMEOUT"}, "unavailable"),
    ],
)
async def test_sandbox_edge_sealed_probe_and_idle_release(pod, monkeypatch, delta, terminal, state):
    """Use a real Edge and pod socket. Only the cluster lease and local model are synthetic."""
    import asyncio
    import hashlib
    import socket
    from contextlib import asynccontextmanager
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    import httpx
    import uvicorn
    import websockets

    from api.routes.one import pod_turn
    from hushh_mcp.services import pod_authority_store

    monkeypatch.setattr(
        pod_authority_store, "active_authority_store", lambda: pod["authority"].store
    )
    from hushh_mcp.services.agent_sandbox.edge_gateway_app import (
        SandboxEdgeGatewayManager,
        create_sandbox_edge_gateway_app,
    )

    @asynccontextmanager
    async def serve(app):
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            server = uvicorn.Server(uvicorn.Config(app, log_level="error"))
            task = asyncio.create_task(server.serve(sockets=[sock]))
            try:
                async with asyncio.timeout(5):
                    while not server.started:
                        await asyncio.sleep(0.01)
                yield sock.getsockname()[1]
            finally:
                server.should_exit = True
                await asyncio.wait_for(task, 5)

    url = f"https://edge.example/u/{OWNER}"
    for key, value in {
        "HUSSH_POD_MODE": "1",
        "HUSSH_SANDBOX_PROFILE": "virgin_pool_v1",
        "HUSSH_LEASE_ID": "lease",
        "POD_URL": url,
        "HUSHH_DEPLOY_ENV": "dev",
        "HUSSH_POD_TURN_ENABLED": "1",
        "POD_IDLE_GRACE_SECONDS": "600",
        "HUSSH_PUPPY_SANDBOX_RELAY_ENABLED": "1",
    }.items():
        monkeypatch.setenv(key, value)
    device = Device()
    token, claims = await pod["admit"](device, deployment_target="ace", url=url)
    app_token, _ = await pod["admit"](Device("web-owner", "web"), deployment_target="ace", url=url)
    envelope = _device_envelope(pod, device, claims)
    app = FastAPI()
    app.include_router(pod_puppy_relay.router)
    app.include_router(pod_turn.router)
    app.add_middleware(PodIngressPolicy)
    manager = SandboxEdgeGatewayManager(
        claim_client=AsyncMock(), master_seed=b"z" * 32, deploy_env="dev"
    )
    edge = create_sandbox_edge_gateway_app(manager, enable_reaper=False)
    async with serve(app) as port, serve(edge) as edge_port, asyncio.timeout(12):
        lease = SimpleNamespace(
            pod_key_id=pod["keypair"].key_id,
            pod_ip="127.0.0.1",
            port=port,
            active_ws_count=0,
            active_http_count=0,
        )
        claim = AsyncMock(return_value=lease)
        monkeypatch.setattr(manager, "ensure_owner_lease", claim)
        root = f"127.0.0.1:{edge_port}/u/{OWNER}/api/one"
        relay = f"ws://{root}/puppy/relay"
        headers = {"Authorization": f"Bearer {token}"}
        for suffix, auth in (("", {}), ("?token=x", headers)):
            with pytest.raises(websockets.exceptions.InvalidStatus):
                async with websockets.connect(relay + suffix, additional_headers=auth):
                    pytest.fail("invalid relay accepted")
        monkeypatch.setenv("HUSSH_PUPPY_SANDBOX_RELAY_ENABLED", "0")
        with pytest.raises(websockets.exceptions.InvalidStatus):
            async with websockets.connect(relay, additional_headers=headers):
                pytest.fail("disabled relay accepted")
        claim.assert_not_awaited()
        monkeypatch.setenv("HUSSH_PUPPY_SANDBOX_RELAY_ENABLED", "1")
        async with websockets.connect(relay, additional_headers=headers) as ws:
            await ws.send(json.dumps(_hello(device)))
            assert json.loads(await ws.recv())["sealed"]
            model = "qwen3-8b-mlx"
            version = hashlib.sha256(
                json.dumps(
                    {"defaultModel": model, "models": [model]}, separators=(",", ":")
                ).encode()
            ).hexdigest()
            await ws.send(
                json.dumps(
                    envelope.seal(
                        {
                            "type": "model.catalog",
                            "status": "available",
                            "defaultModel": model,
                            "models": [{"id": model}],
                            "catalogVersion": version,
                            "observedAt": 1000,
                        },
                        direction=env.DIR_DEVICE_TO_POD,
                        seq=1,
                    )
                )
            )
            while (await pb.BROKER.catalog((OWNER, device.subject_id)))["status"] != "available":
                await asyncio.sleep(0.01)
            async with httpx.AsyncClient() as client:
                endpoint = f"http://{root}/pod/puppy/probe?deviceId={device.subject_id}"
                assert (await client.post(endpoint, headers=headers)).status_code == 403
                app_headers = {"Authorization": f"Bearer {app_token}"}
                async with asyncio.TaskGroup() as group:
                    probe = group.create_task(client.post(endpoint, headers=app_headers))
                    request = envelope.open(
                        json.loads(await ws.recv()),
                        expected_direction=env.DIR_POD_TO_DEVICE,
                        expected_seq=1,
                    )
                    assert request["messages"] == [{"role": "user", "text": "Reply with OK."}]
                    assert request["model"] == model and request["maxOutputTokens"] == 256
                    assert (await client.post(endpoint, headers=app_headers)).json() == {
                        "state": "busy"
                    }
                    for seq, answer in enumerate(
                        ({"type": "inference.delta", **delta}, terminal), 2
                    ):
                        await ws.send(
                            json.dumps(
                                envelope.seal(
                                    {**answer, "requestId": request["requestId"]},
                                    direction=env.DIR_DEVICE_TO_POD,
                                    seq=seq,
                                )
                            )
                        )
                assert probe.result().json() == {"state": state}
            pb.BROKER._links[(OWNER, device.subject_id)].last_work_monotonic -= 601
            await ws.send(
                json.dumps(
                    envelope.seal(
                        {"type": "relay.heartbeat"}, direction=env.DIR_DEVICE_TO_POD, seq=4
                    )
                )
            )
            await ws.wait_closed()
            assert (ws.close_code, ws.close_reason) == (1000, "Puppy relay idle")
        assert all(call.args == (OWNER,) for call in claim.await_args_list)
        assert not (await pb.BROKER.status((OWNER, device.subject_id)))["connected"]


async def test_saved_puppy_stream_requires_owner_key_and_reopens_without_a_device(pod, monkeypatch):
    from uuid import uuid4

    from api.middlewares.chat_key import ChatKeyMiddleware
    from api.routes.one import pod_turn
    from hushh_mcp.one_adk import pod_agui_context
    from tests.helpers.chat_keys import TEST_CHAT_KEY

    monkeypatch.setattr(pod_agui_context, "_projection", None)
    monkeypatch.setenv("HUSSH_POD_MODE", "1")
    monkeypatch.setenv("HUSSH_POD_TURN_ENABLED", "1")
    owner, _ = await pod["admit"](Device("web-owner", "web"))
    mac, _ = await pod["admit"](Device())
    app = FastAPI()
    app.include_router(pod_turn.router)
    app.add_middleware(ChatKeyMiddleware)
    app.add_middleware(PodIngressPolicy)
    thread = str(uuid4())
    base = "/api/one/pod/puppy/conversations"
    headers = {"Authorization": "Bearer " + owner, "X-Request-ID": "turn_one"}
    payload = {
        "runtimeProvider": "puppy",
        "puppyThreadRevision": 0,
        "conversationId": thread,
        "message": "synthetic question",
        "puppyDeviceId": "tdv_mac_1",
    }

    async def dispatch(request, authorization, authority, claims, *, on_token, saved):
        assert request.history == []
        await on_token("synthetic answer")
        summary = await saved.commit(request.message, "synthetic answer", "qwen", "a" * 64)
        return {"conversation": summary, "model": "qwen", "modelReported": True}

    monkeypatch.setattr(pod_turn, "_run_direct_turn", dispatch)
    with TestClient(app) as client:
        assert client.get(base, headers=headers).status_code == 403
        headers["X-Hussh-Chat-Key"] = "hck1." + TEST_CHAT_KEY.hex()
        assert (
            client.get(base, headers={**headers, "Authorization": "Bearer " + mac}).status_code
            == 403
        )
        stream = "/api/one/pod/turn/stream"
        assert (
            client.post(stream, headers=headers, json={**payload, "history": []}).status_code == 422
        )
        response = client.post(stream, headers=headers, json=payload)
        assert "event: done" in response.text and '"conversation"' in response.text
        assert client.post(stream, headers=headers, json=payload).status_code == 409
        assert client.get(base, headers=headers).json()["conversations"][0]["revision"] == 1
        assert (
            client.get(base + "/" + thread, headers=headers).json()["turns"][1]["text"]
            == "synthetic answer"
        )
